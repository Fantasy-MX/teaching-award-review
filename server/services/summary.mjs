import { db } from '../db/index.mjs';
import { versionSetDrift, planSnapshotPrune } from './summary-calc.mjs';
export { versionSetDrift, planSnapshotPrune } from './summary-calc.mjs';
import config from '../config.mjs';
import { newId, nowStr, j, js, deadlinePassed } from '../lib/util.mjs';
import { effectiveEnd } from '../lib/review-time.mjs';
import { badRequest, notFound, conflict } from '../lib/errors.mjs';
import { getParams, STRATEGY_LABEL, MISSING_POLICY_LABEL, OVERDUE_POLICY_LABEL, paramDef, enumOptionsText } from '../lib/params.mjs';
import { loadTemplate, bandName, dropExtreme, mean, assignRanks } from './scoring.mjs';
import { moveProject } from './states.mjs';

/** 项目当前生效的材料版本集：{material_id: ver_no} */
export async function currentVersionSet(projectId, runner = db) {
  const rows = await runner.all('SELECT material_id, ver_no FROM material_version WHERE project_id = ? AND is_current = 1', [projectId]);
  return Object.fromEntries(rows.map(r => [r.material_id, r.ver_no]));
}

/* versionSetDrift 的完整判据说明随函数搬到 summary-calc.mjs。 */
/**
 * 批量预载一整批项目的汇总输入。
 *
 * 为什么要它：liveScores 原来对每个项目都要跑「取当前材料版本集 + 取 current 提交 + 数生效评委」
 * 再加一遍任务清单，100 项成果就是 400 多条 SQL；管理员刷新实时评分、导出过程稿、
 * 一键结果都走这条路径，10 多人同时在线时会把数据库连接和事件循环都吃满。
 * 这里改成按 project_id IN (...) 各取一次，在内存里分组，SQL 条数与项目数无关。
 */
export async function preloadSummaryBundle(projectIds) {
  const ids = (projectIds || []).filter(Boolean);
  const empty = { versionSets: new Map(), verList: new Map(), subs: new Map(), assigned: new Map(), tasks: new Map(), panel: new Map(), groupEnd: new Map() };
  if (!ids.length) return empty;
  const ph = ids.map(() => '?').join(',');

  const vers = await db.all(
    'SELECT project_id, material_id, ver_no FROM material_version WHERE is_current = 1 AND project_id IN (' + ph + ')', ids);
  /* 全部版本行（含历史）：`versionSetDrift` 要判断"专家提交之后出现过哪几版、其中有没有实质修改"，
     只看当前版会漏掉"v2 是实质修改、v3 又是补充"这一类（当前版 v3 的 change_type 不是 substantive，
     但旧分确实该作废）。一条 IN 查询，条数与成果数无关，与上面那条 is_current 同批发出。 */
  const allVers = await db.all(
    'SELECT project_id, material_id, ver_no, change_type FROM material_version WHERE project_id IN (' + ph + ')', ids);
  const subs = await db.all(
    `SELECT s.id, s.sheet_id, s.task_id, s.project_id, s.expert_id, s.ver_no, s.total_score, s.overall_grade,
            s.ver_set_json, s.submitted_at, s.deadline_at_submit, a.name AS expert_name, ap.org_name AS expert_org, t.status AS task_status
     FROM review_submission s
     JOIN review_sheet rs ON rs.id = s.sheet_id
     JOIN assign_task t ON t.id = rs.task_id
     JOIN account a ON a.id = s.expert_id
     LEFT JOIN expert_profile ap ON ap.account_id = s.expert_id
     WHERE s.status = 'current' AND s.project_id IN (${ph}) ORDER BY a.name`, ids);
  const counts = await db.all(
    `SELECT project_id, COUNT(*) AS c FROM assign_task
      WHERE active_key IS NOT NULL AND status <> 'replaced' AND project_id IN (${ph}) GROUP BY project_id`, ids);
  const tasks = await db.all(
    `SELECT t.project_id, t.expert_id, t.status, a.name, ap.org_name
     FROM assign_task t JOIN account a ON a.id = t.expert_id
     LEFT JOIN expert_profile ap ON ap.account_id = t.expert_id
     WHERE t.active_key IS NOT NULL AND t.status <> 'replaced' AND t.project_id IN (${ph}) ORDER BY a.name`, ids);
  /* 每项成果所属分组的评审截止（组空则回落届次）：逾期分与"按策略排除"必须按组算，
     否则一组提前收口之后，那组里逾期交的分仍会被当成按期计入。 */
  const groupEnds = await db.all(
    `SELECT l.project_id, g.review_end AS group_end, b.review_end AS batch_end
       FROM project_group_link l
       JOIN review_group g ON g.id = l.group_id
       JOIN batch b ON b.id = g.batch_id
      WHERE l.project_id IN (${ph})`, ids);

  /* 本组可用评委数：判定"这项成果的评委是不是比同组少一位"的基准。
     按项目聚合而不是按组返回，省掉调用方再查一次 project_group_link；
     只算 active 的 expert 账号，与派发时的口径一致（停用的评委本来就派不进去）。 */
  const panels = await db.all(
    `SELECT l.project_id, COUNT(*) AS c
     FROM project_group_link l
     JOIN group_expert ge ON ge.group_id = l.group_id
     JOIN account a ON a.id = ge.expert_id AND a.status = 'active' AND a.role = 'expert'
     WHERE l.project_id IN (${ph}) GROUP BY l.project_id`, ids);

  const versionSets = new Map();
  for (const v of vers) {
    if (!versionSets.has(v.project_id)) versionSets.set(v.project_id, {});
    versionSets.get(v.project_id)[v.material_id] = v.ver_no;
  }
  const verList = new Map();
  for (const v of allVers) {
    if (!verList.has(v.project_id)) verList.set(v.project_id, []);
    verList.get(v.project_id).push(v);
  }
  const subsByProject = new Map();
  for (const s of subs) {
    if (!subsByProject.has(s.project_id)) subsByProject.set(s.project_id, []);
    subsByProject.get(s.project_id).push(s);
  }
  const tasksByProject = new Map();
  for (const t of tasks) {
    if (!tasksByProject.has(t.project_id)) tasksByProject.set(t.project_id, []);
    tasksByProject.get(t.project_id).push(t);
  }
  return {
    versionSets,
    verList,
    subs: subsByProject,
    assigned: new Map(counts.map(c => [c.project_id, Number(c.c)])),
    panel: new Map(panels.map(c => [c.project_id, Number(c.c)])),
    tasks: tasksByProject,
    /* 每项成果的有效截止：组上填了就是组的，没填是届次的（组内提前收口要能被逾期判定看见） */
    groupEnd: new Map(groupEnds.map(x => [x.project_id, effectiveEnd(x.group_end, x.batch_end)])),
  };
}

/**
 * 评分汇总。
 * 取值口径（需求）：只认每个专家"最新确认版本"对应的分数 —— 即 current 提交且版本集与项目当前版本集一致；
 * 版本集不一致（材料实质更新后尚未重评）的分数按缺失处理，走 missing_policy。
 * 逾期分按 overdue_policy 处理。每次计算生成新快照，不覆盖历史。
 *
 * 传 `bundle`（preloadSummaryBundle 的结果）时不再单独查库，用于实时评分这类整批计算；
 * 不传时保持逐项查询的老行为，供单项目试算与汇总快照沿用。
 */
