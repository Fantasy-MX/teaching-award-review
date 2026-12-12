import crypto from 'node:crypto';
import { db } from '../db/index.mjs';
import config from '../config.mjs';
import { newId, nowStr, clean, js, j, addHours } from '../lib/util.mjs';
import { badRequest, notFound, conflict, forbidden } from '../lib/errors.mjs';
import { getStorage } from '../lib/storage.mjs';

/**
 * 大文件分片上传（材料包 GB 级）。
 *
 * 三条设计决定，都写在需求 §5.2：
 *  1. 分片直接落到**对象存储的分块上传**（COS multipart），不落应用容器临时盘。
 *     云托管多实例时请求会分散到不同容器，落本地盘就必须依赖"网关会话粘滞"才成立；
 *     而分块上传的分片状态由对象存储自己保存，任意实例都能续传、查询与合并。
 *  2. **逐片校验 sha256**，续传身份取“有序分片 SHA 清单”的指纹；合并后复核总字节数。
 *  3. 断点续传靠“会话 + 已收分片清单”：客户端凭 届次+类型+分片清单指纹找回未完成会话，
 *     只补缺失分片；网络抖动由客户端按分片重试，服务端不重复接收已收分片。
 */

const UPLOAD_MODES = ['materials_package', 'package'];
const MIN_CHUNK = 64 * 1024;                 // 对象存储对分块大小的下限（最后一片除外）
const MAX_PARTS = 9000;                       // COS 上限 10000，留余量
const TOL_BYTES = 64;                         // 声明 Content-Length 与实际字节的允许偏差（代理改写时常见）

/* 同时在写的分片数硬闸：本地驱动要落盘、COS 要攒缓冲，不给上限就会被大并发打爆。
 *
 * 名额用**交接**而不是"先减一再唤醒"：原先 release 先 `activeParts -= 1` 再唤醒等待者，
 * 而被唤醒者要等一个微任务才 `+= 1`——在这两步之间挤进来的新请求看到"还有空位"也会 +1，
 * 于是瞬时并发变成 limit+1（GB 级包 + 前端默认三路并发时正好容易撞上，多出来的那一路
 * 就是配置想挡住的那一路）。现在 release 只在没有等待者时才真正减数，有等待者就把
 * 这个名额**原样交出去**，计数任何时刻都等于实际在写的片数。 */
let activeParts = 0;
const partWaiters = [];
async function acquirePartSlot() {
  if (activeParts < config.upload.partConcurrency) { activeParts += 1; return; }
  await new Promise(res => partWaiters.push(res));      // 名额由 releasePartSlot 交接过来，这里不再 +1
}
function releasePartSlot() {
  const next = partWaiters.shift();
  if (next) { next(); return; }                          // 有人在排队：名额直接交接，总数不变
  activeParts -= 1;
}
export function uploadLoad() { return { active: activeParts, waiting: partWaiters.length, limit: config.upload.partConcurrency }; }

const pkgKey = sid => `uploads/${sid}/package.zip`;

/**
 * 顺手回收过期会话：不另开定时器，靠访问触发（另有开机后的一次心跳兜底）。
 *
 * 两类都要收，以前只收了第一类：
 *   ① `uploading` 到期 —— 传一半被关掉的浏览器，中止分块上传；
 *   ② `merged` 到期且**没有任何导入作业引用它** —— 已经合并出整包、但管理员没点"确认导入"
 *      （或进程正好死在这一步）。这类包是 GB 级的：桶里静静躺着持续计费，界面上除了会话列表
 *      再也看不见它，而"删届次时顺带清理"要等到那个届次被删才发生。
 * 判据用 `import_job.upload_id`：作业还在，包就不能删（管理员明天还要点"继续导入"）。
 */
