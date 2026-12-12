import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import config from '../config.mjs';
import { db, closeForSwap, reopenDb, migrate, dbStats } from '../db/index.mjs';
import { bootstrap } from '../db/bootstrap.mjs';
import { badRequest, conflict, notFound, assert, isUniqueClash } from '../lib/errors.mjs';
import { clean, newId, nowStr, toInt, toNum, j, js, parseStr } from '../lib/util.mjs';
import { openBackupStore, backupKey } from '../lib/backup-store.mjs';
import { getStorage } from '../lib/storage.mjs';
import { runtimeStats } from '../lib/metrics.mjs';
import { invalidate as invalidateAuthz } from '../lib/authz-cache.mjs';
import { diskUsage, fits, lowWatermark } from '../lib/disk.mjs';
import { BACKUP_PLAN_DEFAULTS, backupCapability, describeCapability, isOn, nextRunAt, dayKeyOf } from './backup-plan.mjs';
/* 范围与校验结论的中文只认 states 那一份字典：备份页的结论句与清单、导出用的是同一套说法 */
import { BACKUP_SCOPE, BACKUP_VERIFY } from './states.mjs';

/**
 * 系统级备份与恢复。
 *
 * 一份备份 = 备份仓里 `backups/<备份号>/` 下的一组对象：
 *   database.sqlite / database.sql    数据库快照（SQLite 用 VACUUM INTO 在线取一致性快照；MySQL 生成逻辑 SQL）
 *   materials/<原存储键>               scope=full 时把每个材料对象（含历史版本）也搬一份，回退才完整
 *   manifest.json                     清单：逐文件 size+sha256、各表行数、环境信息、发现的问题
 *
 * 三条刻意的设计取舍：
 * 1) **"备份成功"不等于"能拿去恢复"**。写完立刻自校验（逐文件比字节与指纹，SQLite 快照再开一次跑
 *    integrity_check），校验不过的份在清单上明写"校验不通过"，回退入口直接拒。
 *    材料对象自身内容与库里记录的指纹不一致时，这份备份照样生成（不能因为一个坏文件就让整届次没有退路），
 *    但会把差异列进 issues 并让校验判为不通过——这是发现静默损坏的入口。
 * 2) **一键回退只在做得到安全回滚的环境开**（见 backup-plan.mjs 的 capability）。
 *    能回退时也是"先自动打一份回退前快照，再换，失败就退回去"，绝不裸换文件。
 * 3) **保留策略不动固定份、不动回退前快照、不动正在被某次回退使用的那份。**
 */

const DB_FILE_NAME = { sqlite: 'database.sqlite', mysql: 'database.sql' };
const MANIFEST_NAME = 'manifest.json';
const MATERIAL_DIR = 'materials';
const QUARANTINE = '.quarantine';

/**
 * 给 `GET /api/health` 的一小块备份体检。
 * 为什么值得单独出口：值班看板上最该有的一条是"最近一次成功备份是什么时候、定时还在不在跑"，
 * 而这件事过去只有登录管理员界面才看得到——真出事的时候，人是在监控上先看，不是在后台点。
 * 只给计数与时刻，不给备份号、路径与错误原文（错误原文可能带文件名）。
 * 定时器状态由调用方传进来：`backup-scheduler.mjs` 依赖本模块，反向 import 会绕成环。
 */
export async function healthSnapshot(scheduler = null) {
  const plan = await getPlan();
  /* 各查一条，而不是"取最近 12 条里找"：连着几天失败时，最近的成功会被挤出窗口，
     监控就会在**最该看得见的时候**报"从没备份过"——而那份旧备份恰恰是唯一的还原点。 */
  const ok = await db.all("SELECT COALESCE(finished_at, updated_at, created_at) AS at FROM backup_record"
    + " WHERE status='success' ORDER BY created_at DESC, seq_no DESC, id DESC LIMIT 1", []);
  const bad = await db.all("SELECT COALESCE(finished_at, updated_at, created_at) AS at FROM backup_record"
    + " WHERE status='failed' ORDER BY created_at DESC, seq_no DESC, id DESC LIMIT 1", []);
  const running = await db.get("SELECT COUNT(*) AS c FROM backup_record WHERE status='running'", []);
  return {
    enabled: plan.enabled,
    keep: plan.keep,
    scope: plan.include_materials ? 'full' : 'data',
    store: plan.capability.backup_store,
    auto_restore: plan.capability.auto_restore,
    next_run_at: plan.enabled ? plan.next_run_at : null,
    last_success_at: ok[0]?.at || null,
    last_failed_at: bad[0]?.at || null,
    running: Number(running?.c || 0),
    scheduler,
  };
}

/** 单份备份允许的最大字节数（0 是有效的：等于总开关，迁移窗口里不希望任何备份落盘时用） */
const maxTotalBytes = () => Math.max(0, toInt(config.backup.maxTotalGb, 8)) * 1024 * 1024 * 1024;

/**
 * 备份仓所在分区的体积 + 低水位告警，给清单页与结论句用。
 * 读不到就返回 null——**"读不到"绝不当成"空间不足"**，否则本机开发与测试环境会全体假红
 * （app.mjs 的 /api/health 里同一条纪律，见 lib/disk.mjs 文件头）。
 */
async function diskHealthSnapshot(dir) {
  const d = await diskUsage(dir);
  if (!d) return null;
  const low = lowWatermark(d, config.backup.minFreeGb);
  return { ...d, warning: low?.message || '' };
}
const sqlq = s => String(s).replace(/'/g, "''");

/** 两个实例抢同一天时的数据库报错：判定口径见 lib/errors.mjs 的 isUniqueClash（两种方言写法不同） */
const isDayKeyClash = e => isUniqueClash(e, 'day_key');

/**
 * 把一份备份的内容从仓里清掉。两种仓删法不同，但都必须"删不干净就说出来"：
 *   fs      整前缀目录删掉（连清单外多出来的文件一起收）
 *   object  不扫前缀（列举要翻页、还与材料同桶），按 manifest 记的键逐个删，
 *           外加调用方交来的"已经写了但还没记进 manifest"的键（半途失败的备份正是这种）
 * 返回 `{ removed, left }`：left 非空表示桶里还有残留。库里照样标成已清理（这一份确实不能用了），
 * 但把残留写进说明并在日志里 warn——否则"已清理"就成了假话，而账单是真的。
 */
async function purgeBackupContents(store, id, extraKeys = []) {
  if (store.supportsPrefixRemove) {
    await store.removePrefix(backupKey(id, ''));
    return { removed: -1, left: '' };
  }
  const keys = new Set((extraKeys || []).filter(Boolean).map(String));
  const raw = await store.read(backupKey(id, MANIFEST_NAME)).catch(() => null);
  const m = raw ? j(raw.toString('utf8'), null) : null;
  if (m) {
    if (m.database?.key) keys.add(m.database.key);
    for (const f of m.files || []) keys.add(f.key);
  }
  keys.add(backupKey(id, MANIFEST_NAME));
  const failed = [];
  for (const k of keys) {
    try { await store.remove(k); } catch (e) { failed.push(`${k}（${clean(e?.message || String(e), 60)}）`); }
  }
  /* 清单读不到时，"删了清单那一个键"绝不等于"这一份删干净了"：对象仓不扫前缀，
     数据库快照与全部材料对象还留在桶里继续计费，而界面上写着"已清理"。这种情况必须明说。 */
  const blind = !m && !(extraKeys || []).length;
  if (blind) failed.push('清单不可读：本份在桶里的其余对象未枚举、未删除，需人工按前缀清理');
  return { removed: keys.size - failed.length, left: failed.slice(0, 3).join('、') };
}

/* ================= 计划 ================= */

export async function getPlan(now = new Date()) {
  const row = await db.get('SELECT * FROM backup_plan WHERE id = ?', ['single']);
  const cap = await backupCapability();
  const plan = {
    enabled: row ? isOn(row.enabled) : BACKUP_PLAN_DEFAULTS.enabled,
    at_time: row?.at_time || BACKUP_PLAN_DEFAULTS.at_time,
    keep: row ? toInt(row.keep, BACKUP_PLAN_DEFAULTS.keep) : BACKUP_PLAN_DEFAULTS.keep,
    include_materials: row ? isOn(row.include_materials) : BACKUP_PLAN_DEFAULTS.include_materials,
    saved_at: row?.updated_at || null,
    saved_by: row?.updated_by || null,
    capability: cap,
    capability_text: describeCapability(cap),
  };
  const next = nextRunAt(plan, now);
  plan.next_run_at = next ? nowStr(next) : null;
  plan.next_day_key = next ? dayKeyOf(next) : null;
  return plan;
}

export async function savePlan(body, actorId = null) {
  const at = String(body?.at_time ?? '').trim();
  assert(/^\d{1,2}:\d{2}$/.test(at), '每日触发时刻要写成 HH:mm，例如 03:30');
  const hour = toInt(at.slice(0, at.indexOf(':')), -1);
  const minute = toInt(at.slice(at.indexOf(':') + 1), -1);
  assert(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59, `「${at}」不是有效时刻（小时 0~23、分钟 0~59）`);
  const keep = toNum(body?.keep, null);
  assert(keep !== null && Number.isInteger(keep) && keep >= 1 && keep <= 200, '保留份数必须是 1~200 的整数');
  const cur = await getPlan();
  const flag = (v, d) => (v === undefined ? d : isOn(v));
  const next = {
    enabled: flag(body?.enabled, cur.enabled),
    at_time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    keep,
    include_materials: flag(body?.include_materials, cur.include_materials),
  };
  const same = next.enabled === cur.enabled && next.at_time === cur.at_time && next.keep === cur.keep
    && next.include_materials === cur.include_materials;
  const ts = nowStr();
  if (await db.get('SELECT id FROM backup_plan WHERE id = ?', ['single'])) {
    await db.run('UPDATE backup_plan SET enabled=?, at_time=?, keep=?, include_materials=?, updated_at=?, updated_by=? WHERE id=?',
      [next.enabled ? 1 : 0, next.at_time, next.keep, next.include_materials ? 1 : 0, ts, actorId, 'single']);
  } else {
    await db.run('INSERT INTO backup_plan (id, enabled, at_time, keep, include_materials, updated_at, updated_by) VALUES (?,?,?,?,?,?,?)',
      ['single', next.enabled ? 1 : 0, next.at_time, next.keep, next.include_materials ? 1 : 0, ts, actorId]);
  }
  /* 把保留份数调小，管理员的意思就是"多出来的那些别再占着仓"。
     只等下一次备份才收的话，界面上一边写着"保留 3 份"一边列着 7 份，看着就像没生效——
     所以这里当场按新值清一遍：固定份、回退前快照、正被回退使用的那份照旧一律不动。 */
  let pruned = [];
  if (!same && keep < cur.keep) pruned = await pruneRetention(keep);
  return { plan: await getPlan(), changed: !same, pruned: pruned.length };
}

/* ================= 表与行数（清单来自库本身，不抄第二份表名） ================= */

async function businessTables() {
  if (db.dialect === 'sqlite') {
    return (await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map(r => r.name);
  }
  return (await db.all("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type='BASE TABLE' ORDER BY table_name")).map(r => r.name);
}

async function tableCounts(tables) {
  const out = {};
  for (const t of tables) {
    const wrap = db.dialect === 'mysql' ? `\`${t}\`` : `"${t}"`;
    try {
      out[t] = Number((await db.get(`SELECT COUNT(*) AS c FROM ${wrap}`))?.c || 0);
    } catch { out[t] = null; }         // 表还没建（新库/升级半途）：如实记 null，不谎报 0
  }
  return out;
}

/* ================= 流式搬运与指纹 ================= */

/** 一边搬一边算指纹与字节数：内存只驻留一块，备份体积与进程内存无关 */
function hasher() {
  const h = crypto.createHash('sha256');
  const state = { sha256: null, bytes: 0 };
  return {
    state,
    /* 必须是 async *：写成 async 就是普通异步方法，里面的 yield 直接是语法错误
       （strict 模式下 yield 是保留字），而这正是"流式搬运不落地"的前提 */
    async *pipe(source) {
      for await (const chunk of (typeof source[Symbol.asyncIterator] === 'function' ? source : Readable.from(source))) {
        h.update(chunk);
        state.bytes += chunk.length;
        yield chunk;
      }
      state.sha256 = h.digest('hex');
    },
  };
}

const localFileSha = async p => {
  const h = crypto.createHash('sha256');
  for await (const c of fs.createReadStream(p, { highWaterMark: config.http.streamChunkBytes })) h.update(c);
  return h.digest('hex');
};

/** 把可读流写进材料存储：走分块上传，两种驱动都支持，大文件不进内存 */
async function writeStreamToStorage(storage, key, source) {
  const partSize = Math.max(1024 * 1024, config.upload.chunkMaxBytes);
  const { uploadId } = await storage.mpCreate(key);
  const parts = [];
  let buf = Buffer.alloc(0);
  let n = 0;
  try {
    for await (const chunk of source) {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= partSize) {
        const part = buf.subarray(0, partSize);
        buf = buf.subarray(partSize);
        n += 1;
        const r = await storage.mpPut(key, uploadId, n, part);
        parts.push({ number: n, etag: r.etag, size: part.length });
      }
    }
    if (buf.length) {
      n += 1;
      const r = await storage.mpPut(key, uploadId, n, buf);
      parts.push({ number: n, etag: r.etag, size: buf.length });
    }
    if (!parts.length) {
      await storage.mpAbort(key, uploadId);
      await storage.put(key, Buffer.alloc(0));
      return 0;
    }
    await storage.mpComplete(key, uploadId, parts);
    return parts.reduce((s, p) => s + p.size, 0);
  } catch (e) {
    try { await storage.mpAbort(key, uploadId); } catch { /* 清理失败不掩盖原错误 */ }
    throw e;
  }
}

/* ================= 数据库快照 ================= */

/**
 * SQLite：VACUUM INTO 出的是**一致性**快照，并且它走 db.exec 的串行队列——
 * 不会拷出一个"页写了一半"的文件。产物先落临时文件，再收进备份仓。
 */
async function snapshotSqlite(id, store) {
  /* 中转文件一律落在"与仓同盘"的位置：fs 仓用仓内的 .stage，对象仓没有本地落盘需求，用系统临时目录。
     写成 os.tmpdir() 时，Windows 上项目盘（D:）与临时目录（C:）不同分区，rename 进仓必然 EXDEV，
     每一次备份都会失败——所以这里不给 os.tmpdir() 兜底以外的选择。 */
  const tmp = store.stagePath ? store.stagePath(`taar-backup-${id}.sqlite`)
    : path.join(os.tmpdir(), `taar-backup-${id}.sqlite`);
  await fsp.mkdir(path.dirname(tmp), { recursive: true }).catch(() => {});
  try { fs.rmSync(tmp, { force: true }); } catch { /* 不存在最好 */ }
  try {
    await db.exec(`VACUUM INTO '${sqlq(tmp.replace(/\\/g, '/'))}'`);
    const size = fs.statSync(tmp).size;
    const sha256 = await localFileSha(tmp);
    const rel = backupKey(id, DB_FILE_NAME.sqlite);
    if (store.kind === 'fs') await store.renameFromTo(tmp, rel);
    else {
      await store.write(rel, fs.createReadStream(tmp, { highWaterMark: config.http.streamChunkBytes }));
    }
    return { key: rel, size, sha256 };
  } finally {
    /* 不管成没成都要收掉中转文件：VACUUM 出来的是一份完整副本，留着它等于把整个库又存了一份 */
    try { fs.rmSync(tmp, { force: true }); } catch { /* 删不掉不影响备份本身 */ }
    try { await fsp.rmdir(path.dirname(tmp)); } catch { /* 非空或不存在即跳过 */ }
  }
}

/** 值 → SQL 字面量：恢复脚本要能直接执行，NULL 与字符串必须分得清 */
function sqlLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (Buffer.isBuffer(v)) return `0x${v.toString('hex')}`;
  return `'${String(v).replace(/[\0\\']/g, m => (m === '\0' ? '\\0' : `\\${m}`))}'`;
}

