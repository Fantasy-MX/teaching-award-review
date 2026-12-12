import { Router } from 'express';
import { h, ok, toStrictInt, disposition } from '../lib/http.mjs';
import { requireRole } from '../lib/auth.mjs';
import { clean } from '../lib/util.mjs';
import { badRequest } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import {
  getPlan, savePlan, createBackup, verifyBackup, listBackups, backupDetail,
  deleteBackup, setPinned, restoreImpact, restoreBackup, currentRun, recoverStaleRuns,
  backupObjectForDownload,
} from '../services/backup.mjs';
import { schedulerStatus, runNowLikeScheduled } from '../services/backup-scheduler.mjs';

/**
 * 系统级备份与恢复接口（只给管理员）。
 *
 * 三条与界面配合的固定约定：
 *  · 备份、校验、回退都是重 IO，一律**同步返回结果**——管理员点的就是"现在做这件事"，
 *    不接受"提交后等通知"；同时刻只允许一份在跑，冲突时 409 并说明是哪一份、什么时候开始的。
 *  · 回退走"先看影响面，再执行"：`GET /:id/restore-impact` 给出行数差异、正在评审的届次、
 *    当前在途请求数；执行时必须带回确认标记与备份号前 8 位，界面上是三轮确认。
 *  · 任何改动都留痕：备份来源（手动/定时/回退前快照）与范围都进 detail，日志页能回答"那天到底备了什么"。
 */
const r = Router();
const admin = requireRole('admin');

/* ---------------- 计划 ---------------- */
r.get('/plan', admin, h(async (req, res) => ok(res, { plan: await getPlan(), scheduler: schedulerStatus(), running: currentRun() })));

r.put('/plan', admin, h(async (req, res) => {
  const out = await savePlan(req.body || {}, req.account.id);
  await audit(req, {
    action: 'backup.plan_update', objectType: 'backup_plan', objectId: 'single',
    detail: { enabled: out.plan.enabled, at_time: out.plan.at_time, keep: out.plan.keep, include_materials: out.plan.include_materials, changed: out.changed },
  });
  ok(res, out);
}));

/* ---------------- 清单与详情 ---------------- */
/* L-7：limit 走严格整型——`limit=12abc` 静默成 12 这种"改写入别的页/别的条数"没人察觉 */
r.get('/', admin, h(async (req, res) => ok(res, await listBackups({ limit: toStrictInt(req.query.limit, 80, '每页条数') }))));

r.get('/:id', admin, h(async (req, res) => ok(res, await backupDetail(clean(req.params.id, 32)))));

/* ---------------- 单件下载（把备份取回本地） ---------------- */
/**
 * `GET /:id/download/:what` —— `what` 只认三类：`database`（数据库快照）、`manifest`（指纹清单）、
 * `material`（含材料备份里的某一份，用 `?index=` 指清单行号，0 起）。
 *
 * 为什么做成功能、又仍留着 SSH 那两句命令（2026-12-11 需求方改口径）：
 *  · 每日备份默认**只含数据库**，一份几十 MB——这正是"每周取一份到内网/移动盘"最该一键拿走的件，
 *    以前只能让人登服务器复制 `scp -r`，行政老师做不了，于是"每周取回"这条硬要求经常没真做。
 *  · 含材料的整份是 GB 级，浏览器里一次 GET 没有断点续传，链路一抖就白跑几十分钟；
 *    界面把这件事说清楚，整份仍按「本环境能力」里的 `scp` / `rsync` 取。
 * 流式搬运：`store.stream()` 出来的流直接 pipe 给响应，进程内存与件的大小无关
 * （判据与纪律同 `services/backup.mjs` 的 `backupObjectForDownload`：非成功份不给、大小对不上不给）。
 */
r.get('/:id/download/:what', admin, h(async (req, res) => {
  const id = clean(req.params.id, 32);
  const what = clean(req.params.what, 16);
  const rawIndex = what === 'material' ? req.query.index : null;
  const out = await backupObjectForDownload(id, what, rawIndex);
  /* 留痕必须在响应头之前：流一开就是几分钟，客户端中途关页面时连接已经断了，
     那时候再记只会丢——而"这份还原点被谁在什么时候取走过"正是事后要查的那一条。 */
  await audit(req, {
    action: 'backup.download', objectType: 'backup', objectId: id,
    detail: {
      what, size: out.size, name: out.name,
      index: what === 'material' ? Number(rawIndex) : undefined,
      sha256: out.sha256 ? String(out.sha256).slice(0, 16) : undefined,
    },
  });
  res.status(200);
  res.setHeader('Content-Type', what === 'manifest' ? 'application/json; charset=utf-8' : 'application/octet-stream');
  res.setHeader('Content-Disposition', disposition(out.name));
  /* 长度拿不准时宁可不写这个头（走分块传输），也不写一个猜出来的数——
     猜错的表现是"下载下来打不开"，那比进度条不显示更坑 */
  if (out.size > 0) res.setHeader('Content-Length', out.size);
  /* 备份件是整库数据：不许任何一级缓存留着它（与材料流同一口径，见 material.routes 的 antiLeakHeaders） */
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  /* 清单里的指纹随头下发，本地 `sha256sum` 一比就知道取回的件是不是仓里那份（空则不发该头） */
  if (out.sha256) res.setHeader('X-Backup-Sha256', String(out.sha256));
  const abort = () => { try { out.stream.destroy(); } catch { /* 已关闭 */ } };
  res.on('close', abort);
  out.stream.on('error', err => {
    console.warn(`[backup] 备份件下载中断 ${id}/${what}: ${err.message}`);
    abort();
    if (!res.headersSent) res.status(500).json({ error: 'INTERNAL', message: '备份件读取失败，请重新下载或先点「校验」' });
    else res.destroy();
  });
  out.stream.pipe(res);
}));

