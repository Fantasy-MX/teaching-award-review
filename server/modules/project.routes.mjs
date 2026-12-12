import { Router } from 'express';
import multer from 'multer';
import { patchMulterNames } from '../lib/upload.mjs';
import config from '../config.mjs';
import { db } from '../db/index.mjs';
import { h, ok, pageOf, like, idempotent, orderBy, sortOf } from '../lib/http.mjs';
import { requireRole } from '../lib/auth.mjs';
import { newId, nowStr, clean, toStrictNum, formYes } from '../lib/util.mjs';
import { badRequest, notFound, conflict, assert } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { getStorage } from '../lib/storage.mjs';
import { invalidate as invalidateAuthz } from '../lib/authz-cache.mjs';
import { isPackageBuffer } from '../lib/archive.mjs';
import { getParams, checkProjectLimits } from '../lib/params.mjs';
import { assertProjectMove, isProjectRollback, PROJECT_STATUS, categoryName } from '../services/states.mjs';
import { parseSummaryWorkbook, importProjects, predictGroupCapsForRows } from '../services/xlsx-import.mjs';
import { planPackageImport, commitPackageImport, planMaterialsOnlyImport, commitMaterialsOnlyImport } from '../services/package-import.mjs';
import { projectReadiness } from '../services/readiness.mjs';

const r = Router();
const admin = requireRole('admin');
const upload = patchMulterNames(multer({ storage: multer.memoryStorage(), limits: { fileSize: config.upload.xlsxMaxBytes } }), { fileSize: config.upload.xlsxMaxBytes });

/* ---------------- 列表与详情 ---------------- */
/**
 * 成果清单可点表头排序的列：键是界面传的**逻辑列名**，值是 SQL 表达式，白名单等值匹配、
 * 不认识就整体回落默认排序（判据在 `lib/http.mjs` 的 `sortOf`）。清单是服务端分页的，
 * 排序必须跟着 SQL 走——只在前端排当前这 20 行，翻页后同一列会出现"上一大、下一小"的错乱。
 *
 * 两类列故意不在表里，界面上也就没有可点的箭头：
 *   · 完成人数 / 完成单位数——由姓名串、单位串现算（见下面 countOf），库里没有这一列，
 *     SQL 排序要么按字节数猜、要么按方言各写一遍分隔符计数，两种都会和界面显示对不上；
 *   · 操作列不是数据。
 * 「组内序号」只在**按组筛选**时进白名单（见路由里的 allowSorts）：不筛选时这一列本来就是空值，
 * 让它可排只会亮一个"看着在排、其实没变"的假箭头。
 * 时间列存的是 `'YYYY-MM-DD HH:MM:SS'` 文本，两种方言的字典序都等于时间序，可直接排。
 */
const PROJECT_SORTS = {
  recommend_seq: 'p.recommend_seq',
  group_seq: 'l.ordinal',
  title: 'p.title',
  category_code: 'p.category_code',
  recommend_unit: 'p.recommend_unit',
  practice_years: 'p.practice_years',
  material_kinds: 'material_kinds',
  expert_count: 'expert_count',
  submitted_count: 'submitted_count',
  status: 'p.status',
  created_at: 'p.created_at',
};

