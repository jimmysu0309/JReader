-- AI 搜尋（2026-11-29；流程搬到伺服器、key 存伺服器，讓網頁版也能用，SPEC §15）
--
-- users.gemini_key_enc：這個帳號自己的 Gemini API key，AES-GCM 加密（金鑰＝Worker secret GEMINI_KEY_SECRET，src/gemini-key.ts）。
-- NULL＝沒設。D1、tools/backup 的備份裡都只有密文；伺服器 secret 換掉＝舊密文解不開，要重新設定
ALTER TABLE users ADD COLUMN gemini_key_enc TEXT;
