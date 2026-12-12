/**
 * 本地开发/测试专用：重建一套**完全虚构**的演示库。
 *
 * 只接受 SQLite + 本地存储 + 非 production；先 reset 全表，再按真实业务服务链路生成：
 * 届次参数/评分表 → 成果导入 → 材料导入 → 分组派发（含回避缺口）→ 草稿/提交/修订 → 汇总快照。
 *
 * 用法：npm run db:demo
 */
import fs from 'node:fs';
import path from 'node:path';
import config from '../server/config.mjs';
import { initDb, reset, db } from '../server/db/index.mjs';
import { runDataMigrations } from '../server/db/migrations.mjs';
import { newId, nowStr, js } from '../server/lib/util.mjs';
import { hashPassword, sealPassword } from '../server/lib/auth.mjs';
import { applyPreset, setParams } from '../server/lib/params.mjs';
import { addVersion } from '../server/services/material.mjs';
import { setGroupPanel, syncGroupTasks } from '../server/services/assign.mjs';
import { saveDraft, submitMany } from '../server/services/review.mjs';
import { runSummary } from '../server/services/summary.mjs';
import { importProjects, IMPORT_COLUMNS, IMPORT_MATERIALS } from '../server/services/xlsx-import.mjs';
import { commitMaterialsOnlyImport } from '../server/services/package-import.mjs';
import { planImportJob, advanceImportJob, finishImportJob } from '../server/services/import-job.mjs';
import { getStorage, digestAsync } from '../server/lib/storage.mjs';
import { projectReadiness } from '../server/services/readiness.mjs';
import { simplePdf } from '../server/lib/pdf.mjs';
import { CATEGORY_14 } from '../server/services/states.mjs';
import { TEMPLATE_SHEET_NAME } from '../server/services/xlsx-export.mjs';
import { defaultBands, defaultRules } from '../server/services/template.mjs';
import { zip } from '../server/lib/zip.mjs';
import * as XLSX from 'xlsx';

/* ---------------- 安全闸门：只允许打本地 SQLite 库 ---------------- */
if (config.env === 'production') throw new Error('db:demo 禁止在 production 环境运行');
if (config.db.driver !== 'sqlite') throw new Error('db:demo 只支持 SQLite');
if (config.storage.driver !== 'local') throw new Error('db:demo 只支持本地存储');
const dbFile = path.resolve(config.db.file);
if (!dbFile.replace(/\\/g, '/').toLowerCase().endsWith('/data/review.db')) {
  throw new Error(`db:demo 拒绝操作非默认本地库：${dbFile}`);
}

/* ---------------- 虚构字典 ---------------- */
const CAT = Object.fromEntries(CATEGORY_14);
const GROUPS = [
  { name: '星海课程与教学内容组', prefix: 'KC', tag: '课', cats: ['01', '05', '06'] },
  { name: '启明思政与实践育人组', prefix: 'ZH', tag: '政', cats: ['04', '10', '12'] },
  { name: '云麓基础与双创实践组', prefix: 'JC', tag: '基', cats: ['02', '07', '11'] },
];
const TAGS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸', '子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];
const EXPERT_ORGS = ['星海评审中心', '启明评审中心', '云麓评审中心', '青岚教育评价院', '北辰教学评估院'];
const MEMBERS = ['成甲', '成乙', '成丙', '成丁', '成戊', '成己', '成庚', '成辛', '成壬', '成癸'];