export async function gcExpiredUploads() {
  const now = nowStr();
  const stale = await db.all(
    `SELECT id, upload_id, package_key, status FROM upload_session
      WHERE expires_at < ?
        AND (status = 'uploading'
             OR (status = 'merged' AND id NOT IN (SELECT upload_id FROM import_job WHERE upload_id IS NOT NULL)))`,
    [now]);
  const storage = await getStorage();
  let cleaned = 0, packages = 0;
  for (const s of stale) {
    try {
      if (s.upload_id) await storage.mpAbort(pkgKey(s.id), s.upload_id);
    } catch { /* 分块号可能已失效，忽略 */ }
    /* 包键是按会话号推出来的确定性路径：`mpComplete` 成功而那条 UPDATE 还没落库时进程被砍，
       会话行里就没有 package_key，只按行里的键删会漏掉这个整包（GB 级、界面上看不见）。
       所以无论行里有没有记，都按约定键删一次——不存在时 remove 是幂等的。 */
    try {
      /* N-09（交叉审查）：先确认包在不在再删——早先是删完才 exists，恒为 false，
         "按约定键回收"的那类整包永远不计入统计（回收本身是幂等的，只是数字偏小）。 */
      const key = s.package_key || pkgKey(s.id);
      const had = s.package_key ? true : await storage.exists(key);
      await storage.remove(key);
      if (had) packages += 1;
    } catch { /* 包没删掉也要把会话标过期，下一轮心跳还会再试 */ }
    await db.run("UPDATE upload_session SET status = 'expired', error = ?, updated_at = ? WHERE id = ?",
      [s.status === 'merged' ? '已合并但长时间未确认导入，暂存包已回收' : '超时未完成，已回收', now, s.id]);
    cleaned += 1;
  }
  return { cleaned, packages };
}

function shapeOf(s, received) {
  return {
    id: s.id, batch_id: s.batch_id, mode: s.mode, file_name: s.file_name,
    size_bytes: Number(s.size_bytes), chunk_size: Number(s.chunk_size), chunk_total: Number(s.chunk_total),
    status: s.status, package_key: s.package_key || null, error: s.error || null,
    expires_at: s.expires_at, created_at: s.created_at, updated_at: s.updated_at,
    received: received.map(r => r.number),
    received_bytes: received.reduce((a, r) => a + Number(r.size || 0), 0),
    missing: missingOf(Number(s.chunk_total), received, Number(s.size_bytes), Number(s.chunk_size)),
  };
}

/** 缺失分片序号（合并前给客户端精确的补传清单，而不是让它重传整个包） */
function missingOf(total, received, sizeBytes, chunkSize) {
  const got = new Set(received.map(r => Number(r.number)));
  const out = [];
  for (let i = 1; i <= total; i++) if (!got.has(i)) out.push(i);
  void sizeBytes; void chunkSize;
  return out.slice(0, 500);                     // 清单过长时截断，前端只需知道"还缺很多"
}