export async function collectProject({ batch, project, template, params, cfg, bundle = null }) {
  /* 单项目试算/旧快照比对不走 bundle 时，单独取一次本组截止（热点路径都在 bundle 里） */
  const win = bundle ? null : await db.get(
    `SELECT g.review_end AS group_end, b.review_end AS batch_end
       FROM project_group_link l JOIN review_group g ON g.id = l.group_id JOIN batch b ON b.id = g.batch_id
      WHERE l.project_id = ?`, [project.id]);
  const groupEndOfProject = win ? effectiveEnd(win.group_end, win.batch_end) : '';
  const curSet = bundle
    ? (bundle.versionSets.get(project.id) || {})
    : await currentVersionSet(project.id);
  const subs = bundle
    ? (bundle.subs.get(project.id) || [])
    : await db.all(
      `SELECT s.*, a.name AS expert_name, ap.org_name AS expert_org, t.status AS task_status
       FROM review_submission s
       JOIN review_sheet rs ON rs.id = s.sheet_id
       JOIN assign_task t ON t.id = rs.task_id
       JOIN account a ON a.id = s.expert_id
       LEFT JOIN expert_profile ap ON ap.account_id = s.expert_id
       WHERE s.project_id = ? AND s.status = 'current'
       ORDER BY a.name`, [project.id]);

  const detail = [];
  const usable = [];
  /* 这一版成果的**全部**版本行（含历史）：判"旧分还算不算"要看专家提交之后出现过哪几版（见 versionSetDrift）。
     整批预载时它已经在 bundle 里，逐条试算时补一条查询——这条不是热点，单项目试算与旧快照比对才走。 */
  const versions = bundle
    ? (bundle.verList.get(project.id) || [])
    : await db.all('SELECT material_id, ver_no, change_type FROM material_version WHERE project_id = ?', [project.id]);
  let overdueAbort = false;
  for (const s of subs) {
    const verSet = j(s.ver_set_json, {});
    const drift = versionSetDrift(verSet, curSet, versions);
    /* 逾期判定走全系统唯一的入口（`deadlinePassed`）：它把"只写到日的截止"按当天 23:59:59 算，
       而先前这里自己写的一句字符串比较会把当天 00:00 之后交的**全部**判成逾期、按策略排除掉——
       与 #112（截止当天闸门失效）同族，只是方向相反的那一侧。 */
    /* 截止按"这项成果所属分组"算：组可以比届次早或晚（见 lib/review-time.mjs 的 windowOf）。
       **先认提交那一刻落库的 deadline_at_submit**：管理员事后把窗口改早，不能把当时按期交的分追溯成逾期（2026-11-07 产品决策）。
       列上线之前的老数据这一格是 NULL，回落现算——与升级前行为完全一致，不会追溯改分。 */
    const dlEnd = s.deadline_at_submit || (bundle ? bundle.groupEnd?.get(project.id) : groupEndOfProject) || batch.review_end;
    const overdue = deadlinePassed(dlEnd, s.submitted_at);
    let use = true, excludeReason = null;
    /* 任务已被收回/替换：该专家不再评这项成果，分数保留可追溯但不计入汇总
       （与界面上"转历史留痕，分数保留但不计入汇总"的口径一致） */
    if (s.task_status === 'replaced') { use = false; excludeReason = '该专家已被移出本组评委名单（任务已收回或替换），分数保留仅供追溯'; }
    else if (drift) { use = false; excludeReason = drift; }
    else if (overdue && cfg.overdue_policy === 'exclude') { use = false; excludeReason = `逾期提交（截止 ${dlEnd}），按策略排除`; }
    /* H-15：abort 此前落入普通计入分支，等于配置了"中止"却照常算分。
       这里先排除并记下标记，由 runSummary 在写快照前统一抛错；实时过程视图仍按不计入展示。 */
    else if (overdue && cfg.overdue_policy === 'abort') { use = false; overdueAbort = true; excludeReason = `逾期提交（截止 ${dlEnd}），按策略不计入`; }

    // 百分制整体打分：直接采用专家提交的总分；越界只标记不静默改分
    const stored = Number(s.total_score);
    const max = Number(template.tpl.total_score) || 100;
    const outOfRange = !Number.isFinite(stored) || stored < 0 || stored > max;
    if (outOfRange) { use = false; excludeReason = excludeReason || `总分缺失或超出 0~${max} 区间`; }
    detail.push({ submission_id: s.id, expert_id: s.expert_id, expert: s.expert_name, org: s.expert_org, ver_no: s.ver_no,
      stored_total: Number.isFinite(stored) ? stored : null,
      used: use, grade: s.overall_grade, submitted_at: s.submitted_at, note: excludeReason });
    if (use && Number.isFinite(stored)) usable.push({ expert: s.expert_name, value: stored, ver_no: s.ver_no });
  }

  const values = usable.map(u => u.value);
  /* 已派发评委数：届次不再设"每个成果最少评委数"，完整性口径改为"分配给你的必须全部评完" */
  const assigned = bundle ? (bundle.assigned.get(project.id) || 0) : (await db.get(
    "SELECT COUNT(*) AS c FROM assign_task WHERE project_id = ? AND active_key IS NOT NULL AND status <> 'replaced'",
    [project.id]))?.c || 0;
  /* 本组可用评委数：与 assigned 一比就知道这项成果有没有被回避"吃掉"一位评委。
     派发时跳过只留下一条记录，若汇总侧不看这个差值，两项评委数不同的成果会直接进同一张排名表，
     落选方追问"凭什么他只被两个人评"时系统答不上来。 */
  const panelCount = bundle ? (bundle.panel.get(project.id) || 0) : Number((await db.get(
    `SELECT COUNT(*) AS c FROM group_expert ge JOIN project_group_link l ON l.group_id = ge.group_id
       JOIN account a ON a.id = ge.expert_id AND a.status = 'active' AND a.role = 'expert'
     WHERE l.project_id = ?`, [project.id]))?.c || 0);
  const expected = panelCount || assigned;
  const shortPanel = assigned > 0 && expected > assigned;
  /* N-05（交叉审查）：`|| assigned` 兜底会让"名单被清空、任务还在"的情形看起来正常
     （panel=0 → expected=assigned → short_panel=false）。这里补一个独立读数，
     口径与派发前校验的 usableByGroup=0 对齐；展示口径不动，避免界面出现 0/N 的怪数字。 */
  const panelEmpty = panelCount === 0 && assigned > 0;
  let usedValues = values, dropped = [];
  if (cfg.strategy === 'drop_high_low' && values.length > (cfg.drop_high + cfg.drop_low)) {
    const r = dropExtreme(values, cfg.drop_high, cfg.drop_low);
    usedValues = r.kept; dropped = r.dropped;
  }
  /* 无可用评分时按缺失分策略分流：abort 先停，zero 记 0 分，exclude 保持 null。
     avg 必须可写（早先误用 const 声明，zero 分支一命中就抛 TypeError 变成 500）。 */
  let avg = mean(usedValues);
  if (avg === null && cfg.missing_policy === 'abort') {
    throw badRequest(`成果「${project.title}」无可用评分，已按"缺失分中止"策略停止汇总`, { project_id: project.id });
  }
  if (avg === null && cfg.missing_policy === 'zero') avg = 0;

  return {
    project_id: project.id, avg_total: avg, band: bandName(template.bands, avg),
    expert_count: subs.length, used_count: usedValues.length, assigned_count: assigned,
    /* usable_count = 裁掉极值**之前**真正算进来的分个数：它是"本组 N 位评委去掉 X/Y 之后剩几个分"
       这条读数的唯一依据，快照行与实时表都要用它，不能让界面自己去数列。 */
    usable_count: values.length,
    expected_experts: expected, short_panel: shortPanel, panel_empty: panelEmpty, overdue_abort: overdueAbort,
    detail: { experts: detail, dropped_extremes: dropped, strategy: cfg.strategy,
      missing: Math.max(0, assigned - subs.length),
      /* 快照里也要留下这个差值：事后回看某次排名时，"这项为什么没名次"必须能从快照本身解释 */
      expected_experts: expected, short_panel: shortPanel, panel_empty: panelEmpty },
  };
}

/**
 * 汇总策略与去高低个数：必须在进数据库前挡下来。
 * summary_snapshot.strategy 带 CHECK 约束（只认 plain_avg / drop_high_low），
 * 客户端传错值若直接落库，报的是 SQLite/MySQL 约束错（500 + 英文串），管理员看不懂也改不了。
 */
export const STRATEGY_KEYS = ['plain_avg', 'drop_high_low'];
/**
 * 评委数不齐时的排名口径：库里、快照重算里、界面上必须是同一个取值集合。
 * 收成一处的原因是快照表并没有存这一项（它只以 rank_note 文字的形式留在 detail_json 里），
 * 于是"重算一份旧快照的名次"只能用**当前**参数——判据散在两处写的话，
 * 某一天加一个可选值就会出现「生成时认、重算时不认」的名次漂移。
 */
export const FEW_EXPERTS_KEYS = ['mark', 'single', 'block'];
export const fewExpertsOf = params => (FEW_EXPERTS_KEYS.includes(String(params?.few_experts_policy)) ? String(params.few_experts_policy) : 'mark');

export function assertStrategy({ strategy, dropHigh, dropLow }) {
  if (strategy !== undefined && strategy !== null && strategy !== '') {
    if (!STRATEGY_KEYS.includes(String(strategy))) {
      throw badRequest(`汇总策略只能是：${STRATEGY_KEYS.map(k => `${STRATEGY_LABEL[k]}（${k}）`).join(' / ')}，收到「${strategy}」`);
    }
  }
  for (const [name, v] of [['去掉最高分个数', dropHigh], ['去掉最低分个数', dropLow]]) {
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 20) throw badRequest(`${name}需为 0~20 的整数，当前 ${v}`);
  }
}

/**
 * 快照保留：给定同一届次的快照清单（顺序不限），返回**应当删除**的 id。
 *
 * 需求方 2026-10-20 定：默认最多保留 10 份，按时间留最新、超出自动删，且不许影响在用的数据。
 * 规则只有三条，写死在这里，别处只读结果：
 *   ① **已锁定的永不删**——那是"已经报出去的那一份"，删掉等于抹掉结果；
 *   ② 其余按 `calc_at` 从新到旧排，前 keep 份留下；
 *   ③ `keep <= 0` 表示不限（返回空数组）。
 * 第二排序关键字是 `seq_no`：同一秒内生成的多份（测试与批量调用会撞到）必须有稳定次序，
 * 否则"删哪一份"每次不同，事后也解释不清。
 */
