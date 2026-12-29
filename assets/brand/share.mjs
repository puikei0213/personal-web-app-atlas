/**
 * 美綜工具包 · 品牌層互動回饋與分享模組 (Brand Share & Toast)
 * 日後換皮時可獨立調整提示風格與分享文案格式。
 */

let toastStackEl = null;

function ensureToastStack() {
  if (toastStackEl && document.body.contains(toastStackEl)) {
    return toastStackEl;
  }
  toastStackEl = document.createElement('div');
  toastStackEl.className = 'brand-toast-stack';
  toastStackEl.setAttribute('aria-live', 'polite');
  toastStackEl.setAttribute('aria-atomic', 'false');
  document.body.appendChild(toastStackEl);
  return toastStackEl;
}

/**
 * 顯示品牌質感 Toast 訊息（使用 textContent 避免任何 XSS 風險）。
 * @param {string} message
 * @param {'info'|'success'|'warn'|'error'} [variant='info']
 * @param {number} [duration=3600]
 */
export function showToast(message, variant = 'info', duration = 3600) {
  if (!message || typeof document === 'undefined') return;
  const stack = ensureToastStack();

  const toast = document.createElement('div');
  toast.className = `brand-toast is-${variant}`;
  toast.setAttribute('role', variant === 'error' ? 'alert' : 'status');

  const dot = document.createElement('span');
  dot.className = 'brand-toast-dot';
  dot.setAttribute('aria-hidden', 'true');

  const text = document.createElement('span');
  text.className = 'brand-toast-text';
  text.textContent = String(message);

  toast.appendChild(dot);
  toast.appendChild(text);
  stack.appendChild(toast);

  requestAnimationFrame(() => {
    toast.classList.add('is-visible');
  });

  const remove = () => {
    toast.classList.remove('is-visible');
    window.setTimeout(() => toast.remove(), 260);
  };

  window.setTimeout(remove, Math.max(1500, duration));
}

/**
 * 安全複製文字至剪貼簿（含舊環境 fallback）。
 * @param {string} text
 * @param {string} [toastMessage='已複製到剪貼簿']
 * @returns {Promise<boolean>}
 */
export async function copyText(text, toastMessage = '已複製到剪貼簿') {
  const value = String(text ?? '');
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = value;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    }
    if (toastMessage) showToast(toastMessage, 'success', 2600);
    return true;
  } catch {
    showToast('無法自動複製，請手動複製網址。', 'warn', 3200);
    return false;
  }
}

/**
 * 組成適合貼至筆記或聊天室的工具分享摘要。
 */
export function formatShareSummary(app, categoryName = '', detailUrl = '') {
  const lines = [
    `【${app.code || ''} ${app.name || ''}】`.trim(),
    categoryName ? `分類：${categoryName}` : '',
    app.description ? `簡介：${app.description}` : '',
    app.url ? `直達：${app.url}` : '',
    detailUrl ? `圖鑑頁：${detailUrl}` : ''
  ].filter(Boolean);
  return lines.join('\n');
}

/**
 * 一鍵分享摘要：優先複製完整摘要，行動裝置支援時亦可直接呼叫系統分享。
 */
export async function shareAppSummary(app, categoryName = '', detailUrl = '') {
  const summary = formatShareSummary(app, categoryName, detailUrl);
  await copyText(summary, `已複製「${app.name}」的分享摘要`);
  return summary;
}
