import { db } from '../db/index.mjs';
import { newId, nowStr, clean } from '../lib/util.mjs';
import { badRequest, notFound, conflict, isUniqueClash } from '../lib/errors.mjs';
import { checkAvoidance } from './avoidance.mjs';
import { assertTaskMove, moveProject } from './states.mjs';
import { SCORED_STATES, SCORED_SQL, demoteIfNoActiveTasks } from './grouping.mjs';
/* 组顺序的排序串只有一个出处（services/group-order.mjs）：待派发顺序、看板分组行、
   专家端分组先后都拼这一串，谁再自己写 created_at 就会与「建组并归组」里拖出来的顺序分叉 */
import { groupOrderSql } from './group-order.mjs';
import { assertDispatchReady } from './readiness.mjs';
import { invalidate as invalidateAuthz } from '../lib/authz-cache.mjs';

/**
 * 材料查看权缓存失效：预览侧把"某专家能否看某项目"缓存了极短 TTL（默认 4 秒），
 * 分配关系一变（派发、替换、名单调整）必须立刻作废，否则刚被收回任务的专家
 * 在 TTL 内还能继续看材料——权限收紧不允许有时间窗口。
 */
const dropViewCache = () => invalidateAuthz('view:');

/* ================= 派发缺口（回避跳过之后的闭环） ================= */
/**
 * 派发缺口 = 命中回避而没能派出去的「专家 × 成果」。
 *
 * 为什么必须单独成表、而不是停在返回值的一条 skipped 里：
 * 需求口径是"组内每位固定评委评完本组全部成果"，一旦某对因回避被跳过，那项成果的评委数
 * 就比同组其他成果少一位；而默认汇总口径是"全部取平均"，两项不同评委数的成果会直接进同一张
 * 排名表。落选方追问"凭什么他只被两个人评"时，系统必须能答——所以这个缺口要**看得见、能被处理完、
 * 处理过要留痕**。原来它只出现在派发结果与回避留痕里，界面上没有任何出口，等于没有闭环。
 */
export async function registerGap({ batchId, groupId, projectId, expertId, reason }) {
  /* N-02（2026-11-27 交叉审查）：判重与写入必须在同一个事务里。
     原先"先查后插"之间隔着两次 await，两位管理员同时派发（单组 × 整届、或两个组同时一键派发）
     会给同一对 (成果, 专家) 插两条 pending 缺口，台账与看板待办都被污染。
     SQLite 单连接是 FIFO 串行事务，包进 db.tx 后"查到没有"与"插入"之间不会再有别人插进来；
     MySQL 部署下事务亦能挡住同一进程内的并发（跨实例需唯一索引，见 db/ 注释——
     存量数据可能已有重复，加约束前必须先清理，故不在此处强加）。 */
  const why = clean(reason, 500);
  return db.tx(async t => {
    const exist = await t.get('SELECT id, status FROM assign_gap WHERE batch_id = ? AND project_id = ? AND expert_id = ?',
      [batchId, projectId, expertId]);
    if (!exist) {
      await t.run(`INSERT INTO assign_gap (id, batch_id, group_id, project_id, expert_id, reason, status, created_at)
        VALUES (?,?,?,?,?,?, 'pending', ?)`, [newId(), batchId, groupId, projectId, expertId, why, nowStr()]);
      return 'pending';
    }
    /* 已经"接受不补派"的保持表态：管理员就这件事决定过一次，反复点派发不该把它冲回待办；
       补派过又再次被跳过的重新打开——缺口确实又回来了。 */
    if (exist.status === 'resolved') {
      await t.run("UPDATE assign_gap SET status='pending', resolved_at=NULL, group_id=?, reason=? WHERE id=?",
        [groupId, why, exist.id]);
      return 'pending';
    }
    await t.run('UPDATE assign_gap SET group_id = ?, reason = ? WHERE id = ?', [groupId, why, exist.id]);
    return exist.status;
  });
}

