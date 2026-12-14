// 分享管理頁（/shares）的複製按鈕。頁面其餘部分由伺服器產生，不需要腳本
// 語言跟頁面（伺服器依 Accept-Language 產生頁面、寫在 <html lang>，src/i18n.ts）
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-copy]');
  if (!btn) return;
  const text = btn.dataset.copy;
  try { await navigator.clipboard.writeText(text); }
  catch { const i = btn.parentElement.querySelector('input'); i.select(); document.execCommand('copy'); }
  const old = btn.textContent; btn.textContent = /^en\b/i.test(document.documentElement.lang) ? 'Copied' : '已複製'; setTimeout(() => { btn.textContent = old; }, 1200);
});