r.get('/', admin, h(async (req, res) => {
  const { page, size, offset } = pageOf(req, 20);
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const where = ['p.batch_id = ?'];
  const args = [batchId];
  if (req.query.status) { where.push('p.status = ?'); args.push(String(req.query.status)); }
  if (req.query.group_id) { where.push('l.group_id = ?'); args.push(clean(req.query.group_id, 32)); }
  if (req.query.category_code) { where.push('p.category_code = ?'); args.push(clean(req.query.category_code, 8)); }
  if (req.query.ungrouped === '1') where.push('l.id IS NULL');
  if (req.query.kw) { where.push("(p.title LIKE ? ESCAPE '!' OR p.recommend_unit LIKE ? ESCAPE '!' OR p.first_member_name LIKE ? ESCAPE '!')");
    const k = like(req.query.kw); args.push(k, k, k); }
  const base = `FROM project p LEFT JOIN project_group_link l ON l.project_id = p.id LEFT JOIN review_group g ON g.id = l.group_id WHERE ${where.join(' AND ')}`;
  const total = (await db.get(`SELECT COUNT(*) AS c ${base}`, args))?.c || 0;
  /* 推荐序号可能重复（单位内部相对排序），任何一种排序都再按 id 收口，翻页才不会同一条出现两次。
     按组筛选时默认按组内序号排（组内序号就是"在本组里的位置"）；跨组清单仍按原始序号。 */
  const defSort = req.query.group_id ? 'l.ordinal ASC, p.recommend_seq ASC' : 'p.recommend_seq ASC';
  /* 「组内序号」只在按组筛选时才有值：不筛选时把它留进白名单，排序结果与默认序一模一样，
     界面却会亮着"已按组内序号排"的箭头——从白名单里拿掉，回显 name=null，箭头就不会骗人。 */
  const allowSorts = req.query.group_id
    ? PROJECT_SORTS
    : Object.fromEntries(Object.entries(PROJECT_SORTS).filter(([k]) => k !== 'group_seq'));
  const wanted = sortOf(req, allowSorts);
  const effSort = { name: wanted.name, dir: wanted.name ? wanted.dir : 'asc' };
  const sort = `${orderBy(req, allowSorts, defSort)}, p.id ASC`;
  const rows = await db.all(
    `SELECT p.id, p.recommend_seq, l.ordinal AS group_seq, p.title, p.category_code, p.members_text, p.first_member_name,
            p.recommend_unit, p.member_units, p.practice_years, p.is_reform_outcome, p.status, p.created_at,
            g.id AS group_id, g.name AS group_name,
            (SELECT COUNT(*) FROM assign_task t WHERE t.project_id = p.id AND t.active_key IS NOT NULL) AS expert_count,
            (SELECT COUNT(*) FROM assign_task t WHERE t.project_id = p.id AND t.active_key IS NOT NULL AND t.status IN ('submitted','resubmitted')) AS submitted_count,
            (SELECT COUNT(DISTINCT m.kind) FROM material_version v JOIN material m ON m.id = v.material_id
              WHERE v.project_id = p.id AND v.is_current = 1) AS material_kinds
     ${base} ORDER BY ${sort} LIMIT ? OFFSET ?`, [...args, size, offset]);
  /* 完成人/参与单位个数从姓名串与单位串现算，不再各存一列总数——
     存了就要负责同步，导入一次、手工改一次，两处不一致时没人说得清哪个是真的。 */
  const countOf = s => String(s || '').split(/[、,，;；]/).map(x => x.trim()).filter(Boolean).length;
  ok(res, {
    projects: rows.map(x => ({ ...x, category_name: categoryName(x.category_code), member_count: countOf(x.members_text), unit_count: countOf(x.member_units) })),
    statuses: PROJECT_STATUS, total, page, size,
    /* 回显真正生效的排序：白名单没命中时 name 是 null，界面据此显示"默认顺序"而不是一个假箭头 */
    sort: effSort,
  });
}));

/* ---------------- 派发前完整性校验 ---------------- */
/** 必须注册在 GET /:id 之前，否则 readiness 会被当成项目 id */
r.get('/readiness', admin, h(async (req, res) => ok(res, await projectReadiness(
  clean(req.query.batch_id, 32), { groupId: clean(req.query.group_id, 32) || null }))));