export async function runSummary({ batchId, groupId = null, cfg, actorId, requestId = null, ack = false }) {
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw notFound('届次不存在');
  if (batch.status !== 'reviewing' && batch.status !== 'summarized') throw conflict(`届次当前为「${batch.status}」，评审尚未开始或已归档，不能汇总`);

  const params = await getParams(batchId);
  const strategy = cfg.strategy || params.summary_strategy || 'plain_avg';
  assertStrategy({ strategy, dropHigh: cfg.drop_high, dropLow: cfg.drop_low });
  const resolved = {
    strategy,
    drop_high: Number(cfg.drop_high ?? params.summary_drop_high ?? 0),
    drop_low: Number(cfg.drop_low ?? params.summary_drop_low ?? 0),
    missing_policy: cfg.missing_policy || params.summary_missing_policy || 'exclude',
    overdue_policy: cfg.overdue_policy || params.summary_overdue_policy || 'exclude',
    /* 评委数不齐时怎么排名：mark 照常排名并标注 / single 不排入名次 / block 派发前就挡住 */
    few_experts_policy: fewExpertsOf(params),
  };
  /**
   * 缺失分/逾期分策略也要挡在算分之前。
   * 这两个值原先只有等分算完才比较：写成 excludee 之类不报错，只是悄悄按"不计入"走，
   * 快照上的 missing_policy 又原样存进这个错值，事后回看根本发现不了这批分是怎么被处理的。
   */
  for (const key of ['summary_missing_policy', 'summary_overdue_policy']) {
    const def = paramDef(key);
    const value = resolved[key === 'summary_missing_policy' ? 'missing_policy' : 'overdue_policy'];
    if (!def?.options?.includes(String(value))) throw badRequest(`${def?.label || key} 只能是：${def ? enumOptionsText(def) : '—'}，收到「${value}」`);
  }

  const tplRow = await db.get("SELECT id FROM score_template WHERE batch_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1", [batchId]);
  if (!tplRow) throw badRequest('本届次尚未启用评分表模板，请先在评分模板中启用');
  const template = await loadTemplate(tplRow.id);
  await assertSingleTemplate(batchId);

  /**
   * H-03（交叉审查）：快照的"输入读取"与"写入"原本不在同一一致性边界里——
   * 读是在这里，写在几百毫秒~几秒后的 db.tx 里。这期间专家提交/撤回评分、管理员换材料版本，
   * 快照就会变成混合时点的结果（旧版本集 + 新评分），直接影响均分、等级与排名。
   *
   * 处理方式按审查建议的备选方案：**写入前复核输入指纹，不一致就拒绝并提示重试**。
   * 之所以不把整段计算塞进写事务：那会长时间握住写锁，把全场专家的提交一起堵住，
   * 代价比"偶发冲突让管理员重生成一次"大得多（快照不锁死也不会被误用，旧快照仍可查）。
   */
  const inputFingerprint = async (x = db) => {
    /* H-03R（复审）：早先只看 review_sheet 的计数与 MAX(updated_at)，两边都不对——
       · 漏报：同秒修改、以及"就地覆盖"式换材料（不新增 material_version 行）都可能指纹不变；
       · 误报：专家只是保存草稿也会推进 updated_at，把没实质变化的生成判成"数据变了"。
       现在改成按**真正进入计算的输入**取指纹：
         · current 提交的份数与提交号集合（cur_sub_id）—— 草稿不影响它，提交/撤回一定改变它；
         · 提交表的行数与总分合计 —— 改分重交会变，撤回也会变；
         · 材料版本的行数、sha256 长度合计、最新创建时间 —— 新增版本一定改变行数/时间。
           注意 LENGTH(sha256) 恒为 64，这一项等价于"非空行数"，**检测不到就地覆盖**；
           但就地覆盖（replaceCurrentVersion）只在"该成果未派发、无任何评分"时允许（函数自己会拒），
           那时不可能存在快照，也就不会成为"混合时点"的来源，因此不在指纹覆盖范围内。
         · 生效任务数与任务状态集合 —— 派发/停用/替换都会变。
       故意**不含 updated_at**：它会被草稿保存带着走。
       （MAX(cur_sub_id)/MAX(status) 这类集合摘要有理论上的"交换不变"盲区，与上面的计数分量组合后风险可忽略。） */
    const sh = await x.get(`SELECT COUNT(*) AS c,
        COALESCE(SUM(CASE WHEN s.cur_sub_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS submitted,
        COALESCE(MAX(COALESCE(s.cur_sub_id, '')), '') AS subkey
      FROM review_sheet s WHERE s.batch_id = ?`, [batchId]);
    const sub = await x.get(`SELECT COUNT(*) AS c, COALESCE(SUM(COALESCE(total_score, 0)), 0) AS sum_score
      FROM review_submission WHERE batch_id = ?`, [batchId]);
    /* 列名必须带表前缀：project 与 material_version 都有 created_at，裸写会撞 ambiguous column */
    const mv = await x.get(`SELECT COUNT(*) AS c, COALESCE(MAX(v.created_at), '') AS m,
        COALESCE(SUM(LENGTH(COALESCE(v.sha256, ''))), 0) AS shas
      FROM material_version v JOIN project p ON p.id = v.project_id WHERE p.batch_id = ?`, [batchId]);
    const at = await x.get(`SELECT COUNT(*) AS c,
        COALESCE(SUM(CASE WHEN active_key IS NOT NULL THEN 1 ELSE 0 END), 0) AS active,
        COALESCE(MAX(COALESCE(status, '')), '') AS st
      FROM assign_task WHERE batch_id = ?`, [batchId]);
    const tplNow = await x.get("SELECT id FROM score_template WHERE batch_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1", [batchId]);
    return [sh?.c, sh?.submitted, sh?.subkey, sub?.c, sub?.sum_score, mv?.c, mv?.m, mv?.shas, at?.c, at?.active, at?.st, tplNow?.id || ''].join('|');
  };
  const inputBefore = await inputFingerprint();

  const where = ['p.batch_id = ?'];
  const args = [batchId];
  if (groupId) { where.push('l.group_id = ?'); args.push(groupId); }
  const projects = await db.all(
    `SELECT p.*, l.group_id FROM project p LEFT JOIN project_group_link l ON l.project_id = p.id WHERE ${where.join(' AND ')} ORDER BY p.recommend_seq, p.id`, args);
  if (!projects.length) throw badRequest('本届次没有可汇总的成果项目');

  const rows = [];
  /* 与实时评分同一套批量预载：生成快照时 100 项成果也只需常数次 SQL */
  const bundle = await preloadSummaryBundle(projects.map(p => p.id));
  for (const p of projects) rows.push(await collectProject({ batch, project: p, template, params, cfg: resolved, bundle }));

  if (resolved.missing_policy === 'abort' && rows.some(r => r.avg_total === null)) {
    const miss = rows.filter(r => r.avg_total === null).map(r => r.project_id);
    throw conflict(`存在无可用评分的成果（${miss.length} 项），已按"缺失分中止"策略停止`, { project_ids: miss });
  }
  if (resolved.overdue_policy === 'abort' && rows.some(r => r.overdue_abort)) {
    const hit = rows.filter(r => r.overdue_abort).map(r => r.project_id);
    throw conflict(`存在 ${hit.length} 项成果含逾期提交的评分，已按"逾期分中止"策略停止生成快照`, { project_ids: hit });
  }

  const ranked = assignRanks(rows, { few_experts: resolved.few_experts_policy });
  const snapshotId = newId();
  let seq = 0;                             // 在事务里定号（见下面注释），返回值要在事务外读它
  let pruned = 0;                          // 本次按保留策略清掉的旧快照份数（界面据此说一句实话）

  /* 去极值的实际效果按库里真实评委数现算（数字不写死、界面不再自己数）。
     N-7：这一问必须**建快照之前**答——原先快照落库后才把 jury_guard 算出来回传，
     界面一句"请重新生成快照"会让管理员反复点生成，未锁定快照还叠着保留策略互相清，
     看起来就像"历史快照丢了"。现在口径属阻断级而管理员没有带 ack 时，直接在这里挡下，
     一行数据都不写。 */
  const guard = juryPlan(await juryPanelItems(batchId, groupId), resolved);
  if (guard.blocking && !ack) {
    throw conflict('本次口径属阻断级（个别成果只剩 1 个分决定均分）。请调整去极值口径，'
      + '或勾选"我已知悉"后重新生成。', { code: 'JURY_GUARD_BLOCKING', need_ack: true, jury_guard: guard });
  }

  await db.tx(async t => {
    /* H-03：事务一开就把输入指纹再算一遍——此时已在 BEGIN IMMEDIATE 里，读到的是本次事务的一致视图。
       与计算前不一致，说明有人动过评分或材料版本，宁可让管理员重生成，也不落一份混合时点的快照。 */
    if (await inputFingerprint(t) !== inputBefore) {
      throw conflict('生成期间本届次评审数据发生了变化（有人提交/撤回评分，或材料版本被更换），请重新生成快照；'
        + '为避免混合时点，本届任一评审数据变化都会要求重生成（按组生成快照也一样）');
    }
    /* 序号必须在事务里取：`MAX(seq_no)+1` 读在事务外时，两位管理员同时点「生成快照」
       会拿到同一个号——组内快照撞唯一键变成一句英文 duplicate key 的 500，
       整届次快照（group_id 为 NULL）更是双双插入，事后谁也分不清"第 3 次"是哪一次。 */
    // NULL 参与唯一键的语义在双方言下一致，但 `IS ?` 不是 MySQL 语法，故分支写法
    const seqRow = groupId
      ? await t.get('SELECT MAX(seq_no) AS m FROM summary_snapshot WHERE batch_id = ? AND group_id = ?', [batchId, groupId])
      : await t.get('SELECT MAX(seq_no) AS m FROM summary_snapshot WHERE batch_id = ? AND group_id IS NULL', [batchId]);
    seq = (seqRow?.m || 0) + 1;
    await t.run(`INSERT INTO summary_snapshot (id, batch_id, group_id, seq_no, strategy, drop_high, drop_low,
        missing_policy, overdue_policy, locked, row_count, template_id, template_total, calc_by, calc_at, request_id)
      VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?)`,
      [snapshotId, batchId, groupId, seq, resolved.strategy, resolved.drop_high, resolved.drop_low,
        resolved.missing_policy, resolved.overdue_policy, ranked.length,
        tplRow.id, Number(template.tpl.total_score) || null, actorId, nowStr(), requestId]);
    for (const r of ranked) {
      await t.run('INSERT INTO summary_row (id, snapshot_id, project_id, rank_no, avg_total, band, expert_count, used_count, detail_json) VALUES (?,?,?,?,?,?,?,?,?)',
        [newId(), snapshotId, r.project_id, r.rank_no, r.avg_total, r.band, r.expert_count, r.used_count, js(r.detail)]);
    }
    /* 保留策略（唯一判据在 planSnapshotPrune）：同届次最多留 N 份**未锁定**快照，
       已锁定的永不删。显式先删 summary_row 再删快照本身——不依赖连接有没有开
       `PRAGMA foreign_keys`（两种部署形态各有一处连接，把正确性押在一个 PRAGMA 上不值）。 */
    const keep = Number(config.summary?.snapshotKeep) || 0;
    if (keep > 0) {
      const all = await t.all('SELECT id, seq_no, calc_at, locked FROM summary_snapshot WHERE batch_id = ?', [batchId]);
      const victims = planSnapshotPrune(all, keep);
      for (const id of victims) {
        await t.run('DELETE FROM summary_row WHERE snapshot_id = ?', [id]);
        await t.run('DELETE FROM summary_snapshot WHERE id = ?', [id]);
      }
      pruned = victims.length;
    }
  });

  /* jury_guard 已在上面算好并随响应下发：界面看到什么口径，这份快照就是按什么口径生成的 */
  return { snapshot_id: snapshotId, seq_no: seq, rows: ranked.length, strategy: resolved.strategy, pruned, jury_guard: guard };
}