export async function createUploadSession({ batchId, mode = 'materials_package', fileName, sizeBytes, chunkSize, sha256, partSha256, actorId, ip = '' }) {
  await gcExpiredUploads();
  const batch = await db.get('SELECT id, name, status FROM batch WHERE id = ?', [clean(batchId, 64)]);
  if (!batch) throw notFound('届次不存在，无法上传材料包');
  if (!UPLOAD_MODES.includes(mode)) throw badRequest('上传类型不合法');
  const size = Number(sizeBytes);
  if (!Number.isFinite(size) || size <= 0) throw badRequest('缺少有效的文件大小，无法建立上传会话');
  if (size > config.upload.packageMaxBytes) {
    throw badRequest(`单个包最大 ${(config.upload.packageMaxBytes / 1024 / 1024 / 1024).toFixed(1)}GB，当前 ${(size / 1073741824).toFixed(2)}GB，请拆分后再传`);
  }
  const chunk = Number(chunkSize) || config.upload.chunkMaxBytes;
  if (chunk < MIN_CHUNK) throw badRequest(`分片大小不能小于 ${(MIN_CHUNK / 1024)}KB`);
  if (chunk > config.upload.chunkMaxBytes) throw badRequest(`分片大小不能超过 ${(config.upload.chunkMaxBytes / 1024 / 1024)}MB`);
  const total = Math.ceil(size / chunk);
  if (total > MAX_PARTS) throw badRequest(`分片数 ${total} 超过上限 ${MAX_PARTS}，请把分片调大到 ${(Math.ceil(size / MAX_PARTS / 1024 / 1024) + 1)}MB 以上`);

  /* 续传身份优先用“有序分片 SHA 清单”的指纹：逐片内容不变才允许复用，且不要求浏览器把整包读进内存。
     兼容旧调用方传整包 sha256；两者都没有时新建会话，不按文件名/大小冒险复用。 */
  const partList = Array.isArray(partSha256) ? partSha256.map(x => clean(x, 64)) : null;
  if (partList && (partList.length !== total || partList.some(x => !/^[a-f0-9]{64}$/i.test(x)))) {
    throw badRequest('分片指纹清单与分片数不一致或格式不正确，请重新发起上传');
  }
  const wantSha = partList
    ? crypto.createHash('sha256').update(JSON.stringify(partList)).digest('hex')
    : clean(sha256, 64);
  const id = newId();
  const key = pkgKey(id);
  const storage = await getStorage();
  const mp = await storage.mpCreate(key);
  let opened = null;
  try {
    opened = await db.tx(async t => {
      /* MySQL 的普通 SELECT 不锁行，按届次加锁把“查重→建会话”串起来；
         SQLite 的 BEGIN IMMEDIATE 已经达到同样效果。 */
      if (db.dialect === 'mysql') await t.get('SELECT id FROM batch WHERE id = ? FOR UPDATE', [batch.id]);
      let reuse = wantSha
        ? await t.get(
          `SELECT * FROM upload_session WHERE batch_id = ? AND mode = ? AND size_bytes = ? AND chunk_size = ? AND status = 'uploading'
             AND sha256 = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
          [batch.id, mode, size, chunk, wantSha, nowStr()])
        : null;
      if (reuse && partList) {
        const received = j(reuse.received_json, []);
        const mismatch = received.some(r => partList[Number(r.number) - 1] !== r.sha);
        if (mismatch) reuse = null;
      }
      if (reuse) return { reuse, fresh: null };
      await t.run(
        `INSERT INTO upload_session (id, batch_id, created_by, mode, file_name, size_bytes, sha256, chunk_size, chunk_total,
           upload_id, package_key, status, received_json, created_at, updated_at, expires_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, batch.id, clean(actorId, 64) || null, mode, clean(fileName, 255) || 'package.zip', size,
          wantSha || null, chunk, total, mp.uploadId, key, 'uploading', '[]', nowStr(), nowStr(),
          addHours(nowStr(), config.upload.sessionTtlHours)]);
      return { reuse: null, fresh: await t.get('SELECT * FROM upload_session WHERE id = ?', [id]) };
    });
  } catch (e) {
    await storage.mpAbort(key, mp.uploadId).catch(() => {});
    throw e;
  }
  if (opened.reuse) {
    /* 查重命中说明本轮白建了一个分块上传，先收掉再返回旧会话，避免桶里留下孤儿。 */
    await storage.mpAbort(key, mp.uploadId).catch(() => {});
    const got = await storage.mpParts(pkgKey(opened.reuse.id), opened.reuse.upload_id).catch(() => []);
    return { ...shapeOf(opened.reuse, got), reused: true, note: '找到本次续传会话，只补缺失分片即可' };
  }
  const session = opened.fresh;
  // 新建会话也要留痕：一次 2GB 的传输从这一刻开始占用存储与带宽，事后要能查到是谁、哪个包、多大、切成几片
  await auditUpload(actorId, 'upload.create', session, { file_name: session.file_name, size_bytes: size, chunk_size: chunk, chunk_total: total, mode }, ip);
  return { ...shapeOf(session, []), reused: false };
}

export async function getUploadSession(id) {
  const s = await db.get('SELECT * FROM upload_session WHERE id = ?', [clean(id, 64)]);
  if (!s) throw notFound('上传会话不存在或已清理');
  const storage = await getStorage();
  if (s.status !== 'uploading') {
    /* 合并（或被作业消费）之后分片已被对象存储合成成一个对象，没有分片可枚举。
       这里必须用"总字节 + 齐片数"表达完整性：把 received 当成空清单直接算 missing，
       前端会显示"还缺 20 片"，而包其实已经齐了。 */
    const size = s.package_key ? await storage.size(s.package_key).catch(() => 0) : 0;
    const total = Number(s.chunk_total) || 0;
    const settled = size > 0 && size === Number(s.size_bytes);
    const base = shapeOf(s, []);
    return { ...base, received_bytes: size, parts_total: total, parts_received: settled ? total : 0,
      missing: settled ? [] : base.missing, complete: settled };
  }
  const got = await storage.mpParts(pkgKey(s.id), s.upload_id).catch(() => []);
  const base = shapeOf(s, got.filter(g => g.number > 0));
  return { ...base, parts_total: Number(s.chunk_total) || 0, parts_received: base.received.length, complete: !base.missing.length };
}

