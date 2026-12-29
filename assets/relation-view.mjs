/**
 * 美綜工具包 · O(1) 雙向反向索引與關聯視圖模組 (Relation View)
 * 在瀏覽器端將精簡的 atlas.json 即時編譯為 Map 雙向索引：
 * 分類 ⇄ App、技術棧 ⇄ App、標籤 ⇄ App、同系列合集 ⇄ App、對稱 relatedIds 圖。
 */

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pushMapList(map, key, value) {
  if (!key) return;
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

function addGraphEdge(map, fromId, toId) {
  if (!fromId || !toId || fromId === toId) return;
  let set = map.get(fromId);
  if (!set) {
    set = new Set();
    map.set(fromId, set);
  }
  set.add(toId);
}

/**
 * 建立 O(1) 雙向反向索引。
 * @param {object} atlas
 */
export function buildAtlasIndex(atlas) {
  const categories = Array.isArray(atlas?.categories) ? atlas.categories : [];
  const collections = Array.isArray(atlas?.collections) ? atlas.collections : [];
  const apps = Array.isArray(atlas?.apps) ? atlas.apps : [];

  const appById = new Map();
  const categoryById = new Map();
  const collectionById = new Map();
  const appsByCategory = new Map();
  const appsByStack = new Map();
  const appsByTag = new Map();
  const appsByCollection = new Map();
  const collectionsByApp = new Map();
  const relatedGraph = new Map();

  for (const cat of categories) {
    categoryById.set(cat.id, cat);
    appsByCategory.set(cat.id, []);
  }

  for (const app of apps) {
    appById.set(app.id, app);
    pushMapList(appsByCategory, app.category, app);

    for (const tech of app.stack || []) {
      const clean = String(tech || '').trim();
      if (clean) pushMapList(appsByStack, clean, app);
    }

    for (const tag of app.tags || []) {
      const clean = String(tag || '').trim();
      if (clean) pushMapList(appsByTag, clean, app);
    }
  }

  for (const col of collections) {
    collectionById.set(col.id, col);
    const members = [];
    const seen = new Set();
    for (const appId of col.appIds || []) {
      const member = appById.get(appId);
      if (member && !seen.has(appId)) {
        seen.add(appId);
        members.push(member);
        pushMapList(collectionsByApp, appId, col);
      }
    }
    appsByCollection.set(col.id, members);
  }

  // 對稱雙向關聯：只要 A 指定 B，系統自動同時建立 B -> A
  for (const app of apps) {
    for (const targetId of app.relatedIds || []) {
      if (appById.has(targetId)) {
        addGraphEdge(relatedGraph, app.id, targetId);
        addGraphEdge(relatedGraph, targetId, app.id);
      }
    }
  }

  // 技術棧與標籤按筆數降序排列，方便側邊欄與篩選器使用
  const stackEntries = Array.from(appsByStack.entries())
    .map(([name, list]) => ({ name, count: list.length }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hant'));

  const tagEntries = Array.from(appsByTag.entries())
    .map(([name, list]) => ({ name, count: list.length }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hant'));

  return {
    appById,
    categoryById,
    collectionById,
    appsByCategory,
    appsByStack,
    appsByTag,
    appsByCollection,
    collectionsByApp,
    relatedGraph,
    stackEntries,
    tagEntries
  };
}

/**
 * 透過 O(1) 反向索引計算指定 App 的相關推薦，附帶關聯原因，確保詳情頁零孤島。
 * @param {string} appId
 * @param {ReturnType<typeof buildAtlasIndex>} index
 * @param {number} [limit=6]
 * @returns {Array<{ app: object, score: number, reasons: string[] }>}
 */
export function getRelatedApps(appId, index, limit = 6) {
  const source = index.appById.get(appId);
  if (!source) return [];

  const candidateMap = new Map();

  function addScore(otherId, score, reason) {
    if (!otherId || otherId === appId) return;
    const target = index.appById.get(otherId);
    if (!target) return;
    let entry = candidateMap.get(otherId);
    if (!entry) {
      entry = { app: target, score: 0, reasons: [] };
      candidateMap.set(otherId, entry);
    }
    entry.score += score;
    if (reason && !entry.reasons.includes(reason)) {
      entry.reasons.push(reason);
    }
  }

  // 1. 顯式雙向關聯（含反向推導）
  const explicit = index.relatedGraph.get(appId);
  if (explicit) {
    for (const targetId of explicit) {
      addScore(targetId, 100, '雙向關聯');
    }
  }

  // 2. 同工具組合
  const cols = index.collectionsByApp.get(appId) || [];
  for (const col of cols) {
    const members = index.appsByCollection.get(col.id) || [];
    for (const member of members) {
      addScore(member.id, 65, `同組合：${col.name}`);
    }
  }

  // 3. 共用技術類型
  for (const tech of source.stack || []) {
    const peers = index.appsByStack.get(tech) || [];
    for (const peer of peers) {
      addScore(peer.id, 30, `相近類型：${tech}`);
    }
  }

  // 4. 同標籤
  for (const tag of source.tags || []) {
    const peers = index.appsByTag.get(tag) || [];
    for (const peer of peers) {
      addScore(peer.id, 24, `同標籤：${tag}`);
    }
  }

  // 5. 同分類保底，確保不孤單
  const catPeers = index.appsByCategory.get(source.category) || [];
  const catObj = index.categoryById.get(source.category);
  const catLabel = catObj ? catObj.name : source.category;
  for (const peer of catPeers) {
    addScore(peer.id, 18, `同分類：${catLabel}`);
  }

  const ranked = Array.from(candidateMap.values())
    .sort((a, b) => b.score - a.score || String(a.app.code || '').localeCompare(String(b.app.code || '')));

  // 若仍不足 3 筆，補入其他任意工具，避免完全空白
  if (ranked.length < Math.min(3, index.appById.size - 1)) {
    const used = new Set(ranked.map((r) => r.app.id));
    used.add(appId);
    for (const candidate of index.appById.values()) {
      if (!used.has(candidate.id)) {
        ranked.push({ app: candidate, score: 1, reasons: ['推薦參考'] });
        used.add(candidate.id);
      }
      if (ranked.length >= Math.min(limit, 3)) break;
    }
  }

  return ranked.slice(0, limit);
}

/**
 * 渲染詳情頁的相關工具區塊（所屬工具組合、可點擊主題標籤、相關工具卡片）。
 */
export function renderDetailRelations(container, app, index, renderCardFn, options = {}) {
  if (!container || !app) return;
  const rootPath = options.rootPath || '../';
  const esc = options.escape || escapeHtml;

  const collections = index.collectionsByApp.get(app.id) || [];
  const stacks = (app.stack || []).map((name) => ({
    name,
    count: (index.appsByStack.get(name) || []).length
  }));
  const tags = (app.tags || []).map((name) => ({
    name,
    count: (index.appsByTag.get(name) || []).length
  }));
  const related = getRelatedApps(app.id, index, 6);

  const stackChips = stacks
    .map(
      (s) =>
        `<a class="chip chip-stack" href="${esc(`${rootPath}catalog/?stack=${encodeURIComponent(s.name)}`)}"># ${esc(s.name)} <span aria-hidden="true">(${esc(s.count)})</span></a>`
    )
    .join('');

  const tagChips = tags
    .map(
      (t) =>
        `<a class="chip" href="${esc(`${rootPath}catalog/?tag=${encodeURIComponent(t.name)}`)}">${esc(t.name)} <span aria-hidden="true">(${esc(t.count)})</span></a>`
    )
    .join('');

  const collectionAccordions = collections.length
    ? `<div class="collections-grid">${collections
        .map((col) => {
          const members = index.appsByCollection.get(col.id) || [];
          const rows = members
            .map((member) => {
              const isCurrent = member.id === app.id;
              return `
                <div class="collection-app-row">
                  <div class="collection-app-info">
                    <span class="omnibox-code">${esc(member.code || '')}</span>
                    <a class="collection-app-name" href="${esc(`${rootPath}detail/?id=${encodeURIComponent(member.id)}`)}">
                      ${esc(member.name)}${isCurrent ? '（目前）' : ''}
                    </a>
                  </div>
                  <div class="collection-app-actions">
                    <a class="btn btn-secondary btn-sm" href="${esc(`${rootPath}detail/?id=${encodeURIComponent(member.id)}`)}">查看</a>
                  </div>
                </div>`;
            })
            .join('');

          return `
            <details class="collection-accordion" open>
              <summary>
                <div class="collection-title-wrap">
                  <div class="collection-title">${esc(col.name)}</div>
                  <p class="collection-desc">${esc(col.desc || '')}</p>
                </div>
                <span class="collection-chevron">${esc(members.length)} 件 <span class="collection-chevron-arrow" aria-hidden="true">▸</span></span>
              </summary>
              <div class="collection-body">${rows}</div>
            </details>`;
        })
        .join('')}</div>`
    : '';

  const relatedCards = related
    .map((entry) => renderCardFn(entry.app, { reason: entry.reasons[0] || '' }))
    .join('');

  container.innerHTML = `
    <div class="section-head">
      <div>
        <h2>探索相關分類與標籤</h2>
        <p class="section-sub">點選下方標籤或工具組合，快速發掘功能相近的實用小工具。</p>
      </div>
    </div>

    ${
      stackChips || tagChips
        ? `<div class="relation-panel">
            <h3>分類標籤與技術類型</h3>
            <div class="relation-chips">${stackChips}${tagChips}</div>
          </div>`
        : ''
    }

    ${
      collectionAccordions
        ? `<div class="section">
            <div class="section-head"><div><h2>所屬常用工具組合</h2></div></div>
            ${collectionAccordions}
          </div>`
        : ''
    }

    ${
      relatedCards
        ? `<div class="section">
            <div class="section-head">
              <div>
                <h2>相關與用途相近工具</h2>
                <p class="section-sub">自動整理同組合、同主題或用途相近的小工具。</p>
              </div>
              <a class="section-link" href="${esc(`${rootPath}catalog/?category=${encodeURIComponent(app.category)}`)}">瀏覽同分類 →</a>
            </div>
            <div class="cards-grid">${relatedCards}</div>
          </div>`
        : ''
    }
  `;
}
