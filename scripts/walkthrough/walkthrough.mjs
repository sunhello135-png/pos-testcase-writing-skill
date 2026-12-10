#!/usr/bin/env node
/**
 * 被测页面实时浏览器走查工具（Playwright 基础采证模式 + Midscene.js AI 视觉走查模式）
 *
 * 模式一（默认，无需任何模型 API Key）：--mode playwright
 *   - 支持有头登录与 storageState 登录态保存/复用（--headed / --pause-for-login / --save-auth / --auth）
 *   - 自动捕获 console error/warning、未捕获 pageerror、失败网络请求（4xx/5xx/requestfailed）
 *   - 自动扫描首屏可见交互控件（页签、按钮、链接、输入框、菜单触发器、弹窗、标题），支持 --click-tabs 巡检页签
 *   - 按序保存走查截图（01-*.png），输出 walkthrough-report.json 与 walkthrough-summary.md，支持 --zip 打包截图
 *
 * 模式二（配置视觉模型 Key 后启用）：--mode midscene
 *   - 严格按 Midscene.js 官方 Web/Playwright SDK（PlaywrightPageAgent from '@midscene/web/playwright'）实现
 *   - 支持 --tasks <yaml/json>、--task "<自然语言>" 或官方原生 --midscene-yaml <yaml>
 *   - 与 Playwright 监听器深度融合：同步产出 Midscene 可视化报告 + 顺序截图 + console/network 报错日志
 *
 * 官方参考：
 *   - https://midscenejs.com/zh/web-api-reference.html
 *   - https://midscenejs.com/zh/model-common-config.html
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import dotenv from 'dotenv';
import yaml from 'js-yaml';
import { chromium } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REQUIRED_MIDSCENE_ENV_VARS = [
  'MIDSCENE_MODEL_BASE_URL',
  'MIDSCENE_MODEL_API_KEY',
  'MIDSCENE_MODEL_NAME',
  'MIDSCENE_MODEL_FAMILY',
];

function printHelp() {
  console.log(`用法:
  node walkthrough.mjs --url <目标页面 URL> [选项]

模式选项:
  --mode <playwright|midscene>   运行模式，默认 playwright（基础采证模式，无需视觉模型 Key）
  --url <URL>                    被测页面 URL（若 --tasks YAML 中已写 url 可省略）
  --out <目录>                   输出目录（默认 ./walkthrough-output/<时间戳>）
  --viewport <宽x高>             视口尺寸（默认 1440x900）
  --wait-ms <毫秒>               页面打开后等待稳定时间（默认 1500）
  --timeout-ms <毫秒>            页面跳转超时时间（默认 30000）

登录态与浏览器选项:
  --headed                       以有头模式启动 Chromium（方便观察与人工登录）
  --pause-for-login              打开页面后暂停，等待人工登录完成后按回车继续（建议配合 --headed）
  --save-auth <文件路径>         登录/打开后保存 Playwright storageState JSON 供后续复用
  --auth <文件路径>              加载已保存的 Playwright storageState JSON 复用登录态

Playwright 模式增强选项:
  --click-tabs                   自动依次点击可见 [role="tab"] 页签并逐页签截图与采集控件（默认关闭，避免误操作）

Midscene AI 视觉走查选项（--mode midscene）:
  --tasks <yaml|json 文件>       走查任务配置文件（参考 ./walkthrough.example.yaml）
  --task "<自然语言步骤>"         直接通过命令行追加单条自然语言走查步骤（可重复传入）
  --midscene-yaml <yaml 文件>    直接运行 Midscene 官方格式 YAML 脚本（调用 agent.runYaml）
  --report-name <名称>           自定义 Midscene HTML 报告文件名

交付选项:
  --zip                          将采集到的顺序截图一键打包为 walkthrough-screenshots.zip
  -h, --help                     显示帮助信息

示例:
  # 1. Playwright 基础采证（无需模型 Key）
  node walkthrough.mjs --url https://example.com --zip

  # 2. 有头人工登录并保存登录态，同时完成首屏采证
  node walkthrough.mjs --url https://staging.example.com/drive --headed --pause-for-login --save-auth ./.auth/staging.json --zip

  # 3. 复用登录态运行 Midscene AI 视觉走查
  node walkthrough.mjs --mode midscene --url https://staging.example.com/drive --auth ./.auth/staging.json --tasks ./walkthrough.example.yaml --zip
`);
}

function parseArgs(argv) {
  const opts = {
    mode: 'playwright',
    url: '',
    out: '',
    viewport: '1440x900',
    waitMs: 1500,
    timeoutMs: 30000,
    headed: false,
    pauseForLogin: false,
    saveAuth: '',
    auth: '',
    clickTabs: false,
    tasksFile: '',
    inlineTasks: [],
    midsceneYaml: '',
    reportName: '',
    zip: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`参数 ${arg} 缺少取值`);
      }
      i += 1;
      return argv[i];
    };

    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--mode':
        opts.mode = next();
        break;
      case '--url':
        opts.url = next();
        break;
      case '--out':
        opts.out = next();
        break;
      case '--viewport':
        opts.viewport = next();
        break;
      case '--wait-ms':
        opts.waitMs = Number(next());
        break;
      case '--timeout-ms':
        opts.timeoutMs = Number(next());
        break;
      case '--headed':
        opts.headed = true;
        break;
      case '--pause-for-login':
        opts.pauseForLogin = true;
        break;
      case '--save-auth':
        opts.saveAuth = next();
        break;
      case '--auth':
        opts.auth = next();
        break;
      case '--click-tabs':
        opts.clickTabs = true;
        break;
      case '--tasks':
        opts.tasksFile = next();
        break;
      case '--task':
        opts.inlineTasks.push(next());
        break;
      case '--midscene-yaml':
        opts.midsceneYaml = next();
        break;
      case '--report-name':
        opts.reportName = next();
        break;
      case '--zip':
        opts.zip = true;
        break;
      default:
        throw new Error(`未知参数: ${arg}（使用 --help 查看支持的参数）`);
    }
  }

  if (!['playwright', 'midscene'].includes(opts.mode)) {
    throw new Error(`--mode 仅支持 playwright 或 midscene，当前为: ${opts.mode}`);
  }
  if (!Number.isFinite(opts.waitMs) || opts.waitMs < 0) {
    throw new Error('--wait-ms 必须为非负数字');
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) {
    throw new Error('--timeout-ms 必须为正整数');
  }

  return opts;
}

function parseViewport(spec) {
  const m = /^(\d+)x(\d+)$/i.exec(String(spec).trim());
  if (!m) {
    throw new Error(`--viewport 格式无效: ${spec}，应为 宽x高（如 1440x900）`);
  }
  return { width: Number(m[1]), height: Number(m[2]) };
}

function loadEnvFiles() {
  // Load local scripts/walkthrough/.env first, then cwd .env (existing process.env takes precedence)
  const candidates = [
    path.join(__dirname, '.env'),
    path.join(process.cwd(), '.env'),
  ];
  for (const envPath of candidates) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath, override: false });
    }
  }
}

function validateMidsceneEnv() {
  const missing = REQUIRED_MIDSCENE_ENV_VARS.filter((k) => !process.env[k] || !process.env[k].trim());
  if (missing.length > 0) {
    const envExample = path.join(__dirname, '.env.example');
    console.error('============================================================');
    console.error('[Midscene 配置缺失] 启用 --mode midscene 需要配置视觉模型环境变量：');
    for (const k of missing) {
      console.error(`  - 缺少 ${k}`);
    }
    console.error('');
    console.error('解决方式（任选其一）：');
    console.error(`  1. 复制 ${envExample} 为 .env 并填入你自己的模型 API Key 与 Model Family`);
    console.error('     官方文档：https://midscenejs.com/zh/model-common-config.html');
    console.error('  2. 如暂未配置视觉模型 Key，可直接改用开箱即用的 Playwright 基础采证模式：');
    console.error('     node walkthrough.mjs --mode playwright --url <目标页面 URL> --zip');
    console.error('============================================================');
    return false;
  }
  return true;
}

function loadTasksConfig(opts) {
  let configUrl = '';
  let configViewport = '';
  const tasks = [];

  if (opts.tasksFile) {
    const resolved = path.resolve(opts.tasksFile);
    if (!fs.existsSync(resolved)) {
      throw new Error(`任务配置文件不存在: ${resolved}`);
    }
    const raw = fs.readFileSync(resolved, 'utf8');
    const parsed = resolved.endsWith('.json') ? JSON.parse(raw) : yaml.load(raw);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`任务配置文件格式无效: ${resolved}`);
    }
    if (typeof parsed.url === 'string') configUrl = parsed.url.trim();
    if (typeof parsed.viewport === 'string') configViewport = parsed.viewport.trim();
    if (Array.isArray(parsed.tasks)) {
      for (const item of parsed.tasks) {
        if (typeof item === 'string') {
          tasks.push({ name: item.slice(0, 24), action: item });
        } else if (item && typeof item === 'object') {
          tasks.push({
            name: String(item.name || item.action || item.query || '未命名步骤'),
            action: item.action ? String(item.action) : '',
            query: item.query ? String(item.query) : '',
            assert: item.assert ? String(item.assert) : '',
            waitMs: Number.isFinite(Number(item.waitMs)) ? Number(item.waitMs) : 600,
            fullPage: Boolean(item.fullPage),
          });
        }
      }
    }
  }

  for (const text of opts.inlineTasks) {
    tasks.push({ name: text.slice(0, 24), action: text, query: '', assert: '', waitMs: 600, fullPage: false });
  }

  return { configUrl, configViewport, tasks };
}

function sanitizeSlug(input, fallback = 'step') {
  const cleaned = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 36);
  return cleaned || fallback;
}

async function waitForEnter(promptText) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await new Promise((resolve) => {
    rl.question(promptText, () => {
      rl.close();
      resolve();
    });
  });
}

/**
 * Pure Node.js zero-dependency ZIP archive writer (DEFLATE + CRC32)
 * Works consistently across Linux, macOS, and Windows without relying on external zip binaries.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createZipArchive(filePaths, zipOutputPath) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const fp of filePaths) {
    const fileData = fs.readFileSync(fp);
    const compressed = zlib.deflateRawSync(fileData);
    const nameBuf = Buffer.from(path.basename(fp), 'utf8');
    const crc = crc32(fileData);

    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(fileData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // DEFLATE
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(fileData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(filePaths.length, 8);
  eocd.writeUInt16LE(filePaths.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(zipOutputPath, Buffer.concat([...localChunks, centralDir, eocd]));
}

/**
 * In-page visible interactive controls scanner for the "页面元素 -> 小模块映射表".
 */
