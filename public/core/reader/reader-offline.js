// JRead — App 離線閱讀預載（v3.4.5，Jimmy 2026-11-25「加入 inbox 和 later 抓取各前 20 篇離線內容」）
//
// 原本已有的離線基礎（v1.10.1 reader-cache.js）：開過的文章全文存 IndexedDB、清單存
// storage.local。缺的是「沒開過的文章」——這支在 App 的文章列表頁背景把 Inbox / Later
// 各前 OFFLINE_ITEMS 篇的全文先抓進同一個文章快取，文章頁的讀取流程（快取先、API 後）
// 不用改就能離線開。
//
// 範圍：
//   - 只在 iOS App（NS.isAppRuntime）：Jimmy 要的是 App 離線閱讀；Safari 擴充 / 網頁版不預載
//   - 只在 JReader 服務：Readwise 的取全文是 list API（限流 20 次／分鐘），一次預載 40 篇
//     會把正常使用的額度吃光；Instapaper 不在需求內
//   - v3.4.7 起連內文圖一起存（Jimmy 2026-11-25「離線閱讀可以一併抓圖嗎」，上限放寬到 300M）：
//     文章都到手後，逐篇解析 html_content 的 <img>（RC.pickImageUrl 選網址），沒存過的抓下來存進
//     文章快取的 images store；文章頁開啟時換成本機圖（reader-article applyCachedImages）。
//     App 的 fetch 走原生 URLSession，沒有跨來源限制。單張超過 MAX_IMAGE_BYTES、不是圖片的回應不存
//
// 節流：清單每次載入成功都會呼叫 schedule，實際執行間隔至少 MIN_INTERVAL_MS（記在
// storage.local，App 重開也算數），同一時間只跑一輪。
// v3.17.2 補抓（Jimmy 2026-12-03：開清單後斷網，點 Inbox 前幾篇新文章打不開——間隔內沒跑，新進的
// 文章沒存到）：間隔還沒到、但剛載入的 Inbox / Later 前 OFFLINE_ITEMS 篇裡有「完全沒存過」的文章
//（uncachedIds；有快取只是比清單舊的不算，離線時文章頁會拿舊快取頂上）就立刻跑一輪，不等間隔。
// 同一批沒存過的文章只立刻補一次（那批 id 記在 storage.local 的 CATCHUP_KEY，各分頁各記一把）：某篇伺服器一直抓不到時，
// 不會每開一次清單就重打一輪，留給下一次間隔再試。間隔 10 → 5 分鐘（同一天 Jimmy 要求）。
// 開始前等 START_DELAY_MS，讓清單頁先畫完（只對觸發的那一次載入有意義；之後的自動更新照樣會跟這一輪重疊，所以 readerFeedCache 的讀改寫
// 由 RC.updateFeedCache 排成一條，並行不會互蓋——review 2026-12-03 D-12）。
// 失敗（離線、伺服器錯誤）不重試、不跳任何提示，下一次排程再補。
//
// dual export：module.exports 給 jsdom spec、window.__JReadReaderOffline 給頁面。
(function (global) {
  'use strict';

  const OFFLINE_TABS = ['new', 'later'];
  const OFFLINE_ITEMS = 20;
  const MIN_INTERVAL_MS = 5 * 60 * 1000;   // v3.17.2：10 → 5 分鐘
  const START_DELAY_MS = 3000;
  const CONCURRENCY = 2;
  const MAX_FAILURES = 3;          // 連續失敗幾篇就收手（多半是斷線）
  const LAST_RUN_KEY = 'readerOfflinePrefetchAt';
  const CATCHUP_KEY = 'readerOfflineCatchUp';   // = reader-cache OFFLINE_CATCHUP_KEY
  const IMAGE_CONCURRENCY = 3;
  const MAX_IMAGES_PER_DOC = 60;
  const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

  // 純函式：html 字串 → 要存的圖片網址（去重、照出現順序、最多 MAX_IMAGES_PER_DOC 張）
  function imageUrlsOf(html, DOMParserCtor, RC) {
    if (!html || typeof DOMParserCtor !== 'function' || !RC || typeof RC.pickImageUrl !== 'function') return [];
    let d;
    try { d = new DOMParserCtor().parseFromString(String(html), 'text/html'); } catch (_) { return []; }
    const out = [];
    const seen = new Set();
    for (const img of Array.from(d.querySelectorAll('img'))) {
      const u = RC.pickImageUrl(img);
      if (!u || seen.has(u)) continue;
      seen.add(u);
      out.push(u);
      if (out.length >= MAX_IMAGES_PER_DOC) break;
    }
    return out;
  }

  // 回 { blob }（可存）、{ dead: true }（伺服器有回應但這張拿不到：404、403 防盜連、不是圖片、太大）、
  // { offline: true }（連不上：fetch reject 或沒有 HTTP 狀態）。
  // review 2026-12-03 D-14：只有 offline 算進「多半斷線了」的連續失敗數——原本三種都算，一篇圖床失效的
  // 文章（3 張壞圖）就讓整輪中止，排在後面的文章一張圖都不存
  async function fetchImageResult(fetchFn, url) {
    let r;
    try { r = await fetchFn(url); } catch (_) { return { offline: true }; }
    if (!r || !(Number(r.status) > 0)) return (r && r.ok) ? readImageBlob(r) : { offline: true };
    if (!r.ok) return { dead: true };
    return readImageBlob(r);
  }
  async function readImageBlob(r) {
    try {
      const blob = await r.blob();
      const type = String((blob && blob.type) || (r.headers && r.headers.get && r.headers.get('content-type')) || '');
      if (!blob || !blob.size || blob.size > MAX_IMAGE_BYTES) return { dead: true };
      if (type && !/^image\//i.test(type)) return { dead: true };
      return { blob };
    } catch (_) { return { dead: true }; }
  }

  // 圖片階段：每篇文章已在快取裡（剛抓的或之前就有的），補上還沒存的圖。回 { saved, failed }
  async function prefetchImages(ctx, store, docs) {
    const { RC, account } = ctx;
    const fetchFn = ctx.fetch || (typeof global.fetch === 'function' ? global.fetch.bind(global) : null);
    const DP = ctx.DOMParser || global.DOMParser;
    const out = { saved: 0, failed: 0 };
    if (!fetchFn || typeof store.getImages !== 'function' || typeof store.putImages !== 'function') return out;
    // 「多半斷線了」的判定（D-14）：連續 MAX_FAILURES 張連不上，而且跨兩個以上的主機、或裝置自己回報離線。
    // 只有一個主機連不上（圖床網域已關，DNS 失敗在 App 端一樣是 reject）不是斷線：那篇剩下的圖不抓，換下一篇
    let streak = 0;
    const streakHosts = new Set();
    const deviceOffline = () => !!(ctx.PC && typeof ctx.PC.isDeviceOffline === 'function' && ctx.PC.isDeviceOffline());
    const aborted = () => streak >= MAX_FAILURES && (streakHosts.size >= 2 || deviceOffline());
    const hostOf = (u) => { try { return new URL(u).host; } catch (_) { return ''; } };
    const seenDoc = new Set();
    for (const d of docs) {
      const id = String(d.id);
      if (seenDoc.has(id)) continue;
      seenDoc.add(id);
      if (aborted()) break;
      const entry = await store.get(account, id);
      if (!entry) continue; // 文章沒存成功就不存圖（putImages 也會擋）
      const html = entry.doc && entry.doc.html_content;
      const urls = imageUrlsOf(html, DP, RC);
      // v3.4.8：清單卡片縮圖（清單上的 image_url）也存，key 前綴 THUMB_PREFIX
      const thumb = d.image_url && /^https?:\/\//i.test(String(d.image_url)) ? RC.THUMB_PREFIX + String(d.image_url) : '';
      if (thumb) urls.push(thumb);
      if (!urls.length) continue;
      const have = await store.getImages(account, id);
      const missing = urls.filter((u) => !have.has(u));
      if (!missing.length) continue;
      const got = [];
      let docStreak = 0;
      await mapLimit(missing, IMAGE_CONCURRENCY, async (u) => {
        if (aborted() || docStreak >= MAX_FAILURES) return;
        const isThumb = u.indexOf(RC.THUMB_PREFIX) === 0;
        const real = isThumb ? u.slice(RC.THUMB_PREFIX.length) : u;
        const res = await fetchImageResult(fetchFn, real);
        if (!res.offline) { streak = 0; docStreak = 0; streakHosts.clear(); } // 伺服器有回應＝網路是通的
        if (res.blob) { got.push({ url: u, blob: res.blob }); return; }
        out.failed++;
        if (res.offline) { streak++; docStreak++; streakHosts.add(hostOf(real)); }
      });
      if (got.length) out.saved += await store.putImages(account, id, got);
    }
    return out;
  }

  // 純決策：這一輪要不要跑
  function shouldRun({ isApp, service, lastRunAt, now, force }) {
    if (!isApp || service !== 'jreader') return false;
    if (force) return true;
    const last = Number(lastRunAt) || 0;
    return !(now - last < MIN_INTERVAL_MS && now >= last);
  }

  // 純決策：清單裡哪些文章要抓（沒快取、或快取比清單舊）。cached：id → 快取 entry
  function pickMissing(docs, cached, RC, ownWrites) {
    const out = [];
    const seen = new Set();
    for (const d of docs || []) {
      if (!d || d.id == null) continue;
      const id = String(d.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const entry = cached[id];
      const ok = entry && entry.doc && entry.doc.html_content &&
        !(RC && RC.isStale(entry, d, ownWrites && ownWrites[id]));
      if (!ok) out.push(d);
    }
    return out;
  }

  // v3.17.2 純函式：清單前 OFFLINE_ITEMS 篇裡完全沒存過內文的文章 id（照清單順序、去重）。
  // cached：id → 快取 entry。比清單舊的快取不算（離線時文章頁拿它頂上，打得開）
  function uncachedIds(docs, cached) {
    const out = [];
    const seen = new Set();
    for (const d of (docs || []).slice(0, OFFLINE_ITEMS)) {
      if (!d || d.id == null) continue;
      const id = String(d.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const entry = cached[id];
      if (!(entry && entry.doc && entry.doc.html_content)) out.push(id);
    }
    return out;
  }

  // v3.17.2 純決策：要不要為這批沒存過的文章立刻補抓。回這批的簽章（要補）或 ''（不補）。
  // 同一批（簽章與上次補抓時相同）不再補，等間隔
  function catchUpSignature(ids, lastSig) {
    if (!ids || !ids.length) return '';
    const sig = ids.slice().sort().join(',');
    return sig === String(lastSig || '') ? '' : sig;
  }
  // review 2026-12-03 D-16：簽章各分頁各記一把（CATCHUP_KEY 存 { 分頁 id: 簽章 }）。原本只有一把，
  // Inbox 與 Later 各有一篇存不起來的文章時，簽章互相蓋掉，每切一次分頁就重跑整輪。舊格式（字串）當成沒記過
  function catchUpMap(stored) {
    return (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : {};
  }

  // 剛載入的分頁（listed：{ tabId, docs }）是 Inbox / Later 時，查它前 OFFLINE_ITEMS 篇有沒有沒存過的。
  // 回沒存過的 id 陣列；不是那兩個分頁、文章快取開不起來都回 []。永不 reject
  //
  // review 2026-12-03 D-15：這支在每次清單載入成功後都會跑（含每 60 秒的自動更新），每次開一次
  // IndexedDB、循序讀 20 筆完整文章（一筆 6K–1.9M）只為了知道「存在與否」。App 停在清單頁時是
  // 持續的無效讀取。記下「這個帳號這個分頁的這 20 篇上次查過、全部都存了」，下次同一批就不開庫。
  // 只記「全部都存了」的結果：有沒存的那批每次照查（補抓完結果會變）。快取之後被淘汰的話這裡
  // 會晚一步知道——每 OFFLINE_INTERVAL 的整輪照樣會補
  let allCachedMemo = '';
  function listedMemoKey(ctx, docs) {
    const ids = [];
    for (const d of docs.slice(0, OFFLINE_ITEMS)) if (d && d.id != null) ids.push(String(d.id));
    return String(ctx.account || '') + '\u0001' + String(ctx.listed.tabId) + '\u0001' + ids.join(',');
  }
  async function listedUncached(ctx) {
    const listed = ctx.listed;
    if (!listed || OFFLINE_TABS.indexOf(listed.tabId) < 0 || !Array.isArray(listed.docs) || !listed.docs.length) return [];
    const memoKey = listedMemoKey(ctx, listed.docs);
    if (memoKey === allCachedMemo) return [];
    let store = null;
    try {
      store = await ctx.RC.openArticleStore(ctx.storeOpts);
      if (!store) return [];
      const cached = {};
      for (const d of listed.docs.slice(0, OFFLINE_ITEMS)) {
        if (!d || d.id == null) continue;
        const id = String(d.id);
        if (!(id in cached)) cached[id] = await store.get(ctx.account, id);
      }
      const out = uncachedIds(listed.docs, cached);
      allCachedMemo = out.length ? '' : memoKey;
      return out;
    } catch (_) {
      return [];
    } finally {
      if (store && typeof store.close === 'function') store.close();
    }
  }

  async function mapLimit(items, limit, fn) {
    let i = 0;
    const workers = [];
    for (let w = 0; w < Math.min(limit, items.length); w++) {
      workers.push((async () => {
        while (i < items.length) {
          const item = items[i++];
          await fn(item);
        }
      })());
    }
    await Promise.all(workers);
  }

  // 跑一輪。回 { ran, fetched, skipped, failed }。永不 reject
  async function run(ctx) {
    const { PC, RC, service, creds, storage, account, tabs } = ctx;
    const log = typeof ctx.log === 'function' ? ctx.log : () => {};
    const result = { ran: true, fetched: 0, skipped: 0, failed: 0 };
    let store = null;
    try {
      store = await RC.openArticleStore(ctx.storeOpts);
      if (!store) { result.ran = false; return result; }
      // v3.27.0：標籤總表順便抓一份（reader-outbox 包過的 listJReaderTags 會存起來），離線加標籤時有候選
      if (typeof PC.listJReaderTags === 'function') { try { await PC.listJReaderTags({ token: creds && creds.token, base: creds && creds.base }); } catch (_) { /* 沒有候選，不影響預載 */ } }
      const ownWrites = typeof RC.readOwnWrites === 'function' ? await RC.readOwnWrites(storage) : {};
      const wanted = [];
      for (const tabId of OFFLINE_TABS) {
        const cfg = (tabs || []).find((t) => t && t.id === tabId);
        if (!cfg) continue;
        let r = null;
        try { r = await PC.listDocuments({ service, creds, query: cfg.query }); } catch (_) { r = null; }
        if (!r || !r.ok) { result.failed++; log('清單取得失敗', { tab: tabId }); return result; }
        const docs = (r.results || []).slice(0, OFFLINE_ITEMS);
        // 清單快取也更新成這 20 篇：沒網路時清單頁列得出來，文章頁的過期判斷也有依據
        if (typeof ctx.listKeyFor === 'function') await RC.writeFeed(storage, account, ctx.listKeyFor(cfg), docs, OFFLINE_ITEMS);
        for (const d of docs) wanted.push(d);
      }
      const cached = {};
      for (const d of wanted) {
        const id = String(d.id);
        if (!(id in cached)) cached[id] = await store.get(account, id);
      }
      const missing = pickMissing(wanted, cached, RC, ownWrites);
      result.skipped = wanted.length - missing.length;
      let streak = 0;
      await mapLimit(missing, CONCURRENCY, async (d) => {
        if (streak >= MAX_FAILURES) return;
        let r = null;
        try { r = await PC.getArticle({ service, creds, id: String(d.id) }); } catch (_) { r = null; }
        if (r && r.ok && r.doc) {
          streak = 0;
          if (await store.put(account, r.doc)) result.fetched++;
          else result.failed++;
        } else {
          streak++;
          result.failed++;
        }
      });
      if (streak < MAX_FAILURES && ctx.images !== false) {
        const im = await prefetchImages(ctx, store, wanted);
        result.images = im.saved;
        result.imageFailed = im.failed;
      }
      return result;
    } catch (err) {
      log('預載例外', { reason: String(err && err.message || err).slice(0, 120) });
      result.failed++;
      return result;
    } finally {
      if (store && typeof store.close === 'function') store.close();
    }
  }

  let running = false;
  let timer = null;

  // 清單頁呼叫：符合條件就排一輪（START_DELAY_MS 後跑）
  function schedule(ctx) {
    if (running || timer) return false;
    const storage = ctx.storage;
    const now = Date.now();
    const isApp = !!(ctx.isApp != null ? ctx.isApp : (global.__JRead && global.__JRead.isAppRuntime && global.__JRead.isAppRuntime()));
    const go = (lastRunAt, force) => {
      if (timer || running) return;
      if (!shouldRun({ isApp, service: ctx.service, lastRunAt, now, force: force || ctx.force })) return;
      const setT = (global.setTimeout || setTimeout);
      timer = setT(async () => {
        timer = null;
        running = true;
        try {
          await Promise.resolve(storage.set({ [LAST_RUN_KEY]: Date.now() })).catch(() => {});
          const r = await run(ctx);
          if (typeof ctx.log === 'function') ctx.log('離線預載完成', r);
          if (typeof ctx.onDone === 'function') { try { ctx.onDone(r); } catch (_) {} }
        } finally {
          running = false;
        }
      }, ctx.delayMs != null ? ctx.delayMs : START_DELAY_MS);
    };
    if (!isApp || ctx.service !== 'jreader') return false;
    Promise.resolve(storage && storage.get ? storage.get([LAST_RUN_KEY, CATCHUP_KEY]) : {})
      .then((v) => {
        const lastRunAt = v && v[LAST_RUN_KEY];
        if (ctx.force || shouldRun({ isApp, service: ctx.service, lastRunAt, now })) { go(lastRunAt); return; }
        // v3.17.2：間隔還沒到——剛載入的清單有沒存過的文章就立刻補（同一批只補一次）
        return listedUncached(ctx).then((ids) => {
          const map = catchUpMap(v && v[CATCHUP_KEY]);
          const tabId = ctx.listed && ctx.listed.tabId;
          const sig = catchUpSignature(ids, map[tabId]);
          if (!sig) return;
          return Promise.resolve(storage.set({ [CATCHUP_KEY]: Object.assign({}, map, { [tabId]: sig }) })).catch(() => {}).then(() => {
            if (typeof ctx.log === 'function') ctx.log('補抓沒存過的文章', { tab: ctx.listed.tabId, count: ids.length });
            go(lastRunAt, true);
          });
        });
      }, () => go(0))
      .catch(() => {});
    return true;
  }

  const api = {
    OFFLINE_TABS, OFFLINE_ITEMS, MIN_INTERVAL_MS, LAST_RUN_KEY, CATCHUP_KEY, CONCURRENCY,
    shouldRun, pickMissing, uncachedIds, catchUpSignature, catchUpMap, fetchImageResult, run, schedule, imageUrlsOf, prefetchImages, MAX_IMAGES_PER_DOC, MAX_IMAGE_BYTES,
    _isRunning: () => running,
    _listedUncached: listedUncached, _resetListedMemo: () => { allCachedMemo = ''; }
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.__JReadReaderOffline = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
