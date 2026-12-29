/**
 * 美綜工具包 · 核心搜尋引擎 (Pure Functional Search & Filter Engine)
 * 支援大小寫 / 全半形正規化、多詞 AND 比對、別名/標籤/技術棧/網域權重評分與多維度排序。
 */

/**
 * 將全形英數與符號轉半形、轉小寫並收斂空白。
 * @param {unknown} input
 * @returns {string}
 */
export function normalizeText(input) {
  if (input == null) return '';
  return String(input)
    .replace(/\u3000/g, ' ')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 從 URL 擷取乾淨網域名稱（移除 www. 前綴）。
 * @param {string} url
 * @returns {string}
 */
export function extractDomain(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./i, '');
  } catch {
    return String(url)
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .split('/')[0] || '';
  }
}

/**
 * 對單一 App 計算關鍵字匹配分數（0 代表不匹配）。
 * 支援多關鍵字空格切分的 AND 邏輯，覆蓋編號、名稱、別名、標籤、技術棧、分類、網域、說明與筆記。
 * @param {object} app
 * @param {string} rawQuery
 * @param {string} [categoryName='']
 * @returns {number}
 */
export function scoreAppMatch(app, rawQuery, categoryName = '') {
  const q = normalizeText(rawQuery);
  if (!q) return 1;

  const tokens = q.split(' ').filter(Boolean);
  if (!tokens.length) return 1;

  const fields = {
    code: normalizeText(app.code),
    codePlain: normalizeText(String(app.code || '').replace(/^#/, '')),
    name: normalizeText(app.name),
    aliases: (app.aliases || []).map(normalizeText),
    tags: (app.tags || []).map(normalizeText),
    stack: (app.stack || []).map(normalizeText),
    category: normalizeText(app.category),
    categoryName: normalizeText(categoryName),
    domain: normalizeText(extractDomain(app.url)),
    desc: normalizeText(app.description),
    notes: normalizeText(app.notes)
  };

  let totalScore = 0;

  for (const token of tokens) {
    let tokenScore = 0;

    if (fields.code === token || fields.codePlain === token) {
      tokenScore += 140;
    } else if (fields.code.includes(token)) {
      tokenScore += 90;
    }

    if (fields.name === token) {
      tokenScore += 130;
    } else if (fields.name.startsWith(token)) {
      tokenScore += 95;
    } else if (fields.name.includes(token)) {
      tokenScore += 70;
    }

    for (const alias of fields.aliases) {
      if (alias === token) {
        tokenScore = Math.max(tokenScore, 100);
      } else if (alias.includes(token)) {
        tokenScore = Math.max(tokenScore, 62);
      }
    }

    for (const tag of fields.tags) {
      if (tag === token) {
        tokenScore = Math.max(tokenScore, 80);
      } else if (tag.includes(token)) {
        tokenScore = Math.max(tokenScore, 50);
      }
    }

    for (const tech of fields.stack) {
      if (tech === token) {
        tokenScore = Math.max(tokenScore, 75);
      } else if (tech.includes(token)) {
        tokenScore = Math.max(tokenScore, 45);
      }
    }

    if (fields.domain.includes(token)) {
      tokenScore = Math.max(tokenScore, 55);
    }

    if (fields.category === token || fields.categoryName.includes(token)) {
      tokenScore = Math.max(tokenScore, 48);
    }

    if (fields.desc.includes(token)) {
      tokenScore = Math.max(tokenScore, 28);
    }

    if (fields.notes.includes(token)) {
      tokenScore = Math.max(tokenScore, 18);
    }

    if (tokenScore === 0) {
      return 0;
    }
    totalScore += tokenScore;
  }

  if (fields.name.includes(q)) {
    totalScore += 30;
  }

  return totalScore;
}

/**
 * 依多維度條件篩選與排序 App 清單。
 * @param {Array<object>} apps
 * @param {object} criteria
 * @param {object} [helpers]
 * @returns {Array<object>}
 */
export function filterAndSortApps(apps, criteria = {}, helpers = {}) {
  const {
    q = '',
    category = '',
    tag = '',
    stack = '',
    collection = '',
    status = '',
    favOnly = false,
    sort = 'recommended'
  } = criteria;

  const {
    categoryNameById = () => '',
    favoriteSet = new Set(),
    usageMap = {},
    collectionAppIds = null
  } = helpers;

  const normTag = normalizeText(tag);
  const normStack = normalizeText(stack);
  const normCategory = normalizeText(category);
  const normStatus = normalizeText(status);

  const scored = [];

  for (const app of apps) {
    if (normCategory && normalizeText(app.category) !== normCategory) continue;
    if (normStatus && normalizeText(app.status || 'checking') !== normStatus) continue;
    if (favOnly && !favoriteSet.has(app.id)) continue;

    if (collection && collectionAppIds && !collectionAppIds.has(app.id)) continue;

    if (normTag) {
      const hasTag = (app.tags || []).some((t) => normalizeText(t) === normTag);
      if (!hasTag) continue;
    }

    if (normStack) {
      const hasStack = (app.stack || []).some((s) => normalizeText(s) === normStack);
      if (!hasStack) continue;
    }

    const matchScore = scoreAppMatch(app, q, categoryNameById(app.category));
    if (matchScore === 0) continue;

    const usage = usageMap[app.id] || { count: 0, lastUsedAt: '' };
    scored.push({
      app,
      matchScore,
      isFav: favoriteSet.has(app.id),
      useCount: Number(usage.count) || 0,
      lastUsedTs: usage.lastUsedAt ? Date.parse(usage.lastUsedAt) || 0 : 0,
      createdTs: app.createdAt ? Date.parse(app.createdAt) || 0 : 0
    });
  }

  const hasQuery = normalizeText(q).length > 0;

  scored.sort((a, b) => {
    if (sort === 'frequent') {
      return b.useCount - a.useCount || b.lastUsedTs - a.lastUsedTs || a.app.name.localeCompare(b.app.name, 'zh-Hant');
    }
    if (sort === 'recent-used') {
      return b.lastUsedTs - a.lastUsedTs || b.useCount - a.useCount || a.app.name.localeCompare(b.app.name, 'zh-Hant');
    }
    if (sort === 'newest') {
      return b.createdTs - a.createdTs || String(b.app.code || '').localeCompare(String(a.app.code || ''));
    }
    if (sort === 'name') {
      return String(a.app.name || '').localeCompare(String(b.app.name || ''), 'zh-Hant');
    }
    // recommended: 若有搜尋詞優先按關聯分數，其次收藏、點擊次數與預設順序
    if (hasQuery && b.matchScore !== a.matchScore) {
      return b.matchScore - a.matchScore;
    }
    if (b.isFav !== a.isFav) return b.isFav ? 1 : -1;
    if (b.useCount !== a.useCount) return b.useCount - a.useCount;
    return String(a.app.code || a.app.id).localeCompare(String(b.app.code || b.app.id));
  });

  return scored.map((entry) => entry.app);
}
