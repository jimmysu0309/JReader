-- 閱讀時間要中英分開算（2026-11-24）：中日韓文字數與其他語言的詞數各存一欄。
-- word_count 照舊 = 兩者相加（Readwise 相容欄位）。舊資料為 NULL，讀單篇時補算
ALTER TABLE documents ADD COLUMN cjk_chars INTEGER;
ALTER TABLE documents ADD COLUMN latin_words INTEGER;
