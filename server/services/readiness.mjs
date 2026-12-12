/**
 * 派发前完整性校验（需求 §5.3、§八「成果 → 分组 → 材料 → 派发」）
 *
 * 管理员可以多次导入汇总表、分批导入材料，但把成果发送给专家之前必须一次通过全部「阻断项」。
 * 校验维度（阻断）：届次配置 → 成果已导入 → 每项已归组 → 每项材料齐备 → 每组有固定评委
 *                  → 组内成果数在上下限内 → 评委账号可用
 * 校验维度（提示，不阻断派发）：回避冲突（派发时逐对跳过并留痕）、成果完成人名单缺失、
 *                  匹配键缺失（推荐单位/第一完成人为空会影响后续材料导入）
 */
import { db } from '../db/index.mjs';
import { notFound, conflict } from '../lib/errors.mjs';
import { nowStr, clean, normTime } from '../lib/util.mjs';
import { IMPORT_MATERIALS } from './xlsx-import.mjs';
import { loadAvoidanceContext, checkAvoidanceWith } from './avoidance.mjs';
import { getParams } from '../lib/params.mjs';
import { groupOrderSql } from './group-order.mjs';

const KIND_NAME = Object.fromEntries(IMPORT_MATERIALS.map(m => [m.kind, m.name]));
const ph = n => Array.from({ length: n }, () => '?').join(',');

/** 评委数不齐时按届次参数给的三种说法（界面与阻断原因共用一份，避免两处各写一遍） */
const SHORTAGE_HINT = {
  mark: '在「看板 → 回避缺口」里补派评委，或写明不补派的原因；排名照常进行，但界面与导出都会标注该成果的评委数',
  single: '在「看板 → 回避缺口」里补派评委；评委不足的成果不排入名次，单列为「评委不足」',
  block: '在「看板 → 回避缺口」里补派评委或写明不补派；本口径下评委不齐的成果不放行派发',
};

/** 校验项文案：界面直接按 label + hint 展示，problems 给出可操作的定位信息 */
const META = [
  { key: 'batch_config', label: '届次与评审时间', level: 'block', hint: '在「届次设置」填评审开始与截止时间' },
  { key: 'template', label: '评分模板已启用', level: 'block', hint: '在「评分模板」启用一套含分档区间的模板（满分与档位是专家打分的依据）' },
  { key: 'projects', label: '成果项目已导入', level: 'block', hint: '点「导入汇总表」把本届次成果写入系统' },
  { key: 'grouped', label: '每项成果都已归组', level: 'block', hint: '在「分组与评委」把未分组成果归入评审组（已下发的成果要退回请先「撤回未分组」），或在汇总表「评审组」列填组名后重新导入' },
  { key: 'materials', label: '每项成果材料齐备', level: 'block', hint: '申报书与申报书附件都要有当前版：点「导入材料」分批上传 zip，或在成果详情里单独补传' },
  { key: 'group_panel', label: '每个评审组都配了固定评委', level: 'block', hint: '在「分组与评委」为每个组设定评委名单' },
  { key: 'group_limits', label: '组内成果数在上下限内', level: 'block', hint: '调整分组或在「届次设置」改每组成果数上下限' },
  { key: 'panel_accounts', label: '评委账号可用', level: 'block', hint: '启用或更换被停用的专家账号' },
  { key: 'avoidance', label: '回避冲突', level: 'warn', hint: '命中回避的「专家 × 成果」不会派发，派发时跳过并登记为「回避缺口」；请到看板·回避缺口补派评委或写明不补派的原因' },
  { key: 'expert_shortage', label: '成果评委数齐整', level: 'warn', hint: SHORTAGE_HINT.mark },
  { key: 'members', label: '成果完成人名单', level: 'warn', hint: '完成人按「张三、李四、王五」拼接，既是基本信息也是回避判定依据；缺失的到成果详情·基本信息补录' },
  { key: 'match_keys', label: '材料匹配键（推荐单位 + 第一完成人）', level: 'warn', hint: 'zip 材料包按「推荐单位-第一完成人姓名」命名文件夹，缺失会影响自动挂接' },
];

