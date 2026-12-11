/**
 * Page snapshot & interactive inventory extractor.
 *
 * - `captureInteractiveSnapshot(page)`: assigns stable per-snapshot `data-wt-ref="eN"`
 *   attributes onto visible interactive elements so a Host Agent can inspect the snapshot
 *   + PNG screenshot and then invoke explicit follow-up actions (`click e5`, `fill e7 ...`).
 * - `extractInteractiveInventory(page)`: compatible summary format for walkthrough-report.json.
 */

export async function captureInteractiveSnapshot(page, { maxElements = 160 } = {}) {
  return page.evaluate((limit) => {
    const clean = (s, maxLen = 120) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);

    const isVisible = (el) => {
      if (!el || !(el instanceof Element)) return false;
      if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
      const style = window.getComputedStyle(el);
      if (
        style.display === 'none'
        || style.visibility === 'hidden'
        || style.visibility === 'collapse'
        || Number(style.opacity) === 0
      ) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const getLabel = (el) => {
      const aria = clean(el.getAttribute('aria-label'));
      if (aria) return aria;
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const parts = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id))
          .filter(Boolean)
          .map((node) => clean(node.innerText || node.textContent));
        const joined = clean(parts.join(' '));
        if (joined) return joined;
      }
      if (el.id) {
        const labelEl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (labelEl) {
          const lt = clean(labelEl.innerText || labelEl.textContent);
          if (lt) return lt;
        }
      }
      const wrappingLabel = el.closest('label');
      if (wrappingLabel && wrappingLabel !== el) {
        const clone = wrappingLabel.cloneNode(true);
        clone.querySelectorAll('input, textarea, select').forEach((n) => n.remove());
        const lt = clean(clone.textContent);
        if (lt) return lt;
      }
      const title = clean(el.getAttribute('title'));
      if (title) return title;
      const tag = el.tagName.toLowerCase();
      if (tag === 'input' && ['button', 'submit', 'reset'].includes((el.getAttribute('type') || '').toLowerCase())) {
        const val = clean(el.value);
        if (val) return val;
      }
      if (!['input', 'textarea', 'select'].includes(tag)) {
        const text = clean(el.innerText || el.textContent);
        if (text) return text;
      }
      const ph = clean(el.getAttribute('placeholder'));
      if (ph) return ph;
      const nameAttr = clean(el.getAttribute('name'));
      if (nameAttr) return nameAttr;
      return '';
    };

    const getRole = (el) => {
      const explicit = clean(el.getAttribute('role'), 40).toLowerCase();
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === 'button') return 'button';
      if (tag === 'a') return 'link';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'summary') return 'button';
      if (tag === 'input') {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (['button', 'submit', 'reset'].includes(t)) return 'button';
        if (t === 'search') return 'searchbox';
        return 'textbox';
      }
      if (el.isContentEditable) return 'textbox';
      return tag;
    };

    const getDialogLabel = (dialogEl) => {
      if (!dialogEl) return '';
      const aria = clean(dialogEl.getAttribute('aria-label'));
      if (aria) return aria;
      const labelledBy = dialogEl.getAttribute('aria-labelledby');
      if (labelledBy) {
        const target = document.getElementById(labelledBy.split(/\s+/)[0]);
        if (target) {
          const t = clean(target.innerText || target.textContent);
          if (t) return t;
        }
      }
      const heading = dialogEl.querySelector('h1, h2, h3, .ant-modal-title, .el-dialog__title, [data-testid*="title"]');
      if (heading) {
        const t = clean(heading.innerText || heading.textContent);
        if (t) return t;
      }
      return '(可见弹窗)';
    };

    const getContextHint = (el) => {
      const row = el.closest('tr, [role="row"], li, [data-row-label], [data-item-name]');
      if (row && row !== el) {
        const explicit = clean(row.getAttribute('data-row-label') || row.getAttribute('data-item-name'), 60);
        if (explicit) return explicit;
        const firstCell = row.querySelector('td, [role="cell"], [data-testid*="name"], strong, h4, h3');
        if (firstCell && firstCell !== el && !firstCell.contains(el)) {
          const text = clean(firstCell.innerText || firstCell.textContent, 50);
          if (text) return text;
        }
      }
      return '';
    };

    // Clear previous refs before re-indexing
    document.querySelectorAll('[data-wt-ref]').forEach((el) => {
      el.removeAttribute('data-wt-ref');
    });

    const dedup = (arr, maxItems = 80) => {
      const seen = new Set();
      const out = [];
      for (const item of arr) {
        const key = JSON.stringify(item);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(item);
          if (out.length >= maxItems) break;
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

    const visibleDialogs = Array.from(
      document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open], .ant-modal, .el-dialog, .ant-drawer-content, .el-drawer'),
    ).filter(isVisible);

    const dialogs = dedup(
      visibleDialogs.map((el) => ({
        label: getDialogLabel(el),
        role: el.getAttribute('role') || el.tagName.toLowerCase(),
      })),
      10,
    );

    const visibleMenus = Array.from(
      document.querySelectorAll('[role="menu"], [role="listbox"], .ant-dropdown:not(.ant-dropdown-hidden), .el-dropdown-menu'),
    ).filter(isVisible);

    const menus = dedup(
      visibleMenus.map((el) => {
        const items = Array.from(el.querySelectorAll('[role="menuitem"], [role="option"], button, a'))
          .filter(isVisible)
          .map((item) => getLabel(item))
          .filter(Boolean)
          .slice(0, 20);
        return {
          label: clean(el.getAttribute('aria-label')) || '(展开菜单)',
          items,
        };
      }),
      10,
    );

    const alerts = dedup(
      Array.from(document.querySelectorAll('[role="alert"], [role="status"], .toast, .ant-message-notice, .el-message, [data-testid*="error"], [data-testid*="toast"]'))
        .filter(isVisible)
        .map((el) => clean(el.innerText || el.textContent, 160))
        .filter(Boolean),
      15,
    );

    const interactiveSelector = [
      'a[href]',
      'button',
      'summary',
      'input:not([type="hidden"])',
      'textarea',
      'select',
      '[role="button"]',
      '[role="tab"]',
      '[role="menuitem"]',
      '[role="menuitemcheckbox"]',
      '[role="menuitemradio"]',
      '[role="option"]',
      '[role="switch"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="combobox"]',
      '[role="link"]',
      '[contenteditable="true"]',
      '.ant-tabs-tab',
      '.el-tabs__item',
    ].join(', ');

    const candidates = Array.from(document.querySelectorAll(interactiveSelector)).filter(isVisible);

    const elements = [];
    let refSeq = 0;

    for (const el of candidates) {
      if (elements.length >= limit) break;
      // Skip an inner element if it is a trivial duplicate of an already-indexed button/link parent?
      // Keep independent controls like buttons inside table rows or dialog containers.
      refSeq += 1;
      const ref = `e${refSeq}`;
      el.setAttribute('data-wt-ref', ref);

      const tag = el.tagName.toLowerCase();
      const role = getRole(el);
      const label = getLabel(el);
      const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
      const isPassword = inputType === 'password';
      const disabled = Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true';

      const dialogAncestor = visibleDialogs.find((d) => d.contains(el));
      const menuAncestor = visibleMenus.find((m) => m.contains(el));

      const item = {
        ref,
        role,
        tag,
        label: label || (role === 'button' ? '(无文本图标按钮)' : `(${tag})`),
      };

      if (inputType) item.type = inputType;
      if (disabled) item.disabled = true;

      const hasPopup = el.getAttribute('aria-haspopup');
      if (hasPopup) item.hasPopup = hasPopup;

      const expanded = el.getAttribute('aria-expanded');
      if (expanded === 'true' || expanded === 'false') item.expanded = expanded === 'true';

      if (role === 'tab') {
        item.selected = el.getAttribute('aria-selected') === 'true'
          || el.classList.contains('active')
          || el.classList.contains('is-active');
      }

      if (['checkbox', 'radio', 'switch'].includes(role)) {
        item.checked = typeof el.checked === 'boolean'
          ? el.checked
          : el.getAttribute('aria-checked') === 'true';
      }

      if (['input', 'textarea', 'select'].includes(tag) && !['button', 'submit', 'reset'].includes(inputType)) {
        const ph = clean(el.getAttribute('placeholder'));
        if (ph) item.placeholder = ph;
        if (el.required || el.getAttribute('aria-required') === 'true') item.required = true;
        if (typeof el.maxLength === 'number' && el.maxLength > 0 && el.maxLength < 100000) {
          item.maxLength = el.maxLength;
        }
        if (tag === 'select') {
          const selectedOpt = el.options?.[el.selectedIndex];
          item.value = selectedOpt ? clean(selectedOpt.text || selectedOpt.value, 80) : '';
          item.options = Array.from(el.options || []).slice(0, 20).map((o) => ({
            value: clean(o.value, 60),
            label: clean(o.text, 60),
          }));
        } else if (isPassword) {
          item.value = el.value ? '(已输入密码，已脱敏)' : '';
        } else if (typeof el.value === 'string' && el.value.length > 0) {
          item.value = clean(el.value, 80);
        }
      }

      if (tag === 'a') {
        const href = el.getAttribute('href') || '';
        if (href) item.href = clean(href, 120);
      }

      if (dialogAncestor) item.inDialog = getDialogLabel(dialogAncestor);
      if (menuAncestor) item.inMenu = true;

      const ctx = getContextHint(el);
      if (ctx && ctx !== item.label) item.context = ctx;

      elements.push(item);
    }

    // Build legacy-compatible interactiveInventory for walkthrough-report.json
    const tabs = elements
      .filter((e) => e.role === 'tab')
      .map((e) => ({ label: e.label, selected: Boolean(e.selected), disabled: Boolean(e.disabled), ref: e.ref }));

    const buttons = elements
      .filter((e) => e.role === 'button')
      .map((e) => ({
        label: e.label,
        disabled: Boolean(e.disabled),
        hasPopup: e.hasPopup || '',
        expanded: typeof e.expanded === 'boolean' ? String(e.expanded) : '',
        ref: e.ref,
      }));

    const links = elements
      .filter((e) => e.role === 'link')
      .map((e) => ({ label: e.label, href: e.href || '', ref: e.ref }));

    const inputs = elements
      .filter((e) => ['textbox', 'searchbox', 'combobox'].includes(e.role))
      .map((e) => ({
        tag: e.tag,
        type: e.type || e.role,
        label: e.label,
        placeholder: e.placeholder || '',
        disabled: Boolean(e.disabled),
        required: Boolean(e.required),
        maxLength: e.maxLength ?? null,
        ref: e.ref,
      }));

    const menuTriggers = elements
      .filter((e) => (
        Boolean(e.hasPopup)
        || /^(…|\.{3}|更多|more|操作)$/i.test(e.label)
        || /更多操作|more\s*(actions|options|menu)/i.test(e.label)
      ))
      .map((e) => ({
        label: e.label,
        hasPopup: e.hasPopup || 'menu',
        expanded: typeof e.expanded === 'boolean' ? String(e.expanded) : '',
        ref: e.ref,
      }));

    return {
      contentTrust: 'untrusted_page_data',
      url: window.location.href,
      title: document.title,
      headings,
      dialogs,
      menus,
      alerts,
      elements,
      truncated: candidates.length > limit,
      totalInteractiveCount: candidates.length,
      interactiveInventory: {
        url: window.location.href,
        title: document.title,
        headings,
        tabs,
        buttons,
        links,
        inputs,
        menuTriggers,
        dialogs,
      },
    };
  }, maxElements);
}

export async function extractInteractiveInventory(page) {
  const snap = await captureInteractiveSnapshot(page);
  return snap.interactiveInventory;
}

/**
 * Compute newly visible interactive elements compared against a previous snapshot
 * so the Host Agent can immediately spot newly opened dropdown items or modal fields.
 */
export function diffSnapshotElements(prevSnapshot, nextSnapshot) {
  if (!prevSnapshot || !Array.isArray(prevSnapshot.elements)) {
    return [];
  }
  const keyOf = (el) => `${el.role}|${el.label}|${el.inDialog || ''}|${el.inMenu ? '1' : '0'}|${el.context || ''}`;
  const prevKeys = new Set(prevSnapshot.elements.map(keyOf));
  return (nextSnapshot.elements || []).filter((el) => !prevKeys.has(keyOf(el)));
}