/** 补派成功 → 缺口关闭。留行不删，"这里曾经缺过、什么时候补上的"要能回看 */
export async function resolveGap(batchId, projectId, expertId) {
  const r = await db.run(
    "UPDATE assign_gap SET status='resolved', resolved_at=? WHERE batch_id=? AND project_id=? AND expert_id=? AND status IN ('pending','accepted')",
    [nowStr(), batchId, projectId, expertId]);
  return Number(r?.changes || 0);
}

/** 缺口清单（看板待办、派发结果弹层、派发前校验都用这一份） */
export async function listGaps(batchId, status = 'pending') {
  const where = ['g.batch_id = ?'], args = [batchId];
  if (status && status !== 'all') { where.push('g.status = ?'); args.push(status); }
  const rows = await db.all(
    `SELECT g.*, p.recommend_seq, p.title AS project_title, a.name AS expert_name, gr.name AS group_name
     FROM assign_gap g JOIN project p ON p.id = g.project_id JOIN account a ON a.id = g.expert_id
     LEFT JOIN review_group gr ON gr.id = g.group_id
     WHERE ${where.join(' AND ')} ORDER BY p.recommend_seq, a.name, p.id`, args);
  const gaps = rows.map(x => ({
    id: x.id, project_id: x.project_id, recommend_seq: x.recommend_seq, project_title: x.project_title,
    expert_id: x.expert_id, expert_name: x.expert_name, group_id: x.group_id, group_name: x.group_name || '未分组',
    reason: x.reason, status: x.status, created_at: x.created_at,
    accepted_at: x.accepted_at, accepted_by: x.accepted_by, accept_note: x.accept_note, resolved_at: x.resolved_at,
  }));
  /* 计数一律按"整个届次"算，不跟着 status 过滤走：看板要的是"待处理 3 / 已接受 5 / 已补派 2"，
     跟着过滤算就变成"待处理 3，其余 0"——那是筛选结果的数量，不是这一届次的缺口台账。 */
  const counts = { pending: 0, accepted: 0, resolved: 0 };
  for (const x of await db.all(
    `SELECT status, COUNT(*) AS c FROM assign_gap WHERE batch_id = ? GROUP BY status`, [batchId])) {
    counts[x.status] = Number(x.c);
  }
  return { gaps, counts };
}

/** 接受"就不补派了"：必须写原因，与撤回任务、解锁重算同一口径——不做这件事得留下一句话在账上 */
export async function acceptGap(id, note, actorId) {
  const why = String(note || '').trim();
  if (!why) throw badRequest('请写明"不补派评委"的原因（该成果将以少于本组评委数完成评审）');
  const g = await db.get('SELECT * FROM assign_gap WHERE id = ?', [id]);
  if (!g) throw notFound('该缺口记录不存在');
  if (g.status !== 'pending') throw conflict(`这条缺口已经是「${g.status === 'resolved' ? '已补派' : '已接受不补派'}」状态，无需重复处理`);
  await db.run("UPDATE assign_gap SET status='accepted', accepted_at=?, accepted_by=?, accept_note=? WHERE id=?",
    [nowStr(), actorId, why.slice(0, 500), id]);
  return { id, status: 'accepted', note: why };
}

/** 评委数不齐的成果（汇总口径要用）：有效评委数 < 本组应评委数 */
export async function shortPanelProjects(batchId) {
  return await db.all(
    `SELECT p.id AS project_id, p.recommend_seq, p.title,
            (SELECT COUNT(*) FROM assign_task t WHERE t.project_id = p.id AND t.active_key IS NOT NULL AND t.status <> 'replaced') AS actual,
            (SELECT COUNT(*) FROM group_expert ge JOIN project_group_link l ON l.group_id = ge.group_id WHERE l.project_id = p.id) AS expected
     FROM project p WHERE p.batch_id = ?`, [batchId]);
}