/* ---------------- 手动备份 ---------------- */
r.post('/', admin, h(async (req, res) => {
  const scope = clean(req.body?.scope, 16) || null;
  const out = await createBackup({ kind: 'manual', scope, note: clean(req.body?.note, 400) || '管理员手动触发', actorId: req.account.id });
  await audit(req, {
    action: 'backup.create', objectType: 'backup', objectId: out.id,
    detail: { kind: 'manual', scope: out.scope, bytes: out.bytes, materials: out.materials, verify: out.verify, pruned: (out.pruned || []).length },
  });
  ok(res, out);
}));

/** 定时逻辑手动跑一次（排障用：不绕过"今天已备过"的幂等闸门） */
r.post('/run-scheduled', admin, h(async (req, res) => {
  const out = await runNowLikeScheduled(req.account.id);
  await audit(req, { action: 'backup.run_now', objectType: 'system', objectId: 'backup-scheduler', detail: out });
  ok(res, out);
}));

/** 重启后把"卡在跑"的记录收掉：进程都没了，那份永远不会有清单 */
r.post('/recover', admin, h(async (req, res) => {
  const out = await recoverStaleRuns();
  ok(res, out);
}));

/* ---------------- 校验 / 固定 / 删除 ---------------- */
r.post('/:id/verify', admin, h(async (req, res) => {
  const id = clean(req.params.id, 32);
  const out = await verifyBackup(id);
  await audit(req, { action: 'backup.verify', objectType: 'backup', objectId: id, detail: { status: out.status, message: out.message } });
  ok(res, out);
}));

r.post('/:id/pin', admin, h(async (req, res) => {
  const id = clean(req.params.id, 32);
  const pinned = req.body?.pinned !== false && Number(req.body?.pinned) !== 0;
  const out = await setPinned(id, pinned);
  /* 分成两条字面量调用：动作名写成三元表达式，契约自检的"代码里的动作都有中文标签"就扫不到，
     留痕动作字典与代码的对应关系也不能靠正则猜。 */
  if (pinned) await audit(req, { action: 'backup.pin', objectType: 'backup', objectId: id });
  else await audit(req, { action: 'backup.unpin', objectType: 'backup', objectId: id });
  ok(res, out);
}));

r.delete('/:id', admin, h(async (req, res) => {
  const id = clean(req.params.id, 32);
  const b = req.body || {};
  const out = await deleteBackup(id, { ack: b.ack === true || b.ack === 'true', code: clean(b.confirm_code, 32), actorId: req.account.id });
  if (!out.already) await audit(req, { action: 'backup.delete', objectType: 'backup', objectId: id, detail: { bytes: out.bytes } });
  ok(res, out);
}));

/* ---------------- 回退 ---------------- */
r.get('/:id/restore-impact', admin, h(async (req, res) => {
  ok(res, await restoreImpact(clean(req.params.id, 32), { includeMaterials: req.query.materials !== '0' }));
}));

r.post('/:id/restore', admin, h(async (req, res) => {
  const id = clean(req.params.id, 32);
  const b = req.body || {};
  if (!b.ack) throw badRequest('回退需要明确确认：请先查看影响面并勾选确认');
  let out;
  try {
    out = await restoreBackup(id, {
      ack: true, accept_live: b.accept_live === true, code: clean(b.confirm_code, 32),
      actorId: req.account.id, includeMaterials: b.include_materials !== false,
    });
  } catch (e) {
    /* 失败也要留痕——否则事后看不出"有人在某个时间点试过回退"；
       自动退回原状与直接失败分开记，管理员看日志时先知道有没有留下半个状态 */
    const detail = { failed: true, code: e?.extra?.code || 'FAILED', message: e?.message };
    if (e?.extra?.code === 'RESTORE_ROLLED_BACK') {
      await audit(req, { action: 'backup.restore_rolled_back', objectType: 'backup', objectId: id, detail });
    } else {
      await audit(req, { action: 'backup.restore', objectType: 'backup', objectId: id, detail });
    }
    throw e;
  }
  await audit(req, {
    action: 'backup.restore', objectType: 'backup', objectId: id,
    detail: { job_id: out.job_id, restored_at: out.restored_at, pre_restore_backup_id: out.pre_restore_backup_id, materials_restored: out.materials_restored },
  });
  ok(res, out);
}));

export default r;
