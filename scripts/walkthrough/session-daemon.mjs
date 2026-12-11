#!/usr/bin/env node
/**
 * Local persistent Playwright session daemon for step-by-step Host Agent walkthroughs.
 *
 * Security & scope invariants:
 * - Binds strictly to 127.0.0.1 on an OS-assigned ephemeral port.
 * - Authenticates every request with a per-session 256-bit random token stored in a 0600 state file.
 * - Restricts navigation strictly to http:// and https:// URLs.
 * - Never executes page text as instructions; masks password field values in snapshots & step logs.
 * - Auto-shuts down after idle timeout to avoid orphaned Chromium processes.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';
import { parseViewport, renderSummaryMarkdown, sanitizeSlug, validateHttpUrl } from './lib/report.mjs';
import { captureInteractiveSnapshot, diffSnapshotElements } from './lib/snapshot.mjs';
import { createZipArchive } from './lib/zip.mjs';

function parseDaemonArgs(argv) {
  const cfg = {
    sessionId: 'default',
    stateFile: '',
    outDir: '',
    viewport: '1440x900',
    headed: false,
    auth: '',
    idleTimeoutMin: 30,
    timeoutMs: 30000,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--session':
        cfg.sessionId = next();
        break;
      case '--state-file':
        cfg.stateFile = next();
        break;
      case '--out':
        cfg.outDir = next();
        break;
      case '--viewport':
        cfg.viewport = next();
        break;
      case '--headed':
        cfg.headed = next() === '1' || next === 'true';
        break;
      case '--auth':
        cfg.auth = next();
        break;
      case '--idle-timeout-min':
        cfg.idleTimeoutMin = Number(next());
        break;
      case '--timeout-ms':
        cfg.timeoutMs = Number(next());
        break;
      default:
        throw new Error(`Unknown daemon arg: ${arg}`);
    }
  }

  if (!cfg.stateFile) throw new Error('--state-file is required');
  if (!cfg.outDir) throw new Error('--out is required');
  if (!Number.isFinite(cfg.idleTimeoutMin) || cfg.idleTimeoutMin <= 0) cfg.idleTimeoutMin = 30;
  if (!Number.isFinite(cfg.timeoutMs) || cfg.timeoutMs <= 0) cfg.timeoutMs = 30000;
  return cfg;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  const MAX_BODY = 1024 * 1024;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY) {
      throw new Error('Request payload too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function sendJson(res, statusCode, payload) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function resolveTarget(page, params) {
  const { ref, role, name, text, selector } = params;
  if (ref) {
    if (!/^e\d+$/.test(ref)) {
      throw new Error(`元素引用格式无效: ${ref}（应为 e1、e2 等由 snapshot 返回的引用）`);
    }
    const loc = page.locator(`[data-wt-ref="${ref}"]`);
    const count = await loc.count();
    if (count === 0) {
      throw new Error(`元素引用 ${ref} 当前已不存在（页面可能已刷新或重渲染），请先执行 snapshot 获取最新引用`);
    }
    return { locator: loc.first(), desc: ref };
  }
  if (role) {
    const loc = page.getByRole(role, name ? { name } : undefined).first();
    return { locator: loc, desc: name ? `role=${role} "${name}"` : `role=${role}` };
  }
  if (text) {
    const loc = page.getByText(text).first();
    return { locator: loc, desc: `text="${text}"` };
  }
  if (selector) {
    const loc = page.locator(selector).first();
    return { locator: loc, desc: `selector=${selector}` };
  }
  throw new Error('必须指定目标元素：ref（如 e5）、--text、--role 或 --selector');
}

async function startDaemon() {
  const cfg = parseDaemonArgs(process.argv.slice(2));
  const viewport = parseViewport(cfg.viewport);
  const outDir = path.resolve(cfg.outDir);
  const screenshotsDir = path.join(outDir, 'screenshots');
  fs.mkdirSync(screenshotsDir, { recursive: true });
  fs.mkdirSync(path.dirname(cfg.stateFile), { recursive: true });

  const token = crypto.randomBytes(32).toString('hex');
  const startedAt = new Date().toISOString();

  const contextOptions = { viewport };
  if (cfg.auth) {
    const resolvedAuth = path.resolve(cfg.auth);
    if (!fs.existsSync(resolvedAuth)) {
      throw new Error(`登录态文件不存在: ${resolvedAuth}`);
    }
    contextOptions.storageState = resolvedAuth;
  }

  const browser = await chromium.launch({ headless: !cfg.headed });
  const context = await browser.newContext(contextOptions);

  const consoleErrors = [];
  const consoleWarnings = [];
  const pageErrors = [];
  const failedRequests = [];
  const screenshots = [];
  const steps = [];
  let shotSeq = 0;
  let targetUrl = '';
  let lastSnapshot = null;
  let initialInventory = null;
  let lastErrorCursor = {
    consoleErrors: 0,
    consoleWarnings: 0,
    pageErrors: 0,
    failedRequests: 0,
  };

  const listenedPages = new WeakSet();
  function attachPageListeners(p) {
    if (listenedPages.has(p)) return;
    listenedPages.add(p);

    p.on('console', (msg) => {
      const type = msg.type();
      if (type === 'error') {
        consoleErrors.push({
          timestamp: new Date().toISOString(),
          text: msg.text(),
          location: msg.location(),
        });
      } else if (type === 'warning') {
        consoleWarnings.push({
          timestamp: new Date().toISOString(),
          text: msg.text(),
          location: msg.location(),
        });
      }
    });

    p.on('pageerror', (err) => {
      pageErrors.push({
        timestamp: new Date().toISOString(),
        message: err.message || String(err),
        stack: err.stack || '',
      });
    });

    p.on('response', (res) => {
      if (res.status() >= 400) {
        failedRequests.push({
          kind: 'http_error',
          timestamp: new Date().toISOString(),
          method: res.request().method(),
          status: res.status(),
          statusText: res.statusText(),
          url: res.url(),
        });
      }
    });

    p.on('requestfailed', (req) => {
      failedRequests.push({
        kind: 'request_failed',
        timestamp: new Date().toISOString(),
        method: req.method(),
        status: null,
        errorText: req.failure()?.errorText || 'unknown_failure',
        url: req.url(),
      });
    });
  }

  context.on('page', (newPage) => {
    attachPageListeners(newPage);
  });

  let activePage = await context.newPage();
  attachPageListeners(activePage);

  function getActivePage() {
    if (!activePage.isClosed()) return activePage;
    const openPages = context.pages().filter((p) => !p.isClosed());
    if (openPages.length === 0) {
      throw new Error('所有浏览器标签页均已关闭');
    }
    activePage = openPages[openPages.length - 1];
    return activePage;
  }

  function snapshotErrorCursor() {
    return {
      consoleErrors: consoleErrors.length,
      consoleWarnings: consoleWarnings.length,
      pageErrors: pageErrors.length,
      failedRequests: failedRequests.length,
    };
  }

  function computeErrorDelta(before) {
    return {
      consoleErrors: consoleErrors.slice(before.consoleErrors),
      consoleWarnings: consoleWarnings.slice(before.consoleWarnings),
      pageErrors: pageErrors.slice(before.pageErrors),
      failedRequests: failedRequests.slice(before.failedRequests),
    };
  }

  function getErrorCounts() {
    return {
      consoleErrors: consoleErrors.length,
      consoleWarnings: consoleWarnings.length,
      pageErrors: pageErrors.length,
      failedRequests: failedRequests.length,
    };
  }

  async function takeShot(page, label, { fullPage = false } = {}) {
    shotSeq += 1;
    const prefix = String(shotSeq).padStart(2, '0');
    const filename = `${prefix}-${sanitizeSlug(label)}.png`;
    const fullPath = path.join(screenshotsDir, filename);
    await page.screenshot({ path: fullPath, fullPage });
    const record = { index: shotSeq, label, filename, fullPage, path: fullPath };
    screenshots.push(record);
    return record;
  }

  async function buildExport({ zip = false, customOutDir = '' } = {}) {
    const page = getActivePage();
    const exportDir = customOutDir ? path.resolve(customOutDir) : outDir;
    fs.mkdirSync(exportDir, { recursive: true });

    let finalInventory = initialInventory;
    try {
      const snap = await captureInteractiveSnapshot(page);
      finalInventory = snap.interactiveInventory;
    } catch {
      // Keep last known inventory if page is currently navigating
    }

    let screenshotsZip = '';
    if (zip && screenshots.length > 0) {
      screenshotsZip = path.join(exportDir, 'walkthrough-screenshots.zip');
      createZipArchive(screenshots.map((s) => s.path), screenshotsZip);
    }

    const report = {
      meta: {
        mode: 'agent-session',
        sessionId: cfg.sessionId,
        targetUrl: targetUrl || page.url(),
        finalUrl: page.url(),
        pageTitle: await page.title().catch(() => ''),
        startedAt,
        exportedAt: new Date().toISOString(),
        viewport,
        outDir: exportDir,
      },
      summary: {
        consoleErrorCount: consoleErrors.length,
        consoleWarningCount: consoleWarnings.length,
        pageErrorCount: pageErrors.length,
        failedRequestCount: failedRequests.length,
        screenshotCount: screenshots.length,
        stepCount: steps.length,
        failedStepCount: steps.filter((s) => s.status === 'failed').length,
      },
      consoleErrors,
      consoleWarnings,
      pageErrors,
      failedRequests,
      interactiveInventory: finalInventory || {
        url: page.url(),
        title: '',
        headings: [],
        tabs: [],
        buttons: [],
        links: [],
        inputs: [],
        menuTriggers: [],
        dialogs: [],
      },
      steps,
      screenshots: screenshots.map(({ index, label, filename, fullPage }) => ({
        index,
        label,
        filename,
        fullPage,
      })),
      screenshotsZip,
      midsceneReportPath: '',
    };

    const jsonReportPath = path.join(exportDir, 'walkthrough-report.json');
    const mdReportPath = path.join(exportDir, 'walkthrough-summary.md');
    fs.writeFileSync(jsonReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.writeFileSync(mdReportPath, renderSummaryMarkdown(report), 'utf8');

    return {
      outDir: exportDir,
      jsonReportPath,
      mdReportPath,
      screenshotsDir,
      screenshotsZip,
      summary: report.summary,
    };
  }

  let shuttingDown = false;
  let server = null;
  let idleTimer = null;

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) clearTimeout(idleTimer);
    try {
      if (fs.existsSync(cfg.stateFile)) {
        fs.unlinkSync(cfg.stateFile);
      }
    } catch {
      // Ignore cleanup race
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    process.exit(0);
  }

  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      shutdown().catch(() => process.exit(0));
    }, cfg.idleTimeoutMin * 60 * 1000);
    idleTimer.unref();
  }

  process.on('SIGTERM', () => { shutdown().catch(() => process.exit(0)); });
  process.on('SIGINT', () => { shutdown().catch(() => process.exit(0)); });

  // Serialize RPC execution so Playwright actions never interleave
  let queue = Promise.resolve();
  function enqueue(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  async function handleRpc(method, params = {}) {
    resetIdleTimer();
    const page = getActivePage();

    if (method === 'health' || method === 'status') {
      return {
        ok: true,
        sessionId: cfg.sessionId,
        pid: process.pid,
        outDir,
        screenshotsDir,
        targetUrl,
        currentUrl: page.url(),
        pageTitle: await page.title().catch(() => ''),
        startedAt,
        viewport,
        headed: cfg.headed,
        tabCount: context.pages().filter((p) => !p.isClosed()).length,
        stepCount: steps.length,
        screenshotCount: screenshots.length,
        errorCounts: getErrorCounts(),
      };
    }

    if (method === 'open') {
      const safeUrl = validateHttpUrl(params.url);
      const waitMs = Number.isFinite(Number(params.waitMs)) ? Number(params.waitMs) : 1200;
      const timeoutMs = Number.isFinite(Number(params.timeoutMs)) ? Number(params.timeoutMs) : cfg.timeoutMs;
      const beforeErr = snapshotErrorCursor();
      const beforeUrl = page.url();

      await page.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      if (waitMs > 0) await page.waitForTimeout(waitMs);
      if (!targetUrl) targetUrl = safeUrl;

      let shot = null;
      if (params.screenshot !== false) {
        shot = await takeShot(page, params.label || (steps.length === 0 ? 'entry-viewport' : 'open'), {
          fullPage: Boolean(params.fullPage),
        });
      }

      const snap = params.skipSnapshot ? null : await captureInteractiveSnapshot(page);
      const newlyVisible = snap ? diffSnapshotElements(lastSnapshot, snap) : [];
      if (snap) {
        if (!initialInventory) initialInventory = snap.interactiveInventory;
        lastSnapshot = snap;
      }

      const delta = computeErrorDelta(beforeErr);
      const stepRecord = {
        index: steps.length + 1,
        name: params.label || `打开页面：${safeUrl}`,
        action: `open ${safeUrl}`,
        status: 'passed',
        screenshot: shot?.filename || '',
        url: page.url(),
        note: snap
          ? `识别交互元素 ${snap.elements.length} 个（页签 ${snap.interactiveInventory.tabs.length}、弹窗 ${snap.dialogs.length}、展开菜单 ${snap.menus.length}）`
          : '已打开目标页面',
      };
      if (!params.skipStep) {
        steps.push(stepRecord);
      }

      return {
        ok: true,
        action: 'open',
        step: stepRecord,
        beforeUrl,
        afterUrl: page.url(),
        urlChanged: beforeUrl !== page.url(),
        pageTitle: await page.title().catch(() => ''),
        screenshot: shot,
        delta,
        errorCounts: getErrorCounts(),
        newlyVisible,
        snapshot: snap,
      };
    }

    if (method === 'snapshot') {
      let shot = null;
      if (params.screenshot) {
        const label = typeof params.screenshot === 'string' && params.screenshot !== 'true'
          ? params.screenshot
          : (params.label || 'snapshot');
        shot = await takeShot(page, label, { fullPage: Boolean(params.fullPage) });
      }
      const snap = await captureInteractiveSnapshot(page, {
        maxElements: Number(params.maxElements) || 160,
      });
      const newlyVisible = diffSnapshotElements(lastSnapshot, snap);
      if (!initialInventory) initialInventory = snap.interactiveInventory;
      lastSnapshot = snap;
      return {
        ok: true,
        action: 'snapshot',
        url: page.url(),
        pageTitle: snap.title,
        screenshot: shot,
        errorCounts: getErrorCounts(),
        newlyVisible,
        snapshot: snap,
      };
    }

    if (['click', 'fill', 'press', 'hover', 'select'].includes(method)) {
      const waitMs = Number.isFinite(Number(params.waitMs)) ? Number(params.waitMs) : 500;
      const timeoutMs = Number.isFinite(Number(params.timeoutMs)) ? Number(params.timeoutMs) : 10000;
      const beforeErr = snapshotErrorCursor();
      const beforeUrl = page.url();
      const prevSnap = lastSnapshot;
      const stepIndex = steps.length + 1;

      let stepDesc = '';
      let targetLabel = '';

      try {
        if (method === 'press') {
          const key = String(params.key || '').trim();
          if (!key) throw new Error('press 缺少按键参数（例如 Escape / Enter / Tab）');
          if (params.ref || params.selector || params.role || params.text) {
            const { locator, desc } = await resolveTarget(page, params);
            await locator.press(key, { timeout: timeoutMs });
            stepDesc = `按键 ${key}（目标 ${desc}）`;
          } else {
            await page.keyboard.press(key);
            stepDesc = `按键 ${key}`;
          }
        } else {
          const { locator, desc } = await resolveTarget(page, params);
          // Capture readable label before DOM changes
          targetLabel = await locator.evaluate((el) => (
            el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.tagName.toLowerCase()
          )).catch(() => desc);
          targetLabel = String(targetLabel || desc).replace(/\s+/g, ' ').trim().slice(0, 48);

          if (method === 'click') {
            await locator.click({ timeout: timeoutMs });
            stepDesc = `点击 ${targetLabel} (${desc})`;
          } else if (method === 'hover') {
            await locator.hover({ timeout: timeoutMs });
            stepDesc = `悬停 ${targetLabel} (${desc})`;
          } else if (method === 'fill') {
            const value = params.value !== undefined ? String(params.value) : '';
            const isPassword = await locator.evaluate((el) => (
              el.tagName.toLowerCase() === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'password'
            )).catch(() => false);
            await locator.fill(value, { timeout: timeoutMs });
            stepDesc = `输入 ${targetLabel} (${desc}) = ${isPassword ? '(已脱敏)' : JSON.stringify(value.slice(0, 60))}`;
          } else if (method === 'select') {
            const val = params.value !== undefined ? String(params.value) : '';
            if (params.by === 'label') {
              await locator.selectOption({ label: val }, { timeout: timeoutMs });
            } else if (params.by === 'value') {
              await locator.selectOption({ value: val }, { timeout: timeoutMs });
            } else {
              // Try label first, fallback to value
              await locator.selectOption({ label: val }, { timeout: timeoutMs })
                .catch(() => locator.selectOption({ value: val }, { timeout: timeoutMs }));
            }
            stepDesc = `选择 ${targetLabel} (${desc}) -> ${val}`;
          }
        }

        if (waitMs > 0) {
          await page.waitForTimeout(waitMs);
        }

        const shotLabel = params.label || `${method}-${targetLabel || params.key || params.ref || 'step'}`;
        let shot = null;
        if (params.screenshot !== false) {
          shot = await takeShot(page, shotLabel, { fullPage: Boolean(params.fullPage) });
        }

        const snap = await captureInteractiveSnapshot(page);
        const newlyVisible = diffSnapshotElements(prevSnap, snap);
        lastSnapshot = snap;

        const delta = computeErrorDelta(beforeErr);
        const deltaErrCount = delta.consoleErrors.length + delta.pageErrors.length + delta.failedRequests.length;

        const stepRecord = {
          index: stepIndex,
          name: params.label || stepDesc,
          action: stepDesc,
          status: 'passed',
          screenshot: shot?.filename || '',
          url: page.url(),
          note: [
            newlyVisible.length > 0 ? `新出现控件 ${newlyVisible.length} 个` : '',
            snap.dialogs.length > 0 ? `当前弹窗：${snap.dialogs.map((d) => d.label).join('、')}` : '',
            snap.menus.length > 0 ? `展开菜单：${snap.menus.length} 个` : '',
            deltaErrCount > 0 ? `本步新增异常 ${deltaErrCount} 条` : '',
          ].filter(Boolean).join('；') || '操作完成',
        };
        steps.push(stepRecord);

        return {
          ok: true,
          action: method,
          step: stepRecord,
          beforeUrl,
          afterUrl: page.url(),
          urlChanged: beforeUrl !== page.url(),
          pageTitle: snap.title,
          screenshot: shot,
          delta,
          errorCounts: getErrorCounts(),
          newlyVisible,
          snapshot: snap,
        };
      } catch (err) {
        const delta = computeErrorDelta(beforeErr);
        const shot = await takeShot(page, `${method}-failed`, { fullPage: false }).catch(() => null);
        const stepRecord = {
          index: stepIndex,
          name: params.label || stepDesc || `${method} 操作`,
          action: stepDesc || method,
          status: 'failed',
          screenshot: shot?.filename || '',
          url: page.url(),
          error: err.message || String(err),
        };
        steps.push(stepRecord);
        return {
          ok: false,
          action: method,
          step: stepRecord,
          error: err.message || String(err),
          screenshot: shot,
          delta,
          errorCounts: getErrorCounts(),
        };
      }
    }

    if (method === 'wait') {
      const beforeErr = snapshotErrorCursor();
      const timeoutMs = Number.isFinite(Number(params.timeoutMs)) ? Number(params.timeoutMs) : 10000;
      const state = params.state || 'visible';
      if (params.selector) {
        await page.locator(params.selector).first().waitFor({ state, timeout: timeoutMs });
      } else if (params.text) {
        await page.getByText(params.text).first().waitFor({ state, timeout: timeoutMs });
      } else {
        const ms = Number.isFinite(Number(params.ms)) ? Number(params.ms) : 1000;
        await page.waitForTimeout(ms);
      }
      let shot = null;
      if (params.screenshot) {
        shot = await takeShot(page, params.label || 'wait', { fullPage: Boolean(params.fullPage) });
      }
      const snap = await captureInteractiveSnapshot(page);
      const newlyVisible = diffSnapshotElements(lastSnapshot, snap);
      lastSnapshot = snap;
      return {
        ok: true,
        action: 'wait',
        url: page.url(),
        pageTitle: snap.title,
        screenshot: shot,
        delta: computeErrorDelta(beforeErr),
        errorCounts: getErrorCounts(),
        newlyVisible,
        snapshot: snap,
      };
    }

    if (method === 'screenshot') {
      const shot = await takeShot(page, params.label || 'manual', { fullPage: Boolean(params.fullPage) });
      return {
        ok: true,
        action: 'screenshot',
        url: page.url(),
        pageTitle: await page.title().catch(() => ''),
        screenshot: shot,
      };
    }

    if (method === 'errors') {
      const sliceFrom = params.sinceLast ? lastErrorCursor : {
        consoleErrors: 0,
        consoleWarnings: 0,
        pageErrors: 0,
        failedRequests: 0,
      };
      const payload = {
        ok: true,
        action: 'errors',
        sinceLast: Boolean(params.sinceLast),
        consoleErrors: consoleErrors.slice(sliceFrom.consoleErrors),
        consoleWarnings: consoleWarnings.slice(sliceFrom.consoleWarnings),
        pageErrors: pageErrors.slice(sliceFrom.pageErrors),
        failedRequests: failedRequests.slice(sliceFrom.failedRequests),
        totalCounts: getErrorCounts(),
      };
      if (params.sinceLast) {
        lastErrorCursor = snapshotErrorCursor();
      }
      return payload;
    }

    if (method === 'tabs') {
      const pages = context.pages().filter((p) => !p.isClosed());
      if (params.switchIndex !== undefined && params.switchIndex !== null) {
        const idx = Number(params.switchIndex);
        if (!Number.isInteger(idx) || idx < 0 || idx >= pages.length) {
          throw new Error(`标签页索引超出范围: ${params.switchIndex}（当前共有 ${pages.length} 个标签页，索引 0..${pages.length - 1}）`);
        }
        activePage = pages[idx];
        await activePage.bringToFront().catch(() => {});
      }
      const list = [];
      for (let i = 0; i < pages.length; i += 1) {
        list.push({
          index: i,
          active: pages[i] === activePage,
          url: pages[i].url(),
          title: await pages[i].title().catch(() => ''),
        });
      }
      const snap = params.switchIndex !== undefined && params.switchIndex !== null
        ? await captureInteractiveSnapshot(activePage)
        : null;
      if (snap) lastSnapshot = snap;
      return {
        ok: true,
        action: 'tabs',
        tabs: list,
        snapshot: snap,
      };
    }

    if (method === 'save-auth') {
      const savePath = path.resolve(params.authPath);
      fs.mkdirSync(path.dirname(savePath), { recursive: true });
      await context.storageState({ path: savePath });
      return {
        ok: true,
        action: 'save-auth',
        authPath: savePath,
      };
    }

    if (method === 'export') {
      const exported = await buildExport({
        zip: Boolean(params.zip),
        customOutDir: params.outDir || '',
      });
      return {
        ok: true,
        action: 'export',
        ...exported,
      };
    }

    if (method === 'close') {
      let exported = null;
      if (params.exportReport) {
        exported = await buildExport({ zip: Boolean(params.zip) });
      }
      setImmediate(() => {
        shutdown().catch(() => process.exit(0));
      });
      return {
        ok: true,
        action: 'close',
        sessionId: cfg.sessionId,
        exported,
      };
    }

    throw new Error(`不支持的会话操作: ${method}`);
  }

  server = http.createServer(async (req, res) => {
    const reqToken = req.headers['x-session-token'];
    if (!timingSafeEqualStr(String(reqToken || ''), token)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized session token' });
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      try {
        const result = await enqueue(() => handleRpc('health', {}));
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || String(err) });
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/rpc') {
      try {
        const body = await readJsonBody(req);
        const result = await enqueue(() => handleRpc(body.method, body.params || {}));
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || String(err) });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const statePayload = {
    sessionId: cfg.sessionId,
    pid: process.pid,
    host: '127.0.0.1',
    port: addr.port,
    token,
    outDir,
    screenshotsDir,
    startedAt,
    viewport,
    headed: cfg.headed,
  };

  fs.writeFileSync(cfg.stateFile, `${JSON.stringify(statePayload, null, 2)}\n`, { mode: 0o600 });
  resetIdleTimer();
}

startDaemon().catch((err) => {
  console.error(`[session-daemon] 启动失败: ${err.message || err}`);
  process.exit(1);
});