r.get('/:id', admin, h(async (req, res) => {
  const p = await db.get('SELECT * FROM project WHERE id = ?', [req.params.id]);
  if (!p) throw notFound('成果项目不存在');
  const [members, units, mats, group, removed] = await Promise.all([
    db.all('SELECT * FROM project_member WHERE project_id = ? ORDER BY ordinal', [p.id]),
    db.all('SELECT * FROM project_unit WHERE project_id = ? ORDER BY ordinal', [p.id]),
    db.all("SELECT m.*, (SELECT COUNT(*) FROM material_version v WHERE v.material_id = m.id) AS version_count, (SELECT v.id FROM material_version v WHERE v.material_id = m.id AND v.is_current = 1) AS current_version_id FROM material m WHERE m.project_id = ? AND m.status = 'active' ORDER BY m.sort", [p.id]),
    db.get('SELECT g.id, g.name, l.ordinal AS group_seq FROM project_group_link l JOIN review_group g ON g.id = l.group_id WHERE l.project_id = ?', [p.id]),
    db.get("SELECT COUNT(*) AS c FROM material WHERE project_id = ? AND status = 'removed'", [p.id]),
  ]);
  ok(res, {
    /* 申报书正文四章节（sections）与推荐单位意见（note）都已不再是系统字段：前者随四章节精简移除，
       后者过去只被导入建成空占位行、界面无处可读——这一节在申报书 PDF 里看（需求 §3.2、§3.1.1） */
    project: { ...p, category_name: categoryName(p.category_code) },
    members, units, group, materials: mats,
    /* 已移除的材料不在上面那份清单里，但"移除后旧分不计入"这件事必须让管理员看得见 */
    removed_materials: Number(removed?.c || 0),
    tasks: await db.all("SELECT t.id, t.status, t.assign_method, t.assigned_at, a.name AS expert_name, ep.org_name FROM assign_task t JOIN account a ON a.id = t.expert_id LEFT JOIN expert_profile ep ON ep.account_id = t.expert_id WHERE t.project_id = ? ORDER BY a.name", [p.id]),
    params: await getParams(p.batch_id),
  });
}));

/* ---------------- 手工建项与修改 ---------------- */
/**
 * 数值字段严格化。以前走 toInt/toNum，脏值会被悄悄兜底：
 * "abc"→0、true→1、[88]→88、1e999→null——于是推荐序号能变空、完成人数能变 0，
 * 界面看着正常，但后续按序号匹配成果、按完成人挂材料、汇总出表全都错位。
 * 现在一律 400 给中文原因：谁传错谁当场知道，而不是把脏数据留在库里。
 */
function strictNumField(raw, label, { int = true } = {}) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const v = toStrictNum(raw);
  if (v === null) throw badRequest(`${label}必须是数字，当前「${String(raw).slice(0, 20)}」不是`);
  if (int && !Number.isInteger(v)) throw badRequest(`${label}必须是整数，当前 ${v}`);
  if (v < 0) throw badRequest(`${label}不能为负数，当前 ${v}`);
  return v;
}

/** 完成人姓名串统一成分隔符一致的「张三、李四、王五」；顺手去掉空名与重复空白 */
export function normMembersText(raw) {
  const list = String(raw ?? '').split(/[、,，;；\n]+/).map(s => clean(s, 60)).filter(Boolean);
  return list.join('、');
}

function normalizeBasic(b) {
  const cat = clean(b.category_code, 8);
  const membersText = normMembersText(b.members_text ?? b.members);
  const firstName = clean(b.first_member_name, 64) || membersText.split('、')[0] || null;
  return {
    recommend_seq: strictNumField(b.recommend_seq, '单位推荐序号'),
    title: clean(b.title, 120),
    category_code: cat || null,
    members_text: membersText,
    first_member_name: firstName,
    recommend_unit: clean(b.recommend_unit, 200) || null,
    member_units: clean(b.member_units, 1000) || null,
    practice_years: strictNumField(b.practice_years, '实践检验年限', { int: false }),
    is_reform_outcome: b.is_reform_outcome ? 1 : 0,
  };
}

/**
 * 完成人姓名串 → project_member 明细行对齐（**回避校验 A 类读的是明细表，不是姓名串**）。
 * 母表改了子表不跟着改，就会出现"详情显示张三、李四，回避判定查到的还是旧名单"——
 * 命中冲突的专家被正常派发成自评自，且留痕按旧数据算，事后解释不了。
 * 按序位对齐：同名同序位保留原明细（出生年月、职称、贡献都不冲），多了补行、少了删行。
 */