/**
 * 这份快照是不是"整届次"的：没有 group_id 且覆盖了本届当前全部项目。
 * 只有它才配推进 batch 状态；组快照即便锁定了，也只是本组成果出了结果，届次仍在评审中。
 */
async function coversWholeBatch(t, snap, rows) {
  if (snap.group_id) return false;
  const total = await t.get('SELECT COUNT(*) AS c FROM project WHERE batch_id = ?', [snap.batch_id]);
  return rows.length === Number(total?.c || 0);
}

/** 锁定：汇总后停止一切材料更新；项目状态推进到已汇总 */
export async function lockSnapshot({ snapshotId, actorId }) {
  const snap = await db.get('SELECT * FROM summary_snapshot WHERE id = ?', [snapshotId]);
  if (!snap) throw notFound('汇总快照不存在');
  if (snap.locked) throw conflict('该快照已锁定');
  const rows = await db.all('SELECT project_id FROM summary_row WHERE snapshot_id = ?', [snapshotId]);
  let wholeBatch = false;
  await db.tx(async t => {
    /* 事务内重读一次：两次并发锁定都在事务外看到"未锁定"时，后进的事务必须在这里被挡下，
       不能只靠外面那次快照判断（SQLite 的 FIFO 让事务串行，重读就是准确事实）。 */
    const live = await t.get('SELECT locked FROM summary_snapshot WHERE id = ?', [snapshotId]);
    if (!live) throw notFound('汇总快照不存在');
    if (Number(live.locked || 0) === 1) throw conflict('该快照已锁定');
    await t.run('UPDATE summary_snapshot SET locked = 1, locked_at = ? WHERE id = ?', [nowStr(), snapshotId]);
    for (const r of rows) {
      const p = await t.get('SELECT id, status, title FROM project WHERE id = ?', [r.project_id]);
      // 仅"已完成"的成果推进到"已汇总"；仍在评审中的成果保留原状态，补齐评委后重新汇总即可
      if (p?.status === 'done') await moveProject(t, p, 'summarized', { reason: '生成并锁定汇总快照' });
    }
    /* 只有整届次快照才推进届次；组快照只推进上面循环里本组的项目状态。
       auto_hold 是整届闸门，组快照不碰——一组汇总了不等于全届停止自动派发/导入。 */
    if (await coversWholeBatch(t, snap, rows)) {
      wholeBatch = true;
      await t.run("UPDATE batch SET status = 'summarized', auto_hold = 0, updated_at = ? WHERE id = ?", [nowStr(), snap.batch_id]);
    }
  });
  /* N-11：整届判定依赖"快照行数 == 当前项目数"，快照之后增删过成果就永远不推进且无声。
     把判定结果随响应交回去，界面与调用方至少能看见"这次锁定没推进届次"这件事。 */
  return { locked: true, affected: rows.length, whole_batch: wholeBatch,
    scope_note: wholeBatch ? null : '本次锁定未覆盖本届全部成果，届次状态未推进；其余成果仍在评审中。' };
}

/** 解锁重算：仅管理员，操作留痕 */
export async function unlockSnapshot({ snapshotId, reason, actorId }) {
  const snap = await db.get('SELECT * FROM summary_snapshot WHERE id = ?', [snapshotId]);
  if (!snap) throw notFound('汇总快照不存在');
  if (!snap.locked) throw conflict('该快照尚未锁定');
  if (!reason) throw badRequest('解锁必须填写原因');
  const rows = await db.all('SELECT project_id FROM summary_row WHERE snapshot_id = ?', [snapshotId]);
  await db.tx(async t => {
    await t.run('UPDATE summary_snapshot SET locked = 0, locked_at = NULL WHERE id = ?', [snapshotId]);
    for (const r of rows) {
      const p = await t.get('SELECT id, status, title FROM project WHERE id = ?', [r.project_id]);
      /* 解锁重算是 summarized → done 的合法回退，原因必填（已由上面的 !reason 拦截保证） */
      if (p?.status === 'summarized') await moveProject(t, p, 'done', { reason: `解锁快照重算：${reason}` });
    }
    /* 与锁定对称：只有整届次快照解锁才把整届打回评审中并恢复 auto_hold；
       组快照解锁只回退本组项目，不能让其他已经汇总的组跟着回到 reviewing。 */
    if (await coversWholeBatch(t, snap, rows)) {
      await t.run("UPDATE batch SET status = 'reviewing', auto_hold = 1, updated_at = ? WHERE id = ?", [nowStr(), snap.batch_id]);
    }
  });
  return { locked: false, affected: rows.length, reason };
}

/* =====================================================================
 * 快照落后判定（2026-10-20 拍定：不做"锁定即冻结打分"，改为随时算清"快照与实际差了什么"）
 * ===================================================================== */

/** 均分比较的容差：mean() 已把均分收到 2 位小数，这里只挡浮点末位噪声，绝不"差不多就算一致" */
const AVG_EPS = 0.005;
/** 去掉极值之后至少要剩几个分才谈得上"平均"：剩得比这个数少就是一个人说了算，界面上要给阻断级提示 */
const MIN_KEPT_SAMPLES = 2;

/** 快照自己记下的算分口径。比对一律用它，不用届次当前参数：改参数是"换算法"，与"数据还是不是那份数据"是两件事 */
const snapCfg = snap => ({
  strategy: snap.strategy,
  drop_high: Number(snap.drop_high || 0),
  drop_low: Number(snap.drop_low || 0),
  missing_policy: snap.missing_policy || 'exclude',
  overdue_policy: snap.overdue_policy || 'exclude',
});

/** 基准缓存的键：同一届次里"范围 + 口径"完全相同的快照共用一份重算结果（一次列表请求算 1~3 次，不是 38 次） */
const scopeKey = (snap, cfg) => `${snap.group_id || 'all'}|${cfg.strategy}|${cfg.drop_high}|${cfg.drop_low}|${cfg.missing_policy}|${cfg.overdue_policy}`;

/**
 * 把"这份快照当初算的那段范围"按当前有效分重算一遍的全部取材。
 * SQL 条数固定为常数次（届次 1 + 参数 1 + 模板 1 + 模板明细 2 + 范围成果 1 + 批量预载 4），
 * 与成果数无关——照 preloadSummaryBundle 的批量化写法来，100 项成果不能变成 600 条语句。
 */
async function snapshotBaseline(snap) {
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [snap.batch_id]);
  if (!batch) throw notFound('汇总快照所属的届次不存在');
  const params = await getParams(snap.batch_id);
  const tplRow = await db.get("SELECT id FROM score_template WHERE batch_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1", [snap.batch_id]);
  /* 与 liveScores 同一兜底：模板被停用也不至于把判定接口打崩，满分按 100、档位留空 */
  const template = tplRow ? await loadTemplate(tplRow.id) : { tpl: { name: '未启用评分模板', total_score: 100 }, indicators: [], bands: [] };
  await assertSingleTemplate(snap.batch_id);
  const where = ['p.batch_id = ?'];
  const args = [snap.batch_id];
  if (snap.group_id) { where.push('l.group_id = ?'); args.push(snap.group_id); }
  const projects = await db.all(
    `SELECT p.*, l.group_id FROM project p LEFT JOIN project_group_link l ON l.project_id = p.id
      WHERE ${where.join(' AND ')} ORDER BY p.recommend_seq, p.id`, args);
  return { batch, params, template, projects, bundle: await preloadSummaryBundle(projects.map(p => p.id)) };
}

/** 按给定口径重算当前名次与均分（bundle 已在内存里，这里一条 SQL 都不发） */
async function recomputeRanking(base, cfg) {
  const rows = [];
  for (const p of base.projects) {
    let r;
    try {
      r = await collectProject({ batch: base.batch, project: p, template: base.template, params: base.params, cfg, bundle: base.bundle });
    } catch (e) {
      /* 缺失分策略为「中止并报错」时，快照生成之后有人撤回且未重交会让这一项**现在**根本算不出均分，
         collectProject 会直接抛错。落后判定不能因为一条抛错就整个接口 400——那等于把"提醒"变成"打不开"。
         这里按"无可用分"如实记一行（并把这一项计入 abort_now），让界面既看得见差异，
         也看得见"这份快照现在重新生成会被中止策略挡住"。 */
      if (!/无可用评分/.test(String(e?.message || ''))) throw e;
      const subs = base.bundle.subs.get(p.id) || [];
      r = { project_id: p.id, avg_total: null, band: null, expert_count: subs.length, used_count: 0, usable_count: 0,
        assigned_count: base.bundle.assigned.get(p.id) || 0, expected_experts: base.bundle.panel.get(p.id) || 0,
        short_panel: false, detail: { experts: [] }, abort_now: true };
    }
    rows.push(r);
  }
  /* 名次用**当前**的 few_experts_policy 重算：快照表没存这一项（只在 rank_note 里留了文字），
     除此之外没有第二个来源；这一条差异同时报进 policy_drift，界面会说清。 */
  return { ranked: assignRanks(rows, { few_experts: fewExpertsOf(base.params) }), params: base.params,
    batch: base.batch, template: base.template };
}

const avgEq = (a, b) => {
  const na = a === null || a === undefined ? null : Number(a);
  const nb = b === null || b === undefined ? null : Number(b);
  if (na === null || nb === null) return na === nb;          // 两边都无可用分＝一致；一边有一边无＝不一致
  return Math.abs(na - nb) <= AVG_EPS;
};
/** 逐专家有效分指纹（H-18）：`[80,80,100]` → `[80,90,90]` 均分与人数都不变，但分数确实换了人。 */
const expertSig = detail => {
  const d = typeof detail === 'string' ? j(detail, null) : detail;
  return (d?.experts || []).filter(e => e.used)
    .map(e => `${e.expert_id}:${e.submission_id || ''}:${e.ver_no ?? ''}:${Number(e.stored_total)}`).sort().join(',');
};

