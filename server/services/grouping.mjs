/**
 * 分组改动的统一闸门（需求 §5.2 / §7「下发后纠错调整」）。
 *
 * 一句话规则：**任务一旦下发到专家手上，分组就不再是管理员一个人的事了。**
 * 于是这里把"改分组"拆成三种真实情形，逐条给出能不能做、要付什么代价：
 *
 *   ① 成果还没有任何生效任务 —— 随便调：撤回未分组、跨组调剂，直接改。
 *   ② 已下发但没人提交评分 —— 可以做，但必须先收回这些任务。收回=任务转历史留痕，
 *      专家端立刻看不到该成果（权限缓存同批作废，不留 4 秒窗口）。管理员必须明确勾选
 *      「先收回未评分任务」，系统不替他默认选。
 *   ③ 已有人提交评分（含需重评） —— 硬闸，不允许经由撤回/换组/导入改分组。
 *      要换人只能走「替换评委」：原任务与原分数永久保留为历史，新评委重新打分；
 *      想撤回到 ②，请先让该专家在截止前撤回自己的评分。
 *
 * 与「调整本组固定评委名单」的区别要写清楚，两条路的后果本来就不一样：
 * 名单调整的含义是"这些人不再评本组"，按需求 §7 第 6 条，名单外专家的任务（含已提交评分的）
 * 在下次派发时一律收回，分数不删但转为"不计入"汇总，留痕可查——这是既定的产品口径，
 * 由 services/assign.mjs 的 syncGroupTasks 负责，本文件不拦它。
 * 改分组则不同：成果换组会改变"由哪个组、哪几位评委负责"，而目标组的新名单还没派发，
 * 已产生的分数既可能没人接手、也可能被算到别的组头上，所以一律禁止，只提供「替换评委」这条有据可查的路。
 *
 * 三条通道（页面手工操作、批量导入建组、按组派发时的名单差异）都调用本文件，
 * 判定只有一份；不存在"页面上拦得住、导入能绕过去"的第二套口径。
 */
import { db } from '../db/index.mjs';
import { nowStr, clean } from '../lib/util.mjs';
import { badRequest, notFound, conflict, assert } from '../lib/errors.mjs';
import { moveProject, SUBMITTED_STATES, TASK_STATUS } from './states.mjs';
import { invalidate as invalidateAuthz } from '../lib/authz-cache.mjs';
import { groupCapPlan, capAckConflict, raiseCapToIn } from './group-cap.mjs';
import { nextOrdinal, renumberGroup } from './group-order.mjs';

/** 权限缓存：收回任务后该专家立刻失去查看权，不允许有缓存窗口 */
const dropViewCache = () => invalidateAuthz('view:');

/**
 * "已提交评分"与"还可收回"两条清单。
 * 不写死状态名：已提交 = 字典里的 SUBMITTED_STATES 再加 needs_recheck（它虽然标着"未完成"，
 * 却留着上一轮的提交分数，名单一调就会让那份分数从汇总里消失，因此按已提交对待）；
 * 可收回 = 全部任务状态减去已提交、再减去已是历史的 replaced。
 * 以后状态机新增状态时，这里会自动把它算进"可收回"，调用点必须先想清楚它到底带不带分数。
 */
export const SCORED_STATES = [...SUBMITTED_STATES, 'needs_recheck'];
export const RECALLABLE_STATES = Object.keys(TASK_STATUS)
  .filter(s => !SCORED_STATES.includes(s) && s !== 'replaced');
/** SQL IN (...) 片段：由各服务共用，避免"已提交"的口径在某个查询里被悄悄改写 */
export const SCORED_SQL = SCORED_STATES.map(s => `'${s}'`).join(', ');

const inList = list => list.map(() => '?').join(',');
const sum = (arr, f) => arr.reduce((a, x) => a + Number(f(x) || 0), 0);

/**
 * 一组成果的派发负担：生效任务数、其中未评分多少、已有分数多少。
 * 界面文案与闸门判定共用这一份数据，避免"按钮可点但后端拒绝"。
 */