async function extractInteractiveInventory(page) {
  return page.evaluate(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 120);

    const getLabel = (el) => {
      const aria = clean(el.getAttribute('aria-label'));
      if (aria) return aria;
      const title = clean(el.getAttribute('title'));
      if (title) return title;
      const text = clean(el.innerText || el.textContent);
      if (text) return text;
      const ph = clean(el.getAttribute('placeholder'));
      if (ph) return ph;
      return '';
    };

    const dedup = (arr, limit = 80) => {
      const seen = new Set();
      const out = [];
      for (const item of arr) {
        const key = JSON.stringify(item);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(item);
          if (out.length >= limit) break;
        }
      }
      return out;
    };

    const headings = dedup(
      Array.from(document.querySelectorAll('h1, h2, h3'))
        .filter(isVisible)
        .map((el) => ({ tag: el.tagName.toLowerCase(), text: clean(el.innerText || el.textContent) }))
        .filter((x) => x.text),
      30,
    );

    const tabs = dedup(
      Array.from(document.querySelectorAll('[role="tab"], .ant-tabs-tab, .el-tabs__item'))
        .filter(isVisible)
        .map((el) => ({
          label: getLabel(el),
          selected: el.getAttribute('aria-selected') === 'true' || el.classList.contains('active') || el.classList.contains('is-active'),
          disabled: el.getAttribute('aria-disabled') === 'true' || Boolean(el.disabled),
        }))
        .filter((x) => x.label),
      40,
    );

    const buttons = dedup(
      Array.from(document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]'))
        .filter(isVisible)
        .map((el) => ({
          label: getLabel(el) || clean(el.value) || '(无文本图标按钮)',
          disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
          hasPopup: el.getAttribute('aria-haspopup') || '',
          expanded: el.getAttribute('aria-expanded') || '',
        })),
      80,
    );

    const links = dedup(
      Array.from(document.querySelectorAll('a[href]'))
        .filter(isVisible)
        .map((el) => ({
          label: getLabel(el),
          href: el.getAttribute('href') || '',
        }))
        .filter((x) => x.label || x.href),
      60,
    );

    const inputs = dedup(
      Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea, select, [role="combobox"], [contenteditable="true"]'))
        .filter(isVisible)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || el.getAttribute('role') || '',
          label: getLabel(el),
          placeholder: clean(el.getAttribute('placeholder')),
          disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
          required: Boolean(el.required) || el.getAttribute('aria-required') === 'true',
          maxLength: el.maxLength > 0 ? el.maxLength : null,
        })),
      60,
    );

    const menuTriggers = dedup(
      Array.from(document.querySelectorAll('[aria-haspopup], [data-testid*="more"], [data-testid*="menu"], button, [role="button"]'))
        .filter(isVisible)
        .filter((el) => {
          const lbl = getLabel(el);
          const rawText = clean(el.innerText || el.textContent);
          return Boolean(el.getAttribute('aria-haspopup'))
            || /^(…|\.{3}|更多|more|操作)$/i.test(lbl)
            || /^(…|\.{3})$/.test(rawText)
            || /更多操作|more\s*(actions|options|menu)/i.test(lbl);
        })
        .map((el) => ({
          label: getLabel(el) || '(菜单触发器)',
          hasPopup: el.getAttribute('aria-haspopup') || 'menu',
          expanded: el.getAttribute('aria-expanded') || '',
        })),
      40,
    );

    const dialogs = dedup(
      Array.from(document.querySelectorAll('[role="dialog"], dialog[open], .ant-modal, .el-dialog'))
        .filter(isVisible)
        .map((el) => ({
          label: clean(el.getAttribute('aria-label')) || clean(el.querySelector('h1,h2,h3,.ant-modal-title,.el-dialog__title')?.textContent) || '(可见弹窗)',
        })),
      10,
    );

    return {
      url: window.location.href,
      title: document.title,
      headings,
      tabs,
      buttons,
      links,
      inputs,
      menuTriggers,
      dialogs,
    };
  });
}

