-- AI 搜尋多供應商（2026-12-01；支援 Claude、OpenAI 及相容模型，SPEC §15）
--
-- 沿用 0011 的 gemini_key_enc，另外三家各一欄密文（同一把 GEMINI_KEY_SECRET 加密，src/ai-config.ts）；
-- ai_provider＝總覽頁選的供應商（NULL＝gemini，0011 以前的帳號照舊）；ai_models＝JSON { provider: 模型名 }（沒填＝預設）；
-- ai_compat_base_url＝OpenAI 相容服務的 base URL（https，不是秘密，明文）
ALTER TABLE users ADD COLUMN ai_provider TEXT;
ALTER TABLE users ADD COLUMN ai_models TEXT;
ALTER TABLE users ADD COLUMN ai_compat_base_url TEXT;
ALTER TABLE users ADD COLUMN claude_key_enc TEXT;
ALTER TABLE users ADD COLUMN openai_key_enc TEXT;
ALTER TABLE users ADD COLUMN compat_key_enc TEXT;
