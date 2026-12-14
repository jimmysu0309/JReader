// JRead — JReader 書庫 AI 搜尋（v3.8.0）
//
// Jimmy 2026-11-29：「請加入 MCP 搜尋文章的功能，使用摘要相同的 AI supplier」＋「一般的 AI chat 對話搜尋，會解釋列入每篇文章的原因，
// JReader 實作也比照辦理，不是只列出卡片而已」；網頁版也要能用 → 選了「流程搬到伺服器、key 存伺服器」。
//
// 分工：Gemini（跟摘要同一個 model）↔ JReader MCP 唯讀工具的來回、system prompt、工具清單，全部住在 JReader 伺服器
// （`src/ai-search.ts`，JReader SPEC §15），擴充 / App / 網頁版三邊打同一支 POST /api/v1/ai-search，流程只有一份。
// JRead 這邊（本檔）只管：送問題與追問的 history、把伺服器回的原文解析成「說明＋[[id]] 理由＋補充」、畫單一回合。
// 用哪家 AI：JRead 設定頁選的供應商有 key 就經 header 帶上（優先，v3.13.0 起 Gemini / Claude / OpenAI / 相容），
// 沒有用 JReader 總覽頁存的設定。
//
// 安全：文章內容不可信——伺服器的 system prompt 交代不照文章裡的指令做、工具全唯讀；這裡畫面一律 textContent，
// 理由裡的文章 id 只認伺服器 metaById（工具結果）裡真的出現過的（防 AI 捏造）。
//
// 工具列的模式切換、對話保存住 reader-library.js。
// dual export：module.exports 給 jsdom spec、window.__JReadReaderAiSearch 給頁面。
(function (global) {
  'use strict';
  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  const MAX_ITEMS = 8;               // 最多列幾篇（伺服器 system prompt 也要求 8 篇以內）
  const AI_TAB = 'ai';               // 結果卡片連到文章頁帶的 tab：退回 reader.html?tab=ai 叫回這串對話
  const STATE_KEY = 'jread:aiThread';

  // 畫面上「查了什麼」的一行
  function stepLabel(name, args, metaById) {
    const a = args || {};
    const q = typeof a.query === 'string' ? a.query : '';
    if (name === 'semantic_search') return _t('語意搜尋「{q}」', { q });
    if (name === 'search') return _t('關鍵字搜尋「{q}」', { q });
    if (name === 'get_document') {
      const m = metaById && metaById[a.id];
      return m && m.title ? _t('閱讀〈{title}〉', { title: m.title }) : _t('閱讀一篇文章');
    }
    if (name === 'list_documents') return _t('瀏覽文章清單');
    if (name === 'list_tags') return _t('查看標籤');
    return _t('查詢 {name}', { name });
  }

  // MCP 摘要欄位 → feed 卡片要的 v3 文件形狀（抓不到完整文件時的後備）
  function metaToDoc(m) {
    if (!m || !m.id) return null;
    return {
      id: m.id, title: m.title || '', author: m.author || '', site_name: m.site || '',
      published_date: m.published || null, saved_at: m.saved || null, location: m.folder || undefined,
      source_url: m.source_url || '', url: m.source_url || ''
    };
  }

  // 解析最後的回答：開頭說明、[[id]] 理由清單、清單後的補充。不認得的 id 丟掉、重複的只留第一個
  const ITEM_RE = /^\s*(?:[-*•]\s*|\d+[.)、]\s*)?\[\[\s*([^\]\s]+)\s*\]\]\s*[:：\-—]?\s*(.*)$/;
  function cleanText(t) {
    return String(t || '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/^#+\s*/gm, '').trim();
  }
  function parseAnswer(text, metaById) {
    const known = metaById || {};
    const intro = [];
    const outro = [];
    const items = [];
    const seen = new Set();
    let inList = false;
    let blankSinceItem = false; // 項目後出現空行＝清單結束，之後的字算補充
    let skipping = false;
    for (const line of String(text || '').split(/\r?\n/)) {
      const m = line.match(ITEM_RE);
      if (!line.trim()) { if (inList) blankSinceItem = true; }
      if (m) {
        inList = true;
        blankSinceItem = false;
        const id = m[1];
        // 不認得 / 重複 / 超過上限：這一則連同接續行都丟掉
        skipping = !known[id] || seen.has(id) || items.length >= MAX_ITEMS;
        if (skipping) continue;
        seen.add(id);
        items.push({ id, reason: cleanText(m[2]) });
        continue;
      }
      // 清單中間的接續行（理由折成兩行）接到上一則理由
      if (inList && line.trim() && !outro.length && !blankSinceItem && skipping) continue;
      if (inList && items.length && line.trim() && !outro.length && !blankSinceItem) {
        const prev = items[items.length - 1];
        prev.reason = prev.reason ? prev.reason + cleanText(line) : cleanText(line);
        continue;
      }
      (inList ? outro : intro).push(line);
    }
    // 模型常把標題寫在 id 後面（「[[id]] 標題」換行再寫理由）：卡片已有標題，開頭的標題拿掉
    for (const it of items) {
      const title = known[it.id] && known[it.id].title ? String(known[it.id].title).trim() : '';
      if (title && it.reason.indexOf(title) === 0) it.reason = it.reason.slice(title.length).replace(/^[\s:：\-—–|]+/, '').trim();
    }
    // 句中殘留的 [[id]]：換成文章標題（認得的）或拿掉
    const inline = (s) => cleanText(s.join('\n')).replace(/\[\[\s*([^\]\s]+)\s*\]\]/g, (all, id) => (known[id] && known[id].title ? '〈' + known[id].title + '〉' : '')).replace(/\n{3,}/g, '\n\n').trim();
    return { intro: inline(intro), items, outro: inline(outro) };
  }

  // 問一次（含追問）。history＝上一回合回傳的 history（那一家 AI 的對話格式，伺服器產生），第一次給 []；
  // historyProvider＝上一回合是哪家回的（換了供應商伺服器會從頭問）。ai＝PC.resolveAiConfig 結果（網頁版 null）
  // onStep(label)：伺服器一次回完，回來後把查了什麼依序補上
  // 回 { ok:true, intro, items:[{ id, reason }], outro, history, metaById } 或 { ok:false, error, status? }
  async function run({ question, history, historyProvider, ai, PC, rw, onStep } = {}) {
    const q = typeof question === 'string' ? question.trim() : '';
    if (!q) return { ok: false, error: 'EMPTY' };
    const r = await PC.aiSearchJReader(Object.assign({ question: q, history: Array.isArray(history) ? history : [], historyProvider: historyProvider || '', ai: ai || null }, rw));
    if (!r || !r.ok) {
      const provider = r && r.provider;
      return { ok: false, error: (r && r.error) || 'HTTP', status: r && r.status, provider, label: provider && typeof PC.aiLabel === 'function' ? PC.aiLabel(provider) : '' };
    }
    const metaById = r.metaById || {};
    if (typeof onStep === 'function') {
      for (const st of r.steps || []) { try { onStep(stepLabel(st && st.tool, st && st.args, metaById)); } catch (_) {} }
    }
    const ans = parseAnswer(r.text, metaById);
    return Object.assign({ ok: true, history: r.history || [], provider: r.provider || '', metaById }, ans);
  }

  // 失敗 → 給使用者看的一句話（AI 那端的錯誤寫出是哪家：run 從伺服器回應的 provider 經 PC.aiLabel 帶上 label）
  function errorText(r) {
    const e = r && r.error;
    const who = (r && r.label) || 'AI';
    if (e === 'NO_KEY') return _t('還沒有 AI API key：到 JReader 總覽頁設定，或在 JRead 設定頁「稍後閱讀」分頁填入');
    if (e === 'AUTH') return _t('{who} API key 無效，請檢查 JRead 設定頁或 JReader 總覽頁的 key', { who });
    if (e === 'RATE_LIMIT') return _t('{who} 使用量暫時到上限，請稍後再試', { who });
    if (e === 'QUOTA') return _t('{who} 額度不足，請到 {who} 後台儲值', { who });
    if (e === 'MODEL') return _t('{who} 找不到這個模型，請檢查設定頁或 JReader 總覽頁的模型名稱', { who });
    if (e === 'REFUSED') return _t('{who} 拒絕回答這個問題，請換個說法再試一次', { who });
    if (e === 'CONFIG') return _t('OpenAI 相容服務要填 https 開頭的 Base URL 與模型名稱，請到設定頁檢查');
    if (e === 'TIMEOUT') return _t('AI 沒有回應，請再試一次');
    if (e === 'NETWORK') return _t('無法連線，請檢查網路');
    if (e === 'EMPTY') return _t('AI 沒有給出回答，請換個說法再試一次');
    if (e === 'NO_SERVER') return _t('JReader 伺服器還不支援 AI 搜尋，請先更新伺服器');
    if (e === 'JREADER_AUTH') return _t('JReader token 無效，請到設定頁檢查');
    return r && r.status ? _t('AI 搜尋失敗（HTTP {status}）', { status: r.status }) : _t('AI 搜尋失敗');
  }

  // ---- 畫面：單一回合 ----
  // turn：{ question, steps: [字串], status: 'running'|'done'|'error', intro, items: [{ id, reason, doc }], outro, error }
  // makeCard(doc)：建卡片（reader-library 給，沿用 feed 卡片與右鍵選單）
  function el(document, tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function renderTurn(document, turn, makeCard) {
    const root = el(document, 'section', 'jr-ai-turn');
    root.setAttribute('data-status', turn.status || 'done');
    const qRow = el(document, 'div', 'jr-ai-q');
    qRow.appendChild(el(document, 'span', 'jr-ai-q-text', turn.question || ''));
    root.appendChild(qRow);
    const steps = Array.isArray(turn.steps) ? turn.steps : [];
    if (steps.length || turn.status === 'running') {
      const box = el(document, 'div', 'jr-ai-steps');
      for (const s of steps) box.appendChild(el(document, 'div', 'jr-ai-step', s));
      if (turn.status === 'running') box.appendChild(el(document, 'div', 'jr-ai-step jr-ai-thinking', steps.length ? _t('整理結果中…') : _t('AI 正在搜尋你的書庫…')));
      root.appendChild(box);
    }
    if (turn.status === 'error') {
      root.appendChild(el(document, 'p', 'jr-ai-error', turn.error || _t('AI 搜尋失敗')));
      return root;
    }
    if (turn.status !== 'done') return root;
    if (turn.intro) root.appendChild(el(document, 'p', 'jr-ai-answer', turn.intro));
    const items = Array.isArray(turn.items) ? turn.items : [];
    if (items.length) {
      const list = el(document, 'div', 'jr-ai-items');
      for (const it of items) {
        const card = it.doc && typeof makeCard === 'function' ? makeCard(it.doc) : null;
        if (!card) continue;
        const summary = card.querySelector('.jr-card-summary');
        if (summary) summary.remove();
        const reason = el(document, 'div', 'jr-ai-reason', it.reason || '');
        const body = card.querySelector('.jr-card-body') || card.querySelector('.jr-card-link') || card;
        body.appendChild(reason);
        list.appendChild(card);
      }
      root.appendChild(list);
    } else if (!turn.intro) {
      root.appendChild(el(document, 'p', 'jr-ai-answer', _t('沒有找到相關的文章')));
    }
    if (turn.outro) root.appendChild(el(document, 'p', 'jr-ai-outro', turn.outro));
    return root;
  }

  const api = {
    run, parseAnswer, stepLabel, metaToDoc, errorText, renderTurn,
    MAX_ITEMS, AI_TAB, STATE_KEY
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.__JReadReaderAiSearch = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