/** 快照行与当前重算结果逐项目对比；只比"数据"，不比档位文字（档位是模板配置派生的，改模板不算数据变了） */
function diffSnapshotRows(snapRows, ranked) {
  const cur = new Map(ranked.map(r => [r.project_id, r]));
  const seen = new Set();
  let changed = 0, removed = 0, rankChanged = 0, abortNow = 0;
  for (const s of snapRows) {
    seen.add(s.project_id);
    const c = cur.get(s.project_id);
    if (!c) { removed += 1; continue; }
    /* 判定口径（唯一一份，界面与导出都只读这里的数字，不许自己再数一遍）：
       均分变了、计入人数的分变了、评委数变了 —— 任一即为「这项成绩已变化」。
       "均分没变但评委数变了"也计入：撤回一条且未重交时，剩下的分恰好平均出同一个数是巧合，
       而快照行的 expert_count/used_count 正是事后解释这项均分的唯一依据；样本已经不是同一批人，
       系统就不能宣称"这份快照仍与实际一致"——需求方要的是"汇总与实际不一致时提醒"，这正是不一致。 */
    if (!avgEq(s.avg_total, c.avg_total)
      || Number(s.expert_count ?? 0) !== Number(c.expert_count)
      || Number(s.used_count ?? 0) !== Number(c.used_count)
      || expertSig(s.detail_json) !== expertSig(c.detail)) changed += 1;
    /* 名次单独计数：一人撤分会把别人的名次一起挪走，把"成绩变了 1 项"与"名次挪了 5 项"混成一个数，
       管理员就会低估这件事的影响面 */
    if (String(s.rank_no ?? '') !== String(c.rank_no ?? '')) rankChanged += 1;
    if (c.abort_now) abortNow += 1;
  }
  let added = 0;
  for (const id of cur.keys()) if (!seen.has(id)) added += 1;
  return { changed, added, removed, rank_changed: rankChanged, abort_now: abortNow, compared: new Set([...cur.keys(), ...seen]).size };
}

/** 届次参数与快照口径的差（只报"口径本身也改过了"这件事，不参与 stale 判定） */
function policyDriftOf(snap, params, template) {
  const label = { strategy: '默认汇总策略', drop_high: '去掉最高分个数', drop_low: '去掉最低分个数',
    missing_policy: '缺失分处理策略', overdue_policy: '逾期分处理策略' };
  const raw = { strategy: params.summary_strategy, drop_high: params.summary_drop_high, drop_low: params.summary_drop_low,
    missing_policy: params.summary_missing_policy, overdue_policy: params.summary_overdue_policy };
  const was = snapCfg(snap);
  const drift = [];
  for (const k of Object.keys(label)) {
    /* 参数没配 = 不断言"改了"（这里不能替管理员猜一个默认值再说不一致）；
       数字项按数值比，避免 '1' 与 1 被报成"去高低个数改过了" */
    const v = raw[k];
    if (v === undefined || v === null || String(v).trim() === '') continue;
    const same = k === 'drop_high' || k === 'drop_low' ? Number(v) === Number(was[k]) : String(v) === String(was[k]);
    if (!same) drift.push(label[k]);
  }
  /* M-7：模板满分按"快照记录的 vs 当前启用的"对比。原先快照不记满分，只能按"当前≠100"猜——
     120→100 这一最该提示的场景恰好静默，而模板长期 120 时又每次无谓提示。
     旧快照没有这两列（template_total 为空）时维持原兜底口径，把"当前按 X 分重算"说清楚。 */
  const max = template?.tpl && Number.isFinite(Number(template.tpl.total_score))
    ? Number(template.tpl.total_score) : 100;
  const wasTotal = snap.template_total === null || snap.template_total === undefined ? null : Number(snap.template_total);
  if (wasTotal === null) {
    if (!template?.tpl || max !== 100) {
      drift.push(`评分模板满分（快照未记录，当前按 ${max} 分重算${template?.tpl ? '' : '，本届次未启用模板'}）`);
    }
  } else if (wasTotal !== max) {
    drift.push(`评分模板满分已从 ${wasTotal} 改为 ${max}${template?.tpl ? '' : '（本届次当前未启用模板，按 100 兜底重算）'}`);
  }
  return drift;
}

/** 把几个计数写成人话（服务端一处成文，界面不再自己拼数字，导出确认框与汇总页于是同一个说法） */
function stalenessMessage(snap, d, expired, reviewEnd) {
  const bits = [];
  if (d.changed) bits.push(`${d.changed} 项成绩已变化`);
  if (d.rank_changed) bits.push(`${d.rank_changed} 项名次已挪动`);
  if (d.added) bits.push(`${d.added} 项是新进入本范围的`);
  if (d.removed) bits.push(`${d.removed} 项已不在本范围（撤回分组、换组或成果已删除）`);
  if (d.abort_now) bits.push(`${d.abort_now} 项按这份快照的缺失分口径已算不出均分（重新生成会被"中止并报错"挡住）`);
  const scope = snap.group_name || (snap.group_id ? '指定评审组' : '整届次');
  const head = `第 ${snap.seq_no} 次快照（${scope}，生成于 ${String(snap.calc_at || '').slice(0, 16)}）`;
  if (!bits.length) return `${head}与当前有效分一致（已比对 ${d.compared} 项成果），按它导出就是实际。`;
  /* 出路要按"还在不在评审期内"给：截止前专家还能改，所以"确认按实时导"是一种选择；
     截止之后分数不会再动了，落后的那份唯一正确的处理就是重新生成一份。
     （2026-10-20 的决定原文就是围绕"评审截止前导出汇总"这一情形提的，这句尾巴不能不分情况硬写。） */
  const tail = expired
    ? `评审已于 ${String(reviewEnd || '').slice(0, 16)} 截止，分数不会再变：重新生成一份快照，汇总就与实际一致。`
    : '按这份快照导出将与实际不一致：建议先生成新快照再导，或确认按当前实时数据导出。';
  return `${head}生成之后，${bits.join('、')}，共比对 ${d.compared} 项成果。${tail}`;
}

async function buildStaleness(snap, snapRows, cache) {
  const cfg = snapCfg(snap);
  const key = scopeKey(snap, cfg);
  if (!cache.has(key)) cache.set(key, recomputeRanking(await snapshotBaseline(snap), cfg));
  /* batch 是 recomputeRanking 顺手带出来的同一份届次行，不额外发 SQL。
     落后提醒那句出路要分"还在评审期内"与"已截止"两种说法（见 stalenessMessage），
     所以这里必须把截止时刻一起取到；届次行取不到按"未截止"处理——不能因为查不到就宣称分数不会再变。 */
  const { ranked, params, batch, template } = await cache.get(key);
  const review_end = batch?.review_end || null;
  const expired = deadlinePassed(review_end);
  const d = diffSnapshotRows(snapRows, ranked);
  const stale = d.changed > 0 || d.added > 0 || d.removed > 0 || d.rank_changed > 0 || d.abort_now > 0;
  const policy_drift = policyDriftOf(snap, params, template);
  /* 口径漂移也一并说清：它不影响 stale（数据比对用的是快照自己那份口径），但管理员要知道
     "现在再生成一份不会得到同样的表"，以及名次这一项本来就只能按当前 few_experts_policy 重算 */
  const driftNote = policy_drift.length
    ? `另外，届次参数里的 ${policy_drift.join('、')} 在这份快照生成之后改过，重新生成会得到另一张表。` : '';
  return {
    stale, ...d,
    checked_at: nowStr(),
    snapshot_id: snap.id, seq_no: snap.seq_no, batch_id: snap.batch_id, group_id: snap.group_id || null,
    scope_name: snap.group_name || (snap.group_id ? '指定评审组' : '整届次'),
    locked: !!snap.locked, calc_at: snap.calc_at, row_count: snapRows.length,
    cfg, policy_drift, review_end, expired,
    message: stalenessMessage(snap, d, expired, review_end) + driftNote,
  };
}

/**
 * 「这份快照还跟实际情况一致吗」的唯一出口。
 *
 * 需求（2026-10-20 拍定）：不做"锁定即冻结打分"，专家在截止前可以撤回、改分、重交，
 * 于是已生成的汇总快照会与此刻的真实分数脱节。系统不再拦着改分，改为一处算清差了什么，
 * 让汇总页、快照详情与导出闸门当场用具体数字提醒"当前汇总不是最新"。
 *
 * 判定口径（写死在这里，别处只读结果）：
 *   changed       两侧都有这项成果，但均分、算进来的分个数或评委数任一项变了
 *                 （**均分没变而评委数变了也算**，理由见 diffSnapshotRows 内注释）
 *   rank_changed  两侧都有、名次不同（含"该不该有名次"这一状态本身变了）
 *   added         当前范围内有、快照里没有：新导入成果、换组换进来、原先无分现在有分
 *   removed       快照里有、当前范围里已经不在这段：撤回分组、换走、删除成果
 *   abort_now     按这份快照自己的缺失分口径，现在有 N 项已经算不出均分（撤回未重交的典型后果）
 *   compared      本次比对覆盖的成果数（快照行 ∪ 当前范围 的并集）
 *   stale         以上五项任一不为 0
 * 比对口径一律用**快照自己记下的那份 cfg**，届次参数后来改没改另由 policy_drift 如实报出。
 *
 * 成本：一次调用 = 常数次 SQL（见 snapshotBaseline）+ 内存里过一遍成果，
 * 100 项级别在几十毫秒量级；同一批快照共用重算结果请用 snapshotStalenessForList。
 */