/* 评委人数不设上下限（需求 §5.2 / §7：组内每位评委必须完成分配给本组的全部成果）：
   按组派发的口径是"组内每位固定评委评完本组全部成果"，因此这里只做回避与去重校验，
   不做席位配额拦截——既不再拦"第 N+1 位评委"，也不再因名单人数低于下限而拒绝。
   每位专家的工作量同样不设上限（届次已取消 expert_max_projects 参数）。 */

/** 事务内创建任务与本人评分表；分组、专家、判重、模板和项目状态都在同一临界区复核。 */
async function createTaskInTx(t, { batchId, projectId, expertId, method = 'manual', actorId, groupId = null, taskId = newId() }) {
  const proj = await t.get('SELECT * FROM project WHERE id = ?', [projectId]);
  if (!proj) throw notFound('成果项目不存在');
  if (proj.batch_id !== batchId) throw badRequest('成果与届次不匹配');
  if (['summarized', 'locked'].includes(proj.status)) throw conflict('该成果已汇总锁定，不能再调整评委');
  if (proj.status === 'imported') throw badRequest('成果尚未分组，请先完成分组再分配评委');
  const expert = await t.get("SELECT id, name FROM account WHERE id = ? AND role = 'expert' AND status = 'active'", [expertId]);
  if (!expert) throw badRequest('专家账号不存在或已停用');
  const link = await t.get('SELECT group_id FROM project_group_link WHERE project_id = ?', [projectId]);
  const gid = link?.group_id || null;
  if (!gid) throw badRequest('成果尚未分组，请先完成分组再分配评委');
  if (groupId && String(groupId) !== String(gid)) throw badRequest('评审组与成果当前分组不一致，请刷新后重试');
  const live = await t.get('SELECT id FROM assign_task WHERE project_id = ? AND expert_id = ? AND active_key IS NOT NULL', [projectId, expertId]);
  if (live) throw conflict(`${expert.name} 已被分配到该成果，无需重复分配`);
  const tpl = await t.get("SELECT id FROM score_template WHERE batch_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1", [batchId]);
  if (!tpl) throw badRequest('本届次尚未启用评分表模板，无法生成本人评分表');
  await t.run(`INSERT INTO assign_task (id, batch_id, project_id, group_id, expert_id, status, assign_method,
      assigned_by, assigned_at, active_key) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [taskId, batchId, projectId, gid, expertId, 'pending', method, actorId, nowStr(), `${projectId}:${expertId}`]);
  await t.run('INSERT INTO review_sheet (id, task_id, batch_id, project_id, expert_id, template_id, draft_json, submit_count, updated_at) VALUES (?,?,?,?,?,?,?,0,?)',
    [newId(), taskId, batchId, projectId, expertId, tpl.id, '{}', nowStr()]);
  await moveProject(t, proj, 'reviewing', { reason: '本组新增评委，需补派任务' });
  await t.run("UPDATE assign_gap SET status='resolved', resolved_at=? WHERE batch_id=? AND project_id=? AND expert_id=? AND status IN ('pending','accepted')",
    [nowStr(), batchId, projectId, expertId]);
  return { task_id: taskId, project_id: projectId, expert_id: expertId, expert_name: expert.name, method };
}

/**
 * 分配（含强制回避校验）。需求：同一专家对同一项目只允许一条生效任务。
 * 支持评审过程中追加（如从 5 项加到 6 项）—— 同一批可多次调用。
 */
export async function assignOne({ batchId, projectId, expertId, method = 'manual', actorId, groupId = null }) {
  const proj = await db.get('SELECT * FROM project WHERE id = ?', [projectId]);
  if (!proj) throw notFound('成果项目不存在');
  if (proj.batch_id !== batchId) throw badRequest('成果与届次不匹配');
  if (['summarized', 'locked'].includes(proj.status)) throw conflict('该成果已汇总锁定，不能再调整评委');
  const expert = await db.get("SELECT id, name FROM account WHERE id = ? AND role = 'expert' AND status = 'active'", [expertId]);
  if (!expert) throw badRequest('专家账号不存在或已停用');
  const dup = await db.get('SELECT id FROM assign_task WHERE project_id = ? AND expert_id = ? AND active_key IS NOT NULL', [projectId, expertId]);
  if (dup) throw conflict(`${expert.name} 已被分配到该成果，无需重复分配`);
  const avoid = await checkAvoidance(projectId, expertId);
  if (!avoid.passed) throw conflict(`回避校验未通过：${avoid.reasons.map(r => r.reason).join('；')}`, { avoidance: avoid.reasons });
  const link = await db.get('SELECT group_id FROM project_group_link WHERE project_id = ?', [projectId]);
  if (groupId && String(groupId) !== String(link?.group_id || '')) throw badRequest('评审组与成果当前分组不一致，请刷新后重试');
  try {
    const out = await db.tx(async t => createTaskInTx(t, { batchId, projectId, expertId, method, actorId, groupId }));
    /* 新增任务=新增查看权：材料预览的授权缓存必须立刻作废（见 dropViewCache 注释） */
    dropViewCache();
    return out;
  } catch (e) {
    if (isUniqueClash(e, 'active_key')) throw conflict(`${expert.name} 已被分配到该成果，无需重复分配`);
    throw e;
  }
}
/** 批量：整组分配（自动匹配或指定），逐个校验，失败项汇总返回而不中断 */
export async function assignMany({ batchId, projectIds, expertIds, method = 'manual', actorId, groupId = null }) {
  const done = [], failed = [];
  for (const projectId of projectIds) {
    for (const expertId of expertIds) {
      try { done.push(await assignOne({ batchId, projectId, expertId, method, actorId, groupId })); }
      catch (e) { failed.push({ project_id: projectId, expert_id: expertId, error: e.message || String(e) }); }
    }
  }
  return { done, failed, counts: { done: done.length, failed: failed.length } };
}

/** 中途替换：原任务永久保留（status=replaced，active_key 置空），新建一条生效任务 */
export async function replaceTask({ taskId, newExpertId, reason, actorId }) {
  const old = await db.get('SELECT * FROM assign_task WHERE id = ?', [taskId]);
  if (!old) throw notFound('评审任务不存在');
  if (!old.active_key) throw conflict('该任务已是历史记录，不能替换');
  if (!reason) throw badRequest('替换必须填写原因');
  if (String(newExpertId) === String(old.expert_id)) throw badRequest('新评委不能与原评委相同');
  assertTaskMove(old.status, 'replaced', '被替换的任务');
  const expert = await db.get("SELECT id, name FROM account WHERE id = ? AND role = 'expert' AND status = 'active'", [newExpertId]);
  if (!expert) throw badRequest('专家账号不存在或已停用');
  const avoid = await checkAvoidance(old.project_id, newExpertId);
  if (!avoid.passed) throw conflict(`回避校验未通过：${avoid.reasons.map(r => r.reason).join('；')}`, { avoidance: avoid.reasons });

  /* H-09：关旧、建新、评分表、项目状态、缺口关闭在同一事务；任一步失败整体回滚，
     不会留下双活任务，也不再依赖事务外“恢复旧任务”这种容易失败的补偿。 */
  const newTask = await db.tx(async t => {
    const live = await t.get('SELECT status, active_key FROM assign_task WHERE id = ?', [taskId]);
    if (!live || live.active_key !== old.active_key || live.status !== old.status) {
      throw conflict('该任务刚被其他操作处理，请刷新后重试');
    }
    const closed = await t.run(
      'UPDATE assign_task SET status = ?, active_key = NULL, replaced_at = ?, replaced_by = ?, replace_reason = ? WHERE id = ? AND active_key = ? AND status = ?',
      ['replaced', nowStr(), actorId, reason, taskId, old.active_key, old.status]);
    if (!Number(closed?.changes || 0)) throw conflict('该任务刚被其他操作处理，请刷新后重试');
    return createTaskInTx(t, { batchId: old.batch_id, projectId: old.project_id, expertId: newExpertId,
      method: 'manual', actorId, groupId: old.group_id });
  });
  dropViewCache();
  return { old_task_id: taskId, new_task_id: newTask.task_id, retained: true };
}

/* ------------------------------------------------------------------
 * 按组分配：评审组的固定评委名单决定谁评哪批成果。
 * 管理员只需为每个组指定"同几位专家"，系统即把组内全部成果自动派发给这几位专家；
 * 专家不自行认领成果。名单变动时自动补发新任务、收回已移出专家的任务。
 * ------------------------------------------------------------------ */

/**
 * 一次取多个组的固定评委名单。
 *
 * 为什么要成批：groupOverview 原先"每组一条 getGroupPanel"，而 getGroupPanel 自己又带两枚
 * 相关子查询（本组已派任务数、其中已交分数量）——按组内每一行评委各跑一次。
 * 20 个组 × 15 位评委就是 600 次计数扫描 + 20 条语句，全跑在同步单连接上。
 * 而 groups-overview 是看板、分组与评委、专家三个页面都要拉的接口，等于每次切页都付一遍。
 *
 * 改成：一次 JOIN 上按 (group_id, expert_id) 分组的计数结果。返回的字段与逐条版**一字不差**
 * （group_id 只用于分组，返回前删掉），排序仍是 ordinal 优先、同序号按姓名。
 */
export async function getGroupPanels(groupIds) {
  const ids = (groupIds || []).filter(Boolean);
  const out = new Map(ids.map(id => [id, []]));
  if (!ids.length) return out;
  const ph = ids.map(() => '?').join(',');
  const rows = await db.all(
    `SELECT ge.group_id, ge.id, ge.expert_id, ge.ordinal, ge.added_at, a.name, a.login_name, a.status AS account_status,
            ep.org_name, ep.discipline,
            COALESCE(tc.task_count, 0) AS task_count, COALESCE(tc.scored_count, 0) AS scored_count
     FROM group_expert ge
     JOIN account a ON a.id = ge.expert_id
     LEFT JOIN expert_profile ep ON ep.account_id = ge.expert_id
     LEFT JOIN (
       SELECT t.group_id, t.expert_id, COUNT(*) AS task_count,
              SUM(CASE WHEN t.status IN (${SCORED_SQL}) THEN 1 ELSE 0 END) AS scored_count
       FROM assign_task t WHERE t.active_key IS NOT NULL AND t.group_id IN (${ph})
       GROUP BY t.group_id, t.expert_id
     ) tc ON tc.group_id = ge.group_id AND tc.expert_id = ge.expert_id
     WHERE ge.group_id IN (${ph})
     ORDER BY ge.group_id, ge.ordinal, a.name`, [...ids, ...ids]);
  for (const r of rows) {
    const gid = r.group_id;                  // 先取分组键，再从返回行里删掉
    const list = out.get(gid);
    if (list) { delete r.group_id; list.push(r); }
  }
  return out;
}

export async function getGroupPanel(groupId) {
  const map = await getGroupPanels([groupId]);
  return map.get(groupId) || [];
}

/** 设定某组的固定评委名单（整体替换，做差异比对） */
export async function setGroupPanel({ groupId, expertIds, actorId }) {
  const g = await db.get('SELECT * FROM review_group WHERE id = ?', [groupId]);
  if (!g) throw notFound('评审组不存在');
  const want = [...new Set((expertIds || []).map(x => clean(x, 32)).filter(Boolean))];
  if (!want.length) throw badRequest('请至少为该组指定一位评审专家');

  /* 整段名单变更放进一个临界区（RSI 第 2 轮）。原先"查有没有 → 没有就 INSERT"和
     "读现有名单 → 删掉不在 want 里的"都是事务外的读后再写，两种真实踩法：
       ① 管理员双击保存 / 前端重试：两条请求都读到"这个人还不在名单里"，第二条撞
          `UNIQUE(group_id, expert_id)` → 界面显示"系统处理出错"（数据没坏，但人看不出为什么）；
       ② 批量导入评委正在按组写名单，管理员同时在界面上改同一组：
          B 刚加进来的那位会被 A 那句"不在 want 里就删"抹掉，评委名单悄悄少一个人，
          下一次派发还会把他的任务当"名单外"收回。
     与提交评分那条链同一个口径：读—改—写在同一条临界区里，MySQL 侧同一连接同一事务。 */
  const out = await db.tx(async t => {
    const added = [], removed = [], rejected = [];
    for (const eid of want) {
      const acc = await t.get("SELECT id, name, role, status FROM account WHERE id = ? AND role = 'expert'", [eid]);
      if (!acc || acc.status !== 'active') { rejected.push({ expert_id: eid, reason: '专家账号不存在或已停用' }); continue; }
      const dup = await t.get('SELECT id FROM group_expert WHERE group_id = ? AND expert_id = ?', [groupId, eid]);
      if (!dup) {
        await t.run('INSERT INTO group_expert (id, group_id, expert_id, ordinal, added_by, added_at) VALUES (?,?,?,?,?,?)',
          [newId(), groupId, eid, want.indexOf(eid), actorId, nowStr()]);
        added.push({ expert_id: eid, name: acc.name });
      }
    }
    const current = await t.all(
      `SELECT ge.expert_id, a.name,
              (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = ge.group_id AND t.expert_id = ge.expert_id AND t.active_key IS NOT NULL) AS active,
              (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = ge.group_id AND t.expert_id = ge.expert_id AND t.active_key IS NOT NULL
                AND t.status IN (${SCORED_SQL})) AS scored
       FROM group_expert ge JOIN account a ON a.id = ge.expert_id WHERE ge.group_id = ?`, [groupId]);
    for (const row of current) {
      if (want.includes(row.expert_id)) continue;
      await t.run('DELETE FROM group_expert WHERE group_id = ? AND expert_id = ?', [groupId, row.expert_id]);
      /* 把"移出的代价"如实报出去：未评分的下次派发会被收回；已提交评分的任务会留在原地不动。
         界面据此提示，管理员在点保存的那一刻就知道会发生什么，而不是事后从汇总里发现少了一个人的分。 */
      removed.push({ expert_id: row.expert_id, name: row.name, active: Number(row.active) || 0, scored: Number(row.scored) || 0 });
    }
    return { panel: want, added, removed, rejected };
  });
  dropViewCache();
  return out;
}

/**
 * 按组同步派发任务：组内每个成果 × 组内每位固定评委 = 一条评审任务。
 * 回避冲突的成果不派发并如实返回原因。
 * 名单外专家留下的任务一律收回转历史（需求 §7 第 6 条）：其中已提交评分的分数不删，
 * 按"不计入"在评分明细与实时评分表里留痕可查，recalled[].had_submitted 与 recalled_scored 负责把它报给界面。
 * 与之相对，"改分组"（撤回未分组 / 跨组调剂 / 批量导入换组）遇到已交分的成果是硬闸，
 * 由 services/grouping.mjs 判定——两条路的差别与理由写进需求 §5.2，不在这里另立一套。
 * gate=true 时先过"派发前完整性校验"（需求：只有校验通过才能发送给专家）；
 * 种子数据等内部一次性构造可传 gate=false 跳过。
 */
export async function syncGroupTasks({ groupId, actorId, reason = '按组自动分配', gate = true }) {
  const g = await db.get('SELECT * FROM review_group WHERE id = ?', [groupId]);
  if (!g) throw notFound('评审组不存在');
  if (gate) await assertDispatchReady(g.batch_id, { groupId });
  const panel = await getGroupPanel(groupId);
  if (!panel.length) throw badRequest(`评审组「${g.name}」尚未指定评委，请先设置本组固定评委名单`);
  const projects = await db.all('SELECT p.* FROM project p JOIN project_group_link l ON l.project_id = p.id WHERE l.group_id = ? ORDER BY p.recommend_seq, p.id', [groupId]);
  if (!projects.length) throw badRequest(`评审组「${g.name}」内还没有成果，请先归组再分配`);
  if (projects.length < g.min_projects) throw conflict(`组内成果 ${projects.length} 项低于下限 ${g.min_projects}，请先补足再派发任务`);

  const assigned = [], skipped = [], recalled = [];
  const panelIds = panel.map(p => p.expert_id);
  /* 先处理名单外专家留下的任务，再补派。
     口径见需求 §7 第 6 条：改名单就是"这些人不再评本组"，其任务一律收回转历史；
     已提交评分的分数不删，按"不计入"在明细与实时评分表里留痕可查（summary 的 off_panel 格）。
     注意这与"改分组"不同——已交分的成果禁止撤回或换组，那是 services/grouping.mjs 的硬闸。 */
  /* 收回名单外任务 + 收口放同一个事务：逐条 db.run 的写法一旦中途失败，
     会留下"任务收回一半、项目状态没动"的半截状态；也保证"全部收回后 reviewing→grouped"
     与手工收回路径同一判据（F-06 补齐 B 类路径）。 */
  const recalledRows = [];
  const demoted = await db.tx(async t => {
    for (const p of projects) {
      const stale = await t.all(
        `SELECT t.id, t.expert_id, t.status, t.group_id, a.name
         FROM assign_task t JOIN account a ON a.id = t.expert_id
         WHERE t.project_id = ? AND t.active_key IS NOT NULL`, [p.id]);
      for (const row of stale) {
        if (panelIds.includes(row.expert_id)) continue;
        await t.run('UPDATE assign_task SET status = ?, active_key = NULL, replaced_at = ?, replaced_by = ?, replace_reason = ? WHERE id = ?',
          ['replaced', nowStr(), actorId, `${reason}：该专家不在本组评委名单内`, row.id]);
        recalledRows.push({ project_id: p.id, title: p.title, task_id: row.id, expert_id: row.expert_id, expert: row.name, status_was: row.status, had_submitted: SCORED_STATES.includes(row.status) });
      }
    }
    return demoteIfNoActiveTasks(t, projects.map(p => p.id), `${reason}：名单外专家任务已收回`);
  });
  recalled.push(...recalledRows);
  for (const p of projects) {
    if (['summarized', 'locked'].includes(p.status)) { skipped.push({ project_id: p.id, title: p.title, reason: '成果已汇总锁定' }); continue; }
    for (const e of panel) {
      const exist = await db.get('SELECT id FROM assign_task WHERE project_id = ? AND expert_id = ? AND active_key IS NOT NULL', [p.id, e.expert_id]);
      if (exist) continue;
      try {
        await assignOne({ batchId: g.batch_id, projectId: p.id, expertId: e.expert_id, method: 'auto', actorId, groupId });
        assigned.push({ project_id: p.id, title: p.title, expert: e.name });
      } catch (err) {
        const hit = { project_id: p.id, title: p.title, expert: e.name, expert_id: e.expert_id, reason: err.message };
        /* 只有回避冲突才登记成缺口。汇总锁定、重复分配这些不是"这项成果少了一位评委"的待办，
           混进来会让清单失去意义——它存在的唯一目的就是不让评委不齐的成果悄悄进排名。 */
        if (err?.extra?.avoidance || /回避校验未通过/.test(String(err?.message || ''))) {
          hit.gap_status = await registerGap({ batchId: g.batch_id, groupId, projectId: p.id, expertId: e.expert_id, reason: err.message });
          hit.need_action = true;
        }
        skipped.push(hit);
      }
    }
  }
  dropViewCache();
  return { group_id: groupId, group: g.name, projects: projects.length, panel: panel.length, assigned, skipped, recalled,
    recalled_scored: recalled.filter(x => x.had_submitted).length, status_demoted: demoted };
}

/** 一键为届次内所有已配名单的组派发任务（整批做一次派发前完整性校验） */
export async function syncAllGroups({ batchId, actorId, gate = true }) {
  const groups = await db.all(`SELECT id, name FROM review_group WHERE batch_id = ? ORDER BY ${groupOrderSql()}`, [batchId]);
  if (!groups.length) throw badRequest('本届次还没有评审组');
  if (gate) await assertDispatchReady(batchId);
  const results = [];
  for (const g of groups) {
    try { results.push(await syncGroupTasks({ groupId: g.id, actorId, gate: false })); }
    catch (e) { results.push({ group_id: g.id, group: g.name, error: e.message }); }
  }
  const total = results.reduce((a, r) => a + (r.assigned?.length || 0), 0);
  const blocked = results.reduce((a, r) => a + (r.skipped?.length || 0), 0);
  const recall = results.reduce((a, r) => a + (r.recalled?.length || 0), 0);
  const withScore = results.reduce((a, r) => a + (r.recalled || []).filter(x => x.had_submitted).length, 0);
  return { results, assigned: total, skipped: blocked, recalled: recall, recalled_with_scores: withScore, groups: groups.length };
}

/** 组内评委配置概览（供矩阵页展示"每组固定几位、覆盖哪些成果"） */
export async function groupOverview(batchId) {
  const groups = await db.all(
    `SELECT g.*,
            (SELECT COUNT(*) FROM project_group_link l WHERE l.group_id = g.id) AS project_count,
            (SELECT COUNT(*) FROM group_expert ge WHERE ge.group_id = g.id) AS panel_count,
            (SELECT COUNT(DISTINCT t.expert_id) FROM assign_task t WHERE t.group_id = g.id AND t.active_key IS NOT NULL) AS task_expert_count,
            (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = g.id AND t.active_key IS NOT NULL) AS task_count,
            (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = g.id AND t.active_key IS NOT NULL
              AND t.status IN (${SCORED_SQL})) AS task_scored,
            (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = g.id AND t.active_key IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM group_expert ge WHERE ge.group_id = t.group_id AND ge.expert_id = t.expert_id)) AS off_panel
     FROM review_group g WHERE g.batch_id = ? ORDER BY ${groupOrderSql('g')}`, [batchId]);
  /* 全部组的名单一次取回（见 getGroupPanels 的注释：原先是每组一条、每条再带两枚相关子查询） */
  const panels = await getGroupPanels(groups.map(g => g.id));
  for (const g of groups) {
    g.panel = panels.get(g.id) || [];
    g.panel_names = g.panel.map(p => p.name).join('、');
    /* 评委数不设上下限，"就绪"只看有没有配上评委 */
    g.ready = g.panel_count > 0;
    g.tasks_expected = g.project_count * g.panel_count;
    /* 差额只按当前名单内已派任务算；task_count 仍保留"全部生效任务"语义，
       供"改动受限/名单外任务"提示使用，两者不能混成一个完成度。
       名单内数直接用 task_count - off_panel，不再为热点概览多加一条相关子查询。 */
    g.panel_task_count = Math.max(0, Number(g.task_count || 0) - Number(g.off_panel || 0));
    g.gap = Math.max(0, g.tasks_expected - g.panel_task_count);
    /**
     * 「下发后改分组受限」的判定就这一处：只要本组有生效任务，改动就要先收回；
     * 已有分数则是硬闸。界面按这两个布尔渲染提示与禁用态，不再自己数任务。
     */
    g.dispatched = Number(g.task_count) > 0;
    g.has_scores = Number(g.task_scored) > 0;
  }
  return groups;
}