async function syncMembersFromText(t, projectId, membersText) {
  const names = String(membersText || '').split('、').map(s => s.trim()).filter(Boolean);
  const rows = await t.all('SELECT id, name FROM project_member WHERE project_id = ? ORDER BY ordinal ASC, id ASC', [projectId]);
  for (const [i, name] of names.entries()) {
    const row = rows[i];
    if (row) {
      if (normMembersText(row.name) !== name) await t.run('UPDATE project_member SET name = ? WHERE id = ?', [name, row.id]);
    } else {
      await t.run('INSERT INTO project_member (id, project_id, ordinal, name) VALUES (?,?,?,?)', [newId(), projectId, i + 1, name]);
    }
  }
  for (const stale of rows.slice(names.length)) await t.run('DELETE FROM project_member WHERE id = ?', [stale.id]);
  return { names: names.length, had: rows.length };
}

r.post('/', admin, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  const data = normalizeBasic(req.body || {});
  assert(data.title, '请填写成果名称');
  /* 推荐序号是单位内部的相对排序，不同成果之间允许重复，不再做全局唯一性拦截 */
  const check = await checkProjectLimits(batchId, data);
  if (!check.ok) throw badRequest(`基本信息超出届次参数：${check.issues.map(i => `${i.reason}（当前 ${i.value}）`).join('；')}`, { issues: check.issues });
  const id = newId();
  await db.tx(async t => {
    await t.run(`INSERT INTO project (id, batch_id, recommend_seq, title, category_code, members_text, first_member_name,
        recommend_unit, member_units, practice_years, is_reform_outcome, status, source, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, batchId, data.recommend_seq, data.title, data.category_code, data.members_text, data.first_member_name,
        data.recommend_unit, data.member_units, data.practice_years, data.is_reform_outcome, 'imported', 'manual', nowStr()]);
    /* 手工建项：姓名串同步成 project_member 明细行（回避 A 类读的就是这张表） */
    await syncMembersFromText(t, id, data.members_text);
  });
  await audit(req, { action: 'project.create', objectType: 'project', objectId: id, objectLabel: data.title, batchId, detail: { source: 'manual' } });
  ok(res, { id, checks: check });
}));

r.patch('/:id', admin, h(async (req, res) => {
  const p = await db.get('SELECT * FROM project WHERE id = ?', [req.params.id]);
  if (!p) throw notFound('成果项目不存在');
  if (['summarized', 'locked'].includes(p.status)) throw conflict('成果已汇总锁定，不能修改基本信息');
  const data = normalizeBasic({ ...p, ...req.body });
  /* 推荐序号允许与其他成果重复（单位内部相对排序），这里不再校验唯一性 */
  const check = await checkProjectLimits(p.batch_id, data);
  if (!check.ok) throw badRequest(`基本信息超出届次参数：${check.issues.map(i => i.reason).join('；')}`, { issues: check.issues });
  const cols = Object.keys(data);
  /* 改「成果完成人」改的不是一列，而是一张表：明细行必须跟着姓名串对齐，
     否则界面显示新名单、回避校验仍按旧明细放行，出现"自评自"（交叉检查 S2）。 */
  const membersChanged = normMembersText(p.members_text) !== data.members_text;
  await db.tx(async t => {
    await t.run(`UPDATE project SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, [...cols.map(c => data[c]), nowStr(), p.id]);
    if (membersChanged) await syncMembersFromText(t, p.id, data.members_text);
  });
  await audit(req, { action: 'project.update', objectType: 'project', objectId: p.id, objectLabel: data.title, batchId: p.batch_id,
    detail: { fields: cols, ...(membersChanged ? { members_synced: data.members_text || '（已清空）' } : {}) } });
  ok(res, { checks: check });
}));

/* 申报书四章节的 PUT /:id/sections 与 GET /meta/sections 已随字段一并删除：
   正文、创新点、推广效果只在申报书 PDF 里读，系统不再结构化保存，也没有补录入口。 */