export async function snapshotStaleness(snapshotId) {
  const snap = await db.get(
    `SELECT s.*, g.name AS group_name FROM summary_snapshot s LEFT JOIN review_group g ON g.id = s.group_id WHERE s.id = ?`,
    [snapshotId]);
  if (!snap) throw notFound('汇总快照不存在');
  const rows = await db.all(
    'SELECT project_id, rank_no, avg_total, expert_count, used_count, detail_json FROM summary_row WHERE snapshot_id = ?', [snap.id]);
  return buildStaleness(snap, rows, new Map());
}

/**
 * 覆盖这条成果的最近一份快照的落后情况（整届次那份与所在组那份都算，已锁定的优先）。
 * 撤回评分之后要回答的就是这一句："这条成果已经在某份汇总结果里了，那份还是不是实际？"
 * 判定一律转调 snapshotStaleness —— 不许在这里再数一遍差异，两处各算迟早分叉。
 */
export async function stalenessForProject(projectId) {
  const snap = await db.get(
    `SELECT s.id FROM summary_snapshot s
      WHERE s.batch_id = (SELECT batch_id FROM project WHERE id = ?)
        AND (s.group_id IS NULL OR s.group_id = (SELECT group_id FROM project_group_link WHERE project_id = ?))
      ORDER BY s.locked DESC, s.calc_at DESC, s.seq_no DESC LIMIT 1`, [projectId, projectId]);
  if (!snap) return null;
  return snapshotStaleness(snap.id);
}

/**
 * 列表版：整份快照清单只跑一次批量取行 + 每个"范围 × 口径"一份重算基准。
 * 快照只增不删（一届跑下来几十份很正常），逐份各算一遍基准会把汇总页刷新变成几十倍的工作量。
 */
export async function snapshotStalenessForList(snapshots) {
  const out = new Map();
  const list = (snapshots || []).filter(s => s?.id);
  if (!list.length) return out;
  const ids = list.map(s => s.id);
  const rows = await db.all(
    `SELECT snapshot_id, project_id, rank_no, avg_total, expert_count, used_count, detail_json FROM summary_row WHERE snapshot_id IN (${ids.map(() => '?').join(',')})`, ids);
  const bySnap = new Map();
  for (const r of rows) {
    if (!bySnap.has(r.snapshot_id)) bySnap.set(r.snapshot_id, []);
    bySnap.get(r.snapshot_id).push(r);
  }
  const cache = new Map();
  for (const s of list) out.set(s.id, await buildStaleness(s, bySnap.get(s.id) || [], cache));
  return out;
}

/**
 * 导出前的服务端判定 —— 唯一出口。
 *
 * 为什么不返回 409 拦死：需求方这一条要的正是"提醒"，专家撤回是**允许**的，
 * 按快照导出与按实时导出都是合法动作，闸门只负责把差了多少个数字摊开，让人自己挑。
 * 于是这里恒 `allow: true`，差别只在 `level`（ok / warn）与 `message`（带具体数字）。
 *
 * @param batchId    正在导出的届次
 * @param snapshotId 选中的快照；不传即"实时口径"（一键导出评审结果 / 过程稿）
 * @param groupId    选中的评审组（可为空 = 整届次）
 */
export async function exportGuard({ batchId = null, snapshotId = null, groupId = null } = {}) {
  if (snapshotId) {
    const snap = await db.get(
      `SELECT s.*, b.name AS batch_name, g.name AS group_name FROM summary_snapshot s
        JOIN batch b ON b.id = s.batch_id LEFT JOIN review_group g ON g.id = s.group_id WHERE s.id = ?`, [snapshotId]);
    if (!snap) throw notFound('汇总快照不存在');
    const rows = await db.all(
      'SELECT project_id, rank_no, avg_total, expert_count, used_count, detail_json FROM summary_row WHERE snapshot_id = ?', [snap.id]);
    const st = await buildStaleness(snap, rows, new Map());
    /* 选错快照要如实说，不能悄悄按另一段范围比对：本系统的快照分「整届次」与「某个评审组」两种范围，
       按组过滤时挑到整届次快照（或反过来）、甚至挑到别的届次的快照，都比出来的数字对不上正在导的这张表。
       名字一律现查（1~2 条 SQL），不能把 group_id/batch_id 这种黑号报给管理员。 */
    const wantBatchName = batchId && snap.batch_id !== batchId
      ? (await db.get('SELECT name FROM batch WHERE id = ?', [batchId]))?.name || batchId : null;
    const wantGroupName = groupId ? (await db.get('SELECT name FROM review_group WHERE id = ?', [groupId]))?.name || groupId : null;
    const mismatch = [];
    if (wantBatchName) mismatch.push(`这份快照属于届次「${snap.batch_name}」，而你正在导的是届次「${wantBatchName}」`);
    if (groupId && (snap.group_id || '') !== groupId) mismatch.push(wantGroupName
      ? `这份快照的范围是${snap.group_id ? `评审组「${snap.group_name || snap.group_id}」` : '整届次'}，而你选的是评审组「${wantGroupName}」`
      : `这份快照的范围与你选的评审组不是同一段（组号 ${groupId} 在库里查不到）`);
    if (!groupId && snap.group_id) mismatch.push(`本次导出没有按组过滤，而这份快照只覆盖评审组「${snap.group_name || snap.group_id}」`);
    return {
      ...st, mode: 'snapshot', allow: true, has_snapshot: true,
      level: mismatch.length ? 'error' : (st.stale ? 'warn' : 'ok'),
      scope_mismatch: mismatch.length > 0, mismatch,
      message: (mismatch.length ? `${mismatch.join('；')}。` : '') + st.message,
    };
  }
  /* 实时口径（一键导出评审结果 / 过程稿）：本次用的就是当前有效分，
     "汇总与实际不一致"体现在**已经存在的那份汇总结果**上 —— 取本范围最近一份，
     已锁定的优先（那一份才是已经报出去的结果），按组导出时先看本组的快照、没有再看整届次那份。 */
  if (!batchId) throw badRequest('按实时口径导出请指定届次（选了快照则按快照判定）');
  const findLatest = async gid => db.get(
    `SELECT s.*, b.name AS batch_name, g.name AS group_name FROM summary_snapshot s
      JOIN batch b ON b.id = s.batch_id LEFT JOIN review_group g ON g.id = s.group_id
     WHERE s.batch_id = ? AND ${gid ? 's.group_id = ?' : 's.group_id IS NULL'}
     ORDER BY s.locked DESC, s.calc_at DESC, s.seq_no DESC LIMIT 1`, gid ? [batchId, gid] : [batchId]);
  let snap = await findLatest(groupId);
  let scopeNote = '';
  if (!snap && groupId) {
    snap = await findLatest(null);
    if (snap) scopeNote = `本评审组没有单独生成过快照，这里对照的是整届次那份（第 ${snap.seq_no} 次）。`;
  }
  if (!snap) return { mode: 'live', allow: true, level: 'ok', stale: false, has_snapshot: false,
    batch_id: batchId, group_id: groupId || null, compared: 0, changed: 0, added: 0, removed: 0,
    rank_changed: 0, abort_now: 0, policy_drift: [], checked_at: nowStr(),
    message: '本范围尚未生成过汇总快照，本次按当前有效分（实时口径）导出，不存在"快照落后"一说。' };
  const rows = await db.all('SELECT project_id, rank_no, avg_total, expert_count, used_count, detail_json FROM summary_row WHERE snapshot_id = ?', [snap.id]);
  const st = await buildStaleness(snap, rows, new Map());
  return {
    ...st, mode: 'live', allow: true, has_snapshot: true, batch_id: batchId, group_id: groupId || null,
    level: st.stale ? 'warn' : 'ok', scope_note: scopeNote,
    /* 落后时把两件事分开说清：本次导出本身按实时数据、不会错；错的是"已经存在的那份汇总结果"不再是实际 */
    message: st.stale
      ? `本次按当前实时有效分导出，数据本身不会错；但${scopeNote}${st.message}`
      : `本次按当前实时有效分导出，与最近一份快照（第 ${snap.seq_no} 次）逐项一致（比对 ${st.compared} 项），可以放心导。${scopeNote}`,
  };
}

/* =====================================================================
 * 去极值的实际效果：按库里真实评委数现算的读数与护栏
 * ===================================================================== */

/**
 * N 个可用分在给定口径下真的有几个分进均分。
 * 判据与 collectProject 里那句裁剪条件**必须是同一个**（`values.length > drop_high + drop_low` 才裁），
 * 否则界面上报的"剩几个"和真算出来的均分就不是同一件事——抄两份迟早分叉，所以这里只留一份。
 */
export const keptSamples = (n, dropHigh, dropLow) => {
  const total = Number(n) || 0, dh = Number(dropHigh) || 0, dl = Number(dropLow) || 0;
  return total > dh + dl ? total - dh - dl : total;
};

/**
 * 这一组评委数下，去极值到底**会不会真的发生**。
 *
 * 与 keptSamples 是同一句判据的第二半：`n <= drop_high + drop_low` 时 collectProject 一个都不剔、
 * 原样全算。只报"剩几个"不够——此时"剩几个"恰好等于评委数，界面会写出
 * 「去掉最高 2、最低 1，剩 3 个算分」这种自相矛盾的话（3 个评委去 3 个还剩 3 个），
 * 且 blocking 按 kept 算必然为 false，于是一个根本没生效的配置静默放行。
 * 所以这条读数要**单独存在**，文案与提示都由它分流。
 */
export const dropApplied = (n, dropHigh, dropLow) => {
  const total = Number(n) || 0, dh = Number(dropHigh) || 0, dl = Number(dropLow) || 0;
  return dh + dl > 0 && total > dh + dl;
};