export async function dispatchLoadOf(projectIds) {
  const ids = [...new Set((projectIds || []).map(x => clean(x, 32)).filter(Boolean))];
  const out = new Map();
  for (const id of ids) out.set(id, { active: 0, unscored: 0, scored: 0, experts: [] });
  if (!ids.length) return out;
  const rows = await db.all(
    `SELECT t.project_id, t.id, t.status, t.expert_id, a.name,
            (SELECT MAX(s.total_score) FROM review_submission s WHERE s.id =
              (SELECT r.cur_sub_id FROM review_sheet r WHERE r.task_id = t.id)) AS total_score
     FROM assign_task t JOIN account a ON a.id = t.expert_id
     WHERE t.project_id IN (${inList(ids)}) AND t.active_key IS NOT NULL
     ORDER BY a.name`, ids);
  for (const r of rows) {
    const g = out.get(r.project_id);
    if (!g) continue;
    g.active++;
    if (SCORED_STATES.includes(r.status)) g.scored++;
    else g.unscored++;
    g.experts.push({ task_id: r.id, expert_id: r.expert_id, name: r.name, status: r.status, total_score: r.total_score });
  }
  return out;
}

/** 单个成果的派发负担（多数调用点只处理一项成果） */
export const dispatchLoadOfOne = async projectId => (await dispatchLoadOf([projectId])).get(clean(projectId, 32))
  || { active: 0, unscored: 0, scored: 0, experts: [] };

/**
 * 收回一批未评分任务：转历史留痕（status=replaced、active_key 置空），原任务与评分记录都不删。
 * 只接受 RECALLABLE_STATES；带分数的任务由调用方先行挡下，这里再兜一道，防止有人绕过界面直调接口。
 * 必须在事务句柄内调用，让它与"改分组/改状态"一起提交。
 */
export async function recallTasksIn(dbo, tasks, { reason, actorId }) {
  const recalled = [];
  for (const t of tasks) {
    if (t.active_key === null || t.active_key === undefined) continue;
    if (!RECALLABLE_STATES.includes(t.status)) {
      throw conflict(`专家「${t.name || t.expert_id}」对该成果的任务已是「${TASK_STATUS[t.status] || t.status}」，带有评分记录，不能收回。如需更换评委请用「替换评委」。`);
    }
    if (!t.id) throw badRequest(`收回任务缺少任务号（成果「${t.project_id}」× 专家「${t.expert_id}」），请刷新后重试`);
    const res = await dbo.run(
      'UPDATE assign_task SET status = ?, active_key = NULL, replaced_at = ?, replaced_by = ?, replace_reason = ? WHERE id = ? AND active_key IS NOT NULL',
      ['replaced', nowStr(), actorId, `管理员收回任务：${reason}`, t.id]);
    /* 一条 UPDATE 打空就是失败：绝不能像以前那样"函数返回了收回清单、库里却一条没改"，
       那会让界面显示"已收回 2 条"而专家手上那条任务还活着，权限也没收紧。 */
    if (Number(res?.changes ?? 1) < 1) throw conflict(`任务「${t.id}」收回失败：库里已没有这条生效任务，请刷新后重试`);
    recalled.push({ task_id: t.id, project_id: t.project_id, expert_id: t.expert_id, expert: t.name || t.expert_id, status_was: t.status });
  }
  return recalled;
}

/**
 * 收回后统一收口：某个成果已没有生效任务时，把「评审中」退回「已分组」。
 * 必须由调用方在**同一事务**里调用（t 为事务句柄），否则又会出现"任务收完了、状态还停在评审中"。
 * 名单调整（syncGroupTasks）与手工收回（recallTasks）共用这一处判据。
 */