/* 完成人明细里**不存个人敏感信息**（出生年月、手机、邮箱、住址、奖惩）：回避判定与出表只用姓名与单位，
   这几列既无界面读写、导入通道也从不写入，已连列一起从库中撤下（见 db/index.mjs 的 DROP_COLUMNS）。
   完成单位的 contact/phone/email 是"该单位的经办人"，属机构信息、出表要用，另算。 */
const MEMBER_COLS = ['name', 'staff_no', 'gender', 'last_edu', 'prof_title', 'gov_duty', 'specialty', 'work_unit', 'contribution'];
const UNIT_COLS = ['name', 'competent_dept', 'contact', 'phone', 'fax', 'zip', 'address', 'email', 'contribution'];

async function replaceChildren({ projectId, rows, table, cols, limitKey, label }) {
  const proj = await db.get('SELECT batch_id, status FROM project WHERE id = ?', [projectId]);
  if (!proj) throw notFound('成果项目不存在');
  /* 汇总锁定后连明细一起冻住：完成人/完成单位是回避判定与出表的依据，
     锁定后还能改，导出的结果件与当时的留痕就对不上了（与「基本信息」PATCH 同口径）。 */
  if (['summarized', 'locked'].includes(proj.status)) throw conflict('成果已汇总锁定，不能修改完成人与完成单位明细');
  const params = await getParams(proj.batch_id);
  const limit = params[limitKey];
  const list = (rows || []).filter(x => cols.some(c => clean(x[c])));
  if (limit && list.length > limit) throw badRequest(`${label}最多 ${limit} 个，当前 ${list.length} 个`, { limit, count: list.length });
  await db.tx(async t => {
    await t.run(`DELETE FROM ${table} WHERE project_id = ?`, [projectId]);
    for (const [i, row] of list.entries()) {
      await t.run(`INSERT INTO ${table} (id, project_id, ordinal, ${cols.join(', ')}) VALUES (?,?,?${',?'.repeat(cols.length)})`,
        [newId(), projectId, i + 1, ...cols.map(c => clean(row[c], c === 'contribution' ? 4000 : 500) || null)]);
    }
    await t.run('UPDATE project SET updated_at = ? WHERE id = ?', [nowStr(), projectId]);
  });
  return { count: list.length, limit: limit ?? null };
}

r.put('/:id/members', admin, h(async (req, res) => {
  /* M9：旧名单必须在写入前读取——replaceChildren 整表删改，写后再查只能是新名单。 */
  const before = await db.all('SELECT name FROM project_member WHERE project_id = ? ORDER BY ordinal, id', [req.params.id]);
  const from = before.map(x => x.name).filter(Boolean);
  const out = await replaceChildren({
    projectId: req.params.id, rows: req.body?.members, table: 'project_member', cols: MEMBER_COLS, limitKey: 'member_max', label: '成果完成人',
  });
  /* 完成人名单是基本信息的一项（成果完成人 = 姓名按序拼接），改子表必须同步母表，
     否则详情显示"张三、李四"而回避校验按 project_member 查到的是另一批人。 */
  const p = await db.get('SELECT id, members_text, first_member_name FROM project WHERE id = ?', [req.params.id]);
  const names = (req.body?.members || []).map(m => clean(m?.name, 60)).filter(Boolean);
  if (names.length) {
    await db.run('UPDATE project SET members_text = ?, first_member_name = ?, updated_at = ? WHERE id = ?',
      [names.join('、'), names[0], nowStr(), p.id]);
  } else {
    await db.run('UPDATE project SET members_text = ?, updated_at = ? WHERE id = ?', ['', nowStr(), p.id]);
  }
  /* M9：完成人是回避判定与出表依据，整表替换后留痕 from/to 名单，事后能回答"谁改的、改成谁"。 */
  await audit(req, { action: 'project.update', objectType: 'project', objectId: p.id, batchId: p.batch_id,
    detail: { fields: ['members'], from, to: names } });
  ok(res, { ...out, members_text: names.join('、') });
}));
r.put('/:id/units', admin, h(async (req, res) => {
  /* M9：同完成人，旧名单先读再写。 */
  const before = await db.all('SELECT name FROM project_unit WHERE project_id = ? ORDER BY ordinal, id', [req.params.id]);
  const from = before.map(x => x.name).filter(Boolean);
  const out = await replaceChildren({
    projectId: req.params.id, rows: req.body?.units, table: 'project_unit', cols: UNIT_COLS, limitKey: 'unit_max', label: '成果完成单位',
  });
  const to = (req.body?.units || []).map(u => clean(u?.name, 500)).filter(Boolean);
  const p = await db.get('SELECT batch_id FROM project WHERE id = ?', [req.params.id]);
  await audit(req, { action: 'project.update', objectType: 'project', objectId: req.params.id, batchId: p?.batch_id || null,
    detail: { fields: ['units'], from, to } });
  ok(res, out);
}));