function checkOf(key, problems, note, opt = {}) {
  const meta = META.find(m => m.key === key);
  const bad = (problems || []).length > 0;
  return {
    /* 少数几项的级别由届次参数决定（如"评委数不齐"在 block 口径下要能真的挡住派发），
       所以这里允许覆盖 META 里的默认级别与文案，但默认值仍然只在 META 写一次。 */
    key, label: meta.label, level: opt.level || meta.level, hint: opt.hint || meta.hint,
    ok: !bad, count: problems.length, note: note || '', problems: problems || [],
  };
}

export async function projectReadiness(rawBatchId, { groupId = null } = {}) {
  const batchId = clean(rawBatchId, 32);
  if (!batchId) throw notFound('请指定届次');
  const b = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!b) throw notFound('届次不存在');
  const onlyGroup = clean(groupId, 32) || null;

  /* ---------- 成果与分组 ---------- */
  const projects = await db.all(
    `SELECT p.id, p.recommend_seq, p.title, p.status, p.recommend_unit, p.first_member_name,
            p.members_text, l.group_id, g.name AS group_name
     FROM project p
     LEFT JOIN project_group_link l ON l.project_id = p.id
     LEFT JOIN review_group g ON g.id = l.group_id
     WHERE p.batch_id = ? ${onlyGroup ? 'AND l.group_id = ?' : ''} ORDER BY p.recommend_seq, p.id`,
    onlyGroup ? [batchId, onlyGroup] : [batchId]);
  const ids = projects.map(p => p.id);

  const groups = onlyGroup
    ? await db.all('SELECT * FROM review_group WHERE id = ? AND batch_id = ?', [onlyGroup, batchId])
    : await db.all(`SELECT * FROM review_group WHERE batch_id = ? ORDER BY ${groupOrderSql()}`, [batchId]);
  /* 传了别届次的组 id 时不能"查不到组就当作没组"，否则报告结论会误导管理员 */
  if (onlyGroup && !groups.length) throw notFound('该评审组不属于本届次，无法按组校验');
  const gids = groups.map(g => g.id);

  /* ---------- 材料：每项成果的当前版覆盖了哪几种 ---------- */
  const have = ids.length ? await db.all(
    `SELECT v.project_id, m.kind, COUNT(*) AS c
     FROM material_version v JOIN material m ON m.id = v.material_id
     WHERE v.is_current = 1 AND m.status = 'active' AND v.project_id IN (${ph(ids.length)})
     GROUP BY v.project_id, m.kind`, ids) : [];
  const haveMap = new Map(have.map(x => [`${x.project_id}|${x.kind}`, Number(x.c) || 0]));

  /* ---------- 评委名单与账号状态 ---------- */
  const panelRows = gids.length ? await db.all(
    `SELECT ge.group_id, ge.expert_id, a.name, a.status, a.role, g.name AS group_name
     FROM group_expert ge
     JOIN account a ON a.id = ge.expert_id
     JOIN review_group g ON g.id = ge.group_id
     WHERE ge.group_id IN (${ph(gids.length)})
     ORDER BY ge.group_id, ge.ordinal`, gids) : [];
  const panelByGroup = new Map();
  for (const row of panelRows) {
    if (!panelByGroup.has(row.group_id)) panelByGroup.set(row.group_id, []);
    panelByGroup.get(row.group_id).push(row);
  }
  const projectCountByGroup = new Map();
  for (const p of projects) if (p.group_id) projectCountByGroup.set(p.group_id, (projectCountByGroup.get(p.group_id) || 0) + 1);

  /* ---------- ① 届次与时间 ---------- */
  const timeProblems = [];
  if (!b.review_start) timeProblems.push({ what: '评审开始时间未设置' });
  if (!b.review_end) timeProblems.push({ what: '评审截止时间未设置' });
  if (b.review_start && b.review_end && normTime(b.review_end) <= normTime(b.review_start)) {
    timeProblems.push({ what: `截止时间不晚于开始时间（开始 ${b.review_start}／截止 ${b.review_end}）` });
  }

  /* ---------- ② 评分模板 ---------- */
  const tpl = await db.get(
    "SELECT id, name, total_score FROM score_template WHERE batch_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1", [batchId]);
  const bandCount = tpl ? (await db.get('SELECT COUNT(*) AS c FROM grade_band WHERE template_id = ?', [tpl.id]))?.c || 0 : 0;
  const tplProblems = [];
  if (!tpl) tplProblems.push({ what: '本届次没有启用中的评分模板' });
  else if (!bandCount) tplProblems.push({ what: `模板「${tpl.name}」没有分档区间，专家端无法自动判定档位` });

  /* ---------- ③④ 成果 / 归组 / 材料 ---------- */
  const ungrouped = projects.filter(p => !p.group_id)
    .map(p => ({ project_id: p.id, recommend_seq: p.recommend_seq, title: p.title }));
  const lackKinds = p => IMPORT_MATERIALS.map(m => m.kind).filter(k => !haveMap.get(`${p.id}|${k}`));
  const materialGaps = projects.filter(p => lackKinds(p).length)
    .map(p => ({
      project_id: p.id, recommend_seq: p.recommend_seq, title: p.title, group_name: p.group_name || '未分组',
      missing: lackKinds(p).map(k => KIND_NAME[k]).join('、'),
    }));
  const materialsReady = projects.length - materialGaps.length;

  /* ---------- ⑤⑥⑦ 组：名单 / 成果数上下限 / 账号可用 ---------- */
  const noPanel = groups.filter(g => !(panelByGroup.get(g.id) || []).length)
    .map(g => ({ group_id: g.id, group: g.name, project_count: projectCountByGroup.get(g.id) || 0 }));
  const limitGaps = [];
  for (const g of groups) {
    const n = projectCountByGroup.get(g.id) || 0;
    if (n === 0) { limitGaps.push({ group_id: g.id, group: g.name, project_count: 0, why: '组内没有成果' }); continue; }
    if (n < Number(g.min_projects || 0)) limitGaps.push({ group_id: g.id, group: g.name, project_count: n, why: `低于下限 ${g.min_projects}` });
    else if (g.max_projects && n > Number(g.max_projects)) limitGaps.push({ group_id: g.id, group: g.name, project_count: n, why: `超过上限 ${g.max_projects}` });
  }
  const disabledExperts = panelRows.filter(x => x.status !== 'active' || x.role !== 'expert')
    .map(x => ({ group_id: x.group_id, group: x.group_name, expert: x.name, expert_id: x.expert_id,
      why: x.role !== 'expert' ? '不是专家账号' : '账号已停用' }));
  /* group 是 SQL 保留字：别名一律用 group_name */
  const orphanProjects = onlyGroup ? [] : (await db.all(
    `SELECT g.id AS group_id, g.name AS group_name, COUNT(l.id) AS project_count
     FROM review_group g LEFT JOIN project_group_link l ON l.group_id = g.id
     WHERE g.batch_id = ? GROUP BY g.id, g.name HAVING COUNT(l.id) = 0 ORDER BY g.name`, [batchId]))
    .map(x => ({ group_id: x.group_id, group: x.group_name, project_count: 0, why: '组内没有成果（空组，派发时跳过）' }));

  /* ---------- ⑧ 回避冲突（提示级）：按组内名单 × 组内成果逐对判定 ---------- */
  /* 先把成果按组归堆再比对：整体复杂度 O(成果数 × 名单数)，
     早先"每组都遍历一遍全部成果"的写法在 20 组 × 200 成果时会白跑两个数量级 */
  const expertIds = [...new Set(panelRows.map(x => x.expert_id))];
  const avCtx = ids.length && expertIds.length ? await loadAvoidanceContext(ids, expertIds) : { projects: new Map(), sides: new Map() };
  const projectsByGroup = new Map();
  for (const p of projects) {
    if (!p.group_id) continue;
    if (!projectsByGroup.has(p.group_id)) projectsByGroup.set(p.group_id, []);
    projectsByGroup.get(p.group_id).push(p);
  }
  const conflicts = [];
  for (const g of groups) {
    const panel = panelByGroup.get(g.id) || [];
    for (const p of projectsByGroup.get(g.id) || []) {
      for (const e of panel) {
        const r = await checkAvoidanceWith(avCtx, p.id, e.expert_id);
        if (!r.passed) conflicts.push({ group_id: g.id, group: g.name, project_id: p.id, recommend_seq: p.recommend_seq,
          title: p.title, expert: e.name, expert_id: e.expert_id, reason: r.reasons.map(x => x.reason).join('；') });
      }
    }
  }

  /* ---------- ⑨⑩ 完成人与匹配键（提示级） ---------- */
  /* 申报书四章节不再是系统字段（正文只在 PDF 里读），这一项改为检查「成果完成人」名单完整性：
     完成人既是基本信息的七项之一，也是回避判定"这位专家是不是成果完成人"的唯一依据，缺了会漏拦。 */
  const noMembers = projects.filter(p => !String(p.members_text || '').trim())
    .map(p => ({ project_id: p.id, recommend_seq: p.recommend_seq, title: p.title }));
  const noKey = projects.filter(p => !String(p.recommend_unit || '').trim() || !String(p.first_member_name || '').trim())
    .map(p => ({ project_id: p.id, recommend_seq: p.recommend_seq, title: p.title,
      why: `推荐单位「${p.recommend_unit || '空'}」/ 第一完成人「${p.first_member_name || '空'}」` }));

  /* 应派数只按"可用评委"算：停用或非专家账号会被闸门拦下，不该出现在应派数里 */
  const usableByGroup = new Map();
  for (const row of panelRows) {
    if (row.status !== 'active' || row.role !== 'expert') continue;
    usableByGroup.set(row.group_id, (usableByGroup.get(row.group_id) || 0) + 1);
  }
  const expectedTasks = groups.reduce((n, g) => n + (projectCountByGroup.get(g.id) || 0) * (usableByGroup.get(g.id) || 0), 0);
  const dispatchedTasks = ids.length ? (await db.get(
    `SELECT COUNT(*) AS c FROM assign_task WHERE project_id IN (${ph(ids.length)}) AND active_key IS NOT NULL`, ids))?.c || 0 : 0;

  /* ---------- ⑪ 评委数不齐（回避缺口没补上留下的直接后果） ---------- */
  const activePanelByGroup = new Map();
  for (const row of panelRows) {
    if (row.status !== 'active' || row.role !== 'expert') continue;
    if (!activePanelByGroup.has(row.group_id)) activePanelByGroup.set(row.group_id, new Set());
    activePanelByGroup.get(row.group_id).add(String(row.expert_id));
  }
  /* H-11：首次派发前 actual=0，原判据只看 actual>0，于是“全组都命中回避”也能过预检。
     已派成果也只数“当前名单内且未命中回避”的任务，名单外遗留任务不能掩盖缺口。 */
  const blockedByProject = new Map();
  for (const c of conflicts) {
    if (!blockedByProject.has(c.project_id)) blockedByProject.set(c.project_id, new Set());
    /* 这里必须用 expert_id 与 assign_task.expert_id 比对；c.expert 是姓名，拿它比 ID 永远不命中 */
    blockedByProject.get(c.project_id).add(String(c.expert_id));
  }
  const validTaskByProject = new Map();
  if (ids.length) {
    const taskRows = await db.all(
      `SELECT t.project_id, t.expert_id, l.group_id FROM assign_task t
         JOIN project_group_link l ON l.project_id = t.project_id
        WHERE t.project_id IN (${ph(ids.length)}) AND t.active_key IS NOT NULL AND t.status <> 'replaced'`, ids);
    for (const row of taskRows) {
      const panel = activePanelByGroup.get(row.group_id);
      const blocked = blockedByProject.get(row.project_id);
      if (!panel?.has(String(row.expert_id)) || blocked?.has(String(row.expert_id))) continue;
      validTaskByProject.set(row.project_id, (validTaskByProject.get(row.project_id) || 0) + 1);
    }
  }
  const shortage = [];
  for (const p of projects) {
    const expected = usableByGroup.get(p.group_id) || 0;
    const blocked = blockedByProject.get(p.id)?.size || 0;
    const projected = Math.max(0, expected - blocked);
    const actual = validTaskByProject.get(p.id) || 0;
    const effective = Math.min(actual, projected);
    if (effective < expected) {
      shortage.push({ project_id: p.id, recommend_seq: p.recommend_seq, title: p.title, group: p.group_name,
        actual: effective, expected, projected: actual === 0,
        why: actual > 0
          ? `本组评委 ${expected} 位，当前名单内且可派任务 ${actual} 位，按回避预计最多 ${projected} 位`
          : `本组评委 ${expected} 位，按回避规则预计只能派 ${projected} 位` });
    }
  }
  const fewPolicy = String((await getParams(batchId).catch(() => ({})))?.few_experts_policy || 'mark');

  const checks = [
    checkOf('batch_config', timeProblems, `开始 ${b.review_start || '未设'} ／ 截止 ${b.review_end || '未设'}`),
    checkOf('template', tplProblems, tpl ? `${tpl.name}（满分 ${tpl.total_score} 分，${bandCount} 档）` : '未启用'),
    checkOf('projects', projects.length ? [] : [{ what: '本届次还没有成果项目' }], `${projects.length} 项`),
    checkOf('grouped', ungrouped, `已分组 ${projects.length - ungrouped.length}／${projects.length}`),
    checkOf('materials', materialGaps, `两份材料齐备 ${materialsReady}／${projects.length}`),
    checkOf('group_panel', noPanel, `已配名单 ${groups.length - noPanel.length}／${groups.length} 个组`),
    checkOf('group_limits', [...limitGaps, ...orphanProjects].filter((x, i, arr) => arr.findIndex(y => y.group_id === x.group_id) === i), `${groups.length} 个组`),
    checkOf('panel_accounts', disabledExperts, `名单内评委 ${panelRows.length} 人次`),
    checkOf('avoidance', conflicts, `命中 ${conflicts.length} 对「专家 × 成果」`),
    checkOf('expert_shortage', shortage,
      shortage.length ? `${shortage.length} 项成果的评委数少于本组评委数` : '已派发成果的评委数与本组评委数一致',
      { level: fewPolicy === 'block' ? 'block' : 'warn', hint: SHORTAGE_HINT[fewPolicy] || SHORTAGE_HINT.mark }),
    checkOf('members', noMembers, `完成人名单缺失 ${noMembers.length}／${projects.length} 项`),
    checkOf('match_keys', noKey, `匹配键缺失 ${noKey.length}／${projects.length} 项`),
  ].filter(c => groups.length || !['group_panel', 'group_limits'].includes(c.key));

  const blocking = checks.filter(c => c.level === 'block' && !c.ok);
  const warnings = checks.filter(c => c.level === 'warn' && !c.ok);

  return {
    batch_id: batchId,
    batch: { id: b.id, name: b.name, code: b.code, review_start: b.review_start, review_end: b.review_end },
    group_id: onlyGroup,
    scoped: !!onlyGroup,
    ok: blocking.length === 0 && projects.length > 0,
    blocking: blocking.map(c => c.label),
    warnings: warnings.map(c => c.label),
    checks,
    stats: {
      projects_total: projects.length,
      ungrouped: ungrouped.length,
      materials_ready: materialsReady,
      materials_missing: materialGaps.length,
      groups_total: groups.length,
      groups_without_panel: noPanel.length,
      panel_total: panelRows.length,
      avoidance_conflicts: conflicts.length,
      expert_shortage: shortage.length,
      few_experts_policy: fewPolicy,
      tasks_expected: expectedTasks,
      tasks_dispatched: dispatchedTasks,
      template_total_score: tpl ? Number(tpl.total_score) : null,
    },
    checked_at: nowStr(),
  };
}

/**
 * 派发闸门：不通过就抛 409，并把完整报告带进响应体（前端据此展开「派发前校验」面板）。
 * 回避冲突属提示级，不拦派发——派发时逐对跳过并留痕，这才是需求里的处理方式。
 */
export async function assertDispatchReady(batchId, { groupId = null } = {}) {
  const r = await projectReadiness(batchId, { groupId });
  if (r.ok) return r;
  const g = groupId ? await db.get('SELECT name FROM review_group WHERE id = ?', [groupId]) : null;
  const head = g ? `评审组「${g.name}」派发前校验未通过` : '派发前校验未通过';
  const list = r.checks.filter(c => c.level === 'block' && !c.ok)
    .map(c => `【${c.label}】${c.count} 项：${(c.problems || []).slice(0, 3).map(p => p.title || p.what || p.group || p.expert || '').filter(Boolean).join('、')}${c.count > 3 ? ` 等 ${c.count} 项` : ''}`);
  throw conflict(`${head}。${list.join('；') || '本届次还没有成果项目'}。请先补齐再派发（每组详情见「派发前校验」）。`,
    { code: 'DISPATCH_NOT_READY', readiness: r });
}