export async function demoteIfNoActiveTasks(t, projectIds, reason) {
  const demoted = [];
  for (const pid of [...new Set((projectIds || []).filter(Boolean))]) {
    const left = await t.get('SELECT COUNT(*) AS c FROM assign_task WHERE project_id = ? AND active_key IS NOT NULL', [pid]);
    if (Number(left?.c || 0) > 0) continue;
    const p = await t.get('SELECT * FROM project WHERE id = ?', [pid]);
    if (p && p.status === 'reviewing') {
      await moveProject(t, p, 'grouped', { reason });
      demoted.push({ project_id: pid, title: p.title });
    }
  }
  return demoted;
}

/** 独立收回（页面「收回未评分任务」按钮）：自带事务与权限缓存作废 */
export async function recallTasks({ projectId = null, taskIds = null, reason, actorId }) {
  const why = clean(reason, 500);
  assert(why, '收回任务必须填写原因');
  const pid = clean(projectId, 32);
  const ids = (taskIds || []).map(x => clean(x, 32)).filter(Boolean);
  assert(pid || ids.length, '请指定要收回的成果或任务');

  const rows = ids.length
    ? await db.all(
      `SELECT t.*, a.name FROM assign_task t JOIN account a ON a.id = t.expert_id
       WHERE t.id IN (${inList(ids)}) AND t.active_key IS NOT NULL`, ids)
    : await db.all(
      `SELECT t.*, a.name FROM assign_task t JOIN account a ON a.id = t.expert_id
       WHERE t.project_id = ? AND t.active_key IS NOT NULL`, [pid]);
  if (!rows.length) return { recalled: [], scored: [], reason: why, nothing: true };

  const scored = rows.filter(r => SCORED_STATES.includes(r.status));
  const open = rows.filter(r => RECALLABLE_STATES.includes(r.status));
  const affected = [...new Set(rows.map(r => r.project_id))];
  const demoted = [];
  const recalled = await db.tx(async t => {
    const done = await recallTasksIn(t, open, { reason: why, actorId });
    /* 全部收回后项目不能继续停在「评审中」：状态机允许 reviewing→grouped，
       而看板/准备度按"有生效任务"算进度，停在评审中会出现"评审中却零任务"的死局。
       与跨组调剂同一口径，在收回的同一事务里收口，并带原因留痕。 */
    demoted.push(...await demoteIfNoActiveTasks(t, affected, `未评分任务已全部收回：${why}`));
    return done;
  });
  dropViewCache();
  return {
    recalled, scored, reason: why, batch_id: rows[0]?.batch_id || null,
    status_demoted: demoted,
    message: `${recalled.length} 条未评分任务已收回${demoted.length ? `；${demoted.map(x => `「${x.title}」`).join('、')}已没有生效任务，状态退回「已分组」` : ''}${scored.length ? `；另有 ${scored.length} 条已提交评分的任务本次没有收回——要换人请用「替换评委」（原分留档、新评委重打），或直接调整本组评委名单（下次派发时按「不计入」收回并留痕）` : ''}`,
  };
}

/** 成果是否可动：汇总锁定的一律挡下，返回中文原因（空串表示可以动） */
function movableBlock(p) {
  if (['summarized', 'locked'].includes(p.status)) {
    return `成果「${p.title}」已汇总锁定，不能调整分组（需先在「评分汇总」解锁快照）`;
  }
  return '';
}

/** 事务内读取某成果的全部生效任务（收回一律按库里的实时状态判定，不用缓存） */
const activeTasksIn = (dbo, pid) => dbo.all(
  `SELECT tk.id, tk.project_id, tk.expert_id, tk.status, tk.active_key, a.name
   FROM assign_task tk JOIN account a ON a.id = tk.expert_id
   WHERE tk.project_id = ? AND tk.active_key IS NOT NULL`, [pid]);

/**
 * 撤回未分组：把成果从本组移出、退回「未分组」。
 * 状态机走两步：reviewing →（收回任务后）grouped → imported，两步都属回退，必须带原因。
 * allowRecallUnscored=false 时，有任何生效任务就拒绝（默认，安全）；
 * 已提交评分的任务无论如何都不允许经由撤回消失（硬闸，无开关）。
 */