/* 推荐单位意见（PUT /:id/note）已随 project_note 表一并撤下：这一节在申报书 PDF 里读，
   系统里它只被导入建成空占位行、界面无处可读。调用本路径现在得到 404。 */

r.post('/:id/status', admin, h(async (req, res) => {
  const p = await db.get('SELECT * FROM project WHERE id = ?', [req.params.id]);
  if (!p) throw notFound('成果项目不存在');
  const to = String(req.body?.to || '');
  assert(PROJECT_STATUS[to], '未知目标状态');
  assertProjectMove(p.status, to, `成果「${p.title}」`);
  /* 回退边（撤回分组、退回评审中、解锁重算）必须写原因：这类变更会让已产生的评分与进度作废或重算，
     没有原因的留痕事后无法解释。内部逻辑（分组页、解锁重算）本来就带 reason，这里只补上"直接调接口"这条路。 */
  const reason = clean(req.body?.reason, 300);
  if (isProjectRollback(p.status, to)) assert(reason, `从「${PROJECT_STATUS[p.status]}」退回「${PROJECT_STATUS[to]}」必须说明原因`, conflict);
  /* M-19：带上原状态条件更新。原先只按 id 写，并发两次状态修改会互相覆盖，
     后写的一方不知道自己改的已经不是读到的那一版。 */
  const upd = await db.run('UPDATE project SET status = ?, updated_at = ? WHERE id = ? AND status = ?', [to, nowStr(), p.id, p.status]);
  if (!Number(upd?.changes)) throw conflict('成果状态刚被其他操作改过，请刷新后重试');
  await audit(req, { action: 'project.status', objectType: 'project', objectId: p.id, objectLabel: p.title, batchId: p.batch_id, detail: { from: p.status, to, reason: reason || null } });
  ok(res, { status: to });
}));

/** 删除仅限未进入评审的导入项目（材料版本与评分历史不可删，需求"只增不删"） */
r.delete('/:id', admin, h(async (req, res) => {
  const p = await db.get('SELECT * FROM project WHERE id = ?', [req.params.id]);
  if (!p) throw notFound('成果项目不存在');
  if (p.status !== 'imported') throw conflict(`成果当前为「${PROJECT_STATUS[p.status]}」，仅"已导入"状态可删除`);
  const tasks = await db.get('SELECT COUNT(*) AS c FROM assign_task WHERE project_id = ?', [p.id]);
  if (tasks?.c) throw conflict('该成果已有评审任务记录，不能删除');
  /* 先把要删的对象键收齐：行一删就再也找不回这些键了，桶里的文件会变成"没人引用、界面看不见、账单看得见"的孤儿 */
  const files = await db.all('SELECT storage_key, preview_key FROM material_version WHERE project_id = ?', [p.id]);
  await db.tx(async t => {
    for (const tb of ['project_member', 'project_unit', 'project_group_link', 'material']) {
      await t.run(`DELETE FROM ${tb} WHERE project_id = ?`, [p.id]);
    }
    await t.run('DELETE FROM material_version WHERE project_id = ?', [p.id]);
    await t.run('DELETE FROM project WHERE id = ?', [p.id]);
  });
  /* 落库成功再删文件；单个文件删不掉只告警，不把已经完成的删除回滚成"半删状态"（与届次删除同口径） */
  const storage = await getStorage();
  let removed = 0;
  for (const f of files) {
    for (const key of [f.storage_key, f.preview_key]) {
      if (!key) continue;
      try { await storage.remove(key); removed += 1; } catch (e) { console.warn(`[delete-project] 存储对象未清理 ${key}: ${e?.message || e}`); }
    }
  }
  invalidateAuthz('view:');
  await audit(req, { action: 'project.delete', objectType: 'project', objectId: p.id, objectLabel: p.title, batchId: p.batch_id, detail: { files_removed: removed, files_total: files.length } });
  ok(res, { files_removed: removed });
}));

