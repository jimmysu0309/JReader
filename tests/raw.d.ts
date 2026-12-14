// 設定檔原文（tests/config.test.ts 用 `?raw` 讀 wrangler 設定）
declare module '*?raw' {
  const text: string;
  export default text;
}