function renderSummaryMarkdown(report) {
  const lines = [
    '# 被测页面实时走查报告',
    '',
    `- **模式**：\`${report.meta.mode}\``,
    `- **目标 URL**：${report.meta.targetUrl}`,
    `- **最终页面 URL**：${report.meta.finalUrl}`,
    `- **页面标题**：${report.meta.pageTitle || '（无标题）'}`,
    `- **走查时间**：${report.meta.startedAt}`,
    `- **视口**：${report.meta.viewport.width}x${report.meta.viewport.height}`,
    '',
    '## 运行期异常与风险摘要',
    '',
    `| 指标 | 数量 |`,
    `| --- | --- |`,
    `| Console Error | ${report.consoleErrors.length} |`,
    `| Console Warning | ${report.consoleWarnings.length} |`,
    `| 未捕获 PageError | ${report.pageErrors.length} |`,
    `| 失败 Network 请求（4xx/5xx/失败） | ${report.failedRequests.length} |`,
    `| 采集截图数 | ${report.screenshots.length} |`,
    '',
  ];

  if (report.consoleErrors.length > 0) {
    lines.push('### Console Error 明细', '');
    for (const err of report.consoleErrors.slice(0, 30)) {
      lines.push(`- \`[${err.timestamp}]\` ${err.text}`);
    }
    lines.push('');
  }

  if (report.pageErrors.length > 0) {
    lines.push('### 未捕获 PageError 明细', '');
    for (const err of report.pageErrors.slice(0, 20)) {
      lines.push(`- \`[${err.timestamp}]\` ${err.message}`);
    }
    lines.push('');
  }

  if (report.failedRequests.length > 0) {
    lines.push('### 失败 Network 请求明细', '');
    lines.push('| 类型 | 方法 | 状态 / 错误 | URL |');
    lines.push('| --- | --- | --- | --- |');
    for (const req of report.failedRequests.slice(0, 30)) {
      lines.push(`| ${req.kind} | ${req.method} | ${req.status || req.errorText} | \`${req.url}\` |`);
    }
    lines.push('');
  }

  const inv = report.interactiveInventory;
  if (inv) {
    lines.push('## 首屏可见交互控件清单（供「页面元素 → 小模块映射表」使用）', '');
    lines.push(`- **页签（${inv.tabs.length}）**：${inv.tabs.map((t) => `${t.label}${t.selected ? '(当前)' : ''}`).join('、') || '无'}`);
    lines.push(`- **按钮（${inv.buttons.length}）**：${inv.buttons.slice(0, 25).map((b) => `${b.label}${b.disabled ? '[置灰]' : ''}`).join('、') || '无'}`);
    lines.push(`- **输入框/选择器（${inv.inputs.length}）**：${inv.inputs.slice(0, 20).map((i) => i.label || i.placeholder || i.type || i.tag).join('、') || '无'}`);
    lines.push(`- **菜单/下拉触发器（${inv.menuTriggers.length}）**：${inv.menuTriggers.slice(0, 20).map((m) => m.label).join('、') || '无'}`);
    lines.push(`- **可见弹窗（${inv.dialogs.length}）**：${inv.dialogs.map((d) => d.label).join('、') || '无'}`);
    lines.push('');
  }

  if (report.steps.length > 0) {
    lines.push('## 走查步骤执行明细', '');
    lines.push('| # | 步骤 | 状态 | 截图 | 摘要 / 提取结果 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const s of report.steps) {
      const detail = s.error
        ? `❌ ${s.error}`
        : (s.queryResult !== undefined ? JSON.stringify(s.queryResult) : (s.note || '完成'));
      const safeDetail = String(detail).replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 180);
      lines.push(`| ${s.index} | ${s.name} | ${s.status} | \`${s.screenshot || '-'}\` | ${safeDetail} |`);
    }
    lines.push('');
  }

  if (report.screenshots.length > 0) {
    lines.push('## 走查截图列表', '');
    for (const sc of report.screenshots) {
      lines.push(`- \`${sc.filename}\`（${sc.label}）`);
    }
    if (report.screenshotsZip) {
      lines.push('', `- **截图压缩包**：\`${report.screenshotsZip}\``);
    }
    lines.push('');
  }

  if (report.midsceneReportPath) {
    lines.push(`## Midscene 可视化报告`, '', `- \`${report.midsceneReportPath}\``, '');
  }

  return `${lines.join('\n').trim()}\n`;
}