/**
 * 接收一个分片。原始字节流直接读进内存缓冲（单片上限 = 分片上限，默认 8MB），
 * 同时用信号量限制并发，避免"上限 × 并发"把内存吃掉。
 */
export async function putUploadPart({ id, number, req, declaredBytes, declaredSha, actorId }) {
  const s = await db.get('SELECT * FROM upload_session WHERE id = ?', [clean(id, 64)]);
  if (!s) throw notFound('上传会话不存在或已清理');
  if (s.status !== 'uploading') throw conflict(`上传会话已是「${s.status}」状态，不能再接收分片；如需续传请重新发起`);
  if (s.expires_at && s.expires_at < nowStr()) { await db.run("UPDATE upload_session SET status='expired' WHERE id=?", [s.id]); throw conflict('上传会话已超时，请重新发起上传'); }
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1 || n > Number(s.chunk_total)) throw badRequest(`分片序号需在 1~${s.chunk_total} 之间`);
  if (actorId && s.created_by && clean(actorId, 64) !== s.created_by) throw forbidden('只能续传自己发起的上传会话');

  const maxForThisPart = n < Number(s.chunk_total) ? Number(s.chunk_size)
    : Math.min(config.upload.chunkMaxBytes, Number(s.size_bytes) - (n - 1) * Number(s.chunk_size));
  if (declaredBytes && Number(declaredBytes) > maxForThisPart + TOL_BYTES) {
    throw badRequest(`第 ${n} 片声明 ${(Number(declaredBytes) / 1024 / 1024).toFixed(1)}MB，超过该片允许的上限 ${(maxForThisPart / 1024 / 1024).toFixed(1)}MB`);
  }

  await acquirePartSlot();
  let buf;
  try { buf = await readBodyBuffer(req, maxForThisPart + TOL_BYTES); }
  finally { releasePartSlot(); }
  if (!buf.length) throw badRequest(`第 ${n} 片内容为空`);

  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (declaredSha && declaredSha !== sha) {
    throw badRequest(`第 ${n} 片校验失败（内容指纹不一致，可能是网络截断），请重传该分片`, { part: n, expected: declaredSha, actual: sha });
  }
  const storage = await getStorage();
  const put = await storage.mpPut(pkgKey(s.id), s.upload_id, n, buf);
  if (!put || !put.etag) throw conflict(`第 ${n} 片写入对象存储失败，请稍后重试该分片`);

  /* 读改写在事务里做：并发传片时两个请求不能各自基于旧快照覆盖对方那份清单 */
  /* N-08（交叉审查）：duplicate 要在事务内读到的清单上算。用入口快照 s.received_json 时，
     并发重传同一分片会各自看到"之前没有"，双双回 duplicate:false。 */
  let duplicate = false;
  await db.tx(async tx => {
    const cur = await tx.get('SELECT received_json FROM upload_session WHERE id = ?', [s.id]);
    const got = j(cur?.received_json, []);
    duplicate = got.some(x => Number(x.number) === n);
    const next = got.filter(x => Number(x.number) !== n).concat([{ number: n, size: buf.length, sha, etag: put.etag }]);
    await tx.run('UPDATE upload_session SET received_json = ?, updated_at = ? WHERE id = ?', [js(next), nowStr(), s.id]);
  });
  return { part: n, size: buf.length, sha256: sha, duplicate };
}

async function readBodyBuffer(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) {
      req.destroy();
      throw badRequest(`分片实际字节 ${total} 超过该片允许的上限 ${maxBytes}，请检查分片大小设置`);
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks, total);
}

