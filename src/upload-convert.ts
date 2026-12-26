// 上傳的 Markdown / 純文字 → 文章 HTML 與文章資訊（src/upload.ts 用；純函式，測試直接呼叫）。
// 產出的 HTML 之後還會經 store.ts storeHtml 的 sanitizeHtml，這裡不負責過濾

import { marked } from 'marked';

export interface Converted {
  html: string;
  title: string | null; author: string | null; published_date: string | null; tags: string[] | null;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// 檔名去掉副檔名當預設標題
export function titleFromFilename(name: string): string {
  return name.replace(/\.[A-Za-z0-9]{1,8}$/, '').trim() || name.trim();
}

// 開頭的 front matter（--- 包起來的 key: value，Obsidian / Jekyll / Hugo 的寫法）。只認單行的值、
// `tags: [a, b]`、`tags: a, b` 與下一行起 `- a` 的清單；其餘結構（巢狀物件、多行字串）略過不報錯
export function parseFrontMatter(src: string): { data: Record<string, string | string[]>; body: string } {
  const m = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src);
  if (!m) return { data: {}, body: src.replace(/^﻿/, '') };
  const data: Record<string, string | string[]> = {};
  let listKey: string | null = null;
  const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  for (const line of m[1].split(/\r?\n/)) {
    const item = /^\s+-\s+(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
    if (item && listKey) {
      (data[listKey] as string[]).push(unquote(item[1]));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) { listKey = null; continue; }
    const key = kv[1].toLowerCase();
    const raw = kv[2].trim();
    if (!raw) { data[key] = []; listKey = key; continue; }
    listKey = null;
    const arr = /^\[(.*)\]$/.exec(raw);
    data[key] = arr ? arr[1].split(',').map(unquote).filter(Boolean) : unquote(raw);
  }
  for (const k of Object.keys(data)) if (Array.isArray(data[k]) && !(data[k] as string[]).length) delete data[k];
  return { data, body: src.slice(m[0].length) };
}

function one(v: string | string[] | undefined): string | null {
  if (v == null) return null;
  const s = (Array.isArray(v) ? v.join(', ') : v).trim();
  return s || null;
}
function isoDate(v: string | null): string | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function tagList(v: string | string[] | undefined): string[] | null {
  if (v == null) return null;
  const list = (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim().replace(/^#/, '')).filter(Boolean);
  return list.length ? [...new Set(list)].slice(0, 50) : null;
}

export function markdownToArticle(src: string, filename: string): Converted {
  const { data, body } = parseFrontMatter(src);
  let md = body;
  let title = one(data.title);
  if (!title) {
    // 沒有 front matter 標題：內文第一個非空白行是 `# 標題` 就拿來當標題，並從內文拿掉（閱讀頁會另外顯示標題）
    // 尾端的空白與收尾的 # 用字串操作去掉，不寫進 regex：`(.+?)[ \t]*#*[ \t]*` 遇到一長串空白會回溯到三次方
    const h1 = /^\s*#[ \t]+([^\r\n]*)(?:\r?\n|$)/.exec(md);
    let h1Text = h1 ? h1[1].trimEnd() : '';
    let end = h1Text.length;
    while (end > 0 && h1Text[end - 1] === '#') end--;
    h1Text = h1Text.slice(0, end).trim();
    if (h1 && h1Text) { title = h1Text; md = md.slice(h1[0].length); }
  }
  const html = marked.parse(md, { async: false, gfm: true, breaks: false }) as string;
  return {
    html,
    title: title || titleFromFilename(filename),
    author: one(data.author) ?? one(data.authors),
    published_date: isoDate(one(data.date) ?? one(data.published) ?? one(data.created)),
    tags: tagList(data.tags),
  };
}

// 純文字：有空行＝空行分段、段內換行留著（<br>）；整份沒有空行＝每一行一段（中文文字檔常見的寫法）
export function textToArticle(src: string, filename: string): Converted {
  const text = src.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const hasBlank = /\n[ \t　]*\n/.test(text.trim());
  const paras = hasBlank
    ? text.split(/\n[ \t　]*\n+/).map((p) => p.replace(/^\n+|\n+$/g, '')).filter((p) => p.trim())
    : text.split('\n').filter((p) => p.trim());
  const html = paras.map((p) => `<p>${p.split('\n').map((l) => esc(l.trimEnd())).join('<br>')}</p>`).join('\n');
  return { html, title: titleFromFilename(filename), author: null, published_date: null, tags: null };
}