export async function withdrawFromGroup({ groupId, projectIds, reason, actorId, allowRecallUnscored = false }) {
  const why = clean(reason, 500);
  assert(why, '撤回未分组必须填写原因（将写入操作留痕）');
  const gid = clean(groupId, 32);
  const ids = [...new Set((projectIds || []).map(x => clean(x, 32)).filter(Boolean))];
  assert(ids.length, '请选择要撤出的成果');
  const g = await db.get('SELECT * FROM review_group WHERE id = ?', [gid]);
  if (!g) throw notFound('评审组不存在');

  const load = await dispatchLoadOf(ids);
  const withdrawn = [], blocked = [], recalledTasks = [];
  for (const pid of ids) {
    const p = await db.get('SELECT * FROM project WHERE id = ?', [pid]);
    if (!p) { blocked.push({ project_id: pid, title: pid, reason: '成果不存在' }); continue; }
    if (p.batch_id !== g.batch_id) { blocked.push({ project_id: pid, title: p.title, reason: '成果不属于该评审组所在届次' }); continue; }
    const lockReason = movableBlock(p);
    if (lockReason) { blocked.push({ project_id: pid, title: p.title, reason: lockReason }); continue; }
    const link = await db.get('SELECT id, group_id FROM project_group_link WHERE project_id = ?', [pid]);
    if (!link) { blocked.push({ project_id: pid, title: p.title, reason: '该成果已经是未分组状态' }); continue; }
    if (link.group_id !== gid) {
      blocked.push({ project_id: pid, title: p.title, reason: `该成果已属于「${(await db.get('SELECT name FROM review_group WHERE id = ?', [link.group_id]))?.name || link.group_id}」，请在对应组内操作` });
      continue;
    }
    const ld = load.get(pid) || { active: 0, unscored: 0, scored: 0, experts: [] };
    if (ld.scored) {
      blocked.push({
        project_id: pid, title: p.title,
        reason: `已有 ${ld.scored} 位评委提交评分，撤回分组会使这部分分数从汇总中失去归属。请先让该评委撤回评分，或用「替换评委」逐个更换。`,
        scored: true,
      });
      continue;
    }
    if (ld.unscored && !allowRecallUnscored) {
      blocked.push({
        project_id: pid, title: p.title,
        reason: `已派发 ${ld.unscored} 条任务且专家尚未提交评分。勾选「收回未评分任务」后即可撤回（任务转历史留痕，专家端立刻看不到该成果）。`,
        needs_recall: ld.unscored,
      });
      continue;
    }
    const moved = await db.tx(async t => {
      const got = await t.get('SELECT * FROM project WHERE id = ?', [pid]);
      const shadow = { ...got };
      let n = 0;
      if (ld.unscored) {
        n = (await recallTasksIn(t, await activeTasksIn(t, pid), { reason: `撤回未分组：${why}`, actorId })).length;
      }
      /* 两步回退：先 reviewing → grouped（此刻任务已清零），再 grouped → imported。
         每走一步都要把内存里的状态同步跟上，否则第二次断言会拿旧状态去比对，出现"合法的两步走不通"。 */
      if (shadow.status === 'reviewing') {
        await moveProject(t, shadow, 'grouped', { label: `成果「${shadow.title}」`, reason: `本组任务已全部收回：${why}` });
        shadow.status = 'grouped';
      }
      await moveProject(t, shadow, 'imported', { label: `成果「${shadow.title}」`, reason: `撤回未分组：${why}` });
      await t.run('DELETE FROM project_group_link WHERE project_id = ?', [pid]);
      /* 撤出一项，本组组内序号要重新收口成 1..N，不能留空洞 */
      await renumberGroup(t, gid);
      return { from: got.status, recalled: n };
    });
    withdrawn.push({ project_id: pid, title: p.title, was: moved.from, tasks_recalled: moved.recalled });
    if (moved.recalled) recalledTasks.push({ project_id: pid, count: moved.recalled });
  }
  dropViewCache();

  const after = await db.get('SELECT COUNT(*) AS c FROM project_group_link WHERE group_id = ?', [gid]);
  const left = Number(after?.c || 0);
  const min = Number(g.min_projects || 0);
  const underMin = left < min;
  /* 默认下限已是 1（需求方 2026-10-20 定），于是"撤到只剩 1 项"是正常状态，不该被说成低于下限；
     撤成空组则是另一件事（还没归过成果），文案分开，别让管理员去调一个本来就对的下限。 */
  return {
    group_id: gid, group: g.name, batch_id: g.batch_id,
    withdrawn, blocked,
    recalled: sum(recalledTasks, x => x.count),
    recalled_detail: recalledTasks,
    group_after: left,
    group_min: min,
    under_min: underMin,
    group_empty: left === 0,
    message: `${withdrawn.length} 项已撤回未分组${blocked.length ? `，${blocked.length} 项未撤回` : ''}`
      + `${left === 0 ? `；「${g.name}」已没有成果，派发前先归组（这不是下限设错了，默认下限就是 1）`
        : underMin ? `；「${g.name}」现剩 ${left} 项，低于下限 ${min}，派发会被拦下` : ''}`,
  };
}