/* 18 个推荐单位全不重复：材料文件夹按「推荐单位-第一完成人」匹配，重复单位会让模糊匹配串到别的项目 */
const TITLES = [
  ['星海大学', '成甲', '示例成果：贯通式课程体系的重构与实践', '05', 4],
  ['云麓理工学院', '成乙', '示例成果：项目驱动的专业核心课改革', '06', 3],
  ['启明学院', '成丙', '示例成果：大思政格局下的实践育人体系', '04', 5],
  ['北辰大学', '成丁', '示例成果：跨学科课程模块与学分认定改革', '01', 3],
  ['青岚大学', '成戊', '示例成果：创新创业教育与专业教育融合', '10', 4],
  ['澜江学院', '成己', '示例成果：教师教学能力分层提升机制', '12', 3],
  ['远山大学', '成庚', '示例成果：基础学科拔尖人才培养模式探索', '02', 5],
  ['明泽学院', '成辛', '示例成果：医工交叉实践课程建设', '07', 4],
  ['临川学院', '成壬', '示例成果：面向未来的数字化教学形态', '11', 3],
  ['澄川大学', '成癸', '示例成果：课程思政示范课群建设', '05', 4],
  ['岚山学院', '成甲', '示例成果：关键领域人才培养协同机制', '06', 3],
  ['星渚大学', '成乙', '示例成果：社会实践与专业训练一体化', '04', 5],
  ['沐光学院', '成丙', '示例成果：综合评价改革的课堂落地', '12', 3],
  ['青屿大学', '成丁', '示例成果：跨学科创新实践平台建设', '10', 4],
  ['望澜学院', '成戊', '示例成果：基础课程分层分类教学改革', '02', 5],
  ['松原大学', '成己', '示例成果：新医科临床前课程整合', '07', 4],
  ['汀兰学院', '成庚', '示例成果：智慧教学环境与资源共建', '11', 3],
  ['汇智学院', '成辛', '示例成果：产教融合课程包开发与推广', '05', 4],
];
const PROJECTS = TITLES.map(([unit, first, title, cat, years], i) => ({
  seq: i + 1, unit, first, title, cat, years,
  members: 5 + (i % 4), units: 1 + (i % 3), reform: i % 2,
  group: GROUPS.find(g => g.cats.includes(cat)).name,
}));
const projOf = seq => PROJECTS.find(p => p.seq === seq);
const avoidUnitOf = gi => PROJECTS.find(p => p.group === GROUPS[gi].name).unit;

const EXPERTS = GROUPS.flatMap((g, gi) => Array.from({ length: 7 }, (_, i) => ({
  login: `demo${g.prefix}${i + 1}`,
  name: `${g.tag}${TAGS[gi * 7 + i]}`,
  org: EXPERT_ORGS[(gi * 7 + i) % EXPERT_ORGS.length],
  discipline: '演示评审方向',
  title: '演示教授',
  /* 每组最后一位评委回避本组第 1 项成果的推荐单位，用来演示回避缺口台账 */
  avoid: i === 6 ? [avoidUnitOf(gi)] : [],
})));