/** 合并：分片必须齐全，合并后复核总字节数；分片内容已由清单身份与逐片 SHA 保证。 */
export async function completeUploadSession({ id, actorId, ip = '' }) {
  const s = await db.get('SELECT * FROM upload_session WHERE id = ?', [clean(id, 64)]);
  if (!s) throw notFound('上传会话不存在或已清理');
  if (s.status === 'merged') return { ...await getUploadSession(s.id), already: true };
  /* M-04（交叉审查）：重复点击"完成"或网络重试会并发进到这里。原先只有入口一次快照判断，
     两个请求都能通过，随后同时 mpComplete——本地驱动会并发写临时文件/改名/删目录，
     对象存储驱动会让第二个收到无意义错误，界面看到 500。
     现在用 CAS 认领：把状态从 uploading 抢成 merging，只有抢到的那一个执行合并。
     merging 是过渡态；进程在中途被杀会留下它，超过 60 秒允许重新认领（否则这条会话永远卡死）。 */
  const mergingLongAgo = s.status === 'merging'
    && (Date.now() - Date.parse(String(s.updated_at || '').replace(' ', 'T')) > 60000);
  if (s.status !== 'uploading' && !mergingLongAgo) throw conflict(`上传会话当前是「${s.status}」，无法合并`);
  if (actorId && s.created_by && clean(actorId, 64) !== s.created_by) throw forbidden('只能完成自己发起的上传会话');

  const storage = await getStorage();
  /* M-04R（复审）：进程在"mpComplete 成功、状态写 merged 之前"被杀，会留下 merging，
     而本地驱动此时已经把分片删了——重试会先撞"缺片"分支，会话永远卡在 merging。
     恢复办法：先看最终包在不在、大小对不对；对得上就直接补记 merged，对不上才允许重新合并。 */
  if (mergingLongAgo) {
    const key = pkgKey(s.id);
    const exists = await storage.size(key).catch(() => 0);
    if (exists && exists === Number(s.size_bytes)) {
      await db.run("UPDATE upload_session SET status='merged', error=NULL, updated_at=? WHERE id=? AND status='merging'",
        [nowStr(), s.id]);
      return { ...await getUploadSession(s.id), already: true, recovered: true };
    }
  }
  const got = await storage.mpParts(pkgKey(s.id), s.upload_id).catch(() => []);
  const have = new Set(got.map(g => Number(g.number)));
  const missing = [];
  for (let i = 1; i <= Number(s.chunk_total); i++) if (!have.has(i)) missing.push(i);
  if (missing.length) {
    throw conflict(`还有 ${missing.length} 个分片未到位，无法合并`, { missing: missing.slice(0, 50), chunk_total: Number(s.chunk_total) });
  }
  /* 已收分片以**对象存储的分片列表**为准：received_json 只是本地缓存的 etag 回执。
     前端并发传片时"读改写 received_json"必然丢更新（浏览器实测：并发 3 传 7 片只留 4 条），
     若拿它当合并清单就会静默合出半个包。清单缺失不再阻断合并，缺哪个由下面的 missing 判定。 */
  const etagOf = new Map(j(s.received_json, []).map(r => [Number(r.number), r.etag]));
  const parts = [...have].sort((a, b) => a - b).map(number => {
    const g = got.find(x => Number(x.number) === number);
    return { number, size: Number(g?.size || 0), etag: g?.etag || etagOf.get(number) || null };
  });
  if (!parts.length) throw conflict('分片清单为空，无法合并；请重新上传该包');
  if (storage.driver !== 'local' && parts.some(p => !p.etag)) {
    throw conflict('部分分片缺少对象存储回执（etag），无法合并；请重传这些分片后再试');
  }

  /* CAS 认领**放在所有可预期拒绝之后**：缺片、清单为空、etag 缺失这些分支都在下面提前抛错，
     若先抢状态再抛错，会话就会卡在 merging（后续分片与重试全 409）。
     只有确定要真正合并时，才把状态从 uploading 抢成 merging，抢不到说明另一个请求正在合并。 */
  /* 乐观锁必须带 updated_at：只写 `WHERE status='merging'` 时，60 秒后的两个请求都能"认领成功"
     （复审实测两条连续更新都返回 changes:1），等于没有互斥。 */
  const claim = await db.run("UPDATE upload_session SET status='merging', updated_at=? WHERE id=? AND status=? AND updated_at=?",
    [nowStr(), s.id, s.status, s.updated_at]);
  if (Number(claim?.changes || 0) !== 1) {
    const cur = await db.get('SELECT status FROM upload_session WHERE id = ?', [s.id]);
    if (cur?.status === 'merged') return { ...await getUploadSession(s.id), already: true };
    throw conflict('另一个请求正在合并这个上传会话，请稍候再试');
  }
  try {
    await storage.mpComplete(pkgKey(s.id), s.upload_id, parts);
  } catch (e) {
    /* 合并本身失败（分片损坏/驱动报错）：把过渡态放回去，让用户可以直接重试合并 */
    await db.run("UPDATE upload_session SET status='uploading', updated_at=? WHERE id=? AND status='merging'",
      [nowStr(), s.id]).catch(() => {});
    throw e;
  }
  const size = await storage.size(pkgKey(s.id));
  if (size !== Number(s.size_bytes)) {
    await storage.remove(pkgKey(s.id));
    await db.run("UPDATE upload_session SET status='failed', error=?, updated_at=? WHERE id=?",
      [`合并后字节数不符（期望 ${s.size_bytes}，实得 ${size}），请重传`, nowStr(), s.id]);
    throw conflict(`合并后校验不通过：期望 ${s.size_bytes} 字节，实得 ${size} 字节，已丢弃该包，请重新上传`);
  }
  await db.run("UPDATE upload_session SET status='merged', updated_at=? WHERE id=?", [nowStr(), s.id]);
  await auditUpload(actorId, 'upload.complete', s, { size_bytes: size, parts: parts.length }, ip);
  return { ...await getUploadSession(s.id), size_verified: size === Number(s.size_bytes) };
}

