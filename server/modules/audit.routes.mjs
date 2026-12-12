import { Router } from 'express';
import { db } from '../db/index.mjs';
import { h, ok, pageOf, like } from '../lib/http.mjs';
import { requireRole } from '../lib/auth.mjs';
import { clean, j } from '../lib/util.mjs';
import { auditSummary } from '../lib/audit.mjs';

const r = Router();
const admin = requireRole('admin');

/** 操作留痕查询：可按项目、按操作人、按动作过滤（需求：关键操作全程留痕，可按项目/操作人导出） */
r.get('/', admin, h(async (req, res) => {
  const { page, size, offset } = pageOf(req, 50);
  const where = ['1=1'];
  const args = [];
  if (req.query.batch_id) { where.push('l.batch_id = ?'); args.push(clean(req.query.batch_id, 32)); }
  if (req.query.actor_id) { where.push('l.actor_id = ?'); args.push(clean(req.query.actor_id, 32)); }
  if (req.query.object_type) { where.push('l.object_type = ?'); args.push(String(req.query.object_type)); }
  if (req.query.object_id) { where.push('l.object_id = ?'); args.push(clean(req.query.object_id, 32)); }
  if (req.query.action) { where.push("l.action LIKE ? ESCAPE '!'"); args.push(like(req.query.action)); }
  if (req.query.from) { where.push('l.created_at >= ?'); args.push(clean(req.query.from, 32)); }
  if (req.query.to) { where.push('l.created_at <= ?'); args.push(clean(req.query.to, 32)); }
  const base = `FROM audit_log l WHERE ${where.join(' AND ')}`;
  const [totalRow, facet, span] = await Promise.all([
    db.get(`SELECT COUNT(*) AS c ${base}`, args),
    /* 动作分布与时间跨度按"整个筛选条件"统计，不是按当前这一页：
       界面拿当前页数字当全量说"这一周主要做了 X"，翻页之后结论就变了 */
    db.all(`SELECT l.action, COUNT(*) AS c ${base} GROUP BY l.action ORDER BY c DESC LIMIT 12`, args),
    db.get(`SELECT MIN(l.created_at) AS first_at, MAX(l.created_at) AS last_at ${base}`, args),
  ]);
  const rows = await db.all(
    `SELECT l.*, a.name AS actor_name FROM audit_log l LEFT JOIN account a ON a.id = l.actor_id WHERE ${where.join(' AND ')} ORDER BY l.created_at DESC LIMIT ? OFFSET ?`,
    [...args, size, offset]);
  ok(res, {
    logs: rows.map(x => {
      const detail = j(x.detail_json, {});
      return { ...x, detail, summary: auditSummary({ ...x, detail }) };
    }),
    total: totalRow?.c || 0, page, size,
    facets: { actions: facet.map(f => ({ action: f.action, count: Number(f.c) })), first_at: span?.first_at || null, last_at: span?.last_at || null },
  });
}));

/** 动作字典：从既有日志中枚举，供筛选下拉 */
r.get('/actions', admin, h(async (req, res) => {
  ok(res, {
    actions: (await db.all('SELECT DISTINCT action FROM audit_log ORDER BY action')).map(x => x.action),
    object_types: (await db.all('SELECT DISTINCT object_type FROM audit_log ORDER BY object_type')).map(x => x.object_type),
    actors: (await db.all("SELECT DISTINCT a.id, a.name, a.role FROM audit_log l JOIN account a ON a.id = l.actor_id ORDER BY a.name")),
  });
}));

/** 单对象轨迹（项目详情/专家详情内嵌时间线） */
r.get('/trace/:objectType/:objectId', admin, h(async (req, res) => {
  ok(res, { trace: await db.all(
    'SELECT l.*, a.name AS actor_name FROM audit_log l LEFT JOIN account a ON a.id = l.actor_id WHERE l.object_type = ? AND l.object_id = ? ORDER BY l.created_at',
    [clean(req.params.objectType, 32), clean(req.params.objectId, 32)]) });
}));

export default r;