/**
 * 「本组 N 位评委：去掉最高 X、最低 Y，剩 Z 个算分」——Z 由**库内实际评委数**与届次参数现算，不写死。
 *
 * 为什么要它：3 位评委配「各去 1 个」只剩 1 个分决定均分，等于一个人说了算；
 * 而这种配置在参数页上看着完全合法（个数 ≤ 20、非负），静默生效后落选方追问才发现问题。
 * Z < MIN_KEPT_SAMPLES 时给阻断级提示（blocking_message），界面必须让管理员确认后才放行生成快照。
 * 「去掉个数合计 ≥ 评委数」时 collectProject 一个都不剔，此时 Z 恰好等于评委数、阻断判据必然为 false；
 * 这种"配置没生效"的情形单独走 degraded_message 提醒（不阻断），否则界面会写出"去 3 个、剩 3 个"的怪话。
 * 为什么不在这里直接 409：同一条 2026-10-20 的决定要的是"提醒而不是拦死"，
 * 且既有验收链里就有「3 位评委 + 各去 1 个」的既成用例——硬拦会把提醒改成禁令。
 * 拦的位置在界面（不勾"我已知悉"点不动生成快照），数字与文案全出自本函数。
 */
export function juryPlan(items, cfg) {
  const drop = String(cfg.strategy) === 'drop_high_low';
  const dh = Number(cfg.drop_high) || 0, dl = Number(cfg.drop_low) || 0;
  const byGroup = new Map();
  for (const it of items || []) {
    const n = Number(it.jury || 0);
    if (!n) continue;                                     // 还没派发评委的成果给不出读数，不猜
    const gid = it.group_id || 'all';
    if (!byGroup.has(gid)) byGroup.set(gid, { group_id: it.group_id || null, group_name: it.group_name || (it.group_id ? '指定评审组' : '整届次'), sizes: new Map() });
    const g = byGroup.get(gid);
    g.sizes.set(n, (g.sizes.get(n) || 0) + 1);
  }
  const groups = [...byGroup.values()].map(g => {
    const sizes = [...g.sizes.entries()].sort((a, b) => a[0] - b[0])
      .map(([jury, projects]) => {
        const kept = keptSamples(jury, dh, dl);
        /* applied：这一次裁剪真的发生了吗；degraded：配了去极值却剔不动（个数合计已达/超过评委数）。
           两者分开报，"剩几个"才不会写出自相矛盾的话。 */
        const applied = drop && dropApplied(jury, dh, dl);
        const degraded = drop && dh + dl > 0 && !applied;
        return { jury, projects, kept, applied, degraded, blocking: drop && kept < MIN_KEPT_SAMPLES };
      });
    const kepts = sizes.map(s => s.kept);
    return {
      group_id: g.group_id, group_name: g.group_name, sizes,
      min_jury: sizes[0]?.jury ?? 0, max_jury: sizes[sizes.length - 1]?.jury ?? 0,
      min_kept: kepts.length ? Math.min(...kepts) : 0,
      blocking: sizes.some(s => s.blocking),
      degraded: sizes.some(s => s.degraded),
      text: sizes.map(s => {
        if (!drop || dh + dl === 0) return `${s.jury} 位评委的成果 ${s.projects} 项：全部取平均，${s.jury} 个分都算进来`;
        /* 剔不动的时候必须直说"没剔"，不能让"去掉 X、剩 N"里 X 与"剩"的差额自己露馅 */
        if (!s.applied) {
          const rel = dh + dl > s.jury ? '超过' : '等于';
          return `${s.jury} 位评委的成果 ${s.projects} 项：去掉个数合计 ${dh + dl} 已${rel}评委数 ${s.jury}，`
            + `按"剔完不能一个不剩"的规则不剔除极值，${s.jury} 个分全部算进来（当前去极值参数在这组成果上不生效）`;
        }
        return `${s.jury} 位评委的成果 ${s.projects} 项：去掉最高 ${dh}、最低 ${dl}，剩 ${s.kept} 个算分`;
      }).join('；'),
    };
  });
  const blocked = groups.filter(g => g.blocking);
  const blocking = blocked.length > 0;
  const worst = blocked.length ? Math.min(...blocked.map(g => g.min_kept)) : 0;
  const fewest = blocked.length ? Math.min(...blocked.flatMap(g => g.sizes.filter(s => s.blocking).map(s => s.jury))) : 0;
  const degradedGroups = groups.filter(g => g.degraded);
  const degraded = degradedGroups.length > 0;
  /* 只报"剔不动"的那些组里评委最少的那个：管理员要补人就得补到超过去掉个数合计 */
  const degradedFewest = degraded ? Math.min(...degradedGroups.flatMap(g => g.sizes.filter(s => s.degraded).map(s => s.jury))) : 0;
  return {
    strategy: drop ? 'drop_high_low' : 'plain_avg', drop_high: dh, drop_low: dl,
    enabled: drop, min_kept_samples: MIN_KEPT_SAMPLES, blocking, groups,
    degraded,
    text: groups.map(g => (groups.length > 1 ? `${g.group_name}：` : '') + g.text).join(' ｜ '),
    /* 出路里的每个数都来自当前参数与库内评委数：要保住 2 个分算平均，
       要么少去掉几个，要么把本组评委补到「去掉个数之和 + 2」位以上 */
    blocking_message: blocking
      ? `阻断：本组实际只有 ${fewest} 位评委，按当前口径去掉最高 ${dh}、最低 ${dl} 后只剩 ${worst} 个分决定均分，等于一个人说了算。`
        + `要么改用「全部取平均」，要么去掉的个数合计不超过 ${Math.max(0, fewest - MIN_KEPT_SAMPLES)} 个，要么把本组评委补到 ${dh + dl + MIN_KEPT_SAMPLES} 位以上再生成快照。`
      : '',
    /* 降级级提醒（不阻断）：配置看着生效、实际一个都没剔，均分仍按全部评委算——
       结果本身不算坏（比"一个人说了算"安全），但管理员以为的算法与实际用的算法不是一回事，必须让他知道。 */
    degraded_message: degraded
      ? `提醒：本组最少的一组只有 ${degradedFewest} 位评委，而当前口径要剔除的个数合计为 ${dh + dl} 个，`
        + `已不小于评委数，系统按"剔完不能一个不剩"的规则保留全部分、不剔除极值，这些成果的均分实际是全部评委取平均。`
        + `要让去极值真正生效，请把该组评委补到 ${dh + dl + 1} 位以上（并保证剔后仍不少于 ${MIN_KEPT_SAMPLES} 个分）。`
      : '',
  };
}

/** 库里实际评委数（按成果聚合）的取材：一条 SQL，成果数不增加查询条数 */
export async function juryPanelItems(batchId, groupId = null) {
  const args = [batchId];
  const having = groupId ? ' AND l.group_id = ?' : '';
  if (groupId) args.push(groupId);
  const rows = await db.all(
    `SELECT t.project_id, l.group_id, g.name AS group_name, COUNT(*) AS jury
     FROM assign_task t
     LEFT JOIN project_group_link l ON l.project_id = t.project_id
     LEFT JOIN review_group g ON g.id = l.group_id
     WHERE t.active_key IS NOT NULL AND t.status <> 'replaced' AND t.batch_id = ?${having}
     GROUP BY t.project_id, l.group_id, g.name`, args);
  return rows.map(r => ({ group_id: r.group_id || null, group_name: r.group_name || (r.group_id ? '指定评审组' : '未分组'), jury: Number(r.jury || 0) }));
}

/**
 * 实时评分（过程视图，不写快照）。
 * 与汇总用同一套取值口径（current 提交 + 版本集一致 + 逾期策略 + 计分策略），
 * 区别只在于：没评完也照样出数，缺的分按"未评"如实展示而不是按缺失策略抹平，
 * 因此管理员不必等专家全部提交就能看到当前真实分布。
 */
/**
 * 同一届次不应同时存在两套评分模板的当前提交：总分会按各自模板的满分填写，
 * 放在一起求平均没有可比性。模板切换入口已加闸，这里再挡一次历史遗留数据，
 * 让汇总明确报错，而不是按当前模板静默剔除旧分。
 */
export async function assertSingleTemplate(batchId) {
  const row = await db.get(
    `SELECT COUNT(DISTINCT rs.template_id) AS c
       FROM review_submission s JOIN review_sheet rs ON rs.id = s.sheet_id
      WHERE s.batch_id = ? AND s.status = 'current'`, [batchId]);
  if (Number(row?.c || 0) > 1) {
    throw conflict('本届次存在按多个评分模板提交的评分，不能直接汇总；请先统一模板或新建届次重新评审');
  }
}

