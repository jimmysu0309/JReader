-- 儲存圖卡（2026-12-06，PUT /api/v1/documents/:id/textshots）：這篇文章存下來的圖卡，JSON 陣列。
-- 存的是「怎麼畫」（文字、標題、作者列、樣式、比例），不是圖檔——JRead 開圖卡時照這份重畫。NULL＝沒存過
ALTER TABLE documents ADD COLUMN textshots TEXT;