export async function abortUploadSession({ id, actorId, ip = '' }) {
  const s = await db.get('SELECT * FROM upload_session WHERE id = ?', [clean(id, 64)]);
  if (!s) throw notFound('上传会话不存在或已清理');
  if (actorId && s.created_by && clean(actorId, 64) !== s.created_by) throw forbidden('只能取消自己发起的上传会话');
  const storage = await getStorage();
  try {
    if (s.upload_id && s.status === 'uploading') await storage.mpAbort(pkgKey(s.id), s.upload_id);
    if (s.package_key) await storage.remove(s.package_key);
  } catch { /* 已清理则视为成功 */ }
  await db.run("UPDATE upload_session SET status='cancelled', updated_at=? WHERE id=?", [nowStr(), s.id]);
  await auditUpload(actorId, 'upload.abort', s, {}, ip);
  return { cancelled: true, id: s.id };
}

/**
 * 删除届次时清理其上传会话与暂存包。
 * 这里只管"会话记录 + 已合并的包"；**在途的分块上传由 `batch-delete.mjs` 在删行之前抄下
 * upload_id 再逐个 mpAbort**——本函数拿不到那个时机（行已经删了），所以它单独调用会留下
 * 无人认领却持续计费的孤儿分片。留着这个函数就是为了提醒：清暂存包不等于清分块上传。
 */
export async function purgeBatchUploads(batchId) {
  const rows = await db.all('SELECT id, upload_id, package_key, status FROM upload_session WHERE batch_id = ?', [batchId]);
  const storage = await getStorage();
  let removed = 0;
  for (const s of rows) {
    try { if (s.upload_id && s.status === 'uploading') await storage.mpAbort(pkgKey(s.id), s.upload_id); } catch { /* 忽略 */ }
    try { if (s.package_key) await storage.remove(s.package_key); removed += 1; } catch { /* 忽略 */ }
  }
  await db.run('DELETE FROM upload_session WHERE batch_id = ?', [batchId]);
  return { sessions: rows.length, packages_removed: removed };
}

/**
 * 上传通道的留痕。
 *
 * `ip` 必须由调用方（路由）传进来：这张表的统一口径是"谁、在哪个来源地址上做了这件事"
 * （等保二级"安全审计"事后追查最常用的两列），少一列就查不回那一步。
 * 早先这里恒写空串——上传建号、合并、中止三类留痕全都没有来源地址，
 * 而日志页与审计导出照单显示"来源 —"，管理员看不出是谁的哪台机器传的。
 */
async function auditUpload(actorId, action, s, detail, ip = '') {
  const acc = actorId ? await db.get('SELECT id, role, name FROM account WHERE id = ?', [actorId]) : null;
  await db.run(
    `INSERT INTO audit_log (id, batch_id, actor_id, actor_role, action, object_type, object_id, object_label, detail_json, ip, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [newId(), s.batch_id, actorId || null, acc?.role || 'system', action, 'upload_session', s.id, s.file_name || '', js(detail), clean(ip, 64) || '', nowStr()],
  );
}
