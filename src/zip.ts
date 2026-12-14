// 串流產生 zip（管理頁「下載備份」用，src/admin.ts）
//
// 一邊從 D1 / R2 讀、一邊壓縮寫出，不在記憶體裡組整個檔案（Worker 記憶體 128MB，實測約 7K 篇文章的 HTML 約 450MB）。
// 每個檔案先整個讀進來壓縮（單篇 HTML、單張圖最多幾 MB），所以 local header 就能寫上 CRC 與大小，不用 data descriptor。
// 壓縮用平台內建的 CompressionStream('deflate-raw')；CRC32 自己算。圖片本來就壓縮過，用 store（不再壓）。
// 整包超過 4GB 或超過 65535 個檔（含圖片的備份，實測約 7GB、3.6 萬個檔）自動寫 zip64 紀錄；
// 單一檔案仍要小於 4GB（local header 不寫 zip64，單張圖、單篇 HTML 遠低於這個量）

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// zip 用 MS-DOS 時間（本地時間；這裡用台灣時間，解壓後顯示的修改時間跟台灣使用者看到的一致）
function dosDateTime(d: Date): { time: number; date: number } {
  const t = new Date(d.getTime() + 8 * 3600_000);
  const year = Math.max(1980, t.getUTCFullYear());
  return {
    time: (t.getUTCHours() << 11) | (t.getUTCMinutes() << 5) | Math.floor(t.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((t.getUTCMonth() + 1) << 5) | t.getUTCDate(),
  };
}

type Entry = { name: Uint8Array; crc: number; csize: number; usize: number; offset: number; method: number; time: number; date: number };
const U32 = 0xffffffff;

export class ZipSinkError extends Error {
  constructor(cause: unknown) {
    super(`zip write failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'ZipSinkError';
  }
}

export class ZipWriter {
  private entries: Entry[] = [];
  private offset = 0;
  private enc = new TextEncoder();

  constructor(private sink: WritableStreamDefaultWriter<Uint8Array>) {}

  // 已寫出的 bytes（備份紀錄的進度用）
  get bytes(): number { return this.offset; }

  // 寫不出去＝下載的人那邊斷線（關分頁、斷網、取消）：包成 ZipSinkError，讓呼叫端分得出「對方中斷」與「產生內容時出錯」
  private async out(b: Uint8Array): Promise<void> {
    this.offset += b.length;
    try {
      await this.sink.write(b);
    } catch (e) {
      throw new ZipSinkError(e);
    }
  }

  // 加一個檔案。小於 64 bytes、壓不小的、或 opts.store（圖片）直接存（method 0）
  async add(path: string, content: string | Uint8Array, mtime = new Date(), opts: { store?: boolean } = {}): Promise<void> {
    const data = typeof content === 'string' ? this.enc.encode(content) : content;
    if (data.length >= U32) throw new Error(`單一檔案超過 4GB：${path}`);
    const crc = crc32(data);
    let body = data;
    let method = 0;
    if (!opts.store && data.length >= 64) {
      const z = await deflateRaw(data);
      if (z.length < data.length) { body = z; method = 8; }
    }
    const name = this.enc.encode(path);
    const { time, date } = dosDateTime(mtime);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);              // 解壓需要的版本 2.0
    h.setUint16(6, 0x0800, true);          // bit 11：檔名是 UTF-8（中文檔名）
    h.setUint16(8, method, true);
    h.setUint16(10, time, true);
    h.setUint16(12, date, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, body.length, true);
    h.setUint32(22, data.length, true);
    h.setUint16(26, name.length, true);
    h.setUint16(28, 0, true);
    this.entries.push({ name, crc, csize: body.length, usize: data.length, offset: this.offset, method, time, date });
    await this.out(new Uint8Array(h.buffer));
    await this.out(name);
    await this.out(body);
  }

  // 寫中央目錄並結束
  async finish(): Promise<void> {
    const start = this.offset;
    for (const e of this.entries) {
      // local header 在 4GB 之後：中央目錄的位移改放 zip64 extra field（0x0001，8 bytes）
      const big = e.offset >= U32;
      const h = new DataView(new ArrayBuffer(46));
      h.setUint32(0, 0x02014b50, true);
      h.setUint16(4, big ? 0x032d : 0x0314, true); // 由 Unix 產生、版本 2.0（zip64 要 4.5）
      h.setUint16(6, big ? 45 : 20, true);
      h.setUint16(8, 0x0800, true);
      h.setUint16(10, e.method, true);
      h.setUint16(12, e.time, true);
      h.setUint16(14, e.date, true);
      h.setUint32(16, e.crc, true);
      h.setUint32(20, e.csize, true);
      h.setUint32(24, e.usize, true);
      h.setUint16(28, e.name.length, true);
      h.setUint16(30, big ? 12 : 0, true);
      h.setUint32(38, (0o100644 << 16) >>> 0, true); // 一般檔案 rw-r--r--
      h.setUint32(42, big ? U32 : e.offset, true);
      await this.out(new Uint8Array(h.buffer));
      await this.out(e.name);
      if (big) {
        const x = new DataView(new ArrayBuffer(12));
        x.setUint16(0, 0x0001, true);
        x.setUint16(2, 8, true);
        x.setBigUint64(4, BigInt(e.offset), true);
        await this.out(new Uint8Array(x.buffer));
      }
    }
    const size = this.offset - start;
    const n = this.entries.length;
    const zip64 = n > 0xffff || start >= U32 || size >= U32;
    if (zip64) {
      // zip64 end of central directory record＋locator（APPNOTE 4.3.14、4.3.15）
      const recAt = this.offset;
      const r = new DataView(new ArrayBuffer(56));
      r.setUint32(0, 0x06064b50, true);
      r.setBigUint64(4, 44n, true);
      r.setUint16(12, 45, true);
      r.setUint16(14, 45, true);
      r.setBigUint64(24, BigInt(n), true);
      r.setBigUint64(32, BigInt(n), true);
      r.setBigUint64(40, BigInt(size), true);
      r.setBigUint64(48, BigInt(start), true);
      await this.out(new Uint8Array(r.buffer));
      const l = new DataView(new ArrayBuffer(20));
      l.setUint32(0, 0x07064b50, true);
      l.setBigUint64(8, BigInt(recAt), true);
      l.setUint32(16, 1, true);
      await this.out(new Uint8Array(l.buffer));
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, zip64 ? 0xffff : n, true);
    end.setUint16(10, zip64 ? 0xffff : n, true);
    end.setUint32(12, zip64 ? U32 : size, true);
    end.setUint32(16, zip64 ? U32 : start, true);
    await this.out(new Uint8Array(end.buffer));
  }
}