/**
 * MySQL：容器里不保证有 mysqldump，所以自己出逻辑备份。
 * 逐表分批取行转 INSERT，生成器一条一条往外推，内存与库大小无关。
 * 脚本头尾关掉/恢复外键检查——表之间有引用，按名字顺序建表会撞外键。
 */
async function* dumpMysql() {
  const tables = await businessTables();
  yield `-- 教学成果奖网络评审系统 · MySQL 逻辑备份\n-- 生成时间 ${nowStr()}\nSET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS = 0;\n\n`;
  const batch = Math.max(50, toInt(config.backup.dumpBatchRows, 500));
  for (const t of tables) {
    const row = await db.get(`SHOW CREATE TABLE \`${t}\``);
    const ddl = row ? row[Object.keys(row).find(k => /Create Table/i.test(k))] : '';
    yield `-- ---------- ${t} ----------\nDROP TABLE IF EXISTS \`${t}\`;\n${ddl};\n`;
    /* M-31：翻页必须有确定的行序。LIMIT/OFFSET 不带 ORDER BY 时 MySQL 的返回顺序不保证稳定，
       两页之间顺序一变就会漏行/重行——备份是不可信恢复的最后一道防线，行集错一份比没备份更糟。
       有主键 id 的表按 `id > 上一批末尾` 游标翻页；个别没有 id 列的表回退 OFFSET（行序风险自担，但当前业务表全部有 id）。 */
    let keyset = true, lastId = null, offset = 0;
    for (;;) {
      let rows;
      if (keyset) {
        rows = await db.all(`SELECT * FROM \`${t}\` ${lastId === null ? '' : `WHERE \`id\` > ?`} ORDER BY \`id\` LIMIT ${batch}`,
          lastId === null ? [] : [lastId]).catch(() => null);
        if (rows === null) { keyset = false; rows = await db.all(`SELECT * FROM \`${t}\` LIMIT ${batch} OFFSET ${offset}`, []); }
      } else {
        rows = await db.all(`SELECT * FROM \`${t}\` LIMIT ${batch} OFFSET ${offset}`, []);
      }
      if (!rows.length) break;
      const cols = Object.keys(rows[0]);
      for (const r of rows) {
        yield `INSERT INTO \`${t}\` (${cols.map(c => `\`${c}\``).join(',')}) VALUES (${cols.map(c => sqlLiteral(r[c])).join(',')});\n`;
      }
      if (keyset) {
        if (!('id' in rows[0])) keyset = false;
        else lastId = rows[rows.length - 1].id;
      }
      offset += rows.length;
      if (rows.length < batch) break;
    }
    yield '\n';
  }
  yield 'SET FOREIGN_KEY_CHECKS = 1;\n';
}

/* ================= 材料条目 ================= */

/** 备份要带走的材料 = 库里每条版本记录指向的对象（含历史版，这样回退后旧版本还能打开） */
async function materialEntries() {
  const rows = await db.all(
    `SELECT v.storage_key AS key, v.sha256 AS sha256, v.size_bytes AS size, v.id AS version_id
     FROM material_version v JOIN material m ON m.id = v.material_id
     WHERE v.storage_key IS NOT NULL AND v.storage_key <> ''
     ORDER BY v.created_at, v.id`);
  const seen = new Map();
  for (const r of rows) if (!seen.has(r.key)) seen.set(r.key, r);   // 内容寻址下同一个键可被多条版本共用，只搬一次
  return [...seen.values()];
}

/* ================= 建备份 ================= */

let busy = null;      // 同实例绝不允许两份备份叠着跑（重 IO，且会把仓写成一团糊）

export async function createBackup({ kind = 'manual', scope = null, note = '', actorId = null, dayKey = null } = {}) {
  assert(['manual', 'scheduled', 'pre_restore'].includes(kind), `备份来源不正确（${kind}）`);
  const plan = await getPlan();
  const finalScope = scope || (plan.include_materials ? 'full' : 'data');
  assert(['data', 'full'].includes(finalScope), '备份范围只能是「仅数据库」或「数据库 + 材料」');

  if (kind === 'scheduled' && dayKey) {
    const hit = await db.get("SELECT id FROM backup_record WHERE day_key = ? AND status IN ('success','running')", [dayKey]);
    if (hit) return { skipped: true, id: hit.id, reason: `今天（${dayKey}）已经有一份定时备份了，多实例只应生效一份` };
  }
  if (busy) throw conflict(`已经有一份备份正在进行（${busy.kind} · ${busy.scope}，始于 ${busy.started_at}），请等它结束再触发`);

  const store = await openBackupStore();

  const id = newId();
  const ts = nowStr();
  /** 半途失败时要按这些键把已经写进仓的内容清掉：对象仓不能扫前缀，只有调用方知道写了哪些 */
  const writtenKeys = [];
  busy = { id, kind, scope: finalScope, started_at: ts, host: config.instanceId };
  /* 心跳：证明"这一行 running 真的有人在写"。开机收台只回收心跳超龄的或本实例自己的行，
     否则多实例下 B 一发布就会把 A 正在写的备份标失败并按清单删掉它已写好的对象。 */
  let lastBeat = Date.now();
  const beat = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastBeat < Math.max(5000, config.backup.leaseSeconds * 1000 / 3)) return;
    lastBeat = now;
    await db.run('UPDATE backup_record SET heartbeat_at=? WHERE id=?', [nowStr(), id]).catch(() => {});
  };
  let seq = 0;                              // 本次备份的入库顺序号（在事务里定，见下面注释）
  try {
    try {
      /* 顺序号必须在事务里取（与汇总快照同一口径）：created_at 只到秒，同一秒内连打几份时
         保留策略若靠随机 id 排"最近 keep 份"，就会删掉刚备好的那份、留下更旧的一份。 */
      await db.tx(async t => {
        const srow = await t.get('SELECT COALESCE(MAX(seq_no), 0) AS m FROM backup_record');
        seq = Number(srow?.m || 0) + 1;
        await t.run(
          `INSERT INTO backup_record (id, kind, scope, status, store, prefix, db_driver, storage_driver, db_file,
              material_count, material_bytes, total_bytes, verify_status, note, day_key, created_by, created_at, updated_at,
              run_host, heartbeat_at, seq_no)
           VALUES (?,?,?,?,?,?,?,?,?,0,0,0,'unverified',?,?,?,?,?,?,?,?)`,
          [id, kind, finalScope, 'running', store.kind, backupKey(id, ''), db.dialect, config.storage.driver,
            backupKey(id, DB_FILE_NAME[db.dialect] || 'database'), clean(note, 500),
            kind === 'scheduled' ? dayKey : null, actorId, ts, ts, config.instanceId, ts, seq]);
      });
    } catch (ins) {
      /* 多实例同时过了上面那道"今天已有成功份就跳过"的检查时，day_key 的唯一索引是最后一道闸。
         撞上要当"别人已经备过了"处理，不是报错——否则每次定时都会因竞态留下一条中文都不通的失败记录。 */
      if (isDayKeyClash(ins)) {
        return { skipped: true, reason: `今天（${dayKey}）的定时备份已由另一实例落下，本实例跳过` };
      }
      throw ins;
    }

    /* 体积闸放在**动手之前、记账之后**：记录要留下（管理员得知道有人试过、为什么没成），
       但一个字节都不许写、一次上传请求都不许发。放在复制之后有两笔真实代价：对象仓上白跑一趟
       分块上传（请求数与流量都是钱），文件仓上先把整棵临时目录写满再删；而 `BACKUP_MAX_TOTAL_GB=0`
       在文档里写的是"任何备份都不许落盘的总闸"，先写后判等于这句话是假的。
       估算口径：库文件实际大小 + 去重后材料声明字节（库里记的 size_bytes）；估小了还有写完那道复核兜底。 */
    const entries = finalScope === 'full' ? await materialEntries() : [];
    const dbGuess = db.dialect === 'sqlite' && fs.existsSync(config.db.file) ? fs.statSync(config.db.file).size : 0;
    const willBytes = dbGuess + entries.reduce((s, e) => s + Number(e.size || 0), 0);
    if (willBytes > maxTotalBytes()) {
      throw badRequest(`这次备份预计约 ${(willBytes / 1073741824).toFixed(2)}GB，超过单份上限 ${(maxTotalBytes() / 1073741824).toFixed(0)}GB，`
        + '已在一开始就停下（一个字节没写、也没发上传请求）。请改用「仅数据库」范围，或调大 BACKUP_MAX_TOTAL_GB');
    }

    /**
     * 磁盘水位预检（只适用于文件仓；对象仓的空间不归我们管）。
     * 两条分开处理，因为它们的正确做法相反：
     *   · **装不下 = 直接失败**：`VACUUM INTO` 写到一半 ENOSPC 会留下半截快照，
     *     而同一时刻材料上传与审计兜底也在抢最后那点空间，表现为三个互不相关的报错；
     *   · **余量薄 = 告警不拦**：还剩得下这一份时，"没备份"比"备份了但空间紧张"危险得多，
     *     拦下来只会让机器在没有任何还原点的状态下继续跑。告警进日志、进本次返回值，
     *     同时也由 `/api/health` 的 `disk.warning` 长期暴露给外部监控。
     * 读不到水位（平台不支持、路径异常）时两条都跳过，绝不把"读不到"当成"空间不足"。
     */
    if (store.kind === 'fs') {
      const disk = await diskUsage(config.backup.dir);
      const fit = fits(disk, willBytes);
      if (!fit.ok) {
        throw badRequest(`${fit.reason}。请清理 ${config.backup.dir} 里的旧备份（界面「备份与恢复」可删），`
          + '或先确认范围是不是"数据库 + 材料"——材料默认不进每日备份，勾错了会让每份都变成几百 MB');
      }
      const low = lowWatermark(disk, config.backup.minFreeGb);
      if (low) console.warn(`[backup] ${low.message}`);
    }

    /* ① 数据库快照 */
    const counts = await tableCounts(await businessTables());
    let dbEntry;
    if (db.dialect === 'sqlite') dbEntry = await snapshotSqlite(id, store);
    else if (db.dialect === 'mysql') {
      const rel = backupKey(id, DB_FILE_NAME.mysql);
      const h = hasher();
      const r = await store.write(rel, h.pipe(dumpMysql()));
      dbEntry = { key: rel, size: r.size ?? h.state.bytes, sha256: h.state.sha256 };
    } else throw badRequest(`未知数据库驱动：${db.dialect}`);
    writtenKeys.push(dbEntry.key);
    await beat(true);

    /* ② 材料（scope=full） */
    const files = [];
    const issues = [];
    let materialBytes = 0;
    if (finalScope === 'full') {
      const storage = await getStorage();
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          const i = cursor++;
          if (i >= entries.length) return;
          const e = entries[i];
          const got = await storage.stream(e.key);
          if (!got) { issues.push({ key: e.key, why: '库里有这条版本记录，但存储里找不到对应对象' }); continue; }
          const h = hasher();
          const r = await store.write(backupKey(id, `${MATERIAL_DIR}/${e.key}`), h.pipe(got.stream));
          const size = r.size || h.state.bytes;
          files.push({ key: backupKey(id, `${MATERIAL_DIR}/${e.key}`), src: e.key, size, sha256: h.state.sha256 });
          writtenKeys.push(files[files.length - 1].key);
          await beat();                      // 材料可能上千份：每搬若干份报一次"我还活着"
          materialBytes += size;
          /* 指纹对不上有两种：库里记的 sha 与对象实际内容不一致（静默损坏），或当年入库没算 sha（旧数据）。
             前者必须报出来——备份正好是把坏文件又复制一份，不报就等于把损坏藏起来了。 */
          if (e.sha256 && h.state.sha256 && e.sha256 !== h.state.sha256) {
            issues.push({ key: e.key, why: `对象内容与库里记录的指纹不一致（记录 ${String(e.sha256).slice(0, 12)}…，实际 ${String(h.state.sha256).slice(0, 12)}…）` });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, toInt(config.backup.copyConcurrency, 3)) }, worker));
      files.sort((a, b) => (a.key < b.key ? -1 : 1));
    }

    const total = dbEntry.size + materialBytes;
    if (total > maxTotalBytes()) {
      throw badRequest(`这份备份共 ${(total / 1073741824).toFixed(2)}GB，超过单份上限 ${(maxTotalBytes() / 1073741824).toFixed(0)}GB。`
        + '请改用「仅数据库」范围，或先把材料分批备份（BACKUP_MAX_TOTAL_GB）');
    }

    /* ③ 清单 */
    const manifest = {
      schema: 1, created_at: ts, kind, scope: finalScope,
      app: {
        name: '教学成果奖网络评审系统', db_driver: db.dialect, storage_driver: config.storage.driver,
        backup_store: store.kind, build: process.env.APP_BUILD_ID || '',
      },
      database: dbEntry, files, counts, issues,
    };
    const manBuf = Buffer.from(JSON.stringify(manifest, null, 1), 'utf8');
    writtenKeys.push(backupKey(id, MANIFEST_NAME));
    await store.writeBuf(backupKey(id, MANIFEST_NAME), manBuf);
    await beat(true);

    await db.run(`UPDATE backup_record SET status='success', db_file=?, db_bytes=?, db_sha256=?, material_count=?,
        material_bytes=?, total_bytes=?, counts_json=?, note=?, updated_at=?, finished_at=? WHERE id=?`,
      [dbEntry.key, dbEntry.size, dbEntry.sha256, files.length, materialBytes, total + manBuf.length,
        js(manifest.counts), clean(note, 500), nowStr(), nowStr(), id]);

    /* ④ 写完立刻自校验；⑤ 再按保留策略清理旧份 */
    const verify = await verifyBackup(id);
    const pruned = await pruneRetention(plan.keep, id);
    return {
      id, kind, scope: finalScope, status: 'success', created_at: ts,
      bytes: total + manBuf.length, db_bytes: dbEntry.size, materials: files.length, material_bytes: materialBytes,
      counts: manifest.counts,
      verify: verify.status, verify_message: verify.message, issues, pruned,
    };
  } catch (e) {
    const msg = clean(e?.message || String(e), 480);
    let left = '';
    try {
      /* 失败的定时份不能占着 day_key：占住之后今天每一次重试都会撞唯一索引，
         于是"一次偶发失败"变成"整天再没备份、而且错误信息是一句数据库原始报错"。
         清掉 day_key、把失败记录留在名单里（时间戳就是它发生的那一刻），下一轮才谈得上重试。 */
      await db.run("UPDATE backup_record SET status='failed', error=?, day_key=NULL, updated_at=?, finished_at=? WHERE id=?",
        [msg, nowStr(), nowStr(), id]);
      left = (await purgeBackupContents(store, id, writtenKeys)).left;
      if (left) console.warn(`[backup] 备份仓里可能残留这份半途失败的内容，需要人工清理：${left}`);
    } catch { /* 善后失败不掩盖原始错误 */ }
    if (e?.status) throw e;
    throw conflict(`备份失败：${msg}${left ? `（另有备份仓残留待清理：${left.slice(0, 80)}）` : ''}`);
  } finally {
    if (busy && busy.id === id) busy = null;
  }
}

/* ================= 完整性校验 ================= */

/**
 * 校验问三件事：清单里每个文件都在吗、字节数与指纹对得上吗、数据库快照自己打得开吗。
 * 文件仓还扫一遍目录，把"清单外多出来的文件"也报出来（被人塞东西或上次没清干净都会露出来）。
 */
export async function verifyBackup(id) {
  const rec = await db.get('SELECT * FROM backup_record WHERE id = ?', [id]);
  if (!rec) throw notFound('备份不存在');
  if (rec.status === 'deleted') throw conflict('这份备份已被清理，仓里已经没有内容了');
  const store = await openBackupStore();
  const raw = await store.read(backupKey(id, MANIFEST_NAME));
  if (!raw) return markAndReturn(id, 'bad', '清单文件 manifest.json 在备份仓里找不到，这份备份不可用', { message: '清单文件缺失' });
  let manifest;
  try { manifest = JSON.parse(raw.toString('utf8')); } catch (e) {
    return markAndReturn(id, 'bad', `清单不是合法 JSON：${e.message}`, { message: '清单解析失败' });
  }
  const listed = [manifest.database, ...(manifest.files || [])].filter(Boolean);
  const missing = [];
  const mismatched = [];
  for (const f of listed) {
    const s = await store.size(f.key);
    if (!s) { missing.push(f.key); continue; }
    if (Number.isFinite(f.size) && s !== f.size) { mismatched.push({ key: f.key, why: `字节数应为 ${f.size}，实际 ${s}` }); continue; }
    if (f.sha256) {
      const sha = await store.sha256(f.key);
      if (sha !== f.sha256) mismatched.push({ key: f.key, why: `指纹不一致（清单 ${String(f.sha256).slice(0, 12)}…，实际 ${String(sha || '').slice(0, 12)}…）` });
    }
  }
  const extras = [];
  const all = await store.list(backupKey(id, ''));
  if (all) {
    const want = new Set(listed.map(f => f.key));
    want.add(backupKey(id, MANIFEST_NAME));
    for (const f of all) if (!want.has(f.key)) extras.push(f.key);
  }
  /* SQLite 快照直接开一次跑 integrity_check——这是对"能不能拿去恢复"最直接的证据 */
  let dbCheck = null;
  if (manifest.app?.db_driver === 'sqlite' && store.kind === 'fs') {
    const p = path.join(store.location, manifest.database.key);
    if (fs.existsSync(p)) {
      const { DatabaseSync } = await import('node:sqlite');
      let probe = null;
      try {
        probe = new DatabaseSync(p, { readOnly: true });
        const r = probe.prepare('PRAGMA integrity_check').get();
        const verdict = Object.values(r || {})[0];
        dbCheck = verdict === 'ok' ? { ok: true } : { ok: false, why: `integrity_check 返回 ${JSON.stringify(r).slice(0, 120)}` };
      } catch (e) {
        dbCheck = { ok: false, why: `快照打不开：${e.message}` };
      } finally { try { probe?.close(); } catch { /* 已关就忽略 */ } }
    } else dbCheck = { ok: false, why: '快照文件不在仓里' };
  }

  const problems = [];
  if (missing.length) problems.push(`${missing.length} 个文件缺失`);
  if (mismatched.length) problems.push(`${mismatched.length} 个文件与清单不一致`);
  if (extras.length) problems.push(`清单外多出 ${extras.length} 个文件`);
  if ((manifest.issues || []).length) problems.push(`库里记录的材料指纹有 ${manifest.issues.length} 处对不上`);
  if (dbCheck && !dbCheck.ok) problems.push('数据库快照自检未通过');
  const detail = [
    ...problems,
    missing.length ? `缺失：${missing.slice(0, 3).join('、')}${missing.length > 3 ? '…' : ''}` : '',
    mismatched.length ? `不一致：${mismatched.slice(0, 3).map(m => `${m.key}（${m.why}）`).join('；')}` : '',
    dbCheck && !dbCheck.ok ? dbCheck.why : '',
  ].filter(Boolean).join('；');
  const message = problems.length ? detail : `清单内 ${listed.length} 个文件逐个核对通过${dbCheck?.ok ? '，数据库快照 integrity_check 通过' : ''}`;
  return markAndReturn(id, problems.length ? 'bad' : 'ok', clean(message, 480),
    { files: listed.length, missing, mismatched, extras, db_check: dbCheck, issues: manifest.issues || [] });
}

async function markAndReturn(id, status, message, extra) {
  await db.run('UPDATE backup_record SET verify_status=?, verify_message=?, verify_at=?, updated_at=? WHERE id=?',
    [status, clean(message, 480), nowStr(), nowStr(), id]);
  return { status, message, checked_at: nowStr(), ...extra };
}

/* ================= 列表与详情 ================= */

const shape = r => ({
  id: r.id, kind: r.kind, scope: r.scope, status: r.status, store: r.store,
  db_driver: r.db_driver, storage_driver: r.storage_driver,
  db_bytes: Number(r.db_bytes || 0), material_count: Number(r.material_count || 0),
  material_bytes: Number(r.material_bytes || 0), total_bytes: Number(r.total_bytes || 0),
  verify_status: r.verify_status, verify_at: r.verify_at, verify_message: r.verify_message,
  pinned: Number(r.pinned || 0) === 1, note: r.note, error: r.error, day_key: r.day_key,
  created_at: r.created_at, finished_at: r.finished_at,
});

/**
 * 一句结论：把"现在这套备份到底安不安全"说明白。
 * 页面上那六个数字是给会看的人核对的，但教研科多数时候只想知道"要不要我现在做点什么"，
 * 所以判定放在服务端（依据与阈值只此一份，界面不再自己算一遍），界面只照抄结论与原因。
 * 判定顺序按"最要命的先说"：从没成功过 > 最新一次是失败 > 太久没成功 > 定时没开 > 内容或回退能力有隐患。
 */
function verdictOf({ plan, stats, latest, capability, disk = null }) {
  const HOUR = 3600000;
  /* parseStr 对空值与解不开的值都给 null（不再混返 Invalid Date），这里必须自己判一下：
     直接 `.getTime()` 会在 null 上抛 TypeError，把"健康检查"这种只读接口打成 500。 */
  const lastOk = parseStr(stats.last_success_at);
  const ageHours = lastOk
    ? Math.floor((Date.now() - lastOk.getTime()) / HOUR) : null;
  /* 定时开启时"每天该有一次"，容忍 26 小时抖动；停用则以手动节奏为准，不做时限判断 */
  const dueHours = plan.enabled ? 26 : null;
  const failedAfterOk = stats.last_failed && (!stats.last_success_at || stats.last_failed.at > stats.last_success_at);
  const bits = [];
  let level = 'ok';

  if (!stats.last_success_at) {
    level = 'danger';
    bits.push('还没有过一次成功备份，一旦库或材料出问题无处可回退——请立刻点「立即备份」做第一份');
  } else if (failedAfterOk) {
    level = 'danger';
    bits.push(`最近一次备份失败（${fmtHM(stats.last_failed.at)}），此后没有新的成功备份；能回退的仍是 ${fmtHM(stats.last_success_at)} 那一份`);
  } else if (dueHours && ageHours > dueHours) {
    level = 'warn';
    bits.push(`距今已 ${ageHours} 小时没有成功备份（定时是每日 ${plan.at_time}），请先手动补一份`);
  } else if (!plan.enabled) {
    level = 'warn';
    bits.push('定时备份已停用，系统不会自己备份，需要记得手动做');
  }
  if (stats.last_success_at && level !== 'danger' && dueHours === null) {
    bits.push(`最近一次成功备份在 ${fmtHM(stats.last_success_at)}`);
  } else if (stats.last_success_at) {
    bits.push(`最近一次成功备份在 ${fmtHM(stats.last_success_at)}${latest ? `（${BACKUP_SCOPE[latest.scope] || latest.scope}${Number(latest.material_count) ? ` · ${latest.material_count} 份材料` : ' · 不含材料'}）` : ''}`);
  }
  if (latest && latest.status === 'success' && latest.verify_status && latest.verify_status !== 'ok') {
    if (level === 'ok') level = 'warn';
    bits.push(`但那份备份的完整性校验是「${BACKUP_VERIFY[latest.verify_status] || latest.verify_status}」，建议先校验一次再用它回退`);
  }
  if (capability && capability.auto_restore === false) {
    if (level === 'ok') level = 'warn';
    bits.push('本环境不支持一键回退，真要恢复时得手工换库文件（详见部署文档）');
  }
  if (plan.enabled && level === 'ok') bits.push(`每日 ${plan.at_time} 自动备份、保留最近 ${plan.keep} 份`);
  /* 磁盘水位：这是"下一个会坏的东西"，必须进结论句，而不是等人去翻 /api/health。
     装不下时备份自己会失败（见 createBackup 的预检），这里说的是"还没满但已经很薄"的窗口。 */
  if (disk && disk.warning) {
    if (level === 'ok') level = 'warn';
    bits.push(disk.warning);
  }
  /**
   * 材料不在每日备份里，是**口径**而不是故障，所以不抬等级（天天黄牌只会让人忽略黄牌）。
   * 但这句话必须出现在结论里：管理员点了「仅数据库」之后最容易产生的误解是"整套系统都备走了"，
   * 于是真出事时才发现 PDF 无处可取。这里给的是可执行的下一步，不是提醒小心。
   */
  if (plan && plan.include_materials === false && capability && capability.backup_store === 'fs') {
    bits.push('范围=仅数据库：评审材料（PDF）不在每日备份里，请用服务器快照或单独同步 storage/ 目录（本环境能力那一栏有现成命令）');
  }
  return { level, text: bits.join('；'), age_hours: ageHours };
}
const fmtHM = s => String(s || '').slice(5, 16);

export async function listBackups({ limit = 80 } = {}) {
  const rows = await db.all('SELECT * FROM backup_record ORDER BY created_at DESC, seq_no DESC, id DESC LIMIT ?',
    [Math.max(1, toInt(limit, 80))]);
  const plan = await getPlan();
  const alive = rows.filter(r => r.status !== 'deleted');
  const ok = alive.filter(r => r.status === 'success');
  /* 最近一次成功/失败各查一条：只看这一页会在"连续失败很多天"时把唯一还能用的还原点
     与"其实曾经备份成功过"这个事实一起藏掉——那正是管理员最需要看到的两件事。 */
  const lastOk = await db.get("SELECT COALESCE(finished_at, created_at) AS at FROM backup_record"
    + " WHERE status='success' ORDER BY created_at DESC, seq_no DESC, id DESC LIMIT 1", []);
  const lastFailed = await db.get("SELECT COALESCE(updated_at, created_at) AS at, error FROM backup_record"
    + " WHERE status='failed' ORDER BY created_at DESC, seq_no DESC, id DESC LIMIT 1", []);
  const stats = {
    total: alive.length,
    success: ok.length,
    running: alive.filter(r => r.status === 'running').length,
    failed: alive.filter(r => r.status === 'failed').length,
    bytes: ok.reduce((s, r) => s + Number(r.total_bytes || 0), 0),
    last_success_at: lastOk?.at || null,
    last_failed: lastFailed?.at ? { at: lastFailed.at, error: lastFailed.error } : null,
    keep: plan.keep,
    next_run_at: plan.enabled ? plan.next_run_at : null,
  };
  /* 结论所依据的"最近那份可用的备份"必须单独取：这一页清单可能整页都是失败或已清理的行，
     而能不能回退看的是库里最新的那份成功记录 */
  const latest = await db.get("SELECT id, created_at, scope, total_bytes, verify_status, material_count FROM backup_record"
    + " WHERE status='success' ORDER BY created_at DESC, seq_no DESC, id DESC LIMIT 1", []);
  const disk = plan.capability?.backup_store === 'fs' ? await diskHealthSnapshot(config.backup.dir) : null;
  return {
    backups: rows.map(shape),
    plan,
    /* 回退历史与备份清单一起返回：一次回退失败并自动退回原状，绝不能只在库里记一笔而界面看不见 */
    restores: (await db.all('SELECT * FROM restore_job ORDER BY created_at DESC LIMIT 8', [])).map(x => ({
      id: x.id, backup_id: x.backup_id, pre_restore_id: x.pre_restore_id, status: x.status,
      rolled_back: Number(x.rolled_back || 0) === 1, message: x.message, error: x.error, created_at: x.created_at, finished_at: x.finished_at,
    })),
    stats,
    /* 磁盘水位只在文件仓有意义（对象仓的空间不归我们管）；读不到就 null，界面不显示这一行 */
    disk,
    verdict: verdictOf({ plan, stats, latest, capability: plan.capability, disk }),
    running: currentRun(),
  };
}

export async function backupDetail(id) {
  const rec = await db.get('SELECT * FROM backup_record WHERE id = ?', [id]);
  if (!rec) throw notFound('备份不存在');
  const store = await openBackupStore();
  const raw = await store.read(backupKey(id, MANIFEST_NAME));
  const manifest = raw ? j(raw.toString('utf8'), null) : null;
  if (manifest && manifest.counts) manifest.counts_now = await tableCounts(Object.keys(manifest.counts));
  return { ...shape(rec), manifest, location: `${store.kind}:${backupKey(id, '')}` };
}

/* ================= 单件取回（把备份下载到本地） ================= */

/** 下载文件名里的时间戳：与导出中心同一口径（`YYYYMMDDHHMMSS`），带上分隔符会在文件名里变成空格 */
const fileStamp = s => String(s || '').replace(/[-: ]/g, '').slice(0, 14);

/**
 * 取一份备份里的**一个对象**用于下载，返回能直接 pipe 给响应的流（两种仓都走 `store.stream`，
 * GB 级的材料件也只驻留读写高水位那点缓冲，不进内存）。
 *
 * 三条判据都是"宁可拦下来，也不发一份看着能用、其实救不了命的件"：
 *   1) 只有 `status='success'` 的份有完整内容；running / failed / deleted 各回一句为什么不行。
 *   2) **对象键只由服务端按记录与清单派生**：客户端能选的只有"哪一类"（数据库快照 / 指纹清单 /
 *      第几份材料）和材料序号，传不进任何路径片段。仓里的键长什么样是写入侧定的（见 createBackup），
 *      让请求方拼路径等于把 `..` 递到备份仓门口。
 *   3) 发出去前先比大小：与清单记录不符说明仓里这一件已经变了（被删、被截、盘满写坏），
 *      下载下来只会得到一个名叫"备份"的坏文件，所以当场拒绝并指人去点「校验」。
 *      指纹不在服务端重算一遍（GB 级件要整读），清单里本来就有 `sha256`，随响应头
 *      `X-Backup-Sha256` 原样下发，本地拿 `sha256sum` 对一下即可。
 *
 * @param {string} id 备份号
 * @param {'database'|'manifest'|'material'} what 要哪一类
 * @param {string|number|null} rawIndex what='material' 时是清单里的第几条（0 起）
 * @returns {{stream, size:number, name:string, key:string, sha256:string, what:string, store:string}}
 */
export async function backupObjectForDownload(id, what = 'database', rawIndex = null) {
  const rec = await db.get('SELECT * FROM backup_record WHERE id = ?', [id]);
  if (!rec) throw notFound('备份不存在');
  if (rec.status !== 'success') {
    throw conflict(rec.status === 'running' ? '这份备份还在生成中，等它结束再下载'
      : rec.status === 'failed' ? '这份备份生成失败，仓里没有完整内容，不能下载'
        : '这份备份已按保留策略清理，仓里已经没有内容了');
  }
  assert(['database', 'manifest', 'material'].includes(what), `要下载的备份件只能是数据库快照、指纹清单或材料（当前是「${clean(what, 20)}」）`);
  const bak = await openBackupStore();
  const stamp = `${fileStamp(rec.created_at)}-${String(rec.id).slice(0, 8)}`;
  let key = '', name = '', expectSize = 0, expectSha = '';

  if (what === 'database') {
    key = rec.db_file || backupKey(id, DB_FILE_NAME[rec.db_driver] || DB_FILE_NAME.sqlite);
    expectSize = Number(rec.db_bytes || 0);
    expectSha = rec.db_sha256 || '';
    name = `taar-backup-${stamp}-${path.posix.basename(key)}`;
  } else if (what === 'manifest') {
    key = backupKey(id, MANIFEST_NAME);
    name = `taar-backup-${stamp}-${MANIFEST_NAME}`;
  } else {
    const raw = await bak.read(backupKey(id, MANIFEST_NAME));
    const mf = raw ? j(raw.toString('utf8'), null) : null;
    const files = mf?.files;
    if (!Array.isArray(files)) throw notFound('这份备份的指纹清单读不出来，无法按清单定位材料件。请先点「校验」');
    const idx = Number(rawIndex);
    assert(rawIndex !== null && rawIndex !== undefined && String(rawIndex) !== '',
      '下载材料件要带清单行号（`?index=`，从 0 起）');
    assert(Number.isInteger(idx) && idx >= 0, '材料序号要是不带小数的非负整数（清单里的行号，从 0 起）');
    if (idx >= files.length) throw notFound(`这份备份的清单里只有 ${files.length} 份材料，没有第 ${idx + 1} 份`);
    const f = files[idx];
    key = String(f.key || backupKey(id, `${MATERIAL_DIR}/${f.src}`));
    expectSize = Number(f.size || 0);
    expectSha = f.sha256 || '';
    /* 名字带上清单行号：清单是按键排序的，只有序号能对上界面上那一行 */
    name = `taar-backup-${stamp}-material-${String(idx + 1).padStart(3, '0')}-${path.posix.basename(String(f.src || f.key || 'file'))}`;
  }

  /* 先问仓里的真实大小（文件仓 stat、对象仓 HEAD），再与清单/记录比：
     `stream()` 的 sizeHint 只是"告诉驱动整份有多长"，不能反过来拿它当校验值——
     对象仓会把你给的长度原样报回来，等于自己跟自己对账，截断件照样会被放行。 */
  let actual = 0;
  try { actual = Number(await bak.size(key)) || 0; } catch { actual = 0; }
  if (expectSize && actual && actual !== expectSize) {
    throw conflict(`这一件在仓里的实际大小是 ${actual} 字节，与清单记录的 ${expectSize} 字节不一致——`
      + '下载下来也不能用来恢复。请先点「校验」看这一份还差什么，必要时重新打一份');
  }
  const known = actual || Number(expectSize || 0);
  const got = await bak.stream(key, known || null);
  if (!got) throw notFound('备份仓里找不到这个对象：文件可能已被清理，或这份备份当初就没写全。请先点「校验」，必要时重新备份');
  const streamed = Number(got.size || 0);
  /* 文件仓会给出自己的 stat 值、对象仓按 sizeHint 报；两处再对一次，防取流期间对象被换掉 */
  if (expectSize && streamed && streamed !== expectSize) {
    throw conflict(`这一件在仓里的实际大小是 ${streamed} 字节，与清单记录的 ${expectSize} 字节不一致——`
      + '下载下来也不能用来恢复。请先点「校验」看这一份还差什么，必要时重新打一份');
  }
  /* 两边都给不出可信长度时返回 0：路由据此不写 Content-Length（走分块传输），
     也不拿"区间末端"那种猜值冒充整份大小 */
  const size = streamed || known || 0;
  return { stream: got.stream, size, name, key, sha256: expectSha, what, store: bak.kind };
}

/* ================= 保留策略与删除 ================= */

/**
 * 保留最近 keep 份成功备份；固定份、回退前快照、正被回退使用的那份不自动清理。
 *
 * 但"不自动清理"原先是**无界的**：`pinned` 与 `pre_restore` 两类永远不出队，
 * 而每次一键回退都会自动多打一份含材料的回退前快照——一台单机上演练几次、
 * 或把固定当存档用几个月，备份仓就能悄悄堆出十几份，`BACKUP_KEEP=3` 对它们一点办法没有，
 * 最后撑满磁盘（而盘满会让写库、上传、备份同时失败）。
 * 现在给一个保护份上限 `BACKUP_PROTECTED_KEEP`（默认 6，0 = 不限、回到旧行为）：
 *   · 只统计"已经落在 keep 窗口之外"的保护份，**最近 keep 份永不被动**；
 *   · 超上限时从最旧的保护份开始淘汰，并在说明里写明"因保护份超出上限被清理"，
 *     不让人事后猜这份是怎么没的；
 *   · 正被回退流程引用的那份（`protectId` / `restore_job` 进行中）任何情况下都不动。
 */
export async function pruneRetention(keep, protectId = null) {
  const rows = await db.all("SELECT id, pinned, kind, status, total_bytes FROM backup_record WHERE status='success' ORDER BY created_at DESC, seq_no DESC, id DESC", []);
  const active = (await db.all("SELECT backup_id FROM restore_job WHERE status IN ('pending','applying_db','applying_materials','verifying')"))
    .map(r => r.backup_id);
  const victims = [];
  const protectedBeyond = [];      // keep 窗口之外的保护份（固定份 / 回退前快照）
  rows.forEach((r, i) => {
    if (i < keep) return;
    if (Number(r.pinned || 0) === 1 || r.kind === 'pre_restore') {
      if (r.id !== protectId && !active.includes(r.id)) protectedBeyond.push(r.id);
      return;                    // 固定份与回退前快照不进常规清理，交给下面的上限管
    }
    if (r.id === protectId || active.includes(r.id)) return;
    victims.push({ id: r.id, why: '超出保留份数' });
  });
  const cap = Math.max(0, toInt(config.backup.protectedKeep, 6));
  if (cap > 0 && protectedBeyond.length > cap) {
    /* protectedBeyond 是按"从新到旧"排好的，取超出上限的尾部（= 最旧的那些） */
    for (const id of protectedBeyond.slice(cap)) victims.push({ id, why: '固定份与回退前快照超出保护上限' });
  }
  const store = await openBackupStore();
  const removed = [];
  for (const item of victims) {
    const vid = typeof item === 'string' ? item : item.id;
    const why = typeof item === 'string' ? '超出保留份数' : item.why;
    try {
      /* Windows 上刚写完又马上整目录删，偶尔会吃到一次 EBUSY/EPERM（文件句柄还没释放）。
         这不是"清不掉就算了"的理由——留着会让保留策略悄悄失效，所以先短促地重试一次。 */
      let left = '';
      try { left = (await purgeBackupContents(store, vid)).left; }
      catch (e) {
        if (!/EBUSY|EPERM|ENOTEMPTY/.test(String(e?.code || e?.message || ''))) throw e;
        await new Promise(r => setTimeout(r, 200));
        left = (await purgeBackupContents(store, vid)).left;
      }
      await db.run("UPDATE backup_record SET status='deleted', verify_status='unverified', verify_message=?, updated_at=? WHERE id=?",
        [`${why}，已按保留策略自动清理${left ? `；仓里有对象没删掉，需人工清理：${clean(left, 200)}` : ''}`, nowStr(), vid]);
      removed.push(vid);
      if (left) console.warn(`[backup] 保留策略清理 ${String(vid).slice(0, 8)} 后有残留，需人工处理：${left}`);
    } catch (err) {
      /* 清不掉就留着下次，绝不为省空间谎报已删；但必须出声——否则保留策略悄悄失效，
         备份仓会长到撑满磁盘，而管理员界面上一切看起来都正常 */
      console.warn(`[backup] 保留策略清理 ${String(vid).slice(0, 8)} 失败，本次跳过：${err?.message || err}`);
    }
  }
  return removed;
}

/** 删除某一份备份：必须带确认标记 + 备份号前 8 位，删的是备份仓里这一整份内容 */
export async function deleteBackup(id, { ack = false, code = null, actorId = null } = {}) {
  const rec = await db.get('SELECT * FROM backup_record WHERE id = ?', [id]);
  if (!rec) throw notFound('备份不存在');
  if (rec.status === 'deleted') return { id, already: true };
  if (rec.status === 'running') throw conflict('这份备份还在进行，等它结束再删');
  assert(ack === true || ack === 'true' || Number(ack) === 1, '删除备份需要明确确认（会连带清掉备份仓里的这一份内容，删掉之后这个还原点就没了）');
  const head = String(id).slice(0, 8).toUpperCase();
  assert(clean(code || '', 32).toUpperCase() === head, `确认串与备份号不一致：请输入「${head}」`);
  const store = await openBackupStore();
  const { left } = await purgeBackupContents(store, id);
  await db.run("UPDATE backup_record SET status='deleted', verify_status='unverified', verify_message=NULL, updated_at=?, note=? WHERE id=?",
    [nowStr(), clean(`${rec.note || ''}｜已删除（操作人 ${actorId || '未知'}）${left ? `；仓里残留待人工清理：${clean(left, 160)}` : ''}`.trim(), 500), id]);
  if (left) console.warn(`[backup] 删除备份 ${String(id).slice(0, 8)} 后有残留，需人工处理：${left}`);
  return { id, deleted: true, bytes: Number(rec.total_bytes || 0), store_left: left || null };
}

export async function setPinned(id, pinned) {
  const rec = await db.get('SELECT id, status FROM backup_record WHERE id = ?', [id]);
  if (!rec) throw notFound('备份不存在');
  if (rec.status !== 'success') throw conflict('只有成功的备份可以固定或取消固定');
  await db.run('UPDATE backup_record SET pinned=?, updated_at=? WHERE id=?', [pinned ? 1 : 0, nowStr(), id]);
  return shape(await db.get('SELECT * FROM backup_record WHERE id = ?', [id]));
}

/* ================= 回退：影响面、执行、失败回滚 ================= */

/** 回退前的影响面：现在库里有多少、备份里有多少、正在评审吗、有没有人在操作 */
export async function restoreImpact(id, { includeMaterials = true } = {}) {
  const rec = await db.get('SELECT * FROM backup_record WHERE id = ?', [id]);
  if (!rec) throw notFound('备份不存在');
  if (rec.status !== 'success') throw conflict('只能从状态为「已完成」的备份回退');
  const cap = await backupCapability();
  const store = await openBackupStore();
  const raw = await store.read(backupKey(id, MANIFEST_NAME));
  const manifest = raw ? j(raw.toString('utf8'), null) : null;
  if (!manifest) throw conflict('这份备份的清单读不到，无法回退');
  if (manifest.app?.db_driver !== db.dialect) {
    throw conflict(`这份备份的数据库是 ${manifest.app?.db_driver}，当前运行的是 ${db.dialect}，不能互相还原`);
  }
  const now = await tableCounts(Object.keys(manifest.counts || {}));
  const diffs = Object.entries(manifest.counts || {}).map(([t, was]) => ({ table: t, then: was, now: now[t] ?? null }))
    .filter(x => Number(x.then) !== Number(x.now));
  const inflight = runtimeStats(dbStats).inflight;
  const batches = await db.all("SELECT id, name, code, status FROM batch WHERE status IN ('reviewing','summarized','archived') ORDER BY created_at");
  const materials = (manifest.files || []).filter(f => f.src);
  return {
    backup: shape(rec),
    capability: cap,
    can_auto: cap.auto_restore,
    reason: describeCapability(cap),
    created_at: manifest.created_at,
    scope: manifest.scope,
    table_diffs: diffs.sort((a, b) => Math.abs((b.now || 0) - (b.then || 0)) - Math.abs((a.now || 0) - (a.then || 0))).slice(0, 30),
    counts: { then: manifest.counts, now },
    materials_will_touch: includeMaterials && manifest.scope === 'full' ? materials.length : 0,
    materials_requested: includeMaterials && manifest.scope === 'full' && cap.auto_restore_materials,
    review_active_batches: batches.map(b => ({ name: b.name, code: b.code, status: b.status })),
    inflight,
    quiet: inflight <= config.backup.quietMaxInflight,
    quiet_limit: config.backup.quietMaxInflight,
    confirm_code: String(id).slice(0, 8).toUpperCase(),
    warnings: [
      cap.auto_restore ? '' : '本环境不支持自动回退，请取走恢复包按说明在库外执行。',
      includeMaterials && manifest.scope === 'full' && !cap.auto_restore_materials
        ? '材料不参与自动还原（材料存储与备份仓不同一种存储），需要还原时按清单逐个覆盖。' : '',
      batches.length ? (includeMaterials && manifest.scope === 'full' && cap.auto_restore_materials
        ? `当前有 ${batches.length} 个届次处于评审中/已汇总，回退会把它们的评分与材料一并带回过去。`
        : `当前有 ${batches.length} 个届次处于评审中/已汇总，回退会把它们的评分带回过去（这份备份只含数据库，材料不会被回退）。`) : '',
      diffs.length ? `有 ${diffs.length} 张表的行数与备份时不同，回退后这些差异会消失。` : '',
    ].filter(Boolean),
  };
}

/** 文件仓里"把当前库文件挪走再放回来"的隔离区；失败回滚全靠它 */
const quarantineDir = jobId => path.join(config.backup.dir, QUARANTINE, String(jobId));

async function stashLiveDbFiles(dir, moved) {
  await fsp.mkdir(dir, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    const src = config.db.file + suffix;
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dir, `${path.basename(src)}`);
    await fsp.rename(src, dst);
    /* 边搬边登记：主库搬完、-wal 失败时，调用方的 moved 已经非空，才能把主库放回去。
       返回数组的旧写法在中途抛错时把整份清单丢了，回滚逻辑误判"没动过库文件"。 */
    moved.push({ src, dst });
  }
  return moved;
}

/** 放回失败的文件逐一回报，调用方据此判断"退回成功"是不是真的（不能只凭日志一句话） */
async function unstashLiveDbFiles(moved) {
  const failed = [];
  for (const m of [...moved].reverse()) {
    try { await fsp.rename(m.dst, m.src); } catch (e) {
      console.error('[restore] 隔离区文件放回失败：', m.src, e.message);
      failed.push(m.src);
    }
  }
  return failed;
}

/**
 * 把"某一行原本记着什么"重新写进当前生效的库。
 * 先 UPDATE，一行都没改动说明这一行在快照里还不存在（回退到一份比它更早的备份），那就整行 INSERT。
 * 列名来自行对象本身，不另存一份列清单——备份表加列时这里不会漏改。
 */
async function upsertRow(table, row) {
  if (!row) return false;
  const wrap = c => (db.dialect === 'mysql' ? `\`${c}\`` : `"${c}"`);
  const cols = Object.keys(row);
  const setCols = cols.filter(c => c !== 'id');
  const r = await db.run(`UPDATE ${wrap(table)} SET ${setCols.map(c => `${wrap(c)}=?`).join(',')} WHERE id=?`,
    [...setCols.map(c => row[c]), row.id]);
  if (r?.changes) return true;
  await db.run(`INSERT INTO ${wrap(table)} (${cols.map(c => wrap(c)).join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
    cols.map(c => row[c]));
  return true;
}

const repairSourceBackupRow = row => upsertRow('backup_record', row);

/**
 * 一键回退。顺序是刻意的：**先打回退前快照，再动手**，
 * 并且每一步失败都想好了退路——换库文件失败就把隔离区那份挪回来，
 * 材料覆盖失败就把刚才碰过的那些从回退前快照里再写回去。
 */
export async function restoreBackup(id, { ack = false, accept_live = false, code = null, actorId = null, includeMaterials = true } = {}) {
  const cap = await backupCapability();
  if (!cap.auto_restore) throw conflict(`本环境不支持自动回退。${cap.alternative}`, { code: 'RESTORE_UNSUPPORTED', capability: cap });
  assert(ack === true || Number(ack) === 1 || ack === 'true', '回退需要明确确认（当前数据会被这份备份的内容替换）');
  const impact = await restoreImpact(id, { includeMaterials });
  /* accept_live 只回答一件事："我知道正在进行的评审会一起被带回过去"。
     没有活跃届次时不强制勾选，否则管理员每次演练回退都要多点一次无意义的框。 */
  if (impact.review_active_batches.length && !isOn(accept_live)) {
    /* 文案必须按这份备份实际能还原什么来说：仅数据库的备份说"材料一并回退"，
       正是 F-09 要消除的误导（灾难恢复时会以为 PDF 也回去了）。 */
    const withMaterials = includeMaterials && impact.scope === 'full' && cap.auto_restore_materials;
    throw conflict(`当前有 ${impact.review_active_batches.length} 个届次处于评审中或已汇总，回退会把评分${withMaterials ? '与材料' : ''}一并带回过去`
      + `${withMaterials ? '' : '（这份备份不含材料，或材料不支持自动还原，PDF 不会被回退）'}。请勾选「我了解正在进行的评审会一起被替换」后重试`,
      { code: 'NEEDS_ACCEPT_LIVE', batches: impact.review_active_batches });
  }
  assert(clean(code || '', 32).toUpperCase() === impact.confirm_code, `确认串与备份号不一致：请输入「${impact.confirm_code}」`);
  if (!impact.quiet) throw conflict(`现在还有 ${impact.inflight} 个请求在处理中，回退会打断它们。请等界面空闲后再执行`, { code: 'BUSY', inflight: impact.inflight });

  const store = await openBackupStore();
  const raw = await store.read(backupKey(id, MANIFEST_NAME));
  const manifest = j(raw.toString('utf8'), null);
  const jobId = newId();
  const ts = nowStr();
  await db.run('INSERT INTO restore_job (id, backup_id, status, store, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    [jobId, id, 'pending', store.kind, actorId, ts, ts]);
  const setJob = async patch => {
    await db.run('UPDATE restore_job SET status=?, message=?, updated_at=? WHERE id=?',
      [patch.status ?? '', patch.message ?? null, nowStr(), jobId]);
  };

  const touched = [];                 // 已经被改写的材料键：回滚时按这份清单写回去
  let pre = null;
  let moved = [];
  let snapLocal = null;               // 本次 copyFile 写出的快照副本：回滚前必须收掉
  let swapClosed = false;             // closeForSwap 是否已经执行：失败回滚时据此决定是否重开连接
  /* 换库之前先留一份"这份备份自己记了什么"：见 ⑤ 里的 repairSourceBackupRow */
  const srcRow = await db.get('SELECT * FROM backup_record WHERE id = ?', [id]);
  try {
    /* ① 回退前快照——这一步不过，绝不动现有数据 */
    await setJob({ status: 'pending', message: '正在生成回退前快照' });
    const preScope = manifest.scope === 'full' && cap.auto_restore_materials ? 'full' : 'data';
    pre = await createBackup({ kind: 'pre_restore', scope: preScope, actorId, note: `回退到备份 ${String(id).slice(0, 8)} 之前的自动快照` });
    await db.run('UPDATE restore_job SET pre_restore_id=?, updated_at=? WHERE id=?', [pre.id, nowStr(), jobId]);
    /* H-12：回退前快照是这次操作唯一的安全网。它自己的校验不过（缺文件/指纹不符/库自检失败），
       就绝不能再动现有库——否则出事时用来回滚的也是一份坏快照。 */
    if (pre?.verify !== 'ok') {
      throw conflict(`回退前快照校验未通过（${pre?.verify_message || '原因未知'}），已停止，未改动任何数据`,
        { code: 'PRE_RESTORE_UNVERIFIED', pre_restore_backup_id: pre?.id || null });
    }

    /* ② 换数据库文件。
       这里必须**再问一次在途请求**：上面判"界面空闲"之后到此刻之间，系统又打了一份完整的回退前快照
       （含材料时是几分钟的重 IO）。只信一次判定，就会在管理员点下去几分钟后正有专家翻页时把库抽走——
       那正是配置注释里承诺"绝不打断在线评审"要挡的情况。 */
    const liveNow = runtimeStats(dbStats).inflight;
    if (liveNow > config.backup.quietMaxInflight) {
      const why = `回退前发现有 ${liveNow} 个请求正在处理（允许 ${config.backup.quietMaxInflight} 个），已停止，未改动任何数据`;
      /* 刚打的那份回退前快照没派上用场：pre_restore 不受保留策略清理，留着就是永久占空间的一份多余副本 */
      await deleteBackup(pre.id, { ack: true, code: String(pre.id).slice(0, 8), actorId }).catch(e =>
        console.warn(`[restore] 顺手删掉没用上的回退前快照失败（不影响结论）：${e.message}`));
      throw conflict(why, { code: 'BUSY', inflight: liveNow });
    }
    await setJob({ status: 'applying_db', message: '正在把当前库文件移入隔离区并换上快照' });
    try { await closeForSwap(); }
    finally { swapClosed = true; }        // 断开失败时 _db 也已被置空：标志位必须跟上，回滚路径才记得重开连接
    await stashLiveDbFiles(quarantineDir(jobId), moved);
    snapLocal = path.join(config.backup.dir, QUARANTINE, `${jobId}-restore-${String(id).slice(0, 8)}.sqlite`);
    const got = await store.stream(manifest.database.key);
    if (!got) throw new Error('备份里的数据库快照读不到');
    await fsp.mkdir(path.dirname(snapLocal), { recursive: true });
    await fsp.writeFile(snapLocal, Readable.from(got.stream));
    const want = manifest.database.sha256;
    if (want) {
      const gotSha = await localFileSha(snapLocal);
      if (gotSha !== want) throw new Error(`快照指纹不符（清单 ${String(want).slice(0, 12)}…，实际 ${String(gotSha).slice(0, 12)}…），已停止回退`);
    }
    await fsp.copyFile(snapLocal, config.db.file);
    await reopenDb();
    /* 还原的是那一刻的库。补齐结构之后还要跑一遍开机那套数据升级：
       只 migrate() 的话，新增的届次参数不会补、登记过的一次性升级也不会重放，
       而业务代码坚持"未配置即报错"——回退完直接导入/汇总就会抛错，非得重启一次才好。 */
    await migrate();
    await bootstrap();
    /* H-14：库已经换回旧快照，旧快照里"账号仍启用/仍有查看权"不能沿用换库前的进程缓存。
       全量清掉两类前缀：身份（acc:）与材料查看权（view:）。TTL 虽只有几秒，但权限收紧不留窗口。 */
    invalidateAuthz('acc:');
    invalidateAuthz('view:');
    try { fs.rmSync(snapLocal, { force: true }); } catch { /* 临时副本删不掉不影响回退结果 */ }

    /* ③ 材料（scope=full 且环境允许时）：只覆盖内容与清单不一致的那些 */
    let materialRestored = 0;
    let materialSkipped = 0;
    if (includeMaterials && manifest.scope === 'full' && cap.auto_restore_materials) {
      await setJob({ status: 'applying_materials', message: '正在按清单还原材料对象' });
      const storage = await getStorage();
      const entries = (manifest.files || []).filter(f => f.src);
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          const i = cursor++;
          if (i >= entries.length) return;
          const f = entries[i];
          const curSize = await storage.size(f.src);
          if (curSize === f.size) {
            const curSha = await storageSha(storage, f.src);
            if (curSha && curSha === f.sha256) { materialSkipped++; continue; }
          }
          const s = await store.stream(f.key);
          if (!s) throw new Error(`备份里没有材料对象 ${f.src}，无法还原`);
          touched.push(f);
          await writeStreamToStorage(storage, f.src, s.stream);
          materialRestored++;
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, toInt(config.backup.copyConcurrency, 3)) }, worker));
    }

    /* ④ 还原后再核一遍：库能开、行数与清单一致、抽到的材料指纹对得上 */
    await setJob({ status: 'verifying', message: '正在校验还原结果' });
    const verify = await verifyBackup(id);
    if (verify.status === 'bad') throw new Error(`这份备份校验不通过：${verify.message}`);
    const after = await tableCounts(Object.keys(manifest.counts || {}));
    const drift = Object.entries(manifest.counts || {}).filter(([t, was]) => Number(after[t]) !== Number(was) && was !== null)
      .map(([t, was]) => `${t}（备份时 ${was}，还原后 ${after[t]}）`);
    if (drift.length) throw new Error(`还原后行数与清单不一致：${drift.slice(0, 5).join('；')}`);
    const touchedBad = [];
    for (const f of touched) {
      const storage = await getStorage();
      const sha = await storageSha(storage, f.src);
      if (sha !== f.sha256) touchedBad.push(f.src);
    }
    if (touchedBad.length) throw new Error(`${touchedBad.length} 个材料对象写回后指纹仍对不上（${touchedBad.slice(0, 3).join('、')}）`);

    /* ⑤ "回退"这件事本身不能被回退抹掉。
       库文件已经换成快照那一刻的版本，换之前写进去的记账（回退前快照、本次作业）都在被换掉的那份里，
       所以必须重新写进现在生效的库——否则管理员第二天打开界面看到的是"从没回退过"，
       而那份能救命的回退前快照也查不到了。 */
    /* 按行对象列名 upsert：与 repairSourceBackupRow 同一条出口，备份表以后加列不用再来改两份列清单 */
    await upsertRow('backup_record', {
      id: pre.id, kind: 'pre_restore', scope: pre.scope, status: 'success', store: store.kind,
      prefix: backupKey(pre.id, ''), db_driver: db.dialect, storage_driver: config.storage.driver,
      db_file: backupKey(pre.id, DB_FILE_NAME[db.dialect]), db_bytes: pre.db_bytes,
      material_count: pre.materials, material_bytes: pre.material_bytes, total_bytes: pre.bytes,
      counts_json: js(pre.counts), verify_status: pre.verify, verify_message: clean(pre.verify_message, 480),
      pinned: 1, note: `回退到备份 ${String(id).slice(0, 8)} 之前的自动快照（回退后重新记入）`,
      day_key: null, created_by: actorId, created_at: pre.created_at, updated_at: nowStr(), finished_at: pre.created_at,
    });
    await upsertRow('restore_job', {
      id: jobId, backup_id: id, pre_restore_id: pre.id, status: 'done', store: store.kind, rolled_back: 0,
      message: `已回退到 ${manifest.created_at} 的备份`, created_by: actorId,
      created_at: ts, updated_at: nowStr(), finished_at: nowStr(),
    });
    /* 同一件事还差一半：**用来回退的那份备份，在快照里它自己是"进行中"**（VACUUM 那一刻它确实还没写完），
       换库后就变成一条 0 B 的 running 记录——下一次开机的 recoverStaleRuns 会把它当半截备份标成失败并清掉仓里的内容，
       也就是把刚刚救过命的那个还原点删了。所以把它换库之前的真实状态一并写回来。 */
    await repairSourceBackupRow(srcRow);
    await fsp.rm(quarantineDir(jobId), { recursive: true, force: true }).catch(() => {});
    return {
      job_id: jobId, backup_id: id, status: 'done',
      pre_restore_backup_id: pre.id,
      restored_at: manifest.created_at,
      materials_restored: materialRestored, materials_skipped: materialSkipped,
      tables: Object.keys(manifest.counts || {}).length,
    };
  } catch (e) {
    /* 失败就退回去：先收掉本次写进去的快照副本，再原样放回库文件并逐文件复核，
       最后把刚才碰过的材料用回退前快照写回去。任一步失败都不能对外报"已退回"。 */
    const reason = clean(e?.message || String(e), 460);
    const stashed = moved.length > 0;        // 是否真的动过库文件：决定要不要清隔离区（moved 稍后会被清空）
    let rolledBack = false;
    try {
      /* copyFile 可能已经把备份快照写到了原位：那份不是 stash 的现场，先收掉再放回原件 */
      if (snapLocal) {
        try { fs.rmSync(snapLocal, { force: true }); } catch (rb) {
          console.warn(`[restore] 回滚前清掉快照副本失败（不影响放回原件）：${rb.message}`);
        }
      }
      if (stashed) {
        try { await closeForSwap(); } catch { /* 已经断了更好 */ }
        /* 放回前记下隔离区那份的指纹，放回后逐文件比对：确认原位就是被 stash 的那一份，
           而不是 copyFile 留下的半截快照或别的文件；任一 rename 失败也会在这里被挡下。 */
        const before = new Map();
        for (const m of moved) before.set(m.src, await localFileSha(m.dst).catch(() => null));
        const failed = await unstashLiveDbFiles(moved);
        if (failed.length) throw new Error(`隔离区文件放回失败：${failed.join('、')}`);
        for (const m of moved) {
          const want = before.get(m.src);
          if (!want) continue;               // 指纹取不到时不假装核过，但放回本身已成功
          const got = await localFileSha(m.src).catch(() => null);
          if (got !== want) throw new Error(`原位库 ${m.src} 与隔离区 stash 的那一份不一致，需人工处理`);
        }
      }
      /* 没搬成任何文件也必须重开：closeForSwap 可能已经执行，库连接不能一直断着 */
      if (swapClosed) await reopenDb();
      if (stashed) moved = [];
      if (touched.length && pre?.id) {
        const preRaw = await store.read(backupKey(pre.id, MANIFEST_NAME));
        const preManifest = preRaw ? j(preRaw.toString('utf8'), null) : null;
        if (preManifest) {
          const storage = await getStorage();
          for (const f of touched) {
            const back = (preManifest.files || []).find(x => x.src === f.src);
            if (!back) continue;
            const s = await store.stream(back.key);
            if (!s) continue;
            await writeStreamToStorage(storage, f.src, s.stream);
          }
        }
      }
      rolledBack = true;
    } catch (rb) {
      console.error('[restore] 自动回滚也失败了，必须人工处理：', rb.message, '原始失败：', reason);
      /* 回滚半途抛错时 closeForSwap 往往已经把连接断掉，此时 db 是"未初始化"代理：
         直接写 restore_job 会再抛一个"数据库尚未初始化"，把作业永远钉在运行态、
         全站请求跟着 500 直到重启。先无条件重开（幂等：还连着就原样返回），
         重开失败也只能文件日志告警——这里再抛错就会掩盖上面真正的故障原因。 */
      try { await reopenDb(); }
      catch (re) { console.error('[restore] 重开数据库连接失败，进程在重启前不可用：', re.message); }
      try {
        await db.run("UPDATE restore_job SET status='failed', rolled_back=0, error=?, finished_at=?, updated_at=? WHERE id=?",
          [clean(`回退失败且自动回滚未成功：${reason}｜回滚错误：${rb.message}`, 480), nowStr(), nowStr(), jobId]);
      } catch (w) { console.error('[restore] 失败状态落库也失败（restore_job 可能停在运行态，需人工核对）：', w.message); }
      throw conflict(`回退失败，且自动回滚未能完成（${reason}）。请立即停止写入并按上面的说明人工恢复。`, { code: 'RESTORE_ROLLBACK_FAILED' });
    }
    await db.run("UPDATE restore_job SET status='rolled_back', rolled_back=1, error=?, finished_at=?, updated_at=? WHERE id=?",
      [reason, nowStr(), nowStr(), jobId]);
    if (stashed) await fsp.rm(quarantineDir(jobId), { recursive: true, force: true }).catch(() => {});
    throw conflict(`回退未执行，已退回操作前的状态：${reason}`, { code: rolledBack ? 'RESTORE_ROLLED_BACK' : 'RESTORE_FAILED' });
  }
}

async function storageSha(storage, key) {
  const s = await storage.stream(key);
  if (!s) return null;
  const h = crypto.createHash('sha256');
  for await (const c of s.stream) h.update(c);
  return h.digest('hex');
}

/* ================= 定时器出口 ================= */

export function isBusy() { return Boolean(busy); }
export function currentRun() { return busy ? { ...busy } : null; }

/**
 * 开机第一道闸：**上一次回退是否在"换库"的中途被打断**。
 *
 * 回退的动手顺序是：把当前库文件 rename 进 `backups/.quarantine/<作业号>/` → 换上快照 → 成功后删隔离区。
 * 如果进程在这中间被 SIGKILL / OOM / 发布回收掉，库文件就还躺在隔离区里，而原位什么都没有——
 * 这时 `new DatabaseSync(file)` 会**默默建一个空库**，bootstrap 再建一个管理员，
 * 于是 `/api/health` 一片绿、界面能登录、数据看着全没了，而真正的现场就在隔离区里没人知道。
 * 所以这件事必须在建库之前问一次：隔离区里还有当前库文件的，一律拒绝启动并说清怎么救。
 */
export function findStaleSwap() {
  const dir = path.join(config.backup.dir, QUARANTINE);
  if (!fs.existsSync(dir)) return null;
  const want = path.basename(config.db.file);
  let jobs = [];
  try { jobs = fs.readdirSync(dir); } catch { return null; }
  for (const job of jobs) {
    const one = path.join(dir, job);
    try {
      if (!fs.statSync(one).isDirectory()) continue;         // <作业号>-restore-xxx.sqlite 这类中间副本不算
      if (fs.readdirSync(one).includes(want)) return { job, dir: one, stashedDb: path.join(one, want) };
    } catch { /* 读不到就跳过这一项 */ }
  }
  return null;
}

/** 给启动入口用的中文处置说明（同一处出口，界面/日志/文档不会各说一套） */
export function staleSwapMessage(hit) {
  return [
    `上一次回退在"换库"中途被打断：当前数据库文件被挪进了隔离区，原位已经没有它了。`,
    `被挪走的现场：${hit.stashedDb}`,
    `为避免用空库顶上、把现场覆盖成"看起来一切正常的空系统"，服务拒绝启动。请二选一：`,
    `① 恢复现场：把 ${hit.dir} 下的 ${hit.job} 相关文件（含 -wal / -shm）复制回 ${config.db.file} 所在目录，再启动；`,
    `② 确认放弃这份现场：删除 ${hit.dir} 后重启（届次与评分会回到最近一次备份/回退的状态，可再用「备份与恢复」页回退）。`,
  ].join('\n  ');
}

/** 开机时把上一次进程留下的"还在跑"的备份标记为失败：进程都没了，那份永远不会有清单 */
export async function recoverStaleRuns() {
  /* 失败与已清理的份一律不占 day_key：占住就等于"这一天已经试过了"，而定时检查只看成功/进行中，
     两边一对不上，当天后面的每一次定时都会撞唯一索引。历史行（这条规则之前留下的）也在开机时收一遍。 */
  await db.run("UPDATE backup_record SET day_key=NULL WHERE status IN ('failed','deleted') AND day_key IS NOT NULL")
    .catch(() => {});
  /* 只收"确定没人正在写"的行：属主是本实例（同一台进程重启，必然没人写了），或心跳已超龄。
     不加这个条件的话，多实例下任何一个实例发布/重启，都会把别的实例**正在写**的备份标成失败、
     并按清单删掉它已经写好的对象——B 的一次正常发布会毁掉 A 的一份有效还原点。 */
  const leaseCutoff = nowStr(new Date(Date.now() - Math.max(30, config.backup.leaseSeconds) * 1000));
  const stale = await db.all("SELECT id FROM backup_record WHERE status='running' AND (run_host IS NULL OR run_host = ? OR heartbeat_at IS NULL OR heartbeat_at < ?)",
    [config.instanceId, leaseCutoff]);
  for (const r of stale) {
    /* day_key 一并清掉：这份没跑完，今天这一轮还不算"备过了"，否则一次崩溃会让当天再没有备份机会 */
    await db.run("UPDATE backup_record SET status='failed', verify_status='unverified', verify_message=NULL, error=?, day_key=NULL, updated_at=?, finished_at=? WHERE id=?",
      ['服务重启时这份备份还没完成，已按失败处理（仓里的半份内容按清单清理）', nowStr(), nowStr(), r.id]);
    /* 半途键只能靠 manifest 复原：进程没了，写过的对象列表只在清单里（没写完就确实只能留人工收） */
    try {
      const store = await openBackupStore();
      const { left } = await purgeBackupContents(store, r.id);
      if (left) console.warn(`[backup] 重启收尸后半途备份 ${String(r.id).slice(0, 8)} 有残留：${left}`);
    } catch { /* 清不掉也只是占点空间 */ }
  }
  /* 回退作业同理：只有"看起来没人正在推进"的才标失败（updated_at 由每一步 setJob 刷新，
     等价于心跳）。别的实例几分钟前刚开始一次回退时，本实例重启不该替它下结论。 */
  const hung = await db.all("SELECT id FROM restore_job WHERE status IN ('pending','applying_db','applying_materials','verifying')"
    + ' AND (updated_at IS NULL OR updated_at < ?)', [leaseCutoff]);
  for (const r of hung) {
    await db.run("UPDATE restore_job SET status='failed', error=?, finished_at=?, updated_at=? WHERE id=?",
      ['服务重启时这份回退还没结束，需人工确认当前库是回退后的还是回退前的（隔离区文件仍在备份仓 .quarantine 下）', nowStr(), nowStr(), r.id]);
  }
  /* 中转文件的残留（`backups/.stage/` 里的整库副本）。它不在 `backups/<备份号>/` 下面，
     保留策略与"清单外多余文件"扫描都看不见，进程被砍就永远留着。
     但**不能无条件删**：多实例下别的实例可能正在往这里写（VACUUM 的产物就先落这儿再改名进仓）。
     判据用文件修改时间，与租约同一个窗口——比租约还新的那些一律不碰。 */
  const stageIdleMs = Math.max(30, config.backup.leaseSeconds) * 1000;
  try {
    const store = await openBackupStore();
    if (store.kind === 'fs') {
      const stage = path.join(config.backup.dir, '.stage');
      if (fs.existsSync(stage)) {
        const left = [];
        for (const f of fs.readdirSync(stage)) {
          const p = path.join(stage, f);
          try { if (Date.now() - fs.statSync(p).mtimeMs > stageIdleMs) { await fsp.rm(p, { force: true }); left.push(f); } }
          catch { /* 读不到就留着，比误删别人正在写的强 */ }
        }
        if (left.length) console.warn(`[backup] 清掉 ${left.length} 个心跳超龄的中转文件（备份仓 .stage）`);
        await fsp.rmdir(stage).catch(() => {});            // 还有新文件在里面时这一步会失败，无所谓
      }
    } else {
      /* 对象仓的中转写在系统临时目录，只收掉明显属于本系统且超过一天的那批，不碰别人的临时文件 */
      const cutoff = Date.now() - 24 * 3600 * 1000;
      for (const f of fs.readdirSync(os.tmpdir()).filter(x => x.startsWith('taar-backup-') && x.endsWith('.sqlite'))) {
        const p = path.join(os.tmpdir(), f);
        try { if (fs.statSync(p).mtimeMs < cutoff) await fsp.rm(p, { force: true }); } catch { /* 临时目录的事不挡开机 */ }
      }
    }
  } catch { /* 扫不动也不该挡住开机 */ }
  return { backups: stale.length, restores: hung.length };
}
