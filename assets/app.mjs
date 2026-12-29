/**
 * 美綜工具包 · 核心應用引擎 (Core App Coordinator)
 * 負責：雙 JSON 並行快取載入、XSS escape()、按需激活 (Page-Scoped Hydration)、
 * localStorage 個人狀態、URLSearchParams 雙向同步、Quick Preview iframe 彈窗與側邊欄渲染。
 */

import { extractDomain, filterAndSortApps } from './search.mjs';
import { buildAtlasIndex, renderDetailRelations } from './relation-view.mjs';
import { initGlobalSearch } from './global-search.mjs';
import { copyText, shareAppSummary, showToast } from './brand/share.mjs';
import {
  bindThumbFallback,
  createManager,
  hasGithubConfig,
  isAtlasDirty,
  mergeAtlasWithLocal,
  resolveAppThumbSrc
} from './manager.mjs';

const STORAGE_PERSONAL_KEY = 'pwa_atlas_personal_v1';

/**
 * 嚴格跳脫 & < > " ' 五個字元，所有動態 innerHTML 字串必須經過此函式。
 * @param {unknown} value
 * @returns {string}
 */
export function escape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 檢查並消毒連結 URL，只允許 http/https（或當 allowRelative=true 時允許 ./ ../ 同站相對路徑）。
 * @param {unknown} rawUrl
 * @param {boolean} [allowRelative=false]
 * @returns {string}
 */
export function sanitizeUrl(rawUrl, allowRelative = false) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return '#';
  if (allowRelative && (s.startsWith('./') || s.startsWith('../') || s.startsWith('#'))) {
    return s;
  }
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    return '#';
  }
  return '#';
}

function loadPersonalState() {
  try {
    const raw = localStorage.getItem(STORAGE_PERSONAL_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      favoritesInitialized: Boolean(parsed.favoritesInitialized),
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
      usage: parsed.usage && typeof parsed.usage === 'object' ? parsed.usage : {},
      cardClickMode: parsed.cardClickMode === 'detail' ? 'detail' : 'new-tab'
    };
  } catch {
    return null;
  }
}

function savePersonalState(personal) {
  try {
    localStorage.setItem(STORAGE_PERSONAL_KEY, JSON.stringify(personal));
  } catch {
    // 瀏覽器隱私模式或配額滿時靜默略過
  }
}

