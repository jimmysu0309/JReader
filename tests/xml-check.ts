// 測試用：嚴格的 XML 格式檢查（well-formedness）。Workers runtime 沒有 DOMParser，linkedom 的 XML 模式又不報錯，
// 所以自己寫一個：標籤要成對而且正確巢狀、屬性要有引號且不重複、名稱合法、`&` 只能接 XML 內建實體或數字參照、
// 文字裡不能有 `<`、只有一個根元素。回傳第一個錯誤（null＝合法）。
// 驗的是「XML parser 讀得進去」，不驗 XHTML / EPUB 規格的內容模型（例如 <p> 裡不能放 <div>）

const NAME = /^[A-Za-z_:][\w.:-]*/;
const ENTITY = /^&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/;

function checkText(s: string, where: number): string | null {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '<') return `位置 ${where + i}：文字裡有 <`;
    if (s[i] === '&' && !ENTITY.test(s.slice(i))) return `位置 ${where + i}：不合法的實體 ${s.slice(i, i + 12)}`;
  }
  return null;
}

export function xmlError(xml: string): string | null {
  let s = xml;
  let i = 0;
  if (s.startsWith('<?xml')) { const e = s.indexOf('?>'); if (e < 0) return 'XML 宣告沒結束'; i = e + 2; }
  const stack: string[] = [];
  let roots = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    const text = s.slice(i, lt < 0 ? s.length : lt);
    if (stack.length === 0 && text.trim()) return `位置 ${i}：根元素外面有文字`;
    const te = checkText(text, i);
    if (te) return te;
    if (lt < 0) break;
    i = lt;
    if (s.startsWith('<!--', i)) { const e = s.indexOf('-->', i); if (e < 0) return '註解沒結束'; i = e + 3; continue; }
    if (s.startsWith('<!DOCTYPE', i)) { if (stack.length || roots) return 'DOCTYPE 位置不對'; const e = s.indexOf('>', i); i = e + 1; continue; }
    if (s.startsWith('<![CDATA[', i)) { const e = s.indexOf(']]>', i); if (e < 0) return 'CDATA 沒結束'; i = e + 3; continue; }
    if (s.startsWith('<?', i)) { const e = s.indexOf('?>', i); if (e < 0) return '處理指令沒結束'; i = e + 2; continue; }
    if (s[i + 1] === '/') {
      const m = NAME.exec(s.slice(i + 2));
      if (!m) return `位置 ${i}：結束標籤名稱不合法`;
      const top = stack.pop();
      if (top !== m[0]) return `位置 ${i}：</${m[0]}> 對不上 <${top}>`;
      i += 2 + m[0].length;
      while (/\s/.test(s[i])) i++;
      if (s[i] !== '>') return `位置 ${i}：結束標籤沒有 >`;
      i++;
      continue;
    }
    const m = NAME.exec(s.slice(i + 1));
    if (!m) return `位置 ${i}：標籤名稱不合法 ${s.slice(i, i + 12)}`;
    const name = m[0];
    i += 1 + name.length;
    const seen = new Set<string>();
    for (;;) {
      const ws = /^\s*/.exec(s.slice(i))![0].length;
      i += ws;
      if (s[i] === '>' || s.startsWith('/>', i)) break;
      if (!ws) return `位置 ${i}：屬性之間要有空白`;
      const a = NAME.exec(s.slice(i));
      if (!a) return `位置 ${i}：屬性名稱不合法 ${s.slice(i, i + 12)}`;
      if (seen.has(a[0])) return `位置 ${i}：屬性 ${a[0]} 重複`;
      seen.add(a[0]);
      i += a[0].length;
      const eq = /^\s*=\s*/.exec(s.slice(i));
      if (!eq) return `位置 ${i}：屬性 ${a[0]} 沒有值`;
      i += eq[0].length;
      const q = s[i];
      if (q !== '"' && q !== "'") return `位置 ${i}：屬性 ${a[0]} 的值沒有引號`;
      const end = s.indexOf(q, i + 1);
      if (end < 0) return `位置 ${i}：屬性值沒結束`;
      const v = s.slice(i + 1, end);
      if (v.includes('<')) return `位置 ${i}：屬性值裡有 <`;
      const ve = checkText(v, i + 1);
      if (ve) return ve;
      i = end + 1;
    }
    if (stack.length === 0) { roots++; if (roots > 1) return `位置 ${i}：不只一個根元素`; }
    if (s.startsWith('/>', i)) { i += 2; continue; }
    i++;
    stack.push(name);
  }
  if (stack.length) return `<${stack[stack.length - 1]}> 沒有結束`;
  if (!roots) return '沒有根元素';
  return null;
}