/* ---------------- 导入 ---------------- */
r.post('/import/preview', admin, upload.single('file'), h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  if (!req.file) throw badRequest('未收到文件');
  const parsed = await parseSummaryWorkbook(req.file.buffer, { batchId, groupAck: formYes(req.body?.group_ack) });
  const invalid = parsed.rows.filter(x => x.issues.length);
  /* 上限预告一并给出：表里某个组写了 36 项、而本组上限只有 12 时，管理员在试运行这一步就该看见
     "导入后这组上限会被调到 36"，而不是导完再去分组页找为什么标红 */
  const groupCaps = await predictGroupCapsForRows(batchId, parsed.rows);
  ok(res, { ...parsed, group_caps: groupCaps, summary: { total: parsed.rows.length, invalid: invalid.length, valid: parsed.rows.length - invalid.length } });
}));

r.post('/import', admin, upload.single('file'), h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  const dryRun = req.body?.dry_run === '1' || req.body?.dry_run === 'true';
  assert(batchId, '请指定届次');
  if (!req.file) throw badRequest('未收到文件');
  const out = await idempotent(req, async () => {
    const r2 = await importProjects(req.file.buffer, { batchId, actorId: req.account.id, dryRun,
      filename: req.file.originalname, groupAck: formYes(req.body?.group_ack) });
    if (!dryRun) await audit(req, { action: 'project.import', objectType: 'project', batchId, objectLabel: req.file.originalname, detail: r2.stats || r2 });
    return r2;
  });
  ok(res, { ...out, dry_run: dryRun, file: req.file.originalname });
}));

/* ---------------- 压缩包批量导入 ---------------- */
/**
 * 材料包一次请求的上限走 config.upload.packageDirectMaxBytes（默认 50MB），
 * **不是**单文件上限 storage.maxBytes（300MB）。
 * 一个包里装的是几十项成果的两份 PDF，整包超过 300MB 是常态而不是例外；
 * 让这么大的包整份进内存（memoryStorage + 全量解析 zip）等于把 OOM 风险摆到常态路径上。
 * 超过本阈值时界面自动改走分片续传 + 分批导入的流式通道，包总大小另由 packageMaxBytes 兜。
 * 只收一个 file 字段。
 */
const uploadPkg = patchMulterNames(multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.upload.packageDirectMaxBytes, files: 1, fields: 8 },
}), { fileSize: config.upload.packageDirectMaxBytes });

/** 压缩包魔数校验（仅 zip）：给管理员中文提示，而不是让 multer/解压栈抛英文错。
 *  按文件头判断而不是后缀：别的类型改名成 .zip 也会被当成本身内容处理。 */
function assertPackage(file) {
  if (!file) throw badRequest('未收到压缩包文件，请选择 .zip 材料包');
  const b = file.buffer;
  if (!b || b.length < 8) throw badRequest('压缩包内容为空或过小，不是有效的 zip 文件');
  if (!isPackageBuffer(b)) {
    throw badRequest(`「${file.originalname || '上传文件'}」不是 zip 压缩包（本项目仅支持 .zip 材料包；RAR / 7z 请先重新压缩为 ZIP 再上传）`);
  }
}

/** 覆盖选择：all=覆盖全部命中项 | none=全部跳过 | 其余按逗号分隔的 project_id 列表逐条覆盖 */
function parseOverwrite(raw) {
  const v = String(raw ?? 'none').trim();
  if (v === 'all') return 'all';
  if (v === 'none' || v === '') return 'none';
  return v.split(',').map(s => s.trim()).filter(Boolean);
}