const ADMIN_PWD = 'Demo#Admin2026';
const expertPwd = e => `Demo#${e.prefix || e.login.slice(4, 6)}${e.login.slice(-1)}`;
const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const dayAt = (offset, hms) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hms}`;
};
const say = o => console.log('[demo] ' + Object.entries(o).map(([k, v]) => `${k}=${v}`).join(' | '));

/* ---------------- 清空材料文件（只在本地存储根目录下） ---------------- */
function purgeStorage() {
  const root = path.resolve(config.storage.dir);
  fs.mkdirSync(root, { recursive: true });
  const entries = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  let files = 0, dirs = 0;
  for (const e of entries) {
    if (!e.isFile()) continue;
    fs.rmSync(path.join(e.parentPath || root, e.name));
    files += 1;
  }
  for (const e of entries.filter(x => x.isDirectory()).reverse()) {
    const p = path.join(e.parentPath || root, e.name);
    try { if (fs.readdirSync(p).length === 0) { fs.rmdirSync(p); dirs += 1; } } catch { /* 已随父删除 */ }
  }
  return { files, dirs, root };
}

/* ---------------- 成果信息汇总表（与导入模板同源） ---------------- */
function buildWorkbook() {
  const headers = IMPORT_COLUMNS.map(c => c.header);
  const put = (row, key, v) => {
    const i = IMPORT_COLUMNS.findIndex(c => c.key === key);
    if (i >= 0) row[i] = v;
  };
  const data = PROJECTS.map(p => {
    const row = headers.map(() => '');
    put(row, 'submit_time', `2026-04-${String(1 + p.seq % 27).padStart(2, '0')} 09:20:00`);
    put(row, 'answer_id', `DEMO${1000 + p.seq}`);
    put(row, 'answer_seconds', 480 + p.seq * 7);
    put(row, 'submitter', p.first);
    put(row, 'recommend_seq', p.seq);
    put(row, 'title', p.title);
    put(row, 'member_total', p.members);
    MEMBERS.slice(0, p.members).forEach((name, i) => put(row, `member${i + 1}_name`, name));
    put(row, 'recommend_unit', p.unit);
    put(row, 'member_units', [p.unit, ...Array.from({ length: p.units - 1 }, (_, i) => `协作单位${i + 1}`)].join('、'));
    put(row, 'category_code', p.cat);
    put(row, 'practice_years', p.years);
    put(row, 'is_reform_outcome', p.reform ? '是' : '否');
    put(row, 'group_name', p.group);
    return row;
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...data]), TEMPLATE_SHEET_NAME);
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}

/* ---------------- 演示材料 PDF ---------------- */
const folderOf = p => `${p.unit}-${p.first}`;
const materialPdf = (p, kind) => simplePdf({
  title: `DEMO ${p.seq} ${kind === 'application' ? 'APPLICATION' : 'ANNEX'}`,
  lines: [
    'LOCAL DEMO MATERIAL - FICTIONAL DATA ONLY',
    `Material: ${IMPORT_MATERIALS.find(m => m.kind === kind)?.name || kind}`,
    `Project: ${p.title}`,
    `Unit: ${p.unit}    First member: ${p.first}`,
    `Category: ${p.cat} ${CAT[p.cat] || ''}    Years: ${p.years}`,
    kind === 'application' ? 'Contents: cover, basic info, four chapters, effects' : 'Contents: summary, supporting list, proofs',
  ],
});
const folderEntries = p => IMPORT_MATERIALS.map(m => ({
  name: `${folderOf(p)}/${folderOf(p)}-${m.kind === 'application' ? '申报书' : '附件'}.pdf`,
  data: materialPdf(p, m.kind),
}));
async function importMaterials() {
  const first = zip(PROJECTS.filter(p => p.seq <= 12).flatMap(folderEntries));
  const second = zip(PROJECTS.filter(p => p.seq > 12).flatMap(folderEntries));
  const a = await commitMaterialsOnlyImport(first, { batchId: BATCH_ID, actorId: ADMIN_ID });
  const b = await commitMaterialsOnlyImport(second, { batchId: BATCH_ID, actorId: ADMIN_ID });
  const again = await commitMaterialsOnlyImport(first, { batchId: BATCH_ID, actorId: ADMIN_ID });
  say({ step: '材料导入', 第一批: a.attached, 第二批: b.attached, 重复导入新增: again.versions, 内容一致: again.unchanged });
}

/* 导入作业：走真实的 plan→advance→finish 链路，让作业列表、条目台账、审计与上传会话都有演示数据 */
async function createDemoImportJob() {
  const buf = zip(PROJECTS.flatMap(folderEntries));
  const storage = await getStorage();
  const sid = newId(), key = `demo/packages/${sid}.zip`, chunk = 5 * 1024 * 1024;
  await storage.put(key, buf);
  await db.run(
    `INSERT INTO upload_session (id, batch_id, created_by, mode, file_name, size_bytes, sha256, chunk_size, chunk_total,
       package_key, status, received_json, created_at, updated_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,'merged','[]',?,?,?)`,
    [sid, BATCH_ID, ADMIN_ID, 'materials_package', '演示材料包.zip', buf.length, await digestAsync(buf),
      chunk, Math.ceil(buf.length / chunk), key, nowStr(), nowStr(), dayAt(1, '23:59:59')]);
  const planned = await planImportJob({ batchId: BATCH_ID, uploadId: sid, actorId: ADMIN_ID });
  let r;
  for (let i = 0; i < 20; i += 1) {
    r = await advanceImportJob({ jobId: planned.id, limit: 50, actorId: ADMIN_ID });
    if (r.finished) break;
  }
  const done = await finishImportJob({ jobId: planned.id, actorId: ADMIN_ID, keepPackage: true });
  /* 全部条目在计划阶段就是 kept/unchanged 时 total_items 会是 0，但作业页要显示真实条目数 */
  await db.run('UPDATE import_job SET total_items=(SELECT COUNT(*) FROM import_job_item WHERE job_id=?) WHERE id=?', [done.id, done.id]);
  const fresh = await db.get('SELECT * FROM import_job WHERE id=?', [done.id]);
  say({ step: '导入作业', 作业: fresh.id, 条目: fresh.total_items, 已完成: fresh.done_items, 状态: fresh.status });
}

/* ---------------- 主流程 ---------------- */
await initDb();
await reset();
await runDataMigrations();
const purged = purgeStorage();
say({ step: '重建', db: dbFile, storageRemoved: purged.files });

const adminId = newId();
const adminHash = hashPassword(ADMIN_PWD);
await db.run(
  'INSERT INTO account (id, login_name, name, role, password_hash, password_salt, pwd_enc, must_change_pwd, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  [adminId, 'admin', '演示管理员', 'admin', adminHash.hash, adminHash.salt, sealPassword(ADMIN_PWD), 0, 'active', nowStr()]);
const ADMIN_ID = adminId;

const BATCH_ID = newId();
await db.run(
  'INSERT INTO batch (id, year, code, name, level, status, review_start, review_end, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  [BATCH_ID, 2026, 'DEMO2026', '2026年演示教学成果奖（虚构数据）', '校级', 'draft',
    dayAt(-15, '09:00:00'), dayAt(15, '18:00:00'), ADMIN_ID, nowStr()]);
await applyPreset(BATCH_ID, '校级');
await setParams(BATCH_ID, {
  title_max_chars: 60, member_max: 10, unit_max: 5, practice_years_min: 2,
  group_min_projects: 1, group_max_projects: 50,
  material_max_mb: 300, material_allowed_ext: 'pdf,doc,docx,xls,xlsx,ppt,pptx,zip,rar,jpg,jpeg,png',
  summary_strategy: 'drop_high_low', summary_drop_high: 1, summary_drop_low: 1,
  summary_missing_policy: 'exclude', summary_overdue_policy: 'include',
  disc_min_samples: 4, few_experts_policy: 'mark', deadline_reminder_hours: 24,
});

const tplId = newId();
await db.run('INSERT INTO score_template (id, batch_id, name, total_score, status, created_at) VALUES (?,?,?,?,?,?)',
  [tplId, BATCH_ID, '演示评分表（百分制）', 100, 'active', nowStr()]);
const IND = [
  ['SCI', '成果科学性', 0.30, '演示：是否符合教育规律与教学实际'],
  ['INN', '成果创新性', 0.30, '演示：理念、机制、模式的原创性'],
  ['EFF', '成果实效性', 0.25, '演示：解决教学问题的实际效果'],
  ['SPR', '成果推广性', 0.15, '演示：示范效应与可复制性'],
];
const indicatorIds = {};
for (const [i, [code, name, weight, guide]] of IND.entries()) {
  const id = newId();
  indicatorIds[code] = id;
  await db.run('INSERT INTO score_indicator (id, template_id, code, name, max_score, weight, min_score, guide, sort) VALUES (?,?,?,?,?,?,?,?,?)',
    [id, tplId, code, name, 100, weight, 0, guide, i]);
}
for (const [i, b] of defaultBands(100).entries()) {
  await db.run('INSERT INTO grade_band (id, template_id, name, min_total, max_total, sort) VALUES (?,?,?,?,?,?)',
    [newId(), tplId, b.name, b.min, b.max, i]);
}
for (const r of defaultRules()) {
  await db.run('INSERT INTO score_rule (id, template_id, rule_key, threshold, action, message, enabled) VALUES (?,?,?,?,?,?,1)',
    [newId(), tplId, r.key, r.threshold, r.action, r.message]);
}

const expertIds = {};
for (const e of EXPERTS) {
  const id = newId();
  const pwd = expertPwd(e);
  const h = hashPassword(pwd);
  await db.run(
    'INSERT INTO account (id, login_name, name, role, password_hash, password_salt, pwd_enc, must_change_pwd, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [id, e.login, e.name, 'expert', h.hash, h.salt, sealPassword(pwd), 0, 'active', nowStr()]);
  await db.run(
    'INSERT INTO expert_profile (id, account_id, org_name, discipline, title, avoid_orgs, avoid_projects, created_at) VALUES (?,?,?,?,?,?,?,?)',
    [newId(), id, e.org, e.discipline, e.title, js(e.avoid), '[]', nowStr()]);
  expertIds[e.login] = id;
}
say({ step: '账号', 管理员: 1, 专家: EXPERTS.length });

const imp = await importProjects(buildWorkbook(), { batchId: BATCH_ID, actorId: ADMIN_ID, dryRun: false, filename: '成果信息汇总表.xlsx' });
say({ step: '成果导入', 新增: imp.imported, 跳过: imp.skipped, 失败: imp.failed });
await importMaterials();
await createDemoImportJob();
await db.run("UPDATE batch SET status='reviewing', updated_at=? WHERE id=?", [nowStr(), BATCH_ID]);
const groups = await db.all('SELECT id, name FROM review_group WHERE batch_id=? ORDER BY created_at', [BATCH_ID]);
for (const g of groups) {
  const prefix = GROUPS.find(x => x.name === g.name).prefix;
  const logins = EXPERTS.filter(e => e.login.startsWith(`demo${prefix}`)).map(e => e.login);
  await setGroupPanel({ groupId: g.id, expertIds: logins.map(l => expertIds[l]), actorId: ADMIN_ID });
}
const ready = await projectReadiness(BATCH_ID);
if (!ready.ok) throw new Error(`演示数据派发前校验未通过：${JSON.stringify(ready.blocking).slice(0, 500)}`);
say({ step: '派发前校验', 成果: ready.stats.projects_total, 材料齐备: `${ready.stats.materials_ready}/${ready.stats.projects_total}` });

for (const g of groups) {
  const prefix = GROUPS.find(x => x.name === g.name).prefix;
  const logins = EXPERTS.filter(e => e.login.startsWith(`demo${prefix}`)).map(e => e.login);
  const s = await syncGroupTasks({ groupId: g.id, actorId: ADMIN_ID });
  say({ step: '派发', 组: g.name, 评委: logins.length, 新任务: s.assigned.length, 回避跳过: s.skipped.length });
}

const tasks = await db.all(
  'SELECT t.id, t.expert_id, p.recommend_seq FROM assign_task t JOIN project p ON p.id=t.project_id WHERE t.batch_id=? AND t.active_key IS NOT NULL',
  [BATCH_ID]);
const taskMap = new Map();
for (const t of tasks) taskMap.set(`${t.recommend_seq}:${t.expert_id}`, t.id);

const baseOf = seq => 72 + ((seq * 7) % 21);
const offsets = [3, -2, 1, -4];
const itemScoresFor = total => IND.map(([, , w], i) => round2(clamp(total + offsets[i] * (1 - w), 0, 100)));
const totalFor = scores => round2(scores.reduce((a, s, i) => a + s * IND[i][2], 0));

async function writeItems(submissionId, scores) {
  for (const [i, [code]] of IND.entries()) {
    await db.run(
      'INSERT INTO review_item (id, submission_id, indicator_id, indicator_code, indicator_name, score, max_score, comment, sort) VALUES (?,?,?,?,?,?,?,?,?)',
      [newId(), submissionId, indicatorIds[code], code, IND[i][1], scores[i], 100, '演示评分明细', i]);
  }
}

let submitted = 0, drafted = 0, revised = 0;
for (const p of PROJECTS) {
  const rows = [...taskMap.entries()].filter(([k]) => k.startsWith(`${p.seq}:`)).map(([, id]) => id);
  const base = baseOf(p.seq);
  for (let i = 0; i < rows.length; i += 1) {
    const taskId = rows[i];
    const task = await db.get('SELECT * FROM assign_task WHERE id=?', [taskId]);
    /* 每组成果留 1 条只存草稿、1 条完全未动，覆盖待办与暂存两种状态 */
    if (i === rows.length - 1 && p.seq % 2 === 0) {
      await saveDraft({ taskId, expertId: task.expert_id,
        draft: { total_score: base - 6, overall_opinion: '演示：已暂存草稿，尚未提交。', overall_grade: null } });
      drafted += 1;
      continue;
    }
    if (i === rows.length - 1) continue;
    const scores = itemScoresFor(base + [0, -3, 4, -6, 2, -1, 5][i % 7]);
    const first = await submitMany({ taskId, expertId: task.expert_id, totalScore: totalFor(scores),
      overallOpinion: '演示：材料完整，成果达到相应档位。', acknowledged: true });
    await writeItems(first.submission_id, scores);
    submitted += 1;
    /* 第 3、9、15 项演示提交后修订：产生历史版本与 revision 留痕 */
    if ([3, 9, 15].includes(p.seq) && i === 0) {
      const s2 = itemScoresFor(base + 6);
      const second = await submitMany({ taskId, expertId: task.expert_id, totalScore: totalFor(s2),
        overallOpinion: '演示：复核后修订评分。', acknowledged: true });
      await writeItems(second.submission_id, s2);
      revised += 1;
    }
  }
}
say({ step: '评分', 已提交任务: submitted, 修订版本: revised, 暂存草稿: drafted, 未动任务: tasks.length - submitted - drafted });

/* 一项成果做实质材料更新并安排一位评委重提，演示“需重评”与版本集漂移 */
const demoSeq = 1;
const demoProject = (await db.all('SELECT id FROM project WHERE batch_id=? ORDER BY recommend_seq', [BATCH_ID]))[demoSeq - 1];
const app = await db.get("SELECT id FROM material WHERE project_id=? AND kind='application' AND status='active'", [demoProject.id]);
if (app) {
  const p = projOf(demoSeq);
  const v = await addVersion({
    projectId: demoProject.id, materialId: app.id, kind: 'application', name: '教学成果奖申报书',
    buffer: materialPdf(p, 'application'), fileName: `${folderOf(p)}-申报书.pdf`,
    changeType: 'substantive', note: '演示：材料实质更新后需重评', actorId: ADMIN_ID,
  });
  const recheckTasks = await db.all(
    "SELECT id, expert_id FROM assign_task WHERE project_id=? AND active_key IS NOT NULL AND status='needs_recheck'", [demoProject.id]);
  if (recheckTasks.length) {
    const t = recheckTasks[0];
    const scores = itemScoresFor(baseOf(demoSeq) + 4);
    const r = await submitMany({ taskId: t.id, expertId: t.expert_id, totalScore: totalFor(scores),
      overallOpinion: '演示：已按新版本材料复核并重提。', acknowledged: true });
    await writeItems(r.submission_id, scores);
  }
  say({ step: '材料重评', 新版本: v.ver_no, 需重评: recheckTasks.length });
}

const snap = await runSummary({ batchId: BATCH_ID, cfg: {}, actorId: ADMIN_ID });
await db.run(
  'INSERT INTO audit_log (id, batch_id, actor_id, actor_role, action, object_type, object_label, detail_json, ip, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  [newId(), BATCH_ID, ADMIN_ID, 'admin', 'demo.build', 'batch', BATCH_ID,
    js({ source: 'scripts/build-local-demo.mjs', projects: PROJECTS.length, experts: EXPERTS.length,
      submitted, revised, drafted, snapshot: snap.snapshot_id }), 'local-demo', nowStr()]);

const counts = {};
for (const t of ['account', 'batch', 'batch_param', 'project', 'project_member', 'project_unit', 'review_group',
  'group_expert', 'material', 'material_version', 'assign_task', 'avoid_check_log', 'assign_gap',
  'review_sheet', 'review_submission', 'review_item', 'review_revision', 'summary_snapshot', 'summary_row',
  'audit_log', 'import_job', 'import_job_item', 'upload_session']) {
  counts[t] = (await db.get(`SELECT COUNT(*) c FROM ${t}`)).c;
}
say({ step: '完成', counts: JSON.stringify(counts) });
console.log(`[demo] 管理员：admin / ${ADMIN_PWD}`);
console.log(`[demo] 专家登录号：${EXPERTS.map(e => e.login).join(', ')}`);
console.log(`[demo] 专家口令规则：Demo#<组前缀><序号>，如 demoKC1 的口令为 Demo#KC1`);
