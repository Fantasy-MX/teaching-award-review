/** 评分汇总：预检 / 版本差异 / 试算与快照生成 / 快照排名与明细 */
import { api } from '../api.js';
import {
  h, clear, put, card, table, tag, pill, note, modal, formModal, confirmBox,
  toastOk, toastErr, skeleton, fmtDT, fmtN,
} from '../ui.js';
import { entriesOf, strategyLabel, missingPolicyLabel, overduePolicyLabel, PROJ_LABEL } from '../domain.js';
/* 导出前的"当前汇总不是最新"确认框只在导出中心实现一份（三按钮：取消 / 先生成新快照 / 仍按当前导），
   本页的导出按钮与它必须是同一个说法，否则同一个动作在两个页面给出两种提示。 */
import { confirmStaleExport } from './export.js';

export const title = '评分汇总';

/** 策略与缺失/逾期口径的中文与可选值全部取自服务端字典（见 domain.js），此处不再本地命名 */
const strategyName = strategyLabel;
const BAND_CLS = { 优秀: 'ok', 良好: 'blue', 一般: 'warn', 较差: 'danger' };
const bandTag = b => (b ? tag(b, BAND_CLS[b] || 'grey') : h('span', { class: 'sub' }, '—'));

/**
 * 去极值读数块（第 23 项）：文案与判定都来自服务端（summary.mjs 的 juryPlan），
 * 数字是"届次参数里的去掉个数 + 库里实际评委数"现算的，界面一个字都不自己写。
 * Z ≤ 1 时是阻断级：红条 + 必须勾选确认才允许生成快照，绝不让"一个人说了算"的表静默生效。
 * 「去掉个数合计 ≥ 评委数」时一个分都没剔，blocking 必然为假，此时走 warning 级：
 * 仍要显示 degraded_message，否则管理员以为的算法（去极值）与实际用的算法（全取平均）不是一回事。
 */
function juryBlock(jury) {
  if (!jury) return null;
  const rows = (jury.groups || []).map(g => h('div', {}, g.text));
  if (!jury.blocking && !jury.degraded) return h('div', { class: 'sub' }, rows);
  const cls = jury.blocking ? 'danger' : 'warn';
  const head = jury.blocking ? jury.blocking_message : jury.degraded_message;
  return note(h('div', {}, h('b', {}, head), h('div', { class: 'sub', style: { marginTop: '4px' } }, ...rows)), cls);
}