export async function liveScores({ batchId, groupId = null }) {
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw notFound('届次不存在');
  const params = await getParams(batchId);
  /* 缺失分口径与快照同源读届次参数（原先这里硬编码 exclude，于是实时表说的口径
     与同一届次生成快照用的口径可以是两个数，管理员照着实时表判断、导出来的快照却是另一套算法）。
     唯一的例外是 abort：过程视图不中止——评审期必然存在还没评分的成果，
     "缺失分中止"这一条只有在生成快照/导出结果时才是要害，实时表要能打开才有用。
     口径怎么显示的文案（policy.text）如实说明这一降级，不偷偷按 exclude 蒙过去。 */
  const declaredMissing = params.summary_missing_policy || 'exclude';
  const cfg = {
    strategy: params.summary_strategy || 'plain_avg',
    drop_high: Number(params.summary_drop_high ?? 0),
    drop_low: Number(params.summary_drop_low ?? 0),
    missing_policy: declaredMissing === 'abort' ? 'exclude' : declaredMissing,
    overdue_policy: params.summary_overdue_policy || 'exclude',
  };
  const tplRow = await db.get("SELECT id FROM score_template WHERE batch_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1", [batchId]);
  /* 模板还没启用也要能看实时分：满分按 100 兜底，档位留空（不猜档位） */
  const template = tplRow ? await loadTemplate(tplRow.id) : { tpl: { name: '未启用评分模板', total_score: 100 }, indicators: [], bands: [] };
  await assertSingleTemplate(batchId);

  const where = ['p.batch_id = ?'];
  const args = [batchId];
  if (groupId) { where.push('l.group_id = ?'); args.push(groupId); }
  const projects = await db.all(
    `SELECT p.*, l.group_id, g.name AS group_name
     FROM project p
     LEFT JOIN project_group_link l ON l.project_id = p.id
     LEFT JOIN review_group g ON g.id = l.group_id
     WHERE ${where.join(' AND ')} ORDER BY p.recommend_seq, p.id`, args);

  /* 列头上的专家 = 本次范围内"确实持有生效任务或留有分数"的人。
     不能按 batch_id 单查一遍：按组过滤时，个别专家的任务 group_id 与成果所在组不一致
     （例如管理员个别指定过），会出现"分数算进均分、表里却没有那一列"的对不上账。 */
  /* 一次把这批项目的材料版本集、current 提交、生效任务全部取回（SQL 条数与项目数无关）。
     实时评分是评审期最热的接口——管理员刷新、过程稿导出、一键结果都走它，
     逐项查询在 100+ 成果时是几百条 SQL，多人同时在线会直接把库打满。 */
  const bundle = await preloadSummaryBundle(projects.map(p => p.id));
  const expertMap = new Map();
  const rememberExpert = (id, name, org) => {
    if (id && !expertMap.has(id)) expertMap.set(id, { id, name: name || '（未知账号）', org_name: org || '' });
  };

  const rows = [];
  for (const p of projects) {
    const c = await collectProject({ batch, project: p, template, params, cfg, bundle });
    const tasks = bundle.tasks.get(p.id) || [];
    tasks.forEach(t => rememberExpert(t.expert_id, t.name, t.org_name));
    const byId = new Map(c.detail.experts.filter(x => x.expert_id).map(x => [x.expert_id, x]));
    const cells = tasks.map(t => {
      const s = byId.get(t.expert_id);
      const needRecheck = t.status === 'needs_recheck';
      return {
        expert_id: t.expert_id, expert: t.name, org: (s && s.org) || t.org_name || '',
        total: s ? s.stored_total : null,
        /* 有旧分但任务已转"需重评"：仍按 recheck 标注（界面显示"需重评"、催办名单点名到人），
           不能只算 excluded，否则这位评委既不在未评名单也不在进度里，管理员看不出该催谁。 */
        state: s ? (s.used ? 'ok' : (needRecheck ? 'recheck' : 'excluded')) : (needRecheck ? 'recheck' : 'pending'),
        grade: s ? s.grade : null, submitted_at: s ? s.submitted_at : null,
        reason: s && !s.used ? s.note
          : (!s && needRecheck ? '材料已实质修改，等待专家重评' : ''),
      };
    });
    /* 已不在生效名单里但留有分数的专家（名单调整/中途替换）也要在表里露出来，
       否则"均分比可见分数多出一个"会让管理员以为数据算错。计入=否。 */
    const onList = new Set(cells.map(x => x.expert_id));
    for (const s of c.detail.experts) {
      if (!s.expert_id || onList.has(s.expert_id)) continue;
      cells.push({ expert_id: s.expert_id, expert: s.expert, org: s.org || '', total: s.stored_total,
        state: 'off_panel', grade: s.grade, submitted_at: s.submitted_at,
        reason: s.note || '该专家已不在本组评委名单，分数不计入汇总' });
      rememberExpert(s.expert_id, s.expert, s.org);
    }
    const active = cells.filter(x => x.state !== 'off_panel');
    rows.push({
      project_id: p.id, recommend_seq: p.recommend_seq, title: p.title, status: p.status,
      /* 推荐单位与第一完成人：导出件必须带（评奖结果要能直接看出是哪个单位、谁牵头），
         界面列数已随评委数增长，是否上屏由前端按空间自行决定 */
      recommend_unit: p.recommend_unit || '', first_member_name: p.first_member_name || '',
      group_id: p.group_id || null, group_name: p.group_name || '未分组',
      assigned: active.length,
      /* "已提交"只算当前可用的有效分：材料实质修改后转为需重评的旧分虽有留痕，但不能算评完——
         否则看板按任务状态算 20/25、本页按留痕算 22/25，两个数字打架；更严重的是
         complete 会为真，一键导出把过期分数当最终结果发出去。 */
      submitted: active.filter(x => x.state === 'ok').length,
      stale: active.filter(x => x.state === 'excluded').length,
      used_count: c.used_count,
      /* 裁掉极值之前究竟有几个分算进来：与 used_count 一比就知道"被去掉的是几个"，
         界面上"剩 Z 个算分"这条读数于是能直接落到本项，不必由界面自己数列 */
      usable_count: c.usable_count,
      pending_experts: active.filter(x => x.state === 'pending' || x.state === 'recheck').map(x => x.expert),
      excluded_experts: cells.filter(x => x.state === 'excluded' || x.state === 'off_panel').map(x => x.expert),
      off_panel_experts: cells.filter(x => x.state === 'off_panel').map(x => x.expert),
      live_avg: c.avg_total, band: c.band, cells,
      /* 评委数是否齐整：界面与导出都按这两个字段标注"本项评委 N 人（本组 M 人）" */
      expected_experts: c.expected_experts || 0, short_panel: !!c.short_panel,
      /* R-04：名单被清空、任务还在时 short_panel 为假，必须单独透出，界面才能说清"分数来自名单外遗留任务" */
      panel_empty: !!c.panel_empty,
    });
  }

  const experts = [...expertMap.values()].sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
  const expected = rows.reduce((n, r) => n + r.assigned, 0);
  const submitted = rows.reduce((n, r) => n + r.submitted, 0);
  /* 当前生效口径成文下发（第 22 项）：策略 / 去掉几个 / 缺失分怎么处理，全部由届次参数与
     lib/params.mjs 的枚举字典现算，界面只渲染这一段，不许在视图里再写一份中文。
     文案跟着"届次参数改了当天就变"，不存在界面与库两处说法。 */
  const missingAppliedNote = declaredMissing === 'abort'
    ? `（本表为过程视图，不按"${MISSING_POLICY_LABEL.abort}"停在这里：评审期必然存在尚未评分的成果，该策略只在生成快照时生效，本表对无可用分的成果如实留空）`
    : '';
  const overdueAppliedNote = cfg.overdue_policy === 'abort'
    ? `（本表为过程视图，逾期分先按不计入展示；“${OVERDUE_POLICY_LABEL.abort}”只在生成快照/试算时中止）`
    : '';
  const policy = {
    strategy: cfg.strategy, strategy_label: STRATEGY_LABEL[cfg.strategy] || cfg.strategy,
    drop_high: cfg.drop_high, drop_low: cfg.drop_low,
    missing_policy: declaredMissing, missing_policy_label: MISSING_POLICY_LABEL[declaredMissing] || declaredMissing,
    missing_policy_applied: cfg.missing_policy,
    overdue_policy: cfg.overdue_policy, overdue_policy_label: OVERDUE_POLICY_LABEL[cfg.overdue_policy] || cfg.overdue_policy,
    text: `计分策略 ${STRATEGY_LABEL[cfg.strategy] || cfg.strategy}`
      + (cfg.strategy === 'drop_high_low' ? `：去掉最高 ${cfg.drop_high} 个、最低 ${cfg.drop_low} 个` : '')
      + `；缺失分 ${MISSING_POLICY_LABEL[declaredMissing] || declaredMissing}${missingAppliedNote}`
      + `；逾期分 ${OVERDUE_POLICY_LABEL[cfg.overdue_policy] || cfg.overdue_policy}${overdueAppliedNote}`,
  };
  return {
    batch: { id: batch.id, name: batch.name, code: batch.code, review_end: batch.review_end, level: batch.level },
    group_id: groupId, scoped: !!groupId,
    template: { id: tplRow ? tplRow.id : null, name: template.tpl.name || null, total_score: Number(template.tpl.total_score) || 100 },
    strategy: cfg.strategy, drop_high: cfg.drop_high, drop_low: cfg.drop_low,
    /* 第 23 项的读数：本表已有"每项几个分"，于是按组汇出来的去极值效果一行 SQL 都不用多花 */
    jury: juryPlan(rows.map(r => ({ group_id: r.group_id, group_name: r.group_name, jury: r.assigned })), cfg),
    policy,
    experts, rows,
    stats: {
      projects: rows.length, experts: experts.length,
      tasks_expected: expected, tasks_submitted: submitted,
      complete: expected > 0 && submitted >= expected,
      unfinished_projects: rows.filter(r => r.submitted < r.assigned).length,
      no_score_projects: rows.filter(r => r.submitted === 0).length,
    },
    calc_at: nowStr(),
  };
}

/**
 * 汇总锁定是否冻结了材料更新。H-9 的组级语义必须贯穿到这道闸：
 * 带 projectId 时按"该项目所属组（或整届快照）是否锁定"判定——锁定 A 组不该连累 B/C 组补材料；
 * 不带 projectId 的整批动作（整包导入、按届次的推进闸）仍看全届任一锁定快照。
 * 未归组项目只受整届快照约束（`group_id = NULL` 永假，正好只剩 IS NULL 一支）。
 */
export const isBatchFrozen = async (batchId, { projectId = null } = {}) => {
  if (projectId) {
    const g = await db.get('SELECT group_id FROM project_group_link WHERE project_id = ?', [projectId]);
    const n = await db.get(
      'SELECT COUNT(*) AS c FROM summary_snapshot WHERE batch_id = ? AND locked = 1 AND (group_id IS NULL OR group_id = ?)',
      [batchId, g?.group_id ?? null]);
    return (n?.c || 0) > 0;
  }
  const n = await db.get('SELECT COUNT(*) AS c FROM summary_snapshot WHERE batch_id = ? AND locked = 1', [batchId]);
  return (n?.c || 0) > 0;
};
