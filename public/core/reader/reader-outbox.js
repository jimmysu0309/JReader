// JRead — JReader 離線佇列（v3.27.0，Jimmy 2026-12-22「畫重點、封存、設為已讀這些功能在離線時無效」
//「打標籤無法離線作業」）
//
// 離線（或連不上伺服器）時做的動作先記在這台裝置（storage.local `readerOutbox`），連線後自動補送。
// 清單頁與文章頁解出帳號後各呼叫一次 start()：把 popup-core（PC）上的寫入函式包一層，畫面端照常呼叫同一支，
// 差別只在離線時回 { ok: true, queued: true }。公開分享頁不啟動；Instapaper 不支援（start 回 null）。
//
// 收哪些動作：搬資料夾（封存 / 稍後讀 / 移回 Inbox）、閱讀進度（含設為已讀 / 未讀）、標籤、新增重點、刪除重點、
// 多選的搬資料夾與加標籤。刪除文章、筆記、分享、編輯文章不收，離線時照舊顯示錯誤。
//
// 幾條規則：
//   - 有連線就直接送（行為與之前相同），送不到（NETWORK / TIMEOUT）才進佇列；伺服器明確拒絕（AUTH、HTTP…）照舊回錯誤
//   - 同一篇的搬資料夾、進度只留最後一次；標籤存「加了哪些、拿掉哪些」，補送時跟伺服器現值合併（不蓋掉別台改的）
//   - 離線畫的重點先用 local- 開頭的暫時 id，補送成功換成真的（ids 對照表留著，別的分頁 / 之後的刪除查得到）
//   - 補送失敗：連不上、逾時、限流、憑證失效、5xx → 留著下次再送；404 / 400 這類（文章已刪、原文對不上）→ 丟掉並提示
//   - 本機的清單快取與文章快取由這裡跟著改，離線切分頁、重開文章看到的就是改過的樣子
//   - 補送完之前從伺服器拿到的清單 / 文章還是舊值 → 疊上還沒送的動作再交給畫面
//   - 每筆記帳號 key（RC.accountKey），不存憑證；換帳號後別的帳號的動作留著不送
//
// dual export：module.exports 給 jsdom spec、window.__JReadReaderOutbox 給頁面。
(function (global) {
  'use strict';
  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  const KEY = 'readerOutbox'; // = reader-cache OUTBOX_KEY（spec 校對）
  const VERSION = 1;
  const LOCAL_PREFIX = 'local-';
  const LOCK_NAME = 'jread-outbox';
  const IDS_MAX = 100;
  const READ_WAIT_MS = 4000;                          // 讀清單 / 文章前最多等補送多久
  const RETRY_MS = [5000, 15000, 30000, 60000];       // 連續失敗的重試間隔（最後一個一直用）
  // 補送順序：進度最先（要拿伺服器的進度判斷別台有沒有讀過，其他動作會動到 updated_at），刪重點最後
  const ORDER = ['progress', 'move', 'tags', 'hladd', 'hldel'];
  const PROGRESS_EPS = 0.001;

  // ---- 純函式 ----------------------------------------------------------------
  const lower = (s) => String(s).toLowerCase();
  function tagDiff(prev, next) {
    const a = new Set((prev || []).map(lower));
    const b = new Set((next || []).map(lower));
    return { add: (next || []).filter((t) => !a.has(lower(t))), remove: (prev || []).filter((t) => !b.has(lower(t))) };
  }
  function applyTagDiff(tags, diff) {
    const gone = new Set(((diff && diff.remove) || []).map(lower));
    const out = (tags || []).filter((t) => !gone.has(lower(t)));
    const have = new Set(out.map(lower));
    for (const t of (diff && diff.add) || []) if (!have.has(lower(t))) { have.add(lower(t)); out.push(t); }
    return out;
  }
  function mergeTagDiff(a, b) {
    const without = (list, drop) => { const d = new Set(drop.map(lower)); return list.filter((t) => !d.has(lower(t))); };
    return {
      add: applyTagDiff(without(a.add || [], b.remove || []), { add: b.add || [] }),
      remove: applyTagDiff(without(a.remove || [], b.add || []), { add: b.remove || [] })
    };
  }
  // 同一個 key 的舊動作 + 新動作 → 留下的那筆
  function mergeOp(old, op) {
    if (!old) return op;
    if (op.kind === 'tags') return Object.assign({}, op, mergeTagDiff(old, op), { t: old.t });
    if (op.kind === 'progress') {
      // known＝開始離線時伺服器的進度（判斷別台有沒有讀過用），留最早那次的
      return Object.assign({}, op, { auto: !!(op.auto && old.auto), known: old.known !== undefined ? old.known : op.known });
    }
    return op;
  }
  // 還沒送出的動作疊到一篇文件上（不改原物件）
  function overlayDoc(doc, ops, RC) {
    if (!doc || doc.id == null) return doc;
    const patch = {};
    for (const op of ops) {
      if (String(op.doc) !== String(doc.id)) continue;
      if (op.kind === 'move') patch.location = op.location;
      else if (op.kind === 'progress') patch.reading_progress = op.value;
      else if (op.kind === 'tags') patch.tags = applyTagDiff(patch.tags || RC.tagNames(doc.tags), op);
    }
    return Object.keys(patch).length ? Object.assign({}, doc, patch) : doc;
  }
  function overlayList(docs, ops, query, RC) {
    const loc = query && query.location;
    return (docs || []).map((d) => overlayDoc(d, ops, RC)).filter((d) => {
      if (!d || !loc || loc === 'trash') return true;
      return !ops.some((op) => op.kind === 'move' && String(op.doc) === String(d.id) && op.location !== loc);
    });
  }
  // 重點清單（[{ id, content, highlight_offset }]）＋還沒送的新增 / 刪除
  function overlayHighlights(list, ops, docId) {
    const mine = ops.filter((op) => String(op.doc) === String(docId));
    const dead = new Set(mine.filter((op) => op.kind === 'hldel').map((op) => op.hl));
    const out = (list || []).filter((h) => !dead.has(h.id));
    for (const op of mine) if (op.kind === 'hladd' && !op.cancel) out.push({ id: op.local, content: op.content, highlight_offset: null });
    return out;
  }
  // 重點快取（reader-highlights 的形狀）＋還沒送的 → 文章重點頁用。不改原物件
  function overlayHighlightCache(cache, ops) {
    const mine = ops.filter((op) => op.kind === 'hladd' || op.kind === 'hldel');
    if (!mine.length) return cache;
    const c = cache || {};
    const docs = Object.assign({}, c.docs);
    const meta = Object.assign({}, c.meta);
    for (const op of mine) {
      const list = (docs[op.doc] || []).filter((e) => op.kind !== 'hldel' || e[0] !== op.hl);
      if (op.kind === 'hladd' && !op.cancel) {
        list.push([op.local, op.content, null, new Date(op.t).toISOString()]);
        if (!meta[op.doc] && op.meta) meta[op.doc] = op.meta;
      }
      if (list.length) docs[op.doc] = list; else delete docs[op.doc];
    }
    return Object.assign({}, c, { docs, meta });
  }
  // 補送結果：'ok' / 'stop'（連不上之類，這輪先停）/ 'skip'（伺服器這筆有問題，先送別的）/ 'drop'（送不成了）
  function verdict(r) {
    if (r && r.ok) return 'ok';
    const e = r && r.error;
    if (!r || e === 'NETWORK' || e === 'TIMEOUT' || e === 'RATE_LIMIT' || e === 'AUTH' || e === 'NO_TOKEN' || e === 'NO_FETCH') return 'stop';
    if (e === 'NOT_FOUND') return 'drop';
    const s = Number(r.status) || 0;
    if (s === 408) return 'stop';
    // v3.28.3（review 2026-12-26 R8-03）：沒有 HTTP 狀態、又不是上面那幾種連線類錯誤＝請求根本沒送出去
    // （popup-core 的參數檢查擋下，NO_ID / NO_PROGRESS / EMPTY…），重送幾次結果都一樣 → 丟棄。原本歸成
    // 「稍後重試」，那一筆永遠留在佇列
    if (!s) return 'drop';
    return s >= 400 && s < 500 ? 'drop' : 'skip';
  }
  // 伺服器一直回 5xx 的那一筆最多留多久（從第一次被拒絕起算）。超過就丟棄並走「有 N 項無法同步」提示
  const REFUSED_MAX_MS = 3 * 24 * 60 * 60 * 1000;
  // 使用者主動做的動作排進佇列時的提示：在原本的完成文字後面說明還沒同步
  function queuedText(done) { return _t('{done}（連線後自動同步）', { done }); }
  const isLocalId = (id) => String(id == null ? '' : id).startsWith(LOCAL_PREFIX);

  let current = null; // 這一頁啟動的那份（reader-highlights / reader-hl-page 查它）

  // ctx：{ service, creds, storage, PC, RC, HL?, toast?, win?, now?, storeOpts?, nav? }
  function start(ctx) {
    const { service, creds, storage, PC, RC } = ctx || {};
    if (!PC || !RC || !creds || !creds.token || !storage || typeof storage.get !== 'function' || typeof storage.set !== 'function') return null;
    if (typeof PC.supportsHighlights !== 'function' || !PC.supportsHighlights(service)) return null; // readwise / jreader
    if (current) current.stop();
    const win = ctx.win || global;
    const nav = ctx.nav || win.navigator;
    const now = ctx.now || (() => Date.now());
    const HLM = () => ctx.HL || global.__JReadReaderHighlights;
    const account = RC.accountKey(service, creds);
    const rw = { token: creds.token, base: creds.base };
    const me = Math.random().toString(36).slice(2);
    const toast = typeof ctx.toast === 'function' ? ctx.toast : () => {};

    let ops = [];
    let ids = {};          // 暫時 id → { id, doc, content, position, t }
    let rev = 0;           // 本機每改一次 +1（判斷「讀 storage 的期間有沒有又改過」「送出途中同一筆又改過」）
    let loaded = false;
    let stopped = false;
    const held = new Map(); // 正在直接送的 key → 幾筆（補送先不碰，免得舊值蓋掉新值）
    // v3.28.3（review 2026-12-26 R8-01）：這一頁排進來、還沒確定寫進 storage 的動作。別頁的整包資料進來時
    // 這幾筆要留著（見 adopt），不然剛排的動作會被別頁稍早那次寫入換掉
    const unlanded = new Set();
    const replaced = new Map(); // 合併後的動作 → 被它取代的舊動作（存不進本機時放回去，R8-05）
    const handlers = new Set();
    const undo = [];

    // v3.28.0 除錯記錄：排入 / 送出 / 連不上 / 被拒絕 / 丟棄。只記動作種類與 id，不記標籤名稱與重點文字
    const dlog = (msg, op, extra, level) => {
      const L = global.__JReadLogger;
      if (!L || typeof L.log !== 'function') return;
      const d = op ? { kind: op.kind, id: op.doc } : {};
      if (op && op.kind === 'move') d.location = op.location;
      if (op && op.kind === 'progress') { d.progress = op.value; if (op.auto) d.auto = true; }
      if (op && op.kind === 'tags') { d.add = (op.add || []).length; d.remove = (op.remove || []).length; }
      if (op && op.local) d.local = op.local;
      if (op && op.hl) d.hl = op.hl;
      try { L.log(level || 'info', 'system', '離線佇列：' + msg, Object.assign(d, extra, { left: mineOps().length })); } catch (_) { /* 記錄不可影響主流程 */ }
    };
    const why = (r) => ({ error: (r && r.error) || 'NETWORK', status: r && r.status });
    const offline = () => !!(typeof PC.isDeviceOffline === 'function' && PC.isDeviceOffline());
    const unreachable = (r) => !r || r.error === 'NETWORK' || (typeof PC.isTimeoutResult === 'function' && PC.isTimeoutResult(r));
    const mineOps = () => ops.filter((op) => op.account === account);
    const isMine = (a) => {
      const c = (a && a.creds) || a || {};
      return (!a.service || a.service === service) && c.token === creds.token && String(c.base || '') === String(creds.base || '');
    };

    // ---- 存取 ----
    function adopt(v) {
      const okShape = v && v.v === VERSION && Array.isArray(v.ops);
      const before = ids;
      ops = okShape ? v.ops : [];
      ids = (okShape && v.ids) || {};
      // 這一頁還沒落地的動作併回去（同 key 照 mergeOp，不同 key 聯集），並再寫一次讓 storage 兩邊的都有
      let kept = 0;
      for (const u of Array.from(unlanded)) {
        if (ops.some((x) => x.rev === u.rev)) continue;
        const other = ops.find((x) => x.key === u.key && x.account === u.account);
        const merged = Object.assign(mergeOp(other, u), { rev: u.rev });
        unlanded.delete(u);
        unlanded.add(merged);
        ops = ops.filter((x) => x !== other).concat(merged);
        kept++;
      }
      if (kept) save();
      return Object.keys(ids).filter((k) => !before[k]);
    }
    function save() {
      rev++;
      const riding = Array.from(unlanded);
      const landed = (ok) => { if (ok) for (const u of riding) { unlanded.delete(u); replaced.delete(u); } return ok; };
      try {
        return Promise.resolve(storage.set({ [KEY]: { v: VERSION, by: me, ops, ids } })).then(() => landed(true), () => false);
      } catch (_) { return Promise.resolve(false); }
    }
    // force＝不管讀的期間本機有沒有改過都採用（還沒落地的動作由 adopt 併回去）。頁面回到前景、從 bfcache
    // 還原時用：被凍結的頁面收不到 storage 的變更通知，手上那份可能是離開前的舊資料
    async function reload(force) {
      let v = null;
      for (let i = 0; ; i++) {
        const at = rev;
        try { const got = await storage.get(KEY); v = got && got[KEY]; } catch (_) { return; }
        if (rev === at) break;
        // 讀的期間本機又改過：讀到的可能是那次寫入之前的樣子，採用會把剛落地的動作從手上換掉。force 時重讀
        if (!force || i >= 2) return;
      }
      if (v && v.by === me) return; // 就是自己寫的那份
      tellRenames(adopt(v));
    }
    function tellRenames(locals) {
      for (const l of locals) emit({ type: 'hl-added', local: l, doc: ids[l].doc, id: ids[l].id, content: ids[l].content, position: ids[l].position });
    }
    function emit(ev) {
      let handled = false;
      for (const fn of Array.from(handlers)) { try { if (fn(ev) === true) handled = true; } catch (_) { /* 一個訂閱者壞掉不影響補送 */ } }
      return handled;
    }
    const ready = Promise.resolve(storage.get(KEY)).then((v) => v && v[KEY], () => null).then((v) => {
      // 讀到之前就有動作排進來（罕見）：接在存著的後面
      const early = ops;
      adopt(v);
      loaded = true;
      if (early.length) { for (const op of early) put(op); save(); }
    });

    function put(op) {
      const old = ops.find((x) => x.key === op.key && x.account === op.account);
      const merged = Object.assign(mergeOp(old, op), { rev: me + ':' + (++rev) });
      ops = ops.filter((x) => x !== old).concat(merged);
      if (old) { unlanded.delete(old); replaced.set(merged, old); replaced.delete(old); }
      unlanded.add(merged);
      return merged;
    }
    const removeOp = (op) => {
      ops = ops.filter((x) => !(x.key === op.key && x.account === op.account && x.rev === op.rev));
      for (const u of Array.from(unlanded)) if (u.rev === op.rev) { unlanded.delete(u); replaced.delete(u); }
    };
    // 存不進本機時的回滾：拿掉這次排的，被它取代的那筆（更早排好、已經在 storage 裡的）放回去（R8-05）
    const rollback = (op) => {
      const old = replaced.get(op);
      removeOp(op);
      if (old && !ops.some((x) => x.key === old.key && x.account === old.account)) ops = ops.concat(old);
    };

    // ---- 排進佇列 ----
    // storage.set 在這個函式被呼叫的同一拍就送出去（閱讀進度多半在頁面收掉的當下寫，等不到 await 之後）
    function enqueue(list, quiet) {
      const added = list.map((op) => put(Object.assign({ account, t: now() }, op)));
      const saved = loaded ? save() : ready.then(() => true);
      return saved.then(async (ok) => {
        if (!ok) {
          for (const op of added) { rollback(op); dlog('排入失敗（存不進本機）', op, null, 'error'); }
          return { ok: false, error: 'STORAGE' };
        }
        if (!quiet) for (const op of added) dlog('排入', op, { offline: offline() });
        for (const op of list) await patchCaches(op);
        scheduleRetry();
        return { ok: true, queued: true };
      });
    }
    async function patchCaches(op) {
      try {
        if (op.kind === 'move') await RC.moveInFeed(storage, account, op.doc, op.location, service);
        else if (op.kind === 'progress') await RC.patchCachedDoc(storage, account, op.doc, { reading_progress: op.value }, ctx.storeOpts);
        else if (op.kind === 'tags') await patchTags(op.doc, op);
      } catch (_) { /* 快取改不到只影響離線時的畫面 */ }
    }
    async function patchTags(id, diff) {
      let cur = null;
      const fd = await RC.findFeedDoc(storage, account, id);
      if (fd && fd.tags) cur = fd.tags;
      if (!cur) {
        const store = await RC.openArticleStore(ctx.storeOpts);
        if (store) { try { const e = await store.get(account, id); if (e && e.doc && e.doc.tags) cur = e.doc.tags; } finally { store.close(); } }
      }
      await RC.patchCachedDoc(storage, account, id, { tags: applyTagDiff(RC.tagNames(cur), diff) }, ctx.storeOpts);
    }

    // 「後者蓋前者」的動作（搬資料夾、進度、刪重點）：能送就直接送，送不到才排
    function coalesced(op, direct) {
      if (offline()) return enqueue([op]);
      if (op.kind === 'progress' && op.auto) return queuedFirst(op, direct);
      const at = ops.filter((x) => x.key === op.key && x.account === account).map((x) => x.rev);
      held.set(op.key, (held.get(op.key) || 0) + 1);
      let p;
      try { p = Promise.resolve(direct()); } catch (_) { p = Promise.resolve(null); }
      return p.catch(() => null).then((r) => {
        const n = held.get(op.key) - 1;
        if (n > 0) held.set(op.key, n); else held.delete(op.key);
        if (r && r.ok) {
          // 之前排著的同一件事已經被這次蓋過
          if (at.length) { ops = ops.filter((x) => !(x.key === op.key && x.account === account && at.includes(x.rev))); save(); }
          return r;
        }
        return unreachable(r) ? enqueue([op]) : r;
      });
    }

    // v3.28.3（review 2026-12-26 R8-04）：自動寫回的閱讀進度先排進佇列（同一拍落 storage）再直接送，送到了
    // 才拿掉。這種寫入多半發生在頁面收掉的當下：裝置有網路但伺服器連不上時，直接送的請求在頁面消失後才
    // 失敗、失敗後「改排佇列」那一步不會再執行，這次進度就兩邊都沒有
    function queuedFirst(op, direct) {
      const q = enqueue([op], true);
      const mine = ops.find((x) => x.key === op.key && x.account === account);
      const at = mine && mine.rev;
      held.set(op.key, (held.get(op.key) || 0) + 1);
      let p;
      try { p = Promise.resolve(direct()); } catch (_) { p = Promise.resolve(null); }
      return p.catch(() => null).then((r) => {
        const n = held.get(op.key) - 1;
        if (n > 0) held.set(op.key, n); else held.delete(op.key);
        if (unreachable(r)) { dlog('排入', op, { offline: false }); return q; }
        // 送到了，或伺服器明確拒絕：那一筆不用留（期間又改過的 rev 不同，留著）
        return q.then(() => {
          const before = ops.length;
          ops = ops.filter((x) => !(x.key === op.key && x.account === account && x.rev === at));
          if (ops.length !== before) save();
          return r;
        });
      });
    }

    // ---- 包 PC 的函式 ----
    function wrap(name, make) {
      const orig = PC[name];
      if (typeof orig !== 'function') return;
      const w = make(orig);
      const f = function (args) { return !stopped && args && isMine(args) ? w(args) : orig.apply(PC, arguments); };
      PC[name] = f;
      undo.push(() => { if (PC[name] === f) PC[name] = orig; });
    }
    const raw = {};
    for (const n of ['moveReaderDocument', 'updateReaderProgress', 'setJReaderTags', 'createReaderHighlight', 'deleteReaderDocument', 'listReaderDocuments', 'exportReaderHighlights']) raw[n] = PC[n];

    const moveOp = (id, location) => ({ kind: 'move', key: 'move:' + id, doc: String(id), location });
    wrap('moveReaderDocument', (orig) => (a) => coalesced(moveOp(a.id, a.location), () => orig(a)));
    wrap('archiveDocument', (orig) => (a) => coalesced(moveOp(a.id, 'archive'), () => orig(a)));
    wrap('laterDocument', (orig) => (a) => coalesced(moveOp(a.id, 'later'), () => orig(a)));
    wrap('inboxDocument', (orig) => (a) => coalesced(moveOp(a.id, 'new'), () => orig(a)));
    // a.auto＝閱讀位置自動寫回（不是使用者按的）、a.known＝上次知道的伺服器進度
    wrap('updateReadingProgress', (orig) => (a) => {
      const op = { kind: 'progress', key: 'progress:' + a.id, doc: String(a.id), value: Number(a.progress), auto: !!a.auto };
      if (Number.isFinite(a.known)) op.known = a.known;
      return coalesced(op, () => orig(a));
    });
    // a.prev＝改之前的標籤（算差異用）；沒給就不進佇列
    const tagsOp = (id, diff) => Object.assign({ kind: 'tags', key: 'tags:' + id, doc: String(id) }, diff);
    wrap('setJReaderTags', (orig) => async (a) => {
      const diff = Array.isArray(a.prev) ? tagDiff(a.prev, a.tags) : null;
      const canQueue = !!diff && (diff.add.length > 0 || diff.remove.length > 0);
      const queue = () => enqueue([tagsOp(a.id, diff)]).then((q) => (q.ok ? Object.assign(q, { tags: a.tags }) : q));
      if (canQueue && offline()) return queue();
      await ready;
      const key = 'tags:' + a.id;
      if (canQueue && mineOps().some((op) => op.key === key)) {
        // 前一次還沒送：併進去一起送（直接送整組會把還沒同步的差異攪在一起）
        const q = await queue();
        if (!q.ok) return q;
        await flush();
        return mineOps().some((op) => op.key === key) ? q : { ok: true, tags: a.tags };
      }
      let r;
      try { r = await orig(a); } catch (_) { r = null; }
      if (r && r.ok) {
        await RC.patchCachedDoc(storage, account, a.id, { tags: (r.tags || a.tags).map(String) }, ctx.storeOpts);
        return r;
      }
      return canQueue && unreachable(r) ? queue() : r;
    });
    wrap('batchJReaderDocuments', (orig) => async (a) => {
      const list = (a.ids || []).map(String);
      const make = a.action === 'move' ? (id) => moveOp(id, a.location) : a.action === 'tag' ? (id) => tagsOp(id, { add: [a.tag], remove: [] }) : null;
      if (!make) return orig(a);
      const queue = () => enqueue(list.map(make)).then((q) => (q.ok ? Object.assign(q, { data: { action: a.action, updated: list.length } }) : q));
      if (offline()) return queue();
      const keys = new Set(a.action === 'move' ? list.map((id) => 'move:' + id) : []);
      const at = ops.filter((x) => keys.has(x.key) && x.account === account).map((x) => x.rev);
      let r;
      try { r = await orig(a); } catch (_) { r = null; }
      if (r && r.ok) {
        if (at.length) { ops = ops.filter((x) => !at.includes(x.rev)); save(); }
        if (a.action === 'tag') for (const id of list) { try { await patchTags(id, { add: [a.tag], remove: [] }); } catch (_) { /* 同 patchCaches */ } }
        return r;
      }
      return unreachable(r) ? queue() : r;
    });

    // a.meta＝文章資訊（文章重點頁離線時列得出標題）；maybe＝伺服器可能已經收到，補送前先查（Readwise 不去重）
    wrap('createReaderHighlight', (orig) => async (a) => {
      const queue = (maybe) => {
        const local = LOCAL_PREFIX + now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
        const op = { kind: 'hladd', key: 'hladd:' + local, doc: String(a.parentId), local, content: a.content, maybe };
        if (a.occurrence != null) { op.occurrence = a.occurrence; op.occurrenceTotal = a.occurrenceTotal; }
        if (a.meta) op.meta = a.meta;
        return enqueue([op]).then((q) => (q.ok ? Object.assign(q, { id: local }) : q));
      };
      if (offline()) return queue(false);
      let r;
      try { r = await orig(a); } catch (_) { r = null; }
      return unreachable(r) ? queue(true) : r;
    });
    wrap('deleteReaderDocument', (orig) => async (a) => {
      await ready;
      let id = String(a.id);
      if (isLocalId(id)) {
        const op = mineOps().find((x) => x.kind === 'hladd' && x.local === id);
        if (op) {
          // 還沒送出去的：整筆取消。正在送的先做記號，送完補一筆刪除
          if (op.sending) op.cancel = true; else removeOp(op);
          dlog('取消還沒送的重點', op);
          await save();
          return { ok: true, local: true };
        }
        if (!ids[id]) return { ok: true, gone: true };
        id = ids[id].id;
      }
      return coalesced({ kind: 'hldel', key: 'hldel:' + id, doc: String(a.docId || ''), hl: id }, () => orig(Object.assign({}, a, { id })));
    });

    // 讀：先補送（最多等 READ_WAIT_MS），剩下沒送出去的疊到結果上。抓之前就排著的也算——回應可能是補送前的樣子
    async function reading(orig, a, finish) {
      await ready;
      if (!mineOps().length) return orig(a);
      // v3.28.8（review 2026-12-26 R8-06）：上一輪補送剛連不上（fails > 0，重試計時器已經排著）就不等。
      // 原本伺服器連不上的期間，清單每次載入、離線預載逐篇、貼網址的輪詢都先多等最多 READ_WAIT_MS
      if (!offline() && !fails) await Promise.race([flush(), new Promise((res) => setTimeout(res, READ_WAIT_MS))]);
      const before = mineOps();
      const r = await orig(a);
      if (!r || !r.ok) return r;
      const pend = before.concat(mineOps().filter((op) => !before.some((b) => b.rev === op.rev)));
      return pend.length ? finish(r, pend) : r;
    }
    wrap('listDocuments', (orig) => (a) => reading(orig, a, (r, p) => Object.assign({}, r, { results: overlayList(r.results, p, a.query, RC) })));
    const one = (r, p) => Object.assign({}, r, { doc: overlayDoc(r.doc, p, RC) });
    wrap('getArticle', (orig) => (a) => reading(orig, a, one));
    wrap('getJReaderDocument', (orig) => (a) => reading(orig, a, one));
    // 標籤總表：抓到就存一份；抓不到用存的那份，加上離線時新取的名字
    wrap('listJReaderTags', (orig) => async (a) => {
      let r;
      try { r = await orig(a); } catch (_) { r = null; }
      if (r && r.ok) {
        try { await storage.set({ [RC.TAGS_KEY]: { account, tags: r.tags || [] } }); } catch (_) { /* 存不了下次離線沒有候選 */ }
        return r;
      }
      if (!unreachable(r)) return r;
      let kept = null;
      try { const got = await storage.get(RC.TAGS_KEY); kept = got && got[RC.TAGS_KEY]; } catch (_) { kept = null; }
      if (!kept || kept.account !== account || !Array.isArray(kept.tags)) return r;
      const names = new Set(kept.tags.map((t) => lower((t && t.name) || t)));
      const extra = [];
      for (const op of mineOps()) if (op.kind === 'tags') for (const n of op.add || []) if (!names.has(lower(n))) { names.add(lower(n)); extra.push({ name: n, count: 1 }); }
      return { ok: true, cached: true, tags: extra.concat(kept.tags) };
    });

    // ---- 補送 ----
    async function fetchDoc(id) {
      const r = await raw.listReaderDocuments(Object.assign({ id }, rw));
      if (!r || !r.ok) return r || { ok: false, error: 'NETWORK' };
      const doc = (r.results || [])[0];
      return doc ? { ok: true, doc } : { ok: false, error: 'NOT_FOUND' };
    }
    const SEND = {
      async progress(op) {
        const g = await fetchDoc(op.doc);
        if (!g.ok) return g;
        const server = Number(g.doc.reading_progress) || 0;
        // 自動寫回的進度：別台在這之後讀過（進度變了、更新時間也比較晚）就不蓋；使用者自己按的照送
        const moved = op.known === undefined || Math.abs(server - op.known) > PROGRESS_EPS;
        if (op.auto && moved && Date.parse(g.doc.updated_at || '') > op.t) return { ok: true, skipped: true };
        const r = await raw.updateReaderProgress(Object.assign({ id: op.doc, progress: op.value }, rw));
        if (r && r.ok) await noteOwnWrite(op.doc, g.doc);
        return r;
      },
      move: (op) => raw.moveReaderDocument(Object.assign({ id: op.doc, location: op.location }, rw)),
      async tags(op) {
        const g = await fetchDoc(op.doc);
        if (!g.ok) return g;
        const cur = RC.tagNames(g.doc.tags);
        const next = applyTagDiff(cur, op);
        const d = tagDiff(cur, next);
        if (!d.add.length && !d.remove.length) return { ok: true };
        const r = await raw.setJReaderTags(Object.assign({ id: op.doc, tags: next }, rw));
        if (r && r.ok) await RC.patchCachedDoc(storage, account, op.doc, { tags: (r.tags || next).map(String) }, ctx.storeOpts);
        return r;
      },
      async hladd(op, live) {
        // JReader 同一處同一段字會回既有那筆，重送無害；Readwise 會再建一筆，可能送過的先查
        if (op.maybe && !creds.base) {
          const ex = await raw.exportReaderHighlights({ token: creds.token, updatedAfter: new Date(op.t - 600000).toISOString() });
          if (!ex || !ex.ok) return ex;
          const squash = (s) => String(s || '').replace(/\s+/g, '');
          const hit = ((ex.docs || {})[op.doc] || []).find((h) => !h.deleted && squash(h.content) === squash(op.content));
          if (hit) return { ok: true, id: hit.id };
        }
        // 送出後頁面被關掉就不知道成功沒有：先記成「可能送過」
        if (!live.maybe) { live.maybe = true; if (!(await save())) return { ok: false, error: 'NETWORK' }; }
        return raw.createReaderHighlight(Object.assign({ parentId: op.doc, content: op.content }, rw,
          op.occurrence != null ? { occurrence: op.occurrence, occurrenceTotal: op.occurrenceTotal } : {}));
      },
      hldel: (op) => raw.deleteReaderDocument(Object.assign({ id: op.hl }, rw))
    };
    // 補送進度會讓 updated_at 前進：記成自己寫的，文章快取才不會白白過期（RC.isStale）。
    // 伺服器那篇在離線期間被別處改過（比清單快取新）就不記——記了會把真的更新蓋掉、一直讀舊內容
    async function noteOwnWrite(id, server) {
      try {
        const fd = await RC.findFeedDoc(storage, account, id);
        if (!fd || !fd.updated_at) return;
        const own = await RC.readOwnWrites(storage);
        if (RC.isStale({ updated_at: fd.updated_at }, server, own[id])) return;
        await storage.set({ [RC.OWN_WRITE_KEY]: RC.planOwnWrite(own, id, now()) });
      } catch (_) { /* 最多多抓一次 */ }
    }
    // 重點補送完要寫進重點快取。文章開著時由文章頁自己改（它手上有同一份快取），沒開才在這裡改
    async function hlCache(change) {
      const HL = HLM();
      if (!HL || typeof HL.readStoredCache !== 'function') return;
      try {
        const c = await HL.readStoredCache(storage, creds.token, creds.base);
        if (c) await storage.set({ [HL.CACHE_KEY]: change(HL, c) });
      } catch (_) { /* 下次同步會補回來 */ }
    }
    async function settled(op, live, r) {
      if (op.kind === 'hladd') {
        const t = now();
        const position = typeof r.position === 'number' ? r.position : null;
        ids[op.local] = { id: r.id, doc: op.doc, content: op.content, position, t };
        const keys = Object.keys(ids).sort((a, b) => ids[a].t - ids[b].t);
        for (const k of keys.slice(0, Math.max(0, keys.length - IDS_MAX))) delete ids[k];
        if (live.cancel) { put({ account, t, kind: 'hldel', key: 'hldel:' + r.id, doc: op.doc, hl: r.id }); return; }
        const handled = emit({ type: 'hl-added', local: op.local, doc: op.doc, id: r.id, content: op.content, position });
        if (!handled) await hlCache((HL, c) => HL.cacheAdd(c, op.doc, { id: r.id, content: op.content, offset: position }, t));
      } else if (op.kind === 'hldel') {
        const handled = emit({ type: 'hl-deleted', doc: op.doc, id: op.hl });
        if (!handled) await hlCache((HL, c) => HL.cacheRemove(c, op.doc, op.hl, now()));
      }
    }

    let running = null;
    let fails = 0;
    let retryTimer = null;
    function scheduleRetry() {
      if (retryTimer || stopped || !mineOps().length) return;
      retryTimer = setTimeout(() => { retryTimer = null; flush(); }, RETRY_MS[Math.min(fails, RETRY_MS.length - 1)]);
      if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref();
    }
    // 回 { sent, dropped, left }。同一時間只有一輪；多個分頁用 navigator.locks 排隊（沒有就各送各的，動作都能重送）
    function flush() {
      if (running) return running;
      const locks = nav && nav.locks;
      const go = locks && typeof locks.request === 'function' ? () => locks.request(LOCK_NAME, round) : round;
      running = ready.then(() => (mineOps().length && !offline() && !stopped ? go() : null)).catch(() => null).then((r) => {
        running = null;
        const left = mineOps().length;
        scheduleRetry();
        return Object.assign({ sent: 0, dropped: 0 }, r, { left });
      });
      return running;
    }
    async function round() {
      await reload(); // 等鎖的期間別的分頁可能已經送完
      let sent = 0;
      let dropped = 0;
      let refused = 0;
      const tried = new Set();
      for (;;) {
        const live = mineOps().filter((op) => !tried.has(op.rev) && !held.has(op.key))
          .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.t - b.t)[0];
        if (!live || stopped) break;
        tried.add(live.rev);
        const op = Object.assign({}, live);
        live.sending = true;
        let r;
        try { r = await SEND[op.kind](op, live); } catch (_) { r = { ok: false, error: 'NETWORK' }; }
        delete live.sending;
        const v = verdict(r);
        // 連續失敗只記第一次（重試最久每分鐘一次，全記會把別的記錄擠掉）
        if (v === 'stop') { if (!fails) dlog('補送中斷，稍後重試', op, why(r), 'warn'); fails++; refused = 0; break; }
        let gaveUp = false;
        if (v === 'skip') {
          // R8-03：同一筆被伺服器拒絕超過 REFUSED_MAX_MS 就不再留（不然永遠每分鐘重送一次、使用者也不知道）
          if (Number.isFinite(live.refusedAt) && now() - live.refusedAt > REFUSED_MAX_MS) gaveUp = true;
          else {
            refused++;
            if (!fails) dlog('伺服器暫時拒絕，稍後重試', op, why(r), 'warn');
            if (live.cancel) { removeOp(live); await save(); }
            else if (!Number.isFinite(live.refusedAt)) { live.refusedAt = now(); await save(); }
            continue;
          }
        }
        fails = 0;
        removeOp(op); // 送出途中又改過（rev 不同）的留著，下一圈再送
        if (v === 'ok' && !gaveUp) { sent++; dlog(r.skipped ? '不送（別台之後讀過）' : '已送出', op, { waited: now() - op.t }); await settled(op, live, r); }
        else { dropped++; dlog('送不成，丟棄', op, why(r), 'error'); if (op.kind === 'hladd') emit({ type: 'hl-rejected', local: op.local, doc: op.doc }); }
        await save();
      }
      // v3.28.0：整輪只剩伺服器出錯（5xx）的也要拉長重試間隔，原本一直停在 5 秒一次
      if (refused && !sent && !dropped) fails++;
      if (dropped) toast(_t('有 {n} 項離線時的修改無法同步，文章可能已經刪除或改過', { n: dropped }), 'error');
      return { sent, dropped };
    }

    // ---- 觸發時機 ----
    // R8-01：先重讀 storage 再補送——flush 只在「自己手上有動作、而且有網路」時才會重讀，手上那份過期
    // （bfcache 還原、背景分頁漏接變更通知）時下一次排入會把別頁排的動作整包蓋掉
    const kick = () => {
      fails = 0;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      const hidden = !!(win.document && win.document.hidden);
      ready.then(() => reload(true)).then(() => { if (!hidden && !stopped) flush(); }, () => {});
    };
    const listen = (target, type) => {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, kick);
      undo.push(() => target.removeEventListener(type, kick));
    };
    listen(win, 'online');
    listen(win, 'focus');
    listen(win, 'pageshow');
    listen(win.document, 'visibilitychange');
    const ev = global.browser && global.browser.storage && global.browser.storage.onChanged;
    if (ev && typeof ev.addListener === 'function') {
      const onChanged = (changes, area) => {
        const c = changes && changes[KEY];
        if (!c || (area && area !== 'local') || (c.newValue && c.newValue.by === me) || !loaded) return;
        tellRenames(adopt(c.newValue));
      };
      ev.addListener(onChanged);
      undo.push(() => { try { ev.removeListener(onChanged); } catch (_) { /* */ } });
    }
    flush();

    current = {
      ready, flush, account,
      pending: () => mineOps().slice(),
      realId: (id) => (ids[id] ? ids[id].id : id),
      overlayHighlights: (list, docId) => overlayHighlights(list, mineOps(), docId),
      overlayHighlightCache: (cache) => overlayHighlightCache(cache, mineOps()),
      subscribe: (fn) => { handlers.add(fn); return () => handlers.delete(fn); },
      stop() {
        stopped = true;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        while (undo.length) undo.pop()();
        if (api.current() === this) current = null;
      }
    };
    return current;
  }

  const api = {
    KEY, LOCAL_PREFIX, start, current: () => current, queuedText, isLocalId,
    tagDiff, applyTagDiff, mergeTagDiff, mergeOp, overlayDoc, overlayList, overlayHighlights, overlayHighlightCache, verdict
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.__JReadReaderOutbox = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