export async function render(ctx, params = {}) {
  const wrap = h('div');
  if (!ctx.store.batchId) { wrap.append(note('尚无届次', 'warn')); return wrap; }
  const batchId = ctx.store.batchId;

  let groups = [], projectMap = {}, snapRowMap = {}, livePolicy = null;
  try {
    const [g, p] = await Promise.all([
      api.get('/api/groups', { batch_id: batchId }),
      api.get('/api/projects', { batch_id: batchId, size: 200 }),
    ]);
    groups = g.groups || [];
    (p.projects || []).forEach(x => { projectMap[x.id] = x; });
  } catch (e) {
    wrap.append(note(`汇总数据加载失败：${e.message}`, 'danger'));
    toastErr(e.message);
    return wrap;
  }


  const liveHost = h('div');
  const preHost = h('div'), gapHost = h('div'), calcHost = h('div'), snapHost = h('div'), detailHost = h('div');
  wrap.append(liveHost, preHost, gapHost, calcHost, snapHost, detailHost);

  /* ---------------- 实时评分：不等专家评完就能看，缺的分如实标"未评" ---------------- */
  const liveScope = { group_id: '' };
  let liveGen = 0;                                // 切组/手点刷新可能并发，只有最后一次请求能落地
  async function loadLive() {
    const gen = ++liveGen;
    clear(liveHost).append(skeleton(2));
    let d;
    try { d = await api.get('/api/summary/live', { batch_id: batchId, group_id: liveScope.group_id || undefined }); }
    catch (e) { if (gen !== liveGen) return; clear(liveHost).append(note(`实时评分加载失败：${e.message}`, 'danger')); toastErr(e.message); return; }
    if (gen !== liveGen) return;                  // 旧参数拿回来的数据不再写共享口径与 DOM
    /* 本届次当前生效口径（服务端按届次参数算好下发）：下面的"计算与生成快照"默认值取它，
       于是参数页、实时表、生成快照三处说的是同一套数，不存在界面预填与库里参数两个口径 */
    livePolicy = d.policy || null;
    const s = d.stats || {};
    const cellOf = (r, id) => {
      const c = (r.cells || []).find(x => x.expert_id === id);
      if (!c) return h('span', { class: 'sub' }, '—');
      if (c.state === 'pending') return pill('未评', 'grey');
      if (c.state === 'recheck') return (c.total === null || c.total === undefined)
        ? pill('需重评', 'warn')
        : h('span', { title: c.reason || '材料已实质修改，等待重评' }, fmtN(c.total, 2), tag('需重评', 'warn'));
      if (c.total === null || c.total === undefined) return h('span', { class: 'sub' }, '未评');
      if (c.state === 'excluded') return h('span', { title: c.reason || '按口径排除' }, fmtN(c.total, 2), tag('不计', 'danger'));
      if (c.state === 'off_panel') return h('span', { title: c.reason || '已不在本组评委名单' }, fmtN(c.total, 2), tag('不计入', 'grey'));
      return h('b', {}, fmtN(c.total, 2));
    };
    const node = card('实时评分', null, {
      /* 当前生效口径整句由服务端下发（第 22 项：策略 / 去掉几个 / 缺失分怎么处理 / 逾期分怎么处理），
         界面上不再自己拼"去高 X 去低 Y"——那种写法在缺失分策略改成"按 0 分计入"时会说假话。 */
      sub: `按当前有效分实时计算，未评完也直接显示 · 生效口径 ${d.policy?.text || strategyName(d.strategy)} · 满分 ${d.template?.total_score ?? 100} 分 · 更新于 ${fmtDT(d.calc_at)}`,
      actions: h('div', { class: 'row' },
        s.complete ? pill('已全部评完', 'ok') : pill(`有效分 ${s.tasks_submitted}/${s.tasks_expected}`, 'warn'),
        h('select', { style: { width: '170px' }, onchange: e => { liveScope.group_id = e.target.value; loadLive(); } },
          h('option', { value: '' }, '全部评审组'),
          ...groups.map(g => h('option', { value: g.id, selected: liveScope.group_id === g.id }, g.name))),
        h('button', { class: 'btn sm ghost', onclick: () => loadLive() }, '刷新'),
        h('button', { class: 'btn sm', onclick: () => exportXlsx('/api/export/live-scores',
          { batch_id: batchId, group_id: liveScope.group_id || undefined }, '实时评分过程稿') }, '导出过程稿'),
        s.complete
          ? h('button', { class: 'btn sm primary', onclick: () => oneClickExport() }, '一键导出评审结果')
          : null),
    });
    const bd = node.querySelector('.card-bd');
    const shortRows = (d.rows || []).filter(r => Number(r.expected_experts || 0) > Number(r.assigned || 0));
    /* R-04：名单被清空、任务还在时 expected 会退回 assigned，short_panel 看不出来；
       这时评分其实来自"名单外遗留任务"，必须单独提醒，否则管理员会以为名单仍然正常。 */
    const panelEmptyRows = (d.rows || []).filter(r => r.panel_empty);
    /* 这里必须用 put()：原先把「note 数组」直接交给原生 Element.append，
       而 append 只认 Node 与字符串，数组被 String() 化后界面上就真的印出了 [object HTMLDivElement]。 */
    put(bd,
      s.complete
        ? note(h('div', {}, h('b', {}, `${s.projects} 项成果的评委已全部提交。`), '可直接「一键导出评审结果」，或到下方生成汇总快照后锁定。'), 'ok')
        : note(h('div', {}, h('b', {}, `评审尚未全部完成：有效分 ${s.tasks_submitted}/${s.tasks_expected} 条，${s.unfinished_projects} 项成果仍有评委未提交或需重评。`),
          h('div', {}, '本表按已有有效分实时计算，不必等待；导出得到的过程稿会在首页写明"未评完、仅供参考"。材料更新后转为需重评的旧分保留留痕但不计入进度。'),
          h('div', { class: 'row mt4' }, h('button', { class: 'btn sm ghost', onclick: () => ctx.go('dashboard') }, '前往催办未提交专家'))), 'warn'),
      /* 评委数少于本组名单是因为派发时命中回避被跳过：单独提醒，去缺口台账逐条签收或补派 */
      shortRows.length ? note(h('div', {},
        h('b', {}, `${shortRows.length} 项成果的评委数少于本组评委名单：`),
        h('span', {}, '派发时命中回避规则被自动跳过，该成果实际参评的人数比名单少。均分与排名仍按已有有效分计算，但要由你定：补派别的评委，还是接受不补派。'),
        h('div', { class: 'row mt4' }, h('button', { class: 'btn sm ghost', onclick: () => ctx.go('dashboard') }, '前往回避缺口处理'))), 'warn') : null,
      panelEmptyRows.length ? note(h('div', {},
        h('b', {}, `${panelEmptyRows.length} 项成果的本组评委名单为空：`),
        h('span', {}, '这些成果仍有生效任务，评分来自名单外遗留专家。均分与排名仍可计算，但与"本组评委"的口径不一致；请到「分组与评委」恢复名单或收回遗留任务。'),
        h('div', { class: 'row mt4' }, h('button', { class: 'btn sm ghost', onclick: () => ctx.go('panel') }, '前往分组与评委'))), 'danger') : null);
    /* 去极值的实际效果按本组真实评委数现算（服务端算好，界面只渲染）：
       管理员看到"3 位评委：去掉最高 1、最低 1，剩 1 个算分"才会明白这份均分是谁定的 */
    const jb = juryBlock(d.jury);
    if (jb) bd.append(jb);
    bd.append(table({
      compact: true, className: 'live-tbl', sortable: true, rowKey: 'project_id',
      columns: [
        { title: '原始序号', width: '76px', mono: true, render: r => fmtN(r.recommend_seq, 0) },
        { title: '成果名称', render: r => h('div', {}, h('b', {}, r.title), h('div', { class: 'sub' }, r.group_name || '未分组')) },
        { title: '有效分/应交', width: '96px', align: 'right', mono: true,
          render: r => (r.submitted < r.assigned ? h('span', { class: 'err-text' }, `${r.submitted}/${r.assigned}`) : `${r.submitted}/${r.assigned}`) },
        /* 评委数单独一列：应交数少是因为"回避被跳过"而不是"没人评"，这两个原因的处理动作完全不同。
           缺了这列，管理员只能自己去猜 3/4 是漏派还是回避。 */
        { title: '评委数', width: '110px', align: 'right', mono: true, sortValue: r => r.assigned,
          render: r => {
            const shortPanel = Number(r.expected_experts || 0) > Number(r.assigned || 0);
            return h('span', { class: shortPanel ? 'err-text' : '' }, shortPanel
              ? `${r.assigned}/${r.expected_experts}（缺 ${r.expected_experts - r.assigned} 位）`
              : `${r.assigned} 位`);
          } },
        ...(d.experts || []).map(e => ({ title: e.name, width: '82px', align: 'right', mono: true,
          /* 缺值一律返回 null：table() 把空值恒置末尾，不受升降序影响（用 -1 会让"未评"排到最前） */
          sortValue: r => { const c = (r.cells || []).find(x => x.expert_id === e.id); return c && c.total !== null && c.total !== undefined ? c.total : null; },
          render: r => cellOf(r, e.id) })),
        { title: '实时均分', width: '96px', align: 'right', mono: true, sortValue: r => (r.live_avg === null || r.live_avg === undefined ? null : r.live_avg),
          render: r => (r.live_avg === null || r.live_avg === undefined ? h('span', { class: 'sub' }, '尚无可用分') : h('b', {}, fmtN(r.live_avg, 2))) },
        { title: '档位', width: '80px', render: r => bandTag(r.band) },
      ],
      rows: d.rows || [], empty: '本届次还没有成果',
    }));
    clear(liveHost).append(node);
  }

  /** 一键导出：全部评完时一个工作簿出齐 实时评分（含所在分组与两项排名）/ 评分明细与意见 / 说明 */
  async function oneClickExport() {
    if (!await confirmBox({ title: '一键导出评审结果', okText: '导出',
      message: '将生成一个工作簿，含「实时评分」（含所在分组、组内排名与总排名，已按分组聚段、组内分数从高到低排好）「评分明细与意见」「说明」三张表。',
      detail: '导出前系统会再次核对是否全部评完；未评完会被拒绝并列出还差哪位评委。' })) return;
    /* 已经生成过快照的届次：实时口径与那份汇总结果不一致时要当场说清差几项（服务端判定） */
    if (!await confirmStaleExport(ctx, { batch_id: batchId, group_id: liveScope.group_id || undefined },
      { intro: '本次按当前实时有效分导出（不读快照）。' })) return;
    await exportXlsx('/api/export/final', { batch_id: batchId, group_id: liveScope.group_id || undefined }, '评审结果');
  }

  async function loadPrecheck() {
    clear(preHost).append(skeleton(2));
    let d;
    try { d = await api.get(`/api/summary/precheck/${batchId}`); }
    catch (e) { clear(preHost).append(note(`预检加载失败：${e.message}`, 'danger')); toastErr(e.message); return; }
    const problems = d.projects || [];
    const node = card('汇总前预检', null, { actions: d.ready ? pill('可以汇总', 'ok') : pill(`存在 ${d.problems.length} 项问题`, 'warn') });
    const bd = node.querySelector('.card-bd');
    const recheckCount = (d.projects || []).reduce((n, p) => n + Number(p.recheck_count || 0), 0);
    bd.append(d.ready ? (recheckCount
      ? note(`可以生成过程快照；但仍有 ${recheckCount} 份需重评，这些分数不计入均分，终稿与一键结果要等重评完成后再定案。`, 'warn')
      : note('全部成果满足要求', 'ok'))
      : note(h('div', {}, h('b', {}, `共 ${d.problems.length} 项问题需在汇总前处理：`),
        h('ul', {}, ...d.problems.slice(0, 12).map(x => h('li', {}, `${x.title}：${x.issue}`)),
          d.problems.length > 12 ? h('li', { class: 'sub' }, `…另有 ${d.problems.length - 12} 项`) : null),
        h('div', { class: 'row mt4' },
          h('button', { class: 'btn sm', onclick: () => ctx.go('panel') }, '前往分组与评委'),
          h('button', { class: 'btn sm', onclick: () => ctx.go('dashboard') }, '前往催办未提交专家'))), 'warn'));
    bd.append(table({ compact: true, className: 'compact', sortable: true, rowKey: 'id', columns: [
      { title: '原始序号', width: '84px', mono: true, sortValue: p => p.recommend_seq, render: p => fmtN(p.recommend_seq, 0) },
      { title: '成果名称', sortValue: p => p.title || '', render: p => p.title },
      { title: '状态', width: '90px', sortValue: p => p.status || '', render: p => tag(PROJ_LABEL[p.status] || p.status, 'plain') },
      { title: '评委数', width: '80px', align: 'right', mono: true, sortValue: p => Number(p.expert_count) || 0, render: p => String(p.expert_count) },
      { title: '有效提交', width: '80px', align: 'right', mono: true, sortValue: p => Number(p.submitted_count) || 0, render: p => String(p.submitted_count) },
      { title: '需重评', width: '80px', align: 'right', mono: true, sortValue: p => Number(p.recheck_count) || 0, render: p => (p.recheck_count ? pill(String(p.recheck_count), 'danger') : '0') },
    ], rows: problems, empty: '本届次没有成果' }));
    bd.append(h('div', { class: 'sub mt4' }, `汇总口径：组内每位评委须完成分配给本组的全部成果；只要存在未评或需重评即列入上表。默认策略 ${strategyName(d.params?.default_strategy || 'plain_avg')}。`));
    clear(preHost).append(node);
  }

  async function loadGap() {
    clear(gapHost).append(skeleton(1));
    let d;
    try { d = await api.get(`/api/summary/version-gap/${batchId}`); }
    catch (e) { clear(gapHost).append(note(`版本差异加载失败：${e.message}`, 'danger')); return; }
    const node = card('材料版本与评分版本差异', null, { actions: d.count ? pill(`${d.count} 位专家分数已落后`, 'danger') : pill('版本一致', 'ok') });
    const bd = node.querySelector('.card-bd');
    if (!d.count) bd.append(note('有效评分所据材料版本与当前一致。', 'ok'));
    else bd.append(
      note('评分对应旧材料版本，汇总按缺失策略处理', 'warn'),
      table({ compact: true, sortable: true, rowKey: x => `${x.project_id}:${x.expert || x.submission_ver || ''}`, columns: [
        { title: '原始序号', width: '84px', mono: true, sortValue: x => x.recommend_seq, render: x => fmtN(x.recommend_seq, 0) },
        { title: '成果名称', sortValue: x => x.title || '', render: x => x.title },
        { title: '专家', width: '100px', sortValue: x => x.expert || '', render: x => x.expert },
        { title: '评分所据版本', width: '120px', sortValue: x => Number(x.submission_ver) || 0, render: x => (x.submission_ver ? `v${x.submission_ver}` : '—') },
        { title: '说明', sortValue: x => x.reason || '', render: x => x.reason },
        { title: '', width: '96px', render: x => h('div', { class: 'ops' }, h('button', { class: 'btn sm ghost', onclick: () => ctx.go('projects', { kw: x.title }) }, '查看成果')) },
      ], rows: d.gaps || [] }));
    clear(gapHost).append(node);
  }

  /* ---------------- 计算 ---------------- */
  function buildCalc() {
    /* 默认口径取自本届次的届次参数（liveScores 下发的 policy），不在界面里写死 1/1：
       参数页配的是"各去 0 个"，这里却预填 1/1，生成的快照就和管理员以为的口径是两个数 */
    const sel = { strategy: livePolicy?.strategy || 'plain_avg',
      drop_high: Number(livePolicy?.drop_high ?? 1), drop_low: Number(livePolicy?.drop_low ?? 1),
      missing_policy: livePolicy?.missing_policy || 'exclude', overdue_policy: livePolicy?.overdue_policy || 'exclude',
      scope: '' };
    const out = h('div');
    const err = h('div', { class: 'err-text' });
    const node = card('计算与生成快照', null, { sub: '每次生成新快照，不覆盖历史' });
    const bd = node.querySelector('.card-bd');
    const juryHost = h('div');
    const ackRow = h('div', { class: 'row' });
    const dropHigh = h('input', { type: 'number', min: 0, value: sel.drop_high });
    const dropLow = h('input', { type: 'number', min: 0, value: sel.drop_low });
    dropHigh.onchange = () => { sel.drop_high = dropHigh.value === '' ? 0 : Number(dropHigh.value); loadJury(); };
    dropLow.onchange = () => { sel.drop_low = dropLow.value === '' ? 0 : Number(dropLow.value); loadJury(); };
    const groupSel = h('select', { onchange: e => { sel.scope = e.target.value; loadJury(); } },
      h('option', { value: '' }, '整届次'), ...groups.map(g => h('option', { value: g.id }, g.name)));
    const strategySel = h('select', { onchange: e => { sel.strategy = e.target.value; syncDrop(); loadJury(); } },
      ...entriesOf('summary_strategy').map(([k, v]) => h('option', { value: k, selected: sel.strategy === k }, v)));
    const missingSel = h('select', { onchange: e => { sel.missing_policy = e.target.value; } },
      ...entriesOf('summary_missing_policy').map(([k, v]) => h('option', { value: k, selected: sel.missing_policy === k }, v)));
    const overdueSel = h('select', { onchange: e => { sel.overdue_policy = e.target.value; } },
      ...entriesOf('summary_overdue_policy').map(([k, v]) => h('option', { value: k, selected: sel.overdue_policy === k }, v)));
    const field = (label, el, hint) => h('div', { class: 'field' }, h('label', {}, label), el, hint ? h('div', { class: 'sub' }, hint) : null);
    bd.append(h('div', { class: 'form-grid' },
      field('计分策略', strategySel),
      field('去掉最高分个数', dropHigh),
      field('去掉最低分个数', dropLow),
      field('缺失分处理', missingSel, '无可用评分的成果如何处理'),
      field('逾期分处理', overdueSel, '截止时间后提交的分如何处理'),
      field('汇总范围', groupSel)));
    bd.append(juryHost);
    const syncDrop = () => {
      const on = sel.strategy === 'drop_high_low';
      dropHigh.disabled = !on; dropLow.disabled = !on;
      if (!on) err.textContent = '';
    };
    syncDrop();

    /* 阻断级护栏（第 23 项）：按本组实际评委数现算，去掉极值后只剩 ≤1 个分时，
       必须勾选"我已知悉"才允许生成快照——数字与那句人话都来自服务端 jury-plan，界面不猜。 */
    let jury = null;
    let juryGen = 0;                              // 参数一改就作废在途请求，旧口径不能覆盖新口径
    const ack = { on: false };
    async function loadJury() {
      const gen = ++juryGen;
      /* 参数变了就是新的一次判定：上一次的勾选不能顺延到新口径上，
         否则改个策略后直接生成，阻断护栏就被绕过了。置真只由下面的 checkbox 负责。 */
      ack.on = false;
      clear(juryHost);
      try {
        const d = await api.get('/api/summary/jury-plan', { batch_id: batchId, group_id: sel.scope || undefined,
          strategy: sel.strategy, drop_high: sel.drop_high, drop_low: sel.drop_low });
        if (gen !== juryGen) return;
        jury = d.jury || null;
      } catch (e) {
        if (gen !== juryGen) return;
        jury = null; clear(juryHost).append(note(`去极值读数加载失败：${e.message}`, 'warn')); return;
      }
      if (gen !== juryGen) return;
      const jb = juryBlock(jury);
      if (jb) clear(juryHost).append(jb);
      if (jury?.blocking) {
        const cb = h('input', { type: 'checkbox', onchange: ev => { ack.on = ev.target.checked; } });
        clear(ackRow).append(h('label', { class: 'row', style: { gap: '6px' } }, cb,
          h('span', {}, '我已知悉上面的口径会让个别成果只剩 1 个分决定均分，仍要按此生成快照')));
        juryHost.append(ackRow);
      } else clear(ackRow);
    }
    loadJury();

    bd.append(
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: doDryRun }, '试算（不写库）'),
        h('button', { class: 'btn primary', onclick: doRun }, '生成快照')),
      err, out);

    const req = () => ({ batch_id: batchId, strategy: sel.strategy,
      drop_high: sel.drop_high, drop_low: sel.drop_low,
      missing_policy: sel.missing_policy, overdue_policy: sel.overdue_policy });    const inGroup = () => groups.find(g => g.id === sel.scope);
    /* 护栏先挡在这里：勾了才放行，没勾就一句话告诉他差在哪（服务端同样把数字回传，两处同一个来源） */
    const guardStop = () => {
      if (!(jury?.blocking && !ack.on)) return false;
      err.textContent = jury.blocking_message;
      toastErr('该口径下个别成果只剩 1 个分决定均分，请先调整或勾选确认');
      return true;
    }

    async function doDryRun() {
      err.textContent = ''; if (guardStop()) return;
      clear(out).append(skeleton(2));
      try {
        const g = inGroup();
        const q = req();
        if (g) {
          /* M-16：按组试算由服务端按 group_id 查全范围，避免前端拼分页 id 或撞 2000 项上限。 */
          q.group_id = g.id;
        }
        const r = await api.idem('/api/summary/dry-run', q);
        /* 名次由服务端 assignRanks 统一给出（并列跳号、评委不足不排名），前端不再二次排名 */
        const rows = r.rows || [];
        clear(out).append(h('div', { class: 'mt4' },
          note(`${r.note || '试算不生成快照、不写库'}；范围：${g ? `评审组「${g.name}」` : '整届次'}（${rows.length} 项）。`),
          rankTable(rows, { title: '试算结果', dryRun: true })));
      } catch (e) { clear(out); err.textContent = e.message; toastErr(e.message); }
    }

    async function doRun() {
      err.textContent = ''; if (guardStop()) return;
      const g = inGroup();
      if (!await confirmBox({ title: '生成汇总快照', okText: '生成快照',
        message: `将按「${strategyName(sel.strategy)}」策略${g ? `对评审组「${g.name}」` : '对整届次'}计算均分与排名，并生成一份新的汇总快照。`,
        detail: '生成快照本身不锁定结果' })) return;
      try {
        const q = req();
        if (g) q.group_id = g.id;
        /* N-7：把"我已知悉"一并交给服务端——阻断口径没带 ack 时服务端直接拒绝，快照一行都不落库 */
        q.jury_ack = ack.on === true;
        const r = await api.idem('/api/summary/run', q);
        /* 双保险：正常流到不了这里（服务端已拒绝没 ack 的阻断口径）。若仍出现，多半是
           勾选状态在请求途中被重置——如实告知"快照已生成但口径属阻断级"，而不是让用户去重新生成。 */
        if (r.jury_guard?.blocking && !ack.on) {
          const msg = `第 ${r.seq_no} 次快照已生成，但本次口径属阻断级（个别成果只剩 1 个分决定均分）。`
            + '请核对去极值口径；确认无误可直接锁定该快照，否则请解锁后调整口径重新生成。';
          err.textContent = msg;
          clear(out).append(h('div', { class: 'mt4' }, note(msg, 'danger'),
            r.jury_guard.blocking_message ? note(r.jury_guard.blocking_message, 'danger') : null));
          toastErr(msg);
          await loadSnapshots();
          return;
        }
        /* 自动清理旧快照要说一句：不声不响地少了 10 份历史，下一个人会以为"系统把数据弄丢了" */
        toastOk(`已生成第 ${r.seq_no} 次快照（${r.rows} 行）${r.pruned ? `，并按保留策略清理了 ${r.pruned} 份最旧的未锁定快照` : ''}`);
        clear(out).append(h('div', { class: 'mt4' },
          note(`快照生成成功：第 ${r.seq_no} 次，策略 ${strategyName(r.strategy)}，共 ${r.rows} 行。`
            + (r.pruned ? `为控制数量，已自动删除 ${r.pruned} 份最旧的未锁定快照（已锁定的永不删除）。` : ''), 'ok'),
          r.jury_guard?.blocking ? note(h('div', {}, h('b', {}, r.jury_guard.blocking_message),
            h('div', { class: 'sub', style: { marginTop: '4px' } }, r.jury_guard.text))) : null,
          /* 没剔极值时也要说一句：这份快照的均分是全部评委取平均，与届次参数里写的口径不同 */
          !r.jury_guard?.blocking && r.jury_guard?.degraded
            ? note(h('div', {}, h('b', {}, r.jury_guard.degraded_message),
              h('div', { class: 'sub', style: { marginTop: '4px' } }, r.jury_guard.text)), 'warn') : null,
          h('button', { class: 'btn sm', onclick: () => showSnapshot(r.snapshot_id) }, '查看该快照')));
        await loadSnapshots();
      } catch (e) { err.textContent = e.message; toastErr(e.message); }
    }
    clear(calcHost).append(node);
  }

  /* ---------------- 排名表（试算与快照共用） ---------------- */
  function rankTable(rows, { title: ttl = '排名', dryRun = false } = {}) {
    const node = card(ttl, null, { tight: true, sub: '' });
    const bd = node.querySelector('.card-bd');
    bd.append(table({
      compact: true, sortable: true, rowKey: 'project_id',
      columns: [
        { title: '名次', width: '64px', mono: true, align: 'right', sortValue: r => r.rank_no, render: r => (r.rank_no ?? '—') },
        { title: '原始序号', width: '84px', mono: true, sortValue: r => projectOf(r).recommend_seq, render: r => fmtN(projectOf(r).recommend_seq, 0) },
        { title: '成果名称', sortValue: r => projectOf(r).title || r.title || '', render: r => projectOf(r).title || r.title || r.project_id },
        { title: '总分均分', width: '92px', align: 'right', mono: true, sortValue: r => r.avg_total, render: r => fmtN(r.avg_total) },
        { title: '档位', width: '80px', sortValue: r => r.band || '', render: r => bandTag(r.band) },
        { title: '评委数', width: '76px', align: 'right', mono: true, sortValue: r => Number(r.expert_count) || 0, render: r => String(r.expert_count ?? 0) },
        { title: '计入人数', width: '80px', align: 'right', mono: true, sortValue: r => Number(r.used_count) || 0, render: r => String(r.used_count ?? 0) },
        { title: '参与评审专家', width: '190px', sortValue: r => expertsOf(r).map(x => x.expert).filter(Boolean).join('、'), render: r => h('span', {}, expertsOf(r).map(x => x.expert).filter(Boolean).join('、') || '—') },
        { title: '各专家评分', width: '260px', render: r => h('div', { class: 'row', style: { gap: '4px', flexWrap: 'wrap' } },
          ...expertsOf(r).map(x => pill(`${x.expert} ${fmtN(x.stored_total, 0)}`, x.used === false ? 'grey' : (x.expert ? 'blue' : 'grey')))) },
        { title: '说明', width: '230px', sortValue: r => remarkOf(r), render: r => h('span', { class: 'sub' }, remarkOf(r)) },
      ],
      rows: rows || [], empty: '没有计算结果',
      onRow: r => expertDetailModal(r, projectOf(r), dryRun),
    }));
    return node;
  }
  const projectOf = r => projectMap[r.project_id] || snapRowMap[r.project_id] || { title: r.title, recommend_seq: r.recommend_seq };
  function expertsOf(r) { return (r && r.detail && Array.isArray(r.detail.experts)) ? r.detail.experts : []; }
  const remarkOf = r => {
    if (r.avg_total === null || r.avg_total === undefined) return '无可用专家总分，按缺失分策略处理';
    const bits = [];
    const ex = (r.detail?.experts || []).filter(x => !x.used);
    if (ex.length) bits.push(`${ex.length} 位专家总分未计入`);
    const dp = r.detail?.dropped_extremes || [];
    if (dp.length) bits.push(`去掉极值总分 ${dp.map(x => fmtN(x)).join(' / ')}`);
    if (r.detail?.missing) bits.push(`评委数缺 ${r.detail.missing} 人`);
    return bits.join('；') || '全部专家总分计入';
  };

  function expertDetailModal(r, p, dryRun) {
    const d = r.detail || {};
    const experts = (d.experts || []).map(x => ({ ...x }));
    const body = h('div', {},
      h('div', { class: 'row' },
        h('b', {}, `${p.recommend_seq ?? '—'} · ${p.title || ''}`), bandTag(r.band),
        tag(`总分均分 ${fmtN(r.avg_total)}`, 'plain'),
        tag(strategyName(d.strategy), 'plain'),
        dryRun ? pill('试算结果', 'grey') : null),
      table({ compact: true, sortable: true, rowKey: x => x.expert_id || x.expert, columns: [
        { title: '专家', width: '100px', sortValue: x => x.expert || '', render: x => x.expert },
        { title: '单位', width: '200px', sortValue: x => x.org || '', render: x => x.org || '—' },
        { title: '材料版本', width: '84px', sortValue: x => Number(x.ver_no) || 0, render: x => (x.ver_no ? `v${x.ver_no}` : '—') },
        { title: '专家总分', width: '88px', align: 'right', mono: true, sortValue: x => x.stored_total, render: x => fmtN(x.stored_total) },
        { title: '判定档位', width: '84px', sortValue: x => x.grade || '', render: x => bandTag(x.grade) },
        { title: '是否计入', width: '86px', sortValue: x => (x.used ? 1 : 0), render: x => (x.used ? pill('计入', 'ok') : pill('未计入', 'danger')) },
        { title: '未计入原因', sortValue: x => x.note || '', render: x => x.note || (x.used ? '—' : '未说明') },
        { title: '提交时间', width: '130px', sortValue: x => x.submitted_at || '', render: x => fmtDT(x.submitted_at) },
      ], rows: experts, empty: '该成果尚无有效提交' }),
      (d.dropped_extremes || []).length ? h('div', { class: 'mt4' },
        note(`去高/去低被剔除的总分：${d.dropped_extremes.map(x => fmtN(x)).join(' / ')}（策略：${strategyName(d.strategy)}）`)) : null,
      /* R3-02：快照 detail 已落 panel_empty，明细里也要说清"这份分不是本组名单里的评委给的" */
      d.panel_empty ? h('div', { class: 'mt4' }, note('本组评委名单已为空：本项评分来自名单外遗留任务，均分与名次仍按现有有效分计算。', 'danger')) : null,
      d.missing ? h('div', { class: 'mt4' }, note(`本组共派发 ${d.assigned_count ?? '—'} 位评委，尚有 ${d.missing} 位未提交总分。`, 'warn')) : null);
    modal({ title: dryRun ? '试算明细 · 各位专家总分与总体意见' : '快照明细 · 各位专家总分与总体意见', size: 'xwide', body });
  }

  /* ---------------- 快照列表 ---------------- */
  async function loadSnapshots() {
    clear(snapHost).append(skeleton(2));
    let d;
    try { d = await api.get(`/api/summary/snapshots/${batchId}`); }
    catch (e) { clear(snapHost).append(note(`快照列表加载失败：${e.message}`, 'danger')); toastErr(e.message); return; }
    const node = card('汇总快照', null, { sub: '' });
    const bd = node.querySelector('.card-bd');
    /* 顶部一句先把"有几份已经不是最新"说清：一屏十几行时，让管理员逐行去扫那一列是在考验眼神 */
    const staleList = (d.snapshots || []).filter(s => s.staleness?.stale);
    if (d.staleness_computed !== false && (d.snapshots || []).length) {
      put(bd, staleList.length
        ? note(h('div', {}, h('b', {}, `${staleList.length} 份快照与当前有效分不一致`),
            '专家在截止前撤回或改分都会让已生成的汇总落后于实际。要导出请先重新生成一份，或按实时口径导出并在说明里写清依据。'), 'warn')
        : note('全部快照与当前有效分逐项一致，可以直接导。', 'ok'));
    }
    bd.append(table({
      compact: true, sortable: true, rowKey: 'id',
      columns: [
        { title: '#', width: '84px', mono: true, sortValue: s => Number(s.seq_no) || 0, render: s => `第 ${s.seq_no} 次` },
        { title: '策略', width: '160px', sortValue: s => s.strategy || '', render: s => strategyName(s.strategy) },
        { title: '去高低', width: '96px', sortValue: s => `${Number(s.drop_high) || 0}-${Number(s.drop_low) || 0}`, render: s => (s.strategy === 'drop_high_low' ? `高 ${s.drop_high} / 低 ${s.drop_low}` : '—') },
        { title: '范围', width: '150px', sortValue: s => s.group_name || '整届次', render: s => (s.group_name || '整届次') },
        { title: '缺失/逾期策略', width: '150px', sortValue: s => `${s.missing_policy || ''}/${s.overdue_policy || ''}`, render: s => `${missingPolicyLabel(s.missing_policy)} / ${overduePolicyLabel(s.overdue_policy)}` },
        { title: '生成时间', width: '130px', sortValue: s => s.calc_at || '', render: s => fmtDT(s.calc_at) },
        { title: '行数', width: '64px', align: 'right', mono: true, sortValue: s => Number(s.row_count) || 0, render: s => String(s.row_count ?? 0) },
        { title: '生成人', width: '96px', sortValue: s => s.calc_by_name || '', render: s => s.calc_by_name || '—' },
        { title: '锁定', width: '86px', sortValue: s => (s.locked ? 1 : 0), render: s => (s.locked ? pill('已锁定', 'blue') : pill('可重算', 'grey')) },
        /* 「这份汇总还是不是最新」：数字全部来自服务端落后判定（changed / rank_changed / added / removed / abort_now），
           允许截止前撤回打分之后，这一列就是管理员挑快照导出前的唯一依据 */
        { title: '与实际', width: '150px', sortValue: s => (s.staleness?.stale ? 1 : 0), render: s => {
          const st = s.staleness;
          if (!st) return h('span', { class: 'sub' }, '未核对');
          if (!st.stale) return h('span', { title: st.message }, pill('一致', 'ok'));
          const bits = [];
          if (st.changed) bits.push(`分变 ${st.changed}`);
          if (st.rank_changed) bits.push(`名次挪 ${st.rank_changed}`);
          if (st.added) bits.push(`新增 ${st.added}`);
          if (st.removed) bits.push(`不在范围 ${st.removed}`);
          if (st.abort_now) bits.push(`算不出 ${st.abort_now}`);
          return h('span', { title: st.message }, pill(`已落后 ${bits.join(' · ')}`, 'danger'));
        } },
        { title: '操作', width: '300px', render: s => h('div', { class: 'ops' },
          h('button', { class: 'btn sm', onclick: () => showSnapshot(s.id) }, '查看'),
          s.locked
            ? h('button', { class: 'btn sm', onclick: () => unlock(s) }, '解锁')
            : h('button', { class: 'btn sm', onclick: () => lock(s) }, '锁定'),
          h('button', { class: 'btn sm ghost', onclick: () => staleExport('/api/export/score-matrix', { batch_id: batchId, snapshot_id: s.id, ...(s.group_id ? { group_id: s.group_id } : {}) }, '得分表') }, '导出得分表'),
          h('button', { class: 'btn sm ghost', onclick: () => staleExport('/api/export/ranking', { batch_id: batchId, snapshot_id: s.id, ...(s.group_id ? { group_id: s.group_id } : {}) }, '排名表') }, '导出排名')) },
      ],
      rows: d.snapshots || [], empty: '尚未生成汇总快照',
    }));
    clear(snapHost).append(node);
  }

  async function showSnapshot(id) {
    clear(detailHost).append(skeleton(2));
    let d;
    try { d = await api.get(`/api/summary/snapshot/${id}`); }
    catch (e) { clear(detailHost).append(note(`快照加载失败：${e.message}`, 'danger')); toastErr(e.message); return; }
    const s = d.snapshot;
    const scopeName = s.group_id ? (groups.find(g => g.id === s.group_id)?.name || '指定评审组') : '整届次';
    clear(snapRowMap); (d.rows || []).forEach(r => { if (r.project_id) snapRowMap[r.project_id] = r; });
    const node = card(`快照详情 · 第 ${s.seq_no} 次`, null, {
      sub: `${strategyName(s.strategy)} · ${scopeName} · ${fmtDT(s.calc_at)}`,
      actions: h('div', { class: 'row' }, s.locked ? pill('已锁定', 'blue') : pill('可重算', 'grey'),
        h('button', { class: 'btn sm ghost', onclick: () => clear(detailHost) }, '收起')),
    });
    const bd = node.querySelector('.card-bd');
    bd.append(h('div', { class: 'kv' },
      h('div', { class: 'k' }, '届次'), h('div', {}, s.batch_name || '—'),
      h('div', { class: 'k' }, '计分策略'), h('div', {}, strategyName(s.strategy)),
      h('div', { class: 'k' }, '汇总范围'), h('div', {}, scopeName),
      h('div', { class: 'k' }, '去高/去低'), h('div', {}, `最高 ${s.drop_high} 个 / 最低 ${s.drop_low} 个`),
      h('div', { class: 'k' }, '缺失分策略'), h('div', {}, missingPolicyLabel(s.missing_policy)),
      h('div', { class: 'k' }, '逾期分策略'), h('div', {}, overduePolicyLabel(s.overdue_policy)),
      h('div', { class: 'k' }, '评审截止'), h('div', {}, fmtDT(s.review_end)),
      h('div', { class: 'k' }, '生成时间'), h('div', {}, `${fmtDT(s.calc_at)} · 快照号 ${s.id.slice(0, 8)}`),
      h('div', { class: 'k' }, '锁定状态'), h('div', {}, s.locked ? `已锁定（${fmtDT(s.locked_at)}）` : '未锁定，可继续更新材料并重算')));
    clear(detailHost).append(node);
    /* 落后判定与那句带数字的人话都来自服务端（snapshotStaleness 是唯一出口），界面只渲染 */
    put(detailHost, d.staleness
      ? note(h('div', {}, h('b', {}, d.staleness.stale ? '当前汇总不是最新：' : '这份快照仍与实际一致。'),
          d.staleness.message,
          d.staleness.stale ? h('div', { class: 'row mt4' },
            h('button', { class: 'btn sm primary', onclick: () => ctx.go('summary') }, '去生成新快照'),
            h('button', { class: 'btn sm', onclick: () => staleExport('/api/export/score-matrix', { batch_id: batchId, snapshot_id: s.id, ...(s.group_id ? { group_id: s.group_id } : {}) }, '得分表') }, '仍按这份导出'))
            : null), d.staleness.stale ? 'warn' : 'ok')
      : null);
    detailHost.append(rankTable(d.rows || [], { title: `排名表（${(d.rows || []).length} 项成果）` }));
    detailHost.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function lock(s) {
    if (!await confirmBox({ title: `锁定第 ${s.seq_no} 次快照`, danger: true, okText: '确认锁定',
      message: '锁定后该快照作为评审结果依据，并停止一切材料更新（上传新版本、恢复历史版本都会被拒绝）。',
      detail: '同时本届次成果状态推进为「已汇总」，基本信息不再允许修改。确有异议需由管理员填写原因解锁重算。' })) return;
    try { const r = await api.post(`/api/summary/snapshot/${s.id}/lock`); toastOk(`已锁定，影响 ${r.affected} 项成果`); await loadSnapshots(); }
    catch (e) { toastErr(e.message); }
  }
  function unlock(s) {
    formModal({
      title: `解锁第 ${s.seq_no} 次快照`,
      intro: '解锁后成果状态回到「已完成」，可继续更新材料并重新生成快照。',
      fields: [{ name: 'reason', label: '解锁原因', type: 'textarea', required: true, colspan: true, placeholder: '如：专家反映某项支撑材料版本有误，需补充后重算' }],
      submitText: '确认解锁',
      onSubmit: async v => {
        try { const r = await api.post(`/api/summary/snapshot/${s.id}/unlock`, { reason: v.reason }); toastOk(`已解锁，影响 ${r.affected} 项成果`); await loadSnapshots(); }
        catch (e) { toastErr(e.message); throw new Error(e.message); }
      },
    });
  }
  async function exportXlsx(path, q, label) {
    try { const name = await api.download(path, q); toastOk(`已导出${label}：${name}`); }
    catch (e) { toastErr(e.message); }
  }
  /** 按快照导出的两条通道：先让服务端判一次这份快照还是不是实际，落后就把数字摊开 */
  async function staleExport(path, q, label) {
    if (!await confirmStaleExport(ctx, q, { intro: `将按所选汇总快照导出${label}。` })) return;
    await exportXlsx(path, q, label);
  }

  await loadLive();
  await loadPrecheck();
  await loadGap();
  buildCalc();
  await loadSnapshots();
  if (params.snapshot) await showSnapshot(params.snapshot);
  return wrap;
}
