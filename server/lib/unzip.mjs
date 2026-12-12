/**
 * 极简 ZIP 读取器（零依赖）。用于"成果材料包"批量导入：解出压缩包内的目录结构与文件字节。
 * 支持 store(0) 与 deflate(8) 两种方法，deflate 走 node:zlib。
 * 不支持加密条目与 zip64（单个包 4GB 内、不加密即可，符合评审材料打包场景）。
 *
 * 两种打开方式：
 *   readZip(buffer)      旧接口，小包（xlsx 附件、单份材料）用；read() 现在返回 Promise，调用点统一 await。
 *   openFileZip(path)    大包专用：只把中央目录读进内存（几 KB～几百 KB），
 *                        条目字节按需从磁盘位置读，还可以整条解压灌进可写流（readInto）。
 *                        2GB 的材料包因此不需要"整包进内存"。
 */
import fsp from 'node:fs/promises';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import config from '../config.mjs';

const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const SIG_EOCD = 0x06054b50;


/** 条目名解码：标志位第 11 位为语言编码标志，置位则 UTF-8 */
function decodeName(raw, flag) {
  if (flag & 0x0800) return raw.toString('utf8');
  // 未置位时按 cp437 处理；中文包绝大多数由 Windows 以 GBK 写入，做一次回退尝试
  const asUtf8 = raw.toString('utf8');
  if (!asUtf8.includes('\uFFFD')) return asUtf8;
  try { return new TextDecoder('gbk').decode(raw); } catch { return raw.toString('latin1'); }
}

/** 归一化路径：统一分隔符、去掉根目录前缀与 ./ */
const normPath = s => String(s).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');

/**
 * 中央目录解析。`readAt(offset, length)` 决定字节从哪来（内存切片或磁盘 pread），
 * 因此小包与大包共用同一套解析、同一套 zip bomb 防护。
 * @returns {Promise<{entries:Array, files:Array, dirs:string[], size:number, dataStart:(e)=>number}>}
 */
async function buildIndex(readAt, size) {
  if (size < 22) throw new Error('压缩包为空或不是有效的 zip 文件');

  const tailLen = Math.min(size, 22 + 65535);
  const tail = await readAt(size - tailLen, tailLen);
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD) { at = i; break; }
  }
  if (at < 0) throw new Error('未找到压缩包目录信息（EOCD），请确认上传的是 .zip 格式');
  const total = tail.readUInt16LE(at + 10);
  const cdSize = tail.readUInt32LE(at + 12);
  const cdOff = tail.readUInt32LE(at + 16);
  if (cdOff + cdSize > size) throw new Error('压缩包目录信息越界，文件可能不完整（请确认上传未被截断）');

  const buf = await readAt(cdOff, cdSize);
  const out = [];
  let off = 0;
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(off) !== SIG_CENTRAL) break;
    const method = buf.readUInt16LE(off + 10);
    const flag = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const rawName = buf.subarray(off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;

    const path = normPath(decodeName(rawName, flag));
    if (!path) continue;
    const isDir = path.endsWith('/');
    out.push({
      path, isDir, method, flag,
      name: path.split('/').filter(Boolean).pop() || '',
      dir: path.split('/').slice(0, -1).join('/'),
      size: uncompSize, compSize, localOff, _dataStart: null,
    });
  }

  const files = out.filter(e => !e.isDir);

  /* zip bomb 防护：上传体积由请求体上限限死，但"解压后"体积与条目数必须另外拦，
     否则高压缩比的一个包就能把进程内存打爆。只读中央目录声明值，不需要真的解压。 */
  const totalUncomp = files.reduce((a, e) => a + (Number(e.size) || 0), 0);
  const maxEntry = files.reduce((a, e) => Math.max(a, Number(e.size) || 0), 0);
  if (files.length > config.unzip.maxEntries) {
    throw new Error(`压缩包内文件过多（${files.length} 个，上限 ${config.unzip.maxEntries} 个），请拆分后再上传`);
  }
  if (totalUncomp > config.unzip.maxTotalMb * 1024 * 1024) {
    throw new Error(`压缩包解压后约 ${(totalUncomp / 1024 / 1024).toFixed(0)}MB，超过 ${config.unzip.maxTotalMb}MB 上限，请拆分后再上传`);
  }
  if (maxEntry > config.unzip.maxEntryMb * 1024 * 1024) {
    throw new Error(`压缩包内有单个文件超过 ${config.unzip.maxEntryMb}MB（最大约 ${(maxEntry / 1024 / 1024).toFixed(0)}MB），请拆分后再上传`);
  }

  /* 本地文件头里也有 name/extra 长度字段，与中央目录可能不一致，首次取字节时校正一次并缓存 */
  async function dataStart(e) {
    if (e._dataStart !== null) return e._dataStart;
    const lh = await readAt(e.localOff, 30);
    if (lh.readUInt32LE(0) !== SIG_LOCAL) throw new Error(`条目本地头损坏：${e.path}`);
    e._dataStart = e.localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    return e._dataStart;
  }

  return { entries: out, files, size, dataStart };
}