/**
 * 跨组调剂：把成果从 fromGroup 移到 toGroup。
 * 与旧版最大的区别：不再有 force 开关。已提交评分的成果换组=分数归属错乱，硬挡；
 * 未评分的任务必须先同意收回，收回后目标组按新名单重新派发。
 * 目标组成果数已满时也不再是硬拒（需求方 2026-10-20 定）：没带 `groupCapAck` 就 409 并下发
 * `cap_adjust`，带了就把目标组上限抬到调剂后的实际条数（只抬不降、不动下限，判据见 services/group-cap.mjs）。
 */
export async function moveToGroup({ fromGroupId, toGroupId, projectId, reason, actorId, allowRecallUnscored = false, groupCapAck = false }) {
  const why = clean(reason, 500);
  assert(why, '跨组调剂必须填写原因');
  const pid = clean(projectId, 32);
  const fromId = clean(fromGroupId, 32);
  const toId = clean(toGroupId, 32);
  const from = await db.get('SELECT * FROM review_group WHERE id = ?', [fromId]);
  if (!from) throw notFound('原评审组不存在');
  const to = await db.get('SELECT * FROM review_group WHERE id = ? AND batch_id = ?', [toId, from.batch_id]);
  if (!to) throw badRequest('目标评审组不存在或不属于同一届次');
  if (to.id === from.id) throw badRequest('目标组与原组相同');
  const p = await db.get('SELECT * FROM project WHERE id = ?', [pid]);
  if (!p) throw notFound('成果不存在');
  const lockReason = movableBlock(p);
  if (lockReason) throw conflict(lockReason);
  const link = await db.get('SELECT * FROM project_group_link WHERE project_id = ?', [pid]);
  if (!link) throw badRequest('该成果尚未分组');
  if (link.group_id !== from.id) throw conflict('成果已不在原组，请刷新后重试');

  const toCount = await db.get('SELECT COUNT(*) AS c FROM project_group_link WHERE group_id = ?', [to.id]);
  const wantAfter = Number(toCount?.c || 0) + 1;
  /* 是否要表态按"调剂后该有的条数"判；真抬到几则在事务里按改完链接后的实际条数算（判据见 group-cap.mjs） */
  const capPlan = groupCapPlan(to, wantAfter);
  if (capPlan && !groupCapAck) throw capAckConflict(to, wantAfter, '目标组');

  const ld = await dispatchLoadOfOne(pid);
  if (ld.scored) {
    throw conflict(`「${p.title}」已有 ${ld.scored} 位评委提交评分，不允许跨组调剂（分数归属会错乱）。请先让相关评委撤回评分；仅需换人请用「替换评委」。`,
      { code: 'SCORED_LOCK', dispatch: { active: ld.active, unscored: ld.unscored, scored: ld.scored } });
  }
  if (ld.unscored && !allowRecallUnscored) {
    throw conflict(`「${p.title}」已派发 ${ld.unscored} 条未评分任务。确认后可先收回再调剂：收回的任务转历史留痕，到组后需按目标组名单重新派发。`,
      { code: 'NEEDS_RECALL', dispatch: { active: ld.active, unscored: ld.unscored, scored: ld.scored } });
  }

  let capAdjust = null;
  const recalled = await db.tx(async t => {
    const got = await t.get('SELECT * FROM project WHERE id = ?', [pid]);
    const shadow = { ...got };
    const list = ld.unscored
      ? await recallTasksIn(t, await activeTasksIn(t, pid), { reason: `跨组调剂至「${to.name}」：${why}`, actorId })
      : [];
    /* 换组后落到目标组末尾；原组撤走一项要重新收口成 1..N */
    const toOrdinal = await nextOrdinal(t, to.id);
    await t.run('UPDATE project_group_link SET group_id = ?, ordinal = ?, moved_from = ?, moved_at = ? WHERE project_id = ?', [to.id, toOrdinal, from.id, nowStr(), pid]);
    await renumberGroup(t, from.id);
    /* 抬上限与改归组关系同一个事务：只抬不降、不动下限，按链接改完后的实际条数抬；
       没表态就不会走到这一行（上面已经 409 把 cap_adjust 交回界面了）。 */
    if (capPlan) {
      const now = Number((await t.get('SELECT COUNT(*) AS c FROM project_group_link WHERE group_id = ?', [to.id]))?.c || 0);
      capAdjust = await raiseCapToIn(t, to.id, now);
    }
    /* 走到这里，该成果上一条生效任务都不剩：未评分的刚收回，带分数的早在闸门外就被挡下了。
       因此不需要也不应该改写任务的归属组号——历史任务留在它当时被派发的那个组，
       谁在哪一组评过这份成果，留痕不能被"调剂"这个动作事后篡改。 */
    if (shadow.status === 'reviewing') {
      await moveProject(t, shadow, 'grouped', { label: `成果「${shadow.title}」`, reason: `跨组调剂，任务已收回：${why}` });
    }
    return list;
  });
  dropViewCache();
  return {
    moved: true, from: from.id, to: to.id, reason: why,
    project_id: pid, title: p.title, batch_id: p.batch_id,
    recalled: recalled.length,
    needs_dispatch: ld.active > 0,
    /* 管理员表过态才非空：界面提示与审计留痕都读这一个对象（形状与导入的 groups_adjusted 一致）；
       真抬了才报（一条都没多出来的话，cap_adjust 就是 null，不空口说"已调整"） */
    cap_adjust: capAdjust,
    message: `已调剂到「${to.name}」${recalled.length ? `，收回 ${recalled.length} 条未评分任务` : ''}`
      + `${capAdjust ? `，并按你的确认把该组成果数上限从 ${capAdjust.from} 抬到 ${capAdjust.to}` : ''}。请到该组「派发本组任务」按新名单重新派发。`,
  };
}

/**
 * 某组内的"名单外生效任务"（调整固定评委名单后、下一次派发前的那批）。
 * 界面用它在「名单核对」里点名到人：未评分的下轮收回转历史，
 * 已提交评分的下轮收回并转为"不计入"（需求 §7 第 6 条），两者都要让管理员看得见。
 */
export async function offPanelTasks(groupId) {
  const rows = await db.all(
    `SELECT t.id, t.project_id, t.expert_id, t.status, t.assigned_at, p.title AS project_title, a.name AS expert_name
     FROM assign_task t
     JOIN account a ON a.id = t.expert_id
     JOIN project p ON p.id = t.project_id
     WHERE t.group_id = ? AND t.active_key IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM group_expert ge WHERE ge.group_id = t.group_id AND ge.expert_id = t.expert_id)
     ORDER BY p.recommend_seq, a.name, p.id`, [groupId]);
  return rows.map(x => ({ ...x, recallable: RECALLABLE_STATES.includes(x.status) }));
}