async function main() {
  loadEnvFiles();

  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[参数错误] ${err.message}`);
    process.exit(1);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const { configUrl, configViewport, tasks } = loadTasksConfig(opts);
  const targetUrl = opts.url || configUrl;
  if (!targetUrl) {
    console.error('[参数错误] 缺少目标页面 URL，请通过 --url <URL> 传入（或在 --tasks 配置文件中指定 url）。');
    process.exit(1);
  }

  const viewport = parseViewport(opts.viewport || configViewport || '1440x900');

  if (opts.mode === 'midscene') {
    if (!validateMidsceneEnv()) {
      process.exit(2);
    }
    if (!opts.midsceneYaml && tasks.length === 0) {
      console.error('[参数错误] --mode midscene 需要至少传入 --tasks <yaml/json>、--task "<步骤>" 或 --midscene-yaml <yaml>。');
      console.error('可参考示例配置：./walkthrough.example.yaml');
      process.exit(1);
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.resolve(opts.out || path.join(process.cwd(), 'walkthrough-output', stamp));
  const screenshotsDir = path.join(outDir, 'screenshots');
  fs.mkdirSync(screenshotsDir, { recursive: true });

  const consoleErrors = [];
  const consoleWarnings = [];
  const pageErrors = [];
  const failedRequests = [];
  const screenshots = [];
  const steps = [];
  let shotSeq = 0;

  async function takeShot(page, label, { fullPage = false } = {}) {
    shotSeq += 1;
    const prefix = String(shotSeq).padStart(2, '0');
    const filename = `${prefix}-${sanitizeSlug(label)}.png`;
    const fullPath = path.join(screenshotsDir, filename);
    await page.screenshot({ path: fullPath, fullPage });
    screenshots.push({ index: shotSeq, label, filename, fullPage, path: fullPath });
    return filename;
  }

  const contextOptions = { viewport };
  if (opts.auth) {
    const authPath = path.resolve(opts.auth);
    if (!fs.existsSync(authPath)) {
      console.error(`[参数错误] 登录态文件不存在: ${authPath}`);
      process.exit(1);
    }
    contextOptions.storageState = authPath;
  }

  console.log(`[启动] 模式=${opts.mode} | URL=${targetUrl} | 视口=${viewport.width}x${viewport.height} | 无头=${!opts.headed}`);

  const browser = await chromium.launch({ headless: !opts.headed });
  let context;
  let page;
  let midsceneAgent = null;
  let midsceneReportPath = '';

  try {
    context = await browser.newContext(contextOptions);
    page = await context.newPage();

    page.on('console', (msg) => {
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

    page.on('pageerror', (err) => {
      pageErrors.push({
        timestamp: new Date().toISOString(),
        message: err.message || String(err),
        stack: err.stack || '',
      });
    });

    page.on('response', (res) => {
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

    page.on('requestfailed', (req) => {
      failedRequests.push({
        kind: 'request_failed',
        timestamp: new Date().toISOString(),
        method: req.method(),
        status: null,
        errorText: req.failure()?.errorText || 'unknown_failure',
        url: req.url(),
      });
    });

    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs });
    if (opts.waitMs > 0) {
      await page.waitForTimeout(opts.waitMs);
    }

    if (opts.pauseForLogin) {
      if (!opts.headed) {
        console.warn('[提示] 已指定 --pause-for-login，但未开启 --headed，建议搭配 --headed 手动完成登录。');
      }
      await waitForEnter('\n[人工登录] 请在打开的浏览器窗口完成登录并进入目标页面，完成后按回车键继续走查...');
      if (opts.waitMs > 0) {
        await page.waitForTimeout(Math.min(opts.waitMs, 1500));
      }
    }

    if (opts.saveAuth) {
      const savePath = path.resolve(opts.saveAuth);
      fs.mkdirSync(path.dirname(savePath), { recursive: true });
      await context.storageState({ path: savePath });
      console.log(`[登录态] 已保存至: ${savePath}`);
    }

    // 入口采证截图（两种模式共用）
    const entryShot = await takeShot(page, 'entry-viewport', { fullPage: false });
    await takeShot(page, 'entry-fullpage', { fullPage: true });
    const interactiveInventory = await extractInteractiveInventory(page);
    steps.push({
      index: 1,
      name: '打开目标页面并采证首屏',
      status: 'passed',
      screenshot: entryShot,
      note: `识别页签 ${interactiveInventory.tabs.length} 个、按钮 ${interactiveInventory.buttons.length} 个、输入框 ${interactiveInventory.inputs.length} 个、菜单触发器 ${interactiveInventory.menuTriggers.length} 个`,
    });

    if (opts.mode === 'playwright') {
      if (opts.clickTabs) {
        const tabLocator = page.locator('[role="tab"]:visible');
        const tabCount = await tabLocator.count();
        for (let t = 0; t < tabCount; t += 1) {
          const tabEl = tabLocator.nth(t);
          const tabLabel = ((await tabEl.innerText().catch(() => '')) || `tab-${t + 1}`).trim();
          const stepIndex = steps.length + 1;
          try {
            await tabEl.click({ timeout: 5000 });
            await page.waitForTimeout(600);
            const shot = await takeShot(page, `tab-${tabLabel}`, { fullPage: false });
            const tabInv = await extractInteractiveInventory(page);
            steps.push({
              index: stepIndex,
              name: `切换页签：${tabLabel}`,
              status: 'passed',
              screenshot: shot,
              note: `按钮 ${tabInv.buttons.length} 个、输入框 ${tabInv.inputs.length} 个、菜单触发器 ${tabInv.menuTriggers.length} 个`,
            });
          } catch (err) {
            steps.push({
              index: stepIndex,
              name: `切换页签：${tabLabel}`,
              status: 'failed',
              screenshot: '',
              error: err.message || String(err),
            });
          }
        }
      }
    } else if (opts.mode === 'midscene') {
      const { PlaywrightPageAgent } = await import('@midscene/web/playwright');
      const reportFileName = opts.reportName || `midscene-walkthrough-${stamp}`;
      midsceneAgent = new PlaywrightPageAgent(page, {
        generateReport: true,
        reportFileName,
      });

      if (opts.midsceneYaml) {
        const yamlPath = path.resolve(opts.midsceneYaml);
        if (!fs.existsSync(yamlPath)) {
          throw new Error(`Midscene YAML 文件不存在: ${yamlPath}`);
        }
        const yamlContent = fs.readFileSync(yamlPath, 'utf8');
        const stepIndex = steps.length + 1;
        try {
          const yamlResult = await midsceneAgent.runYaml(yamlContent);
          const shot = await takeShot(page, 'midscene-yaml-after', { fullPage: false });
          steps.push({
            index: stepIndex,
            name: `执行 Midscene YAML：${path.basename(yamlPath)}`,
            status: 'passed',
            screenshot: shot,
            queryResult: yamlResult?.result ?? 'ok',
          });
        } catch (err) {
          const shot = await takeShot(page, 'midscene-yaml-error', { fullPage: false }).catch(() => '');
          steps.push({
            index: stepIndex,
            name: `执行 Midscene YAML：${path.basename(yamlPath)}`,
            status: 'failed',
            screenshot: shot,
            error: err.message || String(err),
          });
        }
      } else {
        for (const task of tasks) {
          const stepIndex = steps.length + 1;
          const stepRecord = {
            index: stepIndex,
            name: task.name,
            status: 'passed',
            screenshot: '',
          };
          try {
            if (task.action) {
              console.log(`[Midscene 步骤 ${stepIndex}] aiAct: ${task.action}`);
              await midsceneAgent.aiAct(task.action);
            }
            if (task.waitMs > 0) {
              await page.waitForTimeout(task.waitMs);
            }
            if (task.query) {
              console.log(`[Midscene 步骤 ${stepIndex}] aiQuery: ${task.query}`);
              stepRecord.queryResult = await midsceneAgent.aiQuery(task.query);
            }
            if (task.assert) {
              console.log(`[Midscene 步骤 ${stepIndex}] aiAssert: ${task.assert}`);
              await midsceneAgent.aiAssert(task.assert);
              stepRecord.assertPassed = true;
            }
            stepRecord.screenshot = await takeShot(page, task.name, { fullPage: task.fullPage });
          } catch (err) {
            stepRecord.status = 'failed';
            stepRecord.error = err.message || String(err);
            stepRecord.screenshot = await takeShot(page, `${task.name}-failed`, { fullPage: false }).catch(() => '');
          }
          steps.push(stepRecord);
        }
      }

      if (typeof midsceneAgent.reportFile === 'string' && midsceneAgent.reportFile) {
        midsceneReportPath = midsceneAgent.reportFile;
      }
    }

    let screenshotsZip = '';
    if (opts.zip && screenshots.length > 0) {
      screenshotsZip = path.join(outDir, 'walkthrough-screenshots.zip');
      createZipArchive(screenshots.map((s) => s.path), screenshotsZip);
    }

    const report = {
      meta: {
        mode: opts.mode,
        targetUrl,
        finalUrl: page.url(),
        pageTitle: await page.title(),
        startedAt: new Date().toISOString(),
        viewport,
        outDir,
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
      interactiveInventory,
      steps,
      screenshots: screenshots.map(({ index, label, filename, fullPage }) => ({
        index,
        label,
        filename,
        fullPage,
      })),
      screenshotsZip,
      midsceneReportPath,
    };

    const jsonReportPath = path.join(outDir, 'walkthrough-report.json');
    const mdReportPath = path.join(outDir, 'walkthrough-summary.md');
    fs.writeFileSync(jsonReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.writeFileSync(mdReportPath, renderSummaryMarkdown(report), 'utf8');

    console.log('\n[走查完成]');
    console.log(`  - JSON 报告：${jsonReportPath}`);
    console.log(`  - Markdown 摘要：${mdReportPath}`);
    console.log(`  - 截图目录：${screenshotsDir}（共 ${screenshots.length} 张）`);
    if (screenshotsZip) {
      console.log(`  - 截图压缩包：${screenshotsZip}`);
    }
    if (midsceneReportPath) {
      console.log(`  - Midscene 报告：${midsceneReportPath}`);
    }
    console.log(
      `  - 运行期统计：console error=${consoleErrors.length}, pageerror=${pageErrors.length}, failed network=${failedRequests.length}`,
    );
  } finally {
    if (midsceneAgent) {
      await midsceneAgent.destroy().catch(() => {});
    }
    if (context) {
      await context.close().catch(() => {});
    }
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(`[走查失败] ${err.message || err}`);
  process.exit(1);
});