/** 把已取到的压缩字节还原成条目内容（含"声明大小被伪造"的膨胀兜底） */
function decodeEntry(e, raw) {
  if (e.method === 0) return Buffer.from(raw);
  if (e.method === 8) {
    const cap = Math.max(Number(e.size) * 4, 64 * 1024 * 1024);
    return zlib.inflateRawSync(raw, { maxOutputLength: cap });
  }
  throw new Error(`不支持的压缩方式(${e.method})：${e.path}`);
}


/** 统一对外结构：read() 一律返回 Promise，内存与磁盘两种方式调用点相同 */
function packApi(index, readAt) {
  const byPath = new Map(index.files.map(f => [f.path, f]));
  const dirs = [...new Set(index.entries.filter(e => e.isDir).map(e => e.path.replace(/\/$/, '')))];
  async function read(path) {
    const e = byPath.get(path);
    if (!e) throw new Error(`压缩包内没有该文件：${path}`);
    const start = await index.dataStart(e);
    const raw = await readAt(start, e.compSize);
    return decodeEntry(e, raw);
  }
  return {
    entries: index.entries,
    files: index.files,
    dirs,
    size: index.size,
    read,
    /** 按路径取一段字节（流式落盘/落对象存储用，避免整条进内存） */
    async stream(path) {
      const e = byPath.get(path);
      if (!e) throw new Error(`压缩包内没有该文件：${path}`);
      const start = await index.dataStart(e);
      const raw = await readAt(start, e.compSize);
      if (e.method === 0) return Readable.from([raw]);
      if (e.method === 8) {
        const src = Readable.from([raw]);
        const gunzip = zlib.createInflateRaw({ });
        src.pipe(gunzip);
        return gunzip;
      }
      throw new Error(`不支持的压缩方式(${e.method})：${path}`);
    },
    filesIn(dir) {
      const d = normPath(dir).replace(/\/$/, '');
      return index.files.filter(f => (d === '' ? !f.dir.includes('/') : f.dir === d));
    },
    filesUnder(dir) {
      const d = normPath(dir).replace(/\/$/, '');
      return index.files.filter(f => f.dir === d || f.dir.startsWith(d + '/'));
    },
    topDirs() {
      return [...new Set(index.files.map(f => f.dir.split('/')[0]).filter(Boolean))];
    },
  };
}

/** 内存版（小包）。read()/stream() 为异步，与文件版一致 */
export async function readZip(buf) {
  if (!Buffer.isBuffer(buf)) throw new Error('readZip 需要 Buffer');
  const index = await buildIndex(async (off, len) => buf.subarray(off, off + len), buf.length);
  return packApi(index, async (off, len) => buf.subarray(off, off + len));
}

/**
 * 对象存储版（分片合并后的材料包）。字节按区间向存储要，永不整包进内存：
 * 只驻留中央目录 + 当前读取的那一个条目。跨实例可用（对象存储天然共享）。
 * @param {{getRange:(k:string,start:number,len:number)=>Promise<Buffer|null>, size:(k:string)=>Promise<number>}} storage
 */
export async function openStorageZip(storage, key) {
  const size = await storage.size(key);
  if (!size) throw new Error('对象存储里没有这个压缩包（可能已被清理）');
  const readAt = async (off, len) => {
    const b = await storage.getRange(key, off, len);
    if (!b) throw new Error(`读取压缩包区间失败：offset=${off} len=${len}`);
    return b;
  };
  const index = await buildIndex(readAt, size);
  return { ...packApi(index, readAt), key, size, close: async () => {} };
}
/**
 * 文件版（大包）。全程只驻留：中央目录 + 当前正在取的那一个条目的压缩块。
 * 用 fs 的 position 读（pread），因此并发取不同条目也互不影响，且不依赖文件游标。
 */
export async function openFileZip(filePath) {
  const st = await fsp.stat(filePath);
  if (!st.isFile()) throw new Error('不是文件，无法作为压缩包打开');
  const handle = await fsp.open(filePath, 'r');
  let closed = false;
  const readAt = async (off, len) => {
    if (closed) throw new Error('压缩包已关闭');
    const b = Buffer.allocUnsafe(Math.max(0, len));
    let got = 0;
    while (got < b.length) {
      const r = await handle.read(b, got, b.length - got, off + got);
      if (r.bytesRead === 0) break;
      got += r.bytesRead;
    }
    return got === b.length ? b : b.subarray(0, got);
  };
  /* 解析阶段一旦抛错（截断包、非法 zip），句柄必须立刻关掉：
     否则 FileHandle 留到 GC 才回收，node 会抛 ERR_INVALID_STATE 把进程搞崩。 */
  let index;
  try {
    index = await buildIndex(readAt, st.size);
  } catch (e) {
    closed = true;
    await handle.close().catch(() => {});
    throw e;
  }
  const api = packApi(index, readAt);
  const close = async () => { if (!closed) { closed = true; await handle.close().catch(() => {}); } };
  return { ...api, path: filePath, close };
}
