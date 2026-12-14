// 上傳的原檔（R2 `files/<文章 id>.<副檔名>`）與 documents.file 欄位的讀寫小工具。
// 獨立一檔：store.ts（輸出文件、帳號間分享）與 upload.ts（上傳、抽文字）都要用，放這裡才不會互相 import

import type { Env } from './util';

// 沒有網址的文章，documents.url＝這個前綴＋內容 SHA-256 前 40 碼
export const FILE_URL_PREFIX = 'jreader-file:';

export type FileType = 'pdf' | 'markdown' | 'text';
export interface StoredFile { key: string; name: string; type: FileType; size: number; error?: string }

const EXT: Record<FileType, string> = { pdf: 'pdf', markdown: 'md', text: 'txt' };
export const CONTENT_TYPE: Record<FileType, string> = { pdf: 'application/pdf', markdown: 'text/plain; charset=utf-8', text: 'text/plain; charset=utf-8' };

export function parseFile(raw: string | null | undefined): StoredFile | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as StoredFile;
    return v && typeof v.key === 'string' && typeof v.name === 'string' ? v : null;
  } catch { return null; }
}
// 給 JRead 的（v3 list 每篇的 `file`）：不帶 R2 key
export function publicFile(raw: string | null | undefined): { name: string; type: string; size: number; error: string | null } | null {
  const f = parseFile(raw);
  return f ? { name: f.name, type: f.type, size: f.size, error: f.error ?? null } : null;
}
export function fileKey(id: string, type: FileType): string {
  return `files/${id}.${EXT[type]}`;
}


// 把一篇的原檔抄一份給另一篇（帳號之間分享，store.ts copyDocumentTo）：各自一份，哪一篇永久刪除都不影響另一篇
export async function copyFile(env: Env, raw: string | null | undefined, toId: string): Promise<string | null> {
  const file = parseFile(raw);
  if (!file) return null;
  const obj = await env.BUCKET.get(file.key);
  if (!obj) return null;
  const copy: StoredFile = { key: fileKey(toId, file.type), name: file.name, type: file.type, size: file.size };
  await env.BUCKET.put(copy.key, await obj.arrayBuffer(), { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
  return JSON.stringify(copy);
}
