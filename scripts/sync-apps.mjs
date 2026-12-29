#!/usr/bin/env node
/**
 * 美綜工具包 · 自動化截圖、Meta 擷取、健康檢查與快取雜湊更新腳本
 *
 * 使用方式：
 *   node scripts/sync-apps.mjs              # 僅更新缺少縮圖、異常或超過 7 天未檢查的工具
 *   node scripts/sync-apps.mjs --force      # 強制重新擷取所有工具
 *   node scripts/sync-apps.mjs --hash-only  # 僅重新計算 JSON/資產雜湊並更新各 HTML ?v= 參數
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const ATLAS_PATH = path.join(ROOT_DIR, 'assets', 'atlas.json');
const MESSAGES_PATH = path.join(ROOT_DIR, 'assets', 'messages.json');
const THUMBS_DIR = path.join(ROOT_DIR, 'assets', 'thumbs');
const HTML_FILES = [
  path.join(ROOT_DIR, 'index.html'),
  path.join(ROOT_DIR, 'catalog', 'index.html'),
  path.join(ROOT_DIR, 'detail', 'index.html')
];

const ARGS = new Set(process.argv.slice(2));
const FORCE = ARGS.has('--force');
const HASH_ONLY = ARGS.has('--hash-only');
const STALE_DAYS = 7;
const STALE_MS = STALE_DAYS * 24 * 60 * 60 * 1000;
const NAV_TIMEOUT_MS = 25000;

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function sha256Short(filePath) {
  const buf = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

async function combinedAssetHash(relPaths) {
  const hash = crypto.createHash('sha256');
  for (const rel of relPaths) {
    const abs = path.join(ROOT_DIR, rel);
    if (await fileExists(abs)) {
      hash.update(rel);
      hash.update(await fs.readFile(abs));
    }
  }
  return hash.digest('hex').slice(0, 8);
}

function isProvisionalName(app) {
  if (!app.name || !String(app.name).trim()) return true;
  try {
    const domain = new URL(app.url).hostname.replace(/^www\./i, '').toLowerCase();
    return String(app.name).trim().toLowerCase() === domain;
  } catch {
    return false;
  }
}

function sanitizeMetaText(text, maxLen = 140) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

async function updateHtmlCacheBusting() {
  const msgHash = await sha256Short(MESSAGES_PATH);
  const atlasHash = await sha256Short(ATLAS_PATH);
  const cssHash = await combinedAssetHash(['assets/style.css', 'assets/brand/home.css']);
  const jsHash = await combinedAssetHash([
    'assets/app.mjs',
    'assets/search.mjs',
    'assets/relation-view.mjs',
    'assets/global-search.mjs',
    'assets/manager.mjs',
    'assets/brand/share.mjs'
  ]);

  let updatedFiles = 0;

  for (const htmlPath of HTML_FILES) {
    if (!(await fileExists(htmlPath))) continue;
    const original = await fs.readFile(htmlPath, 'utf8');
    let next = original;

    next = next.replace(/data-msg-v="[^"]*"/g, `data-msg-v="${msgHash}"`);
    next = next.replace(/data-atlas-v="[^"]*"/g, `data-atlas-v="${atlasHash}"`);
    next = next.replace(/(assets\/(?:style|brand\/home)\.css)\?v=[^"']+/g, `$1?v=${cssHash}`);
    next = next.replace(/(assets\/app\.mjs)\?v=[^"']+/g, `$1?v=${jsHash}`);

    if (next !== original) {
      await fs.writeFile(htmlPath, next, 'utf8');
      updatedFiles += 1;
    }
  }

  console.log(
    `[hash] messages=${msgHash} atlas=${atlasHash} css=${cssHash} js=${jsHash}（更新 ${updatedFiles} 個 HTML 檔）`
  );
}

const COOKIE_HIDE_CSS = `
  [id*="cookie" i], [class*="cookie" i],
  [id*="consent" i], [class*="consent" i],
  [id*="gdpr" i], [class*="gdpr" i],
  #onetrust-consent-sdk, .cc-window, .qc-cmp2-container {
    display: none !important;
    visibility: hidden !important;
    opacity: 0 !important;
  }
`;

async function syncAppsWithPlaywright() {
  await fs.mkdir(THUMBS_DIR, { recursive: true });
  const rawAtlas = await fs.readFile(ATLAS_PATH, 'utf8');
  const atlas = JSON.parse(rawAtlas);
  const apps = Array.isArray(atlas.apps) ? atlas.apps : [];
  const nowMs = Date.now();

  const targets = [];
  for (const app of apps) {
    const thumbRel = app.thumb || `assets/thumbs/${app.id}.webp`;
    const thumbAbs = path.join(ROOT_DIR, thumbRel);
    const hasThumb = await fileExists(thumbAbs);
    const lastMs = app.lastChecked ? Date.parse(app.lastChecked) || 0 : 0;
    const isStale = !lastMs || nowMs - lastMs > STALE_MS;
    if (FORCE || !hasThumb || isStale || app.status !== 'online') {
      targets.push({ app, thumbRel, thumbAbs });
    }
  }

  if (!targets.length) {
    console.log('[sync] 所有工具皆為最新狀態且縮圖齊全，跳過截圖。');
    await updateHtmlCacheBusting();
    return;
  }

  const [{ chromium }, sharpModule] = await Promise.all([
    import('playwright'),
    import('sharp')
  ]);
  const sharp = sharpModule.default;

  console.log(`[sync] 準備檢查並截圖 ${targets.length} / ${apps.length} 件工具（force=${FORCE}）…`);

  const browser = await chromium.launch({ headless: true });
  let changed = false;

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1.5,
      locale: 'zh-TW',
      ignoreHTTPSErrors: false
    });

    for (const { app, thumbRel, thumbAbs } of targets) {
      const page = await context.newPage();
      console.log(`  → [${app.code || app.id}] ${app.url}`);
      try {
        const response = await page.goto(app.url, {
          waitUntil: 'domcontentloaded',
          timeout: NAV_TIMEOUT_MS
        });

        // 等待網路閒置（部分長連線網站逾時仍繼續截圖）
        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(1000);

        // 嘗試隱藏常見 Cookie / GDPR 彈窗
        await page.addStyleTag({ content: COOKIE_HIDE_CSS }).catch(() => {});

        const httpStatus = response ? response.status() : 0;
        const isOnline = httpStatus >= 200 && httpStatus < 400;
        app.status = isOnline ? 'online' : 'offline';
        app.lastChecked = new Date().toISOString();
        app.thumb = thumbRel;

        // 僅在原本空白或暫定名稱時自動補齊 Title 與 Description
        const meta = await page
          .evaluate(() => ({
            title: document.title || '',
            description:
              document.querySelector('meta[name="description"]')?.getAttribute('content') ||
              document.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
              ''
          }))
          .catch(() => ({ title: '', description: '' }));

        if (isProvisionalName(app) && meta.title) {
          app.name = sanitizeMetaText(meta.title, 48);
        }
        if ((!app.description || !String(app.description).trim()) && meta.description) {
          app.description = sanitizeMetaText(meta.description, 140);
        }

        const pngBuf = await page.screenshot({ type: 'png', fullPage: false });
        await sharp(pngBuf)
          .resize({ width: 960, withoutEnlargement: true })
          .webp({ quality: 80 })
          .toFile(thumbAbs);

        const stat = await fs.stat(thumbAbs);
        console.log(
          `    ✓ status=${httpStatus} (${app.status}) · saved ${thumbRel} (${Math.round(stat.size / 1024)} KB)`
        );
        changed = true;
      } catch (err) {
        app.status = 'offline';
        app.lastChecked = new Date().toISOString();
        console.warn(`    ✕ 失敗：${err.message}`);
        changed = true;
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }

  if (changed) {
    atlas.meta = atlas.meta || {};
    atlas.meta.updatedAt = new Date().toISOString();
    await fs.writeFile(ATLAS_PATH, JSON.stringify(atlas, null, 2) + '\n', 'utf8');
    console.log('[sync] 已更新 assets/atlas.json');
  }

  await updateHtmlCacheBusting();
}

async function main() {
  if (HASH_ONLY) {
    await updateHtmlCacheBusting();
    return;
  }
  await syncAppsWithPlaywright();
}

main().catch((err) => {
  console.error('[sync] 執行發生錯誤：', err);
  process.exitCode = 1;
});