async function bootstrap() {
  const body = document.body;
  const rootPath = body.dataset.root || './';
  const msgV = body.dataset.msgV || '1';
  const atlasV = body.dataset.atlasV || '1';

  const ASSETS_URL = new URL('.', import.meta.url);
  const ROOT_URL = new URL('..', import.meta.url);

  const [messagesRes, atlasRes] = await Promise.all([
    fetch(new URL(`messages.json?v=${encodeURIComponent(msgV)}`, ASSETS_URL)),
    fetch(new URL(`atlas.json?v=${encodeURIComponent(atlasV)}`, ASSETS_URL))
  ]);

  if (!messagesRes.ok || !atlasRes.ok) {
    throw new Error(`無法載入圖鑑資料（messages: ${messagesRes.status}, atlas: ${atlasRes.status}）`);
  }

  const [messages, baseAtlas] = await Promise.all([messagesRes.json(), atlasRes.json()]);

  let personal = loadPersonalState();
  if (!personal) {
    personal = {
      favoritesInitialized: true,
      favorites: (baseAtlas.apps || []).filter((a) => a.pinnedDefault).map((a) => a.id),
      usage: {},
      cardClickMode: 'new-tab'
    };
    savePersonalState(personal);
  } else if (!personal.favoritesInitialized) {
    const pinned = (baseAtlas.apps || []).filter((a) => a.pinnedDefault).map((a) => a.id);
    personal.favorites = Array.from(new Set([...personal.favorites, ...pinned]));
    personal.favoritesInitialized = true;
    savePersonalState(personal);
  }

  const state = {
    messages,
    baseAtlas,
    atlas: mergeAtlasWithLocal(baseAtlas),
    index: null,
    personal,
    rootPath,
    assetsUrl: ASSETS_URL,
    rootUrl: ROOT_URL,
    atlasV
  };

  function rebuildIndex() {
    state.atlas = mergeAtlasWithLocal(state.baseAtlas);
    state.index = buildAtlasIndex(state.atlas);
  }

  rebuildIndex();

  function getFavoriteSet() {
    return new Set(state.personal.favorites || []);
  }

  function getCategoryName(catId) {
    return state.index.categoryById.get(catId)?.name || catId || '未分類';
  }

  function getStatusLabel(status) {
    if (status === 'online') return state.messages.status?.online || '運行正常';
    if (status === 'offline') return state.messages.status?.offline || '連線異常';
    return state.messages.status?.checking || '待檢查';
  }

  function recordUsage(appId) {
    const prev = state.personal.usage[appId] || { count: 0, lastUsedAt: '' };
    state.personal.usage[appId] = {
      count: (Number(prev.count) || 0) + 1,
      lastUsedAt: new Date().toISOString()
    };
    savePersonalState(state.personal);
    updateDynamicCounters();
    omnibox.refresh();
  }

  function toggleFavorite(appId) {
    const set = getFavoriteSet();
    let added = false;
    if (set.has(appId)) {
      set.delete(appId);
    } else {
      set.add(appId);
      added = true;
    }
    state.personal.favorites = Array.from(set);
    savePersonalState(state.personal);
    const app = state.index.appById.get(appId);
    if (app) {
      showToast(added ? `已將「${app.name}」加入最愛` : `已取消收藏「${app.name}」`, added ? 'success' : 'info', 2200);
    }
    renderAll();
  }

  function computeRecentApps(limit = 4) {
    return Object.entries(state.personal.usage || {})
      .filter(([id, meta]) => meta && meta.lastUsedAt && state.index.appById.has(id))
      .map(([id, meta]) => ({ app: state.index.appById.get(id), ts: Date.parse(meta.lastUsedAt) || 0 }))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit)
      .map((entry) => entry.app);
  }

  function openAppExternal(app) {
    const safe = sanitizeUrl(app.url);
    if (safe === '#') {
      showToast('工具網址格式不合法，無法開啟。', 'error');
      return;
    }
    recordUsage(app.id);
    window.open(safe, '_blank', 'noopener,noreferrer');
    showToast(`已在新分頁開啟「${app.name}」`, 'info', 2000);
  }

  function openAppDetail(app) {
    window.location.href = `${rootPath}detail/?id=${encodeURIComponent(app.id)}`;
  }

  function detailUrlFor(appId) {
    return `${rootPath}detail/?id=${encodeURIComponent(appId)}`;
  }

  function absoluteDetailUrlFor(appId) {
    return new URL(`detail/?id=${encodeURIComponent(appId)}`, state.rootUrl).href;
  }

  /* ---------- Quick Preview Modal (iframe) ---------- */
  let previewBackdrop = null;
  let lastFocusedBeforeModal = null;

  function ensurePreviewModal() {
    if (previewBackdrop) return previewBackdrop;
    previewBackdrop = document.createElement('div');
    previewBackdrop.className = 'modal-backdrop';
    previewBackdrop.id = 'quick-preview-modal';
    previewBackdrop.hidden = true;
    previewBackdrop.setAttribute('role', 'dialog');
    previewBackdrop.setAttribute('aria-modal', 'true');
    previewBackdrop.setAttribute('aria-labelledby', 'quick-preview-title');
    previewBackdrop.innerHTML = `
      <div class="modal-panel is-wide">
        <div class="modal-head">
          <h2 id="quick-preview-title">快開預覽</h2>
          <button type="button" class="modal-close" data-close-preview aria-label="關閉預覽">✕</button>
        </div>
        <div class="preview-notice">
          <span>部分網站不支援在視窗內直接預覽，若畫面空白請改用新分頁開啟。</span>
          <a id="quick-preview-fallback" class="btn btn-gold btn-sm" href="#" target="_blank" rel="noopener noreferrer">無法顯示？點此於新分頁開啟 ↗</a>
        </div>
        <div class="preview-iframe-wrap">
          <iframe id="quick-preview-iframe" title="工具內嵌預覽" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads" referrerpolicy="no-referrer"></iframe>
        </div>
        <div class="modal-foot">
          <span id="quick-preview-meta" class="form-hint"></span>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <a id="quick-preview-detail" class="btn btn-secondary btn-sm" href="#">查看工具介紹</a>
            <button type="button" class="btn btn-secondary btn-sm" data-close-preview>關閉</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(previewBackdrop);

    previewBackdrop.addEventListener('click', (event) => {
      if (event.target === previewBackdrop || event.target.closest('[data-close-preview]')) {
        closePreviewModal();
      }
    });
    return previewBackdrop;
  }

  function openPreviewModal(app) {
    const safeUrl = sanitizeUrl(app.url);
    if (safeUrl === '#') {
      showToast('工具網址格式不合法，無法預覽。', 'error');
      return;
    }
    recordUsage(app.id);
    const modal = ensurePreviewModal();
    lastFocusedBeforeModal = document.activeElement;
    modal.querySelector('#quick-preview-title').textContent = `快開預覽 · ${app.name}`;
    modal.querySelector('#quick-preview-fallback').href = safeUrl;
    modal.querySelector('#quick-preview-detail').href = detailUrlFor(app.id);
    modal.querySelector('#quick-preview-meta').textContent = `${app.code || ''} · ${extractDomain(app.url)}`;
    modal.querySelector('#quick-preview-iframe').src = safeUrl;
    modal.hidden = false;
    document.body.classList.add('modal-open');
    modal.querySelector('[data-close-preview]').focus();
  }

  function closePreviewModal() {
    if (!previewBackdrop || previewBackdrop.hidden) return;
    previewBackdrop.querySelector('#quick-preview-iframe').src = 'about:blank';
    previewBackdrop.hidden = true;
    if (!document.querySelector('.modal-backdrop:not([hidden])')) {
      document.body.classList.remove('modal-open');
    }
    if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === 'function') {
      lastFocusedBeforeModal.focus();
      lastFocusedBeforeModal = null;
    }
  }

  /* ---------- 入庫 / 備份 / 雲端同步管理器 ---------- */
  const manager = createManager({
    escape,
    sanitizeUrl,
    getBaseAtlas: () => state.baseAtlas,
    getMergedAtlas: () => state.atlas,
    getPersonalState: () => state.personal,
    setPersonalState: (next) => {
      state.personal = next;
      savePersonalState(state.personal);
    },
    onDataChanged: (newBaseAtlas) => {
      if (newBaseAtlas) {
        state.baseAtlas = newBaseAtlas;
      }
      rebuildIndex();
      renderAll();
    },
    messages: state.messages
  });

  /* ---------- 卡片渲染共用函式 ---------- */
  function renderAppCard(app, opts = {}) {
    const favSet = getFavoriteSet();
    const isFav = favSet.has(app.id);
    const catName = getCategoryName(app.category);
    const domain = extractDomain(app.url);
    const safeUrl = sanitizeUrl(app.url);
    const dUrl = detailUrlFor(app.id);
    const useCount = Number(state.personal.usage?.[app.id]?.count) || 0;
    const status = app.status || 'checking';
    const statusClass = status === 'online' ? 'is-online' : status === 'offline' ? 'is-offline' : 'is-checking';
    const statusLabel = getStatusLabel(status);
    const clickToDetail = state.personal.cardClickMode === 'detail';
    const primaryHref = clickToDetail ? dUrl : safeUrl;
    const primaryTarget = clickToDetail ? '' : ' target="_blank" rel="noopener noreferrer"';
    const thumbSrc = resolveAppThumbSrc(app, state.rootUrl, state.atlasV);

    const stackChips = (app.stack || [])
      .slice(0, 2)
      .map(
        (tech) =>
          `<a class="chip chip-stack" href="${escape(`${rootPath}catalog/?stack=${encodeURIComponent(tech)}`)}">${escape(tech)}</a>`
      )
      .join('');

    const reasonChip = opts.reason ? `<span class="chip chip-reason">${escape(opts.reason)}</span>` : '';
    const localBadge = app._localSource ? `<span class="card-local-flag">本機新增</span>` : '';

    return `
      <article class="atlas-card" data-app-id="${escape(app.id)}">
        <div class="card-media">
          <a class="card-thumb-link" href="${escape(primaryHref)}"${primaryTarget} data-launch-app="${escape(app.id)}" aria-label="${escape(app.name)}">
            <img
              class="card-thumb"
              src="${escape(thumbSrc)}"
              alt="${escape(app.name)} 畫面預覽"
              loading="lazy"
              decoding="async"
              data-thumb-app="${escape(app.id)}"
            >
          </a>
          <span class="card-code">${escape(app.code || '#')}</span>
          <span class="card-status" title="${escape(statusLabel)}" aria-label="${escape(statusLabel)}">
            <span class="status-dot ${statusClass}" aria-hidden="true"></span>
          </span>
          ${localBadge}
          <div class="card-hover-bar">
            <button type="button" class="card-action-btn" data-preview-app="${escape(app.id)}">◫ 快開預覽</button>
            <a class="card-action-btn is-gold" href="${escape(safeUrl)}" target="_blank" rel="noopener noreferrer" data-launch-app="${escape(app.id)}">直接前往 ↗</a>
          </div>
        </div>
        <div class="card-body">
          <div class="card-title-row">
            <h3 class="card-title">
              <a href="${escape(primaryHref)}"${primaryTarget} data-launch-app="${escape(app.id)}">${escape(app.name)}</a>
            </h3>
            <span class="card-domain" title="${escape(domain)}">${escape(domain)}</span>
          </div>
          <p class="card-desc">${escape(app.description || '尚未填寫工具簡介。')}</p>
          <div class="card-tags">
            <a class="chip chip-cat" href="${escape(`${rootPath}catalog/?category=${encodeURIComponent(app.category)}`)}">${escape(catName)}</a>
            ${stackChips}
            ${reasonChip}
          </div>
        </div>
        <div class="card-foot">
          <div class="card-foot-left">
            <button type="button" class="fav-btn" data-toggle-fav="${escape(app.id)}" aria-pressed="${isFav ? 'true' : 'false'}" aria-label="${escape(isFav ? '取消收藏' : '加入最愛')} ${escape(app.name)}">
              <span aria-hidden="true">${isFav ? '★' : '☆'}</span>
              <span>${isFav ? '已收藏' : '收藏'}</span>
            </button>
            <span class="usage-badge">${escape(useCount > 0 ? `開啟 ${useCount} 次` : '尚未開啟')}</span>
          </div>
          <a class="card-detail-link" href="${escape(dUrl)}">介紹 →</a>
        </div>
      </article>
    `;
  }

  function hydrateThumbFallbacks(scope = document) {
    scope.querySelectorAll('img[data-thumb-app]').forEach((img) => {
      const appId = img.dataset.thumbApp;
      const app = state.index.appById.get(appId);
      if (!app) return;
      bindThumbFallback(img, app, getCategoryName(app.category), state.rootUrl, state.atlasV);
    });
  }

  /* ---------- 共用側邊欄與 Topbar ---------- */
  function updateDynamicCounters() {
    const apps = state.atlas.apps || [];
    const favCount = Array.from(getFavoriteSet()).filter((id) => state.index.appById.has(id)).length;
    const recentCount = computeRecentApps(99).length;

    const allBadge = document.querySelector('[data-nav-count="all"]');
    const favBadge = document.querySelector('[data-nav-count="fav"]');
    const recentBadge = document.querySelector('[data-nav-count="recent"]');
    if (allBadge) allBadge.textContent = String(apps.length);
    if (favBadge) favBadge.textContent = String(favCount);
    if (recentBadge) recentBadge.textContent = String(recentCount);

    const versionEl = document.getElementById('sidebar-version');
    if (versionEl) {
      versionEl.textContent = `資料版本 v${state.atlas.meta?.version || '1.0.0'}`;
    }

    const syncBadge = document.getElementById('sidebar-sync-badge');
    if (syncBadge) {
      if (hasGithubConfig()) {
        syncBadge.textContent = '雲端同步中';
        syncBadge.className = 'sync-badge is-connected';
      } else if (isAtlasDirty()) {
        syncBadge.textContent = '本機已更新';
        syncBadge.className = 'sync-badge is-dirty';
      } else {
        syncBadge.textContent = '本機暫存';
        syncBadge.className = 'sync-badge';
      }
    }

    const modeLabel = document.getElementById('card-mode-label');
    if (modeLabel) {
      modeLabel.textContent =
        state.personal.cardClickMode === 'detail'
          ? state.messages.topbar?.clickModeDetail || '點卡片：看介紹'
          : state.messages.topbar?.clickModeNewTab || '點卡片：開新分頁';
    }
  }

  function renderSidebar() {
    const params = new URLSearchParams(window.location.search);
    const activeCat = params.get('category') || '';
    const activeStack = params.get('stack') || '';

    const catContainer = document.getElementById('sidebar-categories');
    if (catContainer) {
      catContainer.innerHTML = (state.atlas.categories || [])
        .map((cat) => {
          const count = (state.index.appsByCategory.get(cat.id) || []).length;
          const activeClass = activeCat === cat.id ? ' is-active' : '';
          return `
            <a class="sidebar-item${activeClass}" href="${escape(`${rootPath}catalog/?category=${encodeURIComponent(cat.id)}`)}">
              <span class="sidebar-item-label"><span aria-hidden="true">${escape(cat.icon || '•')}</span><span>${escape(cat.name)}</span></span>
              <span class="nav-count">${escape(count)}</span>
            </a>`;
        })
        .join('');
    }

    const stackContainer = document.getElementById('sidebar-stacks');
    if (stackContainer) {
      stackContainer.innerHTML = state.index.stackEntries
        .map((entry) => {
          const activeClass = activeStack === entry.name ? ' is-active' : '';
          return `
            <a class="sidebar-item${activeClass}" href="${escape(`${rootPath}catalog/?stack=${encodeURIComponent(entry.name)}`)}">
              <span class="sidebar-item-label"><span aria-hidden="true">#</span><span>${escape(entry.name)}</span></span>
              <span class="nav-count">${escape(entry.count)}</span>
            </a>`;
        })
        .join('');
    }

    updateDynamicCounters();
  }

  /* ---------- 首頁 Dashboard 渲染 ---------- */
  function renderHome() {
    const homeRoot = document.getElementById('home-page');
    if (!homeRoot) return;

    const apps = state.atlas.apps || [];
    const favSet = getFavoriteSet();
    const onlineCount = apps.filter((a) => a.status === 'online').length;
    const favApps = apps.filter((a) => favSet.has(a.id));

    const statTotal = homeRoot.querySelector('[data-stat="total"]');
    const statOnline = homeRoot.querySelector('[data-stat="online"]');
    const statFav = homeRoot.querySelector('[data-stat="favorites"]');
    const statCat = homeRoot.querySelector('[data-stat="categories"]');
    if (statTotal) statTotal.textContent = String(apps.length);
    if (statOnline) statOnline.textContent = String(onlineCount);
    if (statFav) statFav.textContent = String(favApps.length);
    if (statCat) statCat.textContent = String((state.atlas.categories || []).length);

    // Quick Pills
    const pillsEl = document.getElementById('home-quick-pills');
    if (pillsEl) {
      pillsEl.innerHTML = (state.atlas.categories || [])
        .map((cat) => {
          const count = (state.index.appsByCategory.get(cat.id) || []).length;
          return `
            <a class="quick-pill" href="${escape(`${rootPath}catalog/?category=${encodeURIComponent(cat.id)}`)}">
              <span class="quick-pill-icon" aria-hidden="true">${escape(cat.icon || '✦')}</span>
              <span>${escape(cat.name)}</span>
              <span class="quick-pill-count">${escape(count)}</span>
            </a>`;
        })
        .join('');
    }

    // Pinned Favorites
    const pinnedEl = document.getElementById('home-pinned-grid');
    if (pinnedEl) {
      if (favApps.length) {
        pinnedEl.innerHTML = favApps.map((app) => renderAppCard(app)).join('');
      } else {
        pinnedEl.innerHTML = `
          <div class="empty-state" style="grid-column:1 / -1;">
            <h3>${escape(state.messages.empty?.noFavTitle || '尚未收藏任何工具')}</h3>
            <p>${escape(state.messages.empty?.noFavDesc || '點擊卡片星號即可置頂在首頁。')}</p>
            <a class="btn btn-secondary" href="./catalog/">瀏覽全部工具</a>
          </div>`;
      }
    }

    // Recent Used
    const recentSection = document.getElementById('home-recent-section');
    const recentStrip = document.getElementById('home-recent-strip');
    const recents = computeRecentApps(6);
    if (recentSection && recentStrip) {
      if (recents.length) {
        recentSection.hidden = false;
        recentStrip.innerHTML = recents
          .map((app) => {
            const count = Number(state.personal.usage?.[app.id]?.count) || 0;
            const safeUrl = sanitizeUrl(app.url);
            const thumbSrc = resolveAppThumbSrc(app, state.rootUrl, state.atlasV);
            return `
              <a class="recent-chip" href="${escape(safeUrl)}" target="_blank" rel="noopener noreferrer" data-launch-app="${escape(app.id)}">
                <img class="recent-thumb" src="${escape(thumbSrc)}" alt="${escape(app.name)}" loading="lazy" data-thumb-app="${escape(app.id)}">
                <div class="recent-info">
                  <div class="recent-title">${escape(app.name)}</div>
                  <div class="recent-meta">${escape(getCategoryName(app.category))} · 開啟 ${escape(count)} 次</div>
                </div>
              </a>`;
          })
          .join('');
      } else {
        recentSection.hidden = true;
      }
    }

    // Collections Accordion
    const colEl = document.getElementById('home-collections');
    if (colEl) {
      colEl.innerHTML = (state.atlas.collections || [])
        .map((col, idx) => {
          const members = state.index.appsByCollection.get(col.id) || [];
          const rows = members
            .map((app) => {
              const statusClass = app.status === 'online' ? 'is-online' : app.status === 'offline' ? 'is-offline' : 'is-checking';
              return `
                <div class="collection-app-row">
                  <div class="collection-app-info">
                    <span class="status-dot ${statusClass}" title="${escape(getStatusLabel(app.status))}"></span>
                    <span class="omnibox-code">${escape(app.code || '')}</span>
                    <a class="collection-app-name" href="${escape(detailUrlFor(app.id))}">${escape(app.name)}</a>
                  </div>
                  <div class="collection-app-actions">
                    <button type="button" class="btn btn-secondary btn-sm" data-preview-app="${escape(app.id)}">預覽</button>
                    <a class="btn btn-primary btn-sm" href="${escape(sanitizeUrl(app.url))}" target="_blank" rel="noopener noreferrer" data-launch-app="${escape(app.id)}">前往 ↗</a>
                  </div>
                </div>`;
            })
            .join('');

          return `
            <details class="collection-accordion"${idx === 0 ? ' open' : ''}>
              <summary>
                <div class="collection-title-wrap">
                  <div class="collection-title">${escape(col.name)}</div>
                  <p class="collection-desc">${escape(col.desc || '')}</p>
                </div>
                <span class="collection-chevron">${escape(members.length)} 件 <span class="collection-chevron-arrow" aria-hidden="true">▸</span></span>
              </summary>
              <div class="collection-body">${rows || '<p class="form-hint">這個組合尚未加入工具。</p>'}</div>
            </details>`;
        })
        .join('');
    }

    // Featured (non-pinned first, then fill up to 6)
    const featuredEl = document.getElementById('home-featured-grid');
    if (featuredEl) {
      const others = apps.filter((a) => !favSet.has(a.id));
      const featured = (others.length ? [...others, ...favApps] : apps).slice(0, 6);
      featuredEl.innerHTML = featured.map((app) => renderAppCard(app)).join('');
    }

    hydrateThumbFallbacks(homeRoot);
  }

  /* ---------- 全部工具頁面 (Catalog + URL 雙向同步) ---------- */
  let catalogWired = false;
  let catalogCriteria = {
    q: '',
    category: '',
    tag: '',
    stack: '',
    collection: '',
    status: '',
    favOnly: false,
    sort: 'recommended',
    view: 'grid'
  };

  function readCatalogCriteriaFromUrl() {
    const p = new URLSearchParams(window.location.search);
    catalogCriteria = {
      q: p.get('q') || '',
      category: p.get('category') || '',
      tag: p.get('tag') || '',
      stack: p.get('stack') || '',
      collection: p.get('collection') || '',
      status: p.get('status') || '',
      favOnly: p.get('fav') === '1',
      sort: p.get('sort') || 'recommended',
      view: p.get('view') === 'list' ? 'list' : 'grid'
    };
  }

  function writeCatalogCriteriaToUrl() {
    const p = new URLSearchParams();
    if (catalogCriteria.q.trim()) p.set('q', catalogCriteria.q.trim());
    if (catalogCriteria.category) p.set('category', catalogCriteria.category);
    if (catalogCriteria.tag) p.set('tag', catalogCriteria.tag);
    if (catalogCriteria.stack) p.set('stack', catalogCriteria.stack);
    if (catalogCriteria.collection) p.set('collection', catalogCriteria.collection);
    if (catalogCriteria.status) p.set('status', catalogCriteria.status);
    if (catalogCriteria.favOnly) p.set('fav', '1');
    if (catalogCriteria.sort && catalogCriteria.sort !== 'recommended') p.set('sort', catalogCriteria.sort);
    if (catalogCriteria.view === 'list') p.set('view', 'list');
    const qs = p.toString();
    const nextUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    window.history.replaceState(null, '', nextUrl);
  }

  function populateCatalogSelects() {
    const catSel = document.getElementById('filter-category');
    if (catSel) {
      catSel.innerHTML =
        '<option value="">全部分類</option>' +
        (state.atlas.categories || [])
          .map((cat) => `<option value="${escape(cat.id)}">${escape(cat.name)}</option>`)
          .join('');
    }
    const stackSel = document.getElementById('filter-stack');
    if (stackSel) {
      stackSel.innerHTML =
        '<option value="">全部技術類型</option>' +
        state.index.stackEntries
          .map((entry) => `<option value="${escape(entry.name)}">${escape(entry.name)}（${escape(entry.count)}）</option>`)
          .join('');
    }
  }

  function renderCatalog() {
    const catalogRoot = document.getElementById('catalog-page');
    if (!catalogRoot) return;

    populateCatalogSelects();

    const qInput = document.getElementById('filter-q');
    const catSel = document.getElementById('filter-category');
    const stackSel = document.getElementById('filter-stack');
    const advFilterBtn = document.getElementById('toggle-advanced-filter');
    const statusSel = document.getElementById('filter-status');
    const favBtn = document.getElementById('filter-fav');
    const sortSel = document.getElementById('filter-sort');
    const grid = document.getElementById('catalog-grid');
    const countEl = document.getElementById('catalog-count');
    const activeWrap = document.getElementById('catalog-active-filters');
    const titleEl = document.getElementById('catalog-title');

    const setAdvancedFilterVisible = (visible) => {
      if (!stackSel || !advFilterBtn) return;
      stackSel.hidden = !visible;
      advFilterBtn.setAttribute('aria-expanded', visible ? 'true' : 'false');
    };

    if (!catalogWired) {
      readCatalogCriteriaFromUrl();
      catalogWired = true;

      const syncAndDraw = () => {
        writeCatalogCriteriaToUrl();
        renderSidebar();
        drawCatalogResults();
      };

      if (qInput) {
        qInput.addEventListener('input', () => {
          catalogCriteria.q = qInput.value;
          syncAndDraw();
        });
      }
      if (catSel) {
        catSel.addEventListener('change', () => {
          catalogCriteria.category = catSel.value;
          syncAndDraw();
        });
      }
      if (stackSel) {
        stackSel.addEventListener('change', () => {
          catalogCriteria.stack = stackSel.value;
          syncAndDraw();
        });
      }
      if (advFilterBtn && stackSel) {
        advFilterBtn.addEventListener('click', () => {
          setAdvancedFilterVisible(stackSel.hidden);
        });
      }
      if (statusSel) {
        statusSel.addEventListener('change', () => {
          catalogCriteria.status = statusSel.value;
          syncAndDraw();
        });
      }
      if (favBtn) {
        favBtn.addEventListener('click', () => {
          catalogCriteria.favOnly = !catalogCriteria.favOnly;
          syncAndDraw();
        });
      }
      if (sortSel) {
        sortSel.addEventListener('change', () => {
          catalogCriteria.sort = sortSel.value;
          syncAndDraw();
        });
      }

      document.getElementById('filter-reset')?.addEventListener('click', () => {
        catalogCriteria = {
          q: '',
          category: '',
          tag: '',
          stack: '',
          collection: '',
          status: '',
          favOnly: false,
          sort: 'recommended',
          view: catalogCriteria.view
        };
        setAdvancedFilterVisible(false);
        syncAndDraw();
      });

      document.querySelectorAll('[data-view-btn]').forEach((btn) => {
        btn.addEventListener('click', () => {
          catalogCriteria.view = btn.dataset.viewBtn === 'list' ? 'list' : 'grid';
          syncAndDraw();
        });
      });

      document.getElementById('catalog-copy-url')?.addEventListener('click', () => {
        copyText(window.location.href, '已複製目前篩選網址');
      });

      activeWrap?.addEventListener('click', (event) => {
        const rmBtn = event.target.closest('[data-clear-filter]');
        if (!rmBtn) return;
        const key = rmBtn.dataset.clearFilter;
        if (key === 'favOnly') catalogCriteria.favOnly = false;
        else if (key in catalogCriteria) catalogCriteria[key] = '';
        syncAndDraw();
      });

      window.addEventListener('popstate', () => {
        readCatalogCriteriaFromUrl();
        renderSidebar();
        drawCatalogResults();
      });
    }

    function drawCatalogResults() {
      if (qInput && qInput.value !== catalogCriteria.q) qInput.value = catalogCriteria.q;
      if (catSel) catSel.value = catalogCriteria.category;
      if (stackSel) stackSel.value = catalogCriteria.stack;
      if (catalogCriteria.stack) setAdvancedFilterVisible(true);
      if (statusSel) statusSel.value = catalogCriteria.status;
      if (sortSel) sortSel.value = catalogCriteria.sort;
      if (favBtn) favBtn.setAttribute('aria-pressed', catalogCriteria.favOnly ? 'true' : 'false');

      document.querySelectorAll('[data-view-btn]').forEach((btn) => {
        btn.setAttribute('aria-pressed', btn.dataset.viewBtn === catalogCriteria.view ? 'true' : 'false');
      });

      if (grid) {
        grid.dataset.view = catalogCriteria.view;
      }

      if (titleEl) {
        if (catalogCriteria.favOnly) titleEl.textContent = '我的最愛工具';
        else if (catalogCriteria.category) titleEl.textContent = `${getCategoryName(catalogCriteria.category)} · 工具`;
        else if (catalogCriteria.stack) titleEl.textContent = `技術類型：${catalogCriteria.stack}`;
        else if (catalogCriteria.tag) titleEl.textContent = `標籤：${catalogCriteria.tag}`;
        else titleEl.textContent = '全部工具';
      }

      const activeChips = [];
      if (catalogCriteria.q) activeChips.push({ key: 'q', label: `關鍵字：${catalogCriteria.q}` });
      if (catalogCriteria.category) activeChips.push({ key: 'category', label: `分類：${getCategoryName(catalogCriteria.category)}` });
      if (catalogCriteria.stack) activeChips.push({ key: 'stack', label: `技術類型：${catalogCriteria.stack}` });
      if (catalogCriteria.tag) activeChips.push({ key: 'tag', label: `標籤：${catalogCriteria.tag}` });
      if (catalogCriteria.collection) {
        const colName = state.index.collectionById.get(catalogCriteria.collection)?.name || catalogCriteria.collection;
        activeChips.push({ key: 'collection', label: `組合：${colName}` });
      }
      if (catalogCriteria.status) activeChips.push({ key: 'status', label: `狀態：${getStatusLabel(catalogCriteria.status)}` });
      if (catalogCriteria.favOnly) activeChips.push({ key: 'favOnly', label: '只看最愛' });

      if (activeWrap) {
        if (activeChips.length) {
          activeWrap.hidden = false;
          activeWrap.innerHTML = activeChips
            .map(
              (c) =>
                `<span class="active-chip">${escape(c.label)} <button type="button" data-clear-filter="${escape(c.key)}" aria-label="移除 ${escape(c.label)}">✕</button></span>`
            )
            .join('');
        } else {
          activeWrap.hidden = true;
          activeWrap.innerHTML = '';
        }
      }

      const colMembers = catalogCriteria.collection
        ? new Set((state.index.appsByCollection.get(catalogCriteria.collection) || []).map((a) => a.id))
        : null;

      const filtered = filterAndSortApps(state.atlas.apps || [], catalogCriteria, {
        categoryNameById: getCategoryName,
        favoriteSet: getFavoriteSet(),
        usageMap: state.personal.usage,
        collectionAppIds: colMembers
      });

      if (countEl) {
        countEl.textContent = `共顯示 ${filtered.length} / ${(state.atlas.apps || []).length} 件工具`;
      }

      if (grid) {
        if (filtered.length) {
          grid.innerHTML = filtered.map((app) => renderAppCard(app)).join('');
          hydrateThumbFallbacks(grid);
        } else {
          grid.innerHTML = `
            <div class="empty-state" style="grid-column:1 / -1;">
              <h3>${escape(catalogCriteria.favOnly ? state.messages.empty?.noFavTitle : state.messages.empty?.noMatchesTitle)}</h3>
              <p>${escape(catalogCriteria.favOnly ? state.messages.empty?.noFavDesc : state.messages.empty?.noMatchesDesc)}</p>
              <button type="button" class="btn btn-secondary" id="empty-reset-btn">重設所有條件</button>
            </div>`;
          document.getElementById('empty-reset-btn')?.addEventListener('click', () => {
            document.getElementById('filter-reset')?.click();
          });
        }
      }
    }

    drawCatalogResults();
  }

  /* ---------- 工具介紹頁 (Detail + 相關工具 + 頁面內試用) ---------- */
  function renderDetail() {
    const detailRoot = document.getElementById('detail-root');
    const relSection = document.getElementById('detail-relations-section');
    const relContainer = document.getElementById('detail-relations');
    if (!detailRoot) return;

    const params = new URLSearchParams(window.location.search);
    const id = params.get('id') || '';
    const app = state.index.appById.get(id);

    if (!app) {
      document.title = '找不到工具 · 美綜工具包';
      detailRoot.innerHTML = `
        <div class="empty-state">
          <h1>找不到這個工具</h1>
          <p>這個工具可能已移除或網址有誤，請回到全部工具清單重新選取。</p>
          <a class="btn btn-gold" href="${escape(`${rootPath}catalog/`)}">返回全部工具</a>
        </div>`;
      if (relSection) relSection.hidden = true;
      return;
    }

    document.title = `${app.name} · 美綜工具包`;

    const favSet = getFavoriteSet();
    const isFav = favSet.has(app.id);
    const catName = getCategoryName(app.category);
    const domain = extractDomain(app.url);
    const safeUrl = sanitizeUrl(app.url);
    const safeRepo = app.repoUrl ? sanitizeUrl(app.repoUrl) : '';
    const status = app.status || 'checking';
    const statusClass = status === 'online' ? 'is-online' : status === 'offline' ? 'is-offline' : 'is-checking';
    const statusLabel = getStatusLabel(status);
    const useCount = Number(state.personal.usage?.[app.id]?.count) || 0;
    const thumbSrc = resolveAppThumbSrc(app, state.rootUrl, state.atlasV);
    const lastCheckedText = app.lastChecked ? app.lastChecked.slice(0, 10) : '尚未檢查';

    detailRoot.innerHTML = `
      <nav class="breadcrumb" aria-label="麵包屑導覽">
        <a href="${escape(rootPath)}">首頁總覽</a>
        <span aria-hidden="true">/</span>
        <a href="${escape(`${rootPath}catalog/?category=${encodeURIComponent(app.category)}`)}">${escape(catName)}</a>
        <span aria-hidden="true">/</span>
        <span aria-current="page">${escape(app.name)}</span>
      </nav>

      <section class="detail-hero">
        <div class="detail-stage">
          <div class="detail-stage-frame" id="detail-stage-frame">
            <img src="${escape(thumbSrc)}" alt="${escape(app.name)} 完整畫面截圖" data-thumb-app="${escape(app.id)}">
          </div>
          <div class="detail-stage-bar">
            <span>網站網域：${escape(domain)}</span>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-secondary btn-sm" id="detail-toggle-iframe">在頁面內試用預覽</button>
              <a class="btn btn-ghost btn-sm" href="${escape(safeUrl)}" target="_blank" rel="noopener noreferrer" data-launch-app="${escape(app.id)}">無法顯示？新分頁開啟 ↗</a>
            </div>
          </div>
        </div>

        <div class="detail-info">
          <div class="detail-badges">
            <span class="detail-code-badge">${escape(app.code || '#')}</span>
            <span class="status-pill ${statusClass}">
              <span class="status-dot ${statusClass}" aria-hidden="true"></span>
              <span>${escape(statusLabel)}</span>
            </span>
            <a class="chip chip-cat" href="${escape(`${rootPath}catalog/?category=${encodeURIComponent(app.category)}`)}">${escape(catName)}</a>
            ${app._localSource ? '<span class="chip chip-stack">本機新增</span>' : ''}
          </div>

          <h1 class="detail-title">${escape(app.name)}</h1>
          <p class="detail-desc">${escape(app.description || '尚未填寫工具簡介。')}</p>

          <dl class="detail-meta-list">
            <dt>網站網址</dt>
            <dd><a href="${escape(safeUrl)}" target="_blank" rel="noopener noreferrer" data-launch-app="${escape(app.id)}">${escape(safeUrl)}</a></dd>
            ${
              safeRepo && safeRepo !== '#'
                ? `<dt>專案原始碼</dt><dd><a href="${escape(safeRepo)}" target="_blank" rel="noopener noreferrer">${escape(safeRepo)}</a></dd>`
                : ''
            }
            <dt>搜尋別名</dt>
            <dd>${escape((app.aliases || []).join('、') || '無')}</dd>
            <dt>最近檢查</dt>
            <dd>${escape(lastCheckedText)} · 已開啟 ${escape(useCount)} 次</dd>
          </dl>

          <div class="detail-actions">
            <a class="btn btn-gold" href="${escape(safeUrl)}" target="_blank" rel="noopener noreferrer" data-launch-app="${escape(app.id)}">直接前往 ↗</a>
            <button type="button" class="btn btn-secondary" data-preview-app="${escape(app.id)}">快開預覽</button>
            <button type="button" class="btn btn-secondary" data-toggle-fav="${escape(app.id)}" aria-pressed="${isFav ? 'true' : 'false'}">${isFav ? '★ 已收藏' : '☆ 收藏'}</button>
            <button type="button" class="btn btn-secondary" id="detail-share-btn">分享摘要</button>
            <button type="button" class="btn btn-secondary" id="detail-copy-btn">複製網址</button>
            <button type="button" class="btn btn-secondary" data-edit-app="${escape(app.id)}">編輯</button>
            <button type="button" class="btn btn-danger" data-delete-app="${escape(app.id)}">刪除</button>
          </div>
        </div>
      </section>

      ${
        app.notes
          ? `<section class="detail-notes" aria-labelledby="detail-notes-heading">
              <h2 id="detail-notes-heading">個人使用筆記與提示</h2>
              <p>${escape(app.notes)}</p>
            </section>`
          : ''
      }
    `;

    hydrateThumbFallbacks(detailRoot);

    let iframeActive = false;
    document.getElementById('detail-toggle-iframe')?.addEventListener('click', (event) => {
      const frame = document.getElementById('detail-stage-frame');
      if (!frame) return;
      iframeActive = !iframeActive;
      if (iframeActive) {
        recordUsage(app.id);
        frame.innerHTML = `<iframe src="${escape(safeUrl)}" title="${escape(app.name)} 內嵌預覽" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads" referrerpolicy="no-referrer"></iframe>`;
        event.currentTarget.textContent = '返回截圖預覽';
      } else {
        frame.innerHTML = `<img src="${escape(thumbSrc)}" alt="${escape(app.name)} 完整畫面截圖" data-thumb-app="${escape(app.id)}">`;
        hydrateThumbFallbacks(frame);
        event.currentTarget.textContent = '在頁面內試用預覽';
      }
    });

    document.getElementById('detail-share-btn')?.addEventListener('click', () => {
      shareAppSummary(app, catName, absoluteDetailUrlFor(app.id));
    });

    document.getElementById('detail-copy-btn')?.addEventListener('click', () => {
      copyText(safeUrl, `已複製「${app.name}」的網址`);
    });

    if (relSection && relContainer) {
      relSection.hidden = false;
      renderDetailRelations(relContainer, app, state.index, renderAppCard, {
        rootPath,
        escape
      });
      hydrateThumbFallbacks(relContainer);
    }
  }

  /* ---------- Omnibox 初始化 ---------- */
  const omnibox = initGlobalSearch({
    getApps: () => state.atlas.apps || [],
    getCategoryName,
    getFavoriteSet,
    getRecentApps: computeRecentApps,
    onOpenApp: openAppExternal,
    onOpenDetail: openAppDetail,
    rootPath,
    escape,
    sanitizeUrl
  });

  /* ---------- 全域委派事件 ---------- */
  function closeMobileNav() {
    document.body.classList.remove('nav-open');
    document.querySelector('[data-toggle-nav]')?.setAttribute('aria-expanded', 'false');
  }

  document.addEventListener('click', (event) => {
    const toggleNav = event.target.closest('[data-toggle-nav]');
    if (toggleNav) {
      const opening = !document.body.classList.contains('nav-open');
      document.body.classList.toggle('nav-open', opening);
      toggleNav.setAttribute('aria-expanded', opening ? 'true' : 'false');
      return;
    }

    if (event.target.closest('[data-close-nav]') || event.target.classList.contains('mobile-shade')) {
      closeMobileNav();
      return;
    }

    if (event.target.closest('[data-open-add]')) {
      closeMobileNav();
      manager.openAppModal(null);
      return;
    }

    const editBtn = event.target.closest('[data-edit-app]');
    if (editBtn) {
      const app = state.index.appById.get(editBtn.dataset.editApp);
      if (app) manager.openAppModal(app);
      return;
    }

    const delBtn = event.target.closest('[data-delete-app]');
    if (delBtn) {
      const app = state.index.appById.get(delBtn.dataset.deleteApp);
      if (app) manager.deleteApp(app);
      return;
    }

    if (event.target.closest('[data-open-backup]')) {
      closeMobileNav();
      manager.openSettingsModal('backup');
      return;
    }

    if (event.target.closest('[data-open-sync]')) {
      closeMobileNav();
      manager.openSettingsModal('github');
      return;
    }

    const favBtn = event.target.closest('[data-toggle-fav]');
    if (favBtn) {
      event.preventDefault();
      toggleFavorite(favBtn.dataset.toggleFav);
      return;
    }

    const previewBtn = event.target.closest('[data-preview-app]');
    if (previewBtn) {
      const app = state.index.appById.get(previewBtn.dataset.previewApp);
      if (app) openPreviewModal(app);
      return;
    }

    const launchEl = event.target.closest('[data-launch-app]');
    if (launchEl) {
      const appId = launchEl.dataset.launchApp;
      if (appId) recordUsage(appId);
    }
  });

  document.getElementById('card-mode-toggle')?.addEventListener('click', () => {
    state.personal.cardClickMode = state.personal.cardClickMode === 'detail' ? 'new-tab' : 'detail';
    savePersonalState(state.personal);
    updateDynamicCounters();
    renderAll();
    showToast(
      state.personal.cardClickMode === 'detail'
        ? '點擊卡片主體將前往詳情頁'
        : '點擊卡片主體將直接於新分頁開啟工具',
      'info',
      2200
    );
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (previewBackdrop && !previewBackdrop.hidden) {
        closePreviewModal();
      } else if (document.body.classList.contains('nav-open')) {
        closeMobileNav();
      }
    }
  });

  function renderAll() {
    renderSidebar();
    renderHome();
    renderCatalog();
    renderDetail();
    omnibox.refresh();
  }

  renderAll();
}

if (typeof document !== 'undefined') {
  bootstrap().catch((err) => {
    console.error('[Personal Web App Atlas]', err);
    const main = document.getElementById('main');
    if (main) {
      main.innerHTML = `
        <div class="empty-state">
          <h1>資料載入失敗</h1>
          <p>${escape(err?.message || '請確認是否透過 HTTP 靜態伺服器開啟網站（例如 python3 -m http.server 8080）。')}</p>
        </div>`;
    }
  });
}
