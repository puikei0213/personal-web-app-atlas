/**
 * 美綜工具包 · Raycast 級全域快捷搜尋 (Omnibox)
 * 支援「/」與「Cmd/Ctrl + K」聚焦、中文/英文/網域/標籤/別名即時過濾、
 * ↑/↓ 選取、Enter 直接新分頁開啟、Shift+Enter 開啟詳情頁、Esc 關閉。
 */

import { extractDomain, normalizeText, scoreAppMatch } from './search.mjs';

function isEditableTarget(el) {
  if (!el) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  return Boolean(el.isContentEditable);
}

/**
 * 初始化頂部 Omnibox 搜尋列。
 */
export function initGlobalSearch(options) {
  const input = document.getElementById('global-search-input');
  const panel = document.getElementById('omnibox-results');
  const root = document.getElementById('omnibox-root');
  if (!input || !panel || !root) {
    return { refresh() {} };
  }

  const {
    getApps,
    getCategoryName,
    getFavoriteSet,
    getRecentApps,
    onOpenApp,
    onOpenDetail,
    rootPath = './',
    escape,
    sanitizeUrl
  } = options;

  let activeIndex = -1;
  let currentItems = [];
  let isOpen = false;
  let returnFocusEl = null;

  function setExpanded(open) {
    isOpen = open;
    panel.hidden = !open;
    input.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!open) {
      activeIndex = -1;
    }
  }

  function updateActiveVisual() {
    const rows = panel.querySelectorAll('.omnibox-item');
    rows.forEach((row, idx) => {
      const selected = idx === activeIndex;
      row.classList.toggle('is-selected', selected);
      row.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) {
        row.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function renderResults() {
    const query = input.value;
    const norm = normalizeText(query);
    const apps = getApps();
    const favSet = getFavoriteSet();

    let heading = '';
    if (!norm) {
      const recents = getRecentApps(4);
      const favs = apps.filter((a) => favSet.has(a.id) && !recents.some((r) => r.id === a.id)).slice(0, 4);
      currentItems = [...recents, ...favs].slice(0, 8);
      if (!currentItems.length) {
        currentItems = apps.slice(0, 6);
      }
      heading = recents.length ? '最近使用與置頂最愛' : '快速啟動推薦';
    } else {
      currentItems = apps
        .map((app) => ({ app, score: scoreAppMatch(app, query, getCategoryName(app.category)) }))
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || (favSet.has(b.app.id) ? 1 : 0) - (favSet.has(a.app.id) ? 1 : 0))
        .slice(0, 9)
        .map((item) => item.app);
      heading = `符合「${query.trim()}」的工具（${currentItems.length}）`;
    }

    activeIndex = currentItems.length ? 0 : -1;

    const listHtml = currentItems.length
      ? `
        <div class="omnibox-group-label">${escape(heading)}</div>
        ${currentItems
          .map((app, idx) => {
            const catName = getCategoryName(app.category);
            const domain = extractDomain(app.url);
            const star = favSet.has(app.id) ? '★ ' : '';
            const statusClass =
              app.status === 'online' ? 'is-online' : app.status === 'offline' ? 'is-offline' : 'is-checking';
            return `
              <div
                class="omnibox-item${idx === activeIndex ? ' is-selected' : ''}"
                role="option"
                aria-selected="${idx === activeIndex ? 'true' : 'false'}"
                data-omnibox-idx="${idx}"
              >
                <div class="omnibox-item-left">
                  <span class="omnibox-code">${escape(app.code || '#')}</span>
                  <div class="omnibox-item-text">
                    <span class="omnibox-item-title">${star}${escape(app.name)}</span>
                    <span class="omnibox-item-meta">${escape(catName)} · ${escape(domain)}</span>
                  </div>
                </div>
                <div class="omnibox-item-right">
                  <span class="status-dot ${statusClass}" aria-hidden="true"></span>
                  <span>開啟 ↗</span>
                </div>
              </div>`;
          })
          .join('')}
      `
      : `<div class="omnibox-empty">找不到「${escape(query.trim())}」，試試其他別名或標籤。</div>`;

    const viewAllHref = norm
      ? `${rootPath}catalog/?q=${encodeURIComponent(query.trim())}`
      : `${rootPath}catalog/`;

    panel.innerHTML = `
      <div class="omnibox-list">${listHtml}</div>
      <div class="omnibox-footer">
        <div class="omnibox-footer-hints">
          <span><kbd class="kbd">↑</kbd><kbd class="kbd">↓</kbd> 選取</span>
          <span><kbd class="kbd">Enter</kbd> 新分頁</span>
          <span><kbd class="kbd">Shift+Enter</kbd> 詳情</span>
          <span><kbd class="kbd">Esc</kbd> 關閉</span>
        </div>
        <a href="${escape(sanitizeUrl(viewAllHref, true))}">全部結果 →</a>
      </div>
    `;
  }

  function openOmnibox() {
    renderResults();
    setExpanded(true);
  }

  function closeOmnibox(restoreFocus = false) {
    setExpanded(false);
    if (restoreFocus && returnFocusEl && typeof returnFocusEl.focus === 'function') {
      returnFocusEl.focus();
      returnFocusEl = null;
    } else {
      input.blur();
    }
  }

  input.addEventListener('focus', () => {
    openOmnibox();
  });

  let lastSlashTriggerTs = 0;

  input.addEventListener('input', () => {
    if (lastSlashTriggerTs && performance.now() - lastSlashTriggerTs < 120 && input.value.startsWith('/')) {
      input.value = input.value.slice(1);
    }
    lastSlashTriggerTs = 0;
    openOmnibox();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeOmnibox(true);
      return;
    }
    if (!isOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      openOmnibox();
      return;
    }
    if (!currentItems.length) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      activeIndex = (activeIndex + 1) % currentItems.length;
      updateActiveVisual();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      activeIndex = (activeIndex - 1 + currentItems.length) % currentItems.length;
      updateActiveVisual();
    } else if (event.key === 'Enter') {
      const target = currentItems[activeIndex >= 0 ? activeIndex : 0];
      if (!target) return;
      event.preventDefault();
      if (event.shiftKey) {
        setExpanded(false);
        onOpenDetail(target);
      } else {
        setExpanded(false);
        onOpenApp(target);
      }
    }
  });

  panel.addEventListener('mousedown', (event) => {
    const row = event.target.closest('.omnibox-item');
    if (!row) return;
    event.preventDefault();
    const idx = Number(row.dataset.omniboxIdx);
    const target = currentItems[idx];
    if (!target) return;
    setExpanded(false);
    if (event.shiftKey) {
      onOpenDetail(target);
    } else {
      onOpenApp(target);
    }
  });

  panel.addEventListener('mousemove', (event) => {
    const row = event.target.closest('.omnibox-item');
    if (!row) return;
    const idx = Number(row.dataset.omniboxIdx);
    if (!Number.isNaN(idx) && idx !== activeIndex) {
      activeIndex = idx;
      updateActiveVisual();
    }
  });

  document.addEventListener('click', (event) => {
    if (isOpen && !root.contains(event.target)) {
      setExpanded(false);
    }
  });

  document.addEventListener(
    'keydown',
    (event) => {
      const isCmdK = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k';
      const isSlash =
        (event.key === '/' || event.code === 'Slash') &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !isEditableTarget(event.target);
      if (isCmdK || isSlash) {
        event.preventDefault();
        event.stopPropagation();
        if (isSlash) lastSlashTriggerTs = performance.now();
        returnFocusEl = document.activeElement;
        input.focus();
        input.select();
        openOmnibox();
      }
    },
    true
  );

  return {
    refresh() {
      if (isOpen) renderResults();
    }
  };
}