/* ---------------- 只导材料（材料分批到位，可多次上传） ---------------- */
r.post('/import-materials/preview', admin, uploadPkg.single('file'), h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  assertPackage(req.file);
  const plan = await planMaterialsOnlyImport(req.file.buffer, { batchId });
  ok(res, { ...plan, file: req.file.originalname, size_bytes: req.file.size });
}));

r.post('/import-materials/commit', admin, uploadPkg.single('file'), h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  assertPackage(req.file);
  /* 同名文件覆盖不记录历史版本，是不可逆的一步，所以默认一律不覆盖：
     不传 file_overwrite＝"还没表态"（结果里点名 needs_confirm），传 none＝"已决定不改已有文件"，
     两种都不写库，但措辞分开，管理员才知道下一步该点什么。 */
  const rawFileOw = req.body?.file_overwrite;
  const fileOverwrite = rawFileOw === undefined || rawFileOw === null || String(rawFileOw) === '' ? null : parseOverwrite(rawFileOw);
  const out = await idempotent(req, async () => commitMaterialsOnlyImport(req.file.buffer, {
    batchId, actorId: req.account.id, fileOverwrite,
  }));
  await audit(req, {
    action: 'project.import_materials', objectType: 'project', batchId, objectLabel: req.file.originalname,
    detail: { ...out.stats, attached: out.attached, unchanged: out.unchanged, failed: out.failed,
      replaced: out.replaced, kept: out.kept, needs_confirm: (out.needs_confirm || []).length,
      file_overwrite: out.file_overwrite_mode },
  });
  ok(res, { ...out, file: req.file.originalname });
}));

/** 表 + 材料合并导入（材料一次到齐时用；分批到齐请走上方 import-materials） */
r.post('/import-package/preview', admin, uploadPkg.single('file'), h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  assertPackage(req.file);
  const plan = await planPackageImport(req.file.buffer, { batchId, groupAck: formYes(req.body?.group_ack) });
  ok(res, { ...plan, file: req.file.originalname, size_bytes: req.file.size, dry_run: true });
}));

/** 正式导入：命中库中已有成果时必须由管理员显式给出覆盖决定 */
r.post('/import-package/commit', admin, uploadPkg.single('file'), h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  assertPackage(req.file);
  assert(req.body?.overwrite !== undefined && req.body.overwrite !== '', '请先选择对库中已有成果的处理方式（覆盖/跳过）');
  const overwrite = parseOverwrite(req.body.overwrite);
  const allowMissing = formYes(req.body?.allow_missing_materials);
  /* N-4：部分失败抛 409 时审计也不能丢——已写入的成果行没有留痕，事后无法对账。
     失败时把冲突里带的明细（failed/manual_check）一并记下再原样抛出。 */
  let out;
  try {
    out = await idempotent(req, async () => commitPackageImport(req.file.buffer, {
      batchId, actorId: req.account.id, overwrite, allowMissingMaterials: allowMissing, groupAck: formYes(req.body?.group_ack),
    }));
  } catch (e) {
    await audit(req, {
      action: 'project.import_package', objectType: 'project', batchId, objectLabel: req.file.originalname,
      detail: { partial_error: e.message, ...(e.extra?.result?.stats || {}), failed: e.extra?.failed,
        manual_check: e.extra?.manual_check_project_ids, file: req.file.originalname, size_bytes: req.file.size, overwrite },
    }).catch(() => {});
    throw e;
  }
  await audit(req, {
    action: 'project.import_package', objectType: 'project', batchId, objectLabel: req.file.originalname,
    detail: { ...(out.stats || {}), file: req.file.originalname, size_bytes: req.file.size, overwrite },
  });
  ok(res, { ...out, file: req.file.originalname });
}));

/** 回避判定所需的单位/人员清单（分配页展示） */
r.get('/:id/avoid-context', admin, h(async (req, res) => {
  const { projectUnits } = await import('../services/avoidance.mjs');
  ok(res, await projectUnits(req.params.id));
}));

export default r;
