/** 成果项目管理：列表筛选 + 汇总表导入向导 + 手工建项 + 详情（基本信息 / 汇总表明细 / 材料 / 评委 / 日志） */
import { api } from '../api.js';
import {
  h, clear, card, table, tag, pill, note, pager, tabs, modal, formModal, confirmBox,
  toast, toastOk, toastErr, empty, skeleton, fmtDT, fmtN, fmtSize, openPreview,
  PROJECT_CLS, TASK_CLS, CHANGE_CLS, debounce,
} from '../ui.js';
import { readinessLine, openReadinessModal } from '../readiness.js';

export const title = '成果项目';

/* 状态/材料/变更性质的中文标签与"可推进边"一律取自 domain（服务端字典 + 本地兜底）。
   以前这些字典在本文件、panel、dashboard、console、grid、mytasks 里各抄一份，
   服务端加一个状态就有五个页面露英文 key，改一处忘五处是这类系统最常见的复发缺陷。 */
import {
  PROJ_LABEL, projForwardNext, TASK_LABEL, CHANGE_LABEL, materialOrder as kindOrder,
  ASSIGN_LABEL, auditActionLabel, KIND_FULL as KIND_LABEL,
  baseInfoFields, categoryLabel,
} from '../domain.js';
/** 成果信息汇总表不再是评审材料：其字段以结构化数据落库，仅作展示与汇总 */

const projTag = s => tag(PROJ_LABEL[s] || s || '—', PROJECT_CLS[s] || 'grey');
const yn = v => (v ? '是' : '否');
const listOf = v => (Array.isArray(v) ? v : []);

export async function render(ctx, params = {}) {
  const wrap = h('div');
  if (!ctx.store.batchId) { wrap.append(note('尚无届次', 'warn')); return wrap; }

  let categories = [], groups = [];
  try {
    const [c, g] = await Promise.all([
      api.get('/api/batches/categories'),
      api.get('/api/groups', { batch_id: ctx.store.batchId }),
    ]);
    categories = c.categories || [];
    groups = g.groups || [];
  } catch (e) {
    wrap.append(note(h('div', {}, `基础数据加载失败：${e.message}`,
      h('button', { class: 'btn sm mt4', onclick: () => ctx.reload() }, '重试'))));
    return wrap;
  }

  const st = {
    kw: params.kw || '', status: params.status || '', group_id: params.group_id || '',
    category_code: params.category_code || '', ungrouped: params.ungrouped === '1',
    page: Number(params.page || 1), size: Number(params.size || 20),
    /* 排序是服务端做的（清单分页，前端只排当前这 20 行会排成上下颠倒的错乱），
       状态跟着 st 走，所以筛选、翻页都保持同一份排序。 */
    sort: params.sort || '', dir: params.dir === 'desc' ? 'desc' : 'asc',
  };

  /* ---------- 过滤条 + 顶部操作 ---------- */
  const reloadList = () => load();
  const kwIn = h('input', { type: 'search', placeholder: '成果名称 / 推荐单位 / 第一完成人', value: st.kw, style: { width: '260px' } });
  kwIn.addEventListener('input', debounce(() => { st.kw = kwIn.value.trim(); st.page = 1; load(); }, 420));
  const statusSel = h('select', { style: { width: '140px' }, onchange: e => { st.status = e.target.value; st.page = 1; load(); } },
    h('option', { value: '' }, '全部状态'),
    ...Object.entries(PROJ_LABEL).slice(0, 5).map(([k, v]) => h('option', { value: k, selected: st.status === k }, v)));
  const groupSel = h('select', { style: { width: '190px' }, onchange: e => { st.group_id = e.target.value; st.page = 1; load(); } },
    h('option', { value: '' }, '全部评审组'),
    ...groups.map(g => h('option', { value: g.id, selected: st.group_id === g.id }, g.name)));
  const catSel = h('select', { style: { width: '230px' }, onchange: e => { st.category_code = e.target.value; st.page = 1; load(); } },
    h('option', { value: '' }, '全部类别'),
    ...categories.map(c => h('option', { value: c.code, selected: st.category_code === c.code }, `${c.code} ${c.name}`)));
  const unCb = h('input', { type: 'checkbox', checked: st.ungrouped, onchange: e => { st.ungrouped = e.target.checked; st.page = 1; load(); } });

  const toolbar = h('div', { class: 'row between' },
    h('div', { class: 'row' },
      kwIn, statusSel, groupSel, catSel,
      h('label', { class: 'check' }, unCb, '仅未分组'),
      h('button', { class: 'btn sm ghost', onclick: () => {
        st.kw = ''; st.status = ''; st.group_id = ''; st.category_code = ''; st.ungrouped = false; st.page = 1;
        st.sort = ''; st.dir = 'asc';           // 排序也一起清：只清筛选留着箭头，管理员会以为表还是按某列排的
        kwIn.value = ''; statusSel.value = ''; groupSel.value = ''; catSel.value = ''; unCb.checked = false;
        load();
      } }, '重置条件')),
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', onclick: () => openImportWizard(ctx, () => { reloadList(); loadReadiness(); }) }, '① 导入汇总表'),
      h('button', { class: 'btn primary', onclick: () => openMaterialsWizard(ctx, () => { reloadList(); loadReadiness(); }) }, '② 导入材料'),
      h('button', { class: 'btn', onclick: () => openReadinessModal(ctx) }, '派发前校验'),
      h('button', { class: 'btn ghost', onclick: () => openPackageWizard(ctx, () => { reloadList(); loadReadiness(); }) }, '表+材料合并导入'),
      h('button', { class: 'btn ghost', onclick: () => openCreate(ctx, categories, reloadList) }, '手工新建成果'),
      h('button', { class: 'btn ghost', onclick: () => api.download('/api/export/import-template').then(n => toastOk(`已下载 ${n}`)).catch(e => toastErr(e.message)) }, '下载导入模板')));
  wrap.append(card(null, toolbar));

  /* ---------- 派发前完整性状态条：导入与分组做完就该在这里看到还缺什么 ---------- */
  const readyBar = h('div', { class: 'card', style: { padding: '10px 14px' } },
    h('div', { class: 'row between' }, h('span', { class: 'sub' }, '派发前完整性校验：加载中…')));
  wrap.append(readyBar);

  async function loadReadiness() {
    try {
      const r = await api.get('/api/projects/readiness', { batch_id: ctx.store.batchId });
      ctx.store.readiness = r;
      clear(readyBar).append(h('div', { class: 'row between' },
        h('div', { class: 'row' }, h('b', {}, '派发前校验'), readinessLine(r)),
        h('div', { class: 'row' },
          !r.stats?.materials_missing ? null
            : h('button', { class: 'btn sm', onclick: () => openMaterialsWizard(ctx, () => { load(); loadReadiness(); }) }, '补导入材料'),
          h('button', { class: 'btn sm ghost', onclick: () => openReadinessModal(ctx, { report: r }) }, '查看明细'))));
    } catch (e) {
      clear(readyBar).append(h('div', { class: 'row between' },
        h('span', { class: 'sub' }, `派发前校验暂不可用：${e.message}`),
        h('button', { class: 'btn sm ghost', onclick: () => loadReadiness() }, '重试')));
    }
  }
  loadReadiness();

  /* ---------- 列表 ---------- */
  const host = h('div');
  wrap.append(host);

  /* 连点表头/翻页会并发取数：只让最后一次请求落地，避免旧响应把新排序的箭头与行序又盖回去 */
  let loadGen = 0;
  async function load() {
    const gen = ++loadGen;
    clear(host).append(skeleton(4));
    let d;
    try {
      d = await api.get('/api/projects', {
        batch_id: ctx.store.batchId, kw: st.kw || undefined, status: st.status || undefined,
        group_id: st.group_id || undefined, category_code: st.category_code || undefined,
        ungrouped: st.ungrouped ? '1' : undefined, page: st.page, size: st.size,
        sort: st.sort || undefined, dir: st.sort ? st.dir : undefined,
      });
    } catch (e) {
      if (gen !== loadGen) return;
      clear(host).append(card(null, note(`成果清单加载失败：${e.message}`, 'danger')));
      toastErr(e.message);
      return;
    }
    if (gen !== loadGen) return;
    /* 以服务端回显为准：传了个接口不认的列名（旧链接、手改地址）时箭头必须消失，
       不能留着"看着在排、其实排的是默认排序"的假状态。 */
    st.sort = d.sort?.name || '';
    st.dir = d.sort?.dir === 'desc' ? 'desc' : 'asc';
    const rows = d.projects || [];
    /* 列名只写这一份：卡片副标题上那句"按哪一列排"直接从列定义里取，不再另建一张中文名字典 */
    const cols = [
      { title: '原始序号', width: '84px', mono: true, sortName: 'recommend_seq', render: p => fmtN(p.recommend_seq, 0) },
      { title: '组内序号', width: '84px', mono: true, sortName: st.group_id ? 'group_seq' : null, render: p => (p.group_id ? fmtN(p.group_seq, 0) : '—') },
      { title: '成果名称', sortName: 'title', render: p => h('div', {}, h('b', {}, p.title), h('div', { class: 'sub' }, p.group_name || '未分组')) },
      { title: '类别', width: '150px', sortName: 'category_code', render: p => (p.category_code ? `${p.category_code} ${categoryLabel(p.category_code) || p.category_name || ''}`.trim() : '—') },
      { title: '完成人', width: '70px', align: 'right', mono: true, render: p => fmtN(p.member_count, 0) },
      { title: '完成单位', width: '78px', align: 'right', mono: true, render: p => fmtN(p.unit_count, 0) },
      { title: '推荐单位', width: '190px', sortName: 'recommend_unit', render: p => p.recommend_unit || '—' },
      { title: '实践检验期', width: '90px', align: 'right', mono: true, sortName: 'practice_years', sortFirst: 'desc', render: p => (p.practice_years == null ? '—' : `${p.practice_years} 年`) },
      { title: '材料', width: '96px', sortName: 'material_kinds', render: p => {
        const k = Number(p.material_kinds) || 0;
        return k >= 2 ? pill('两份齐备', 'ok') : pill(k ? `缺 ${2 - k} 份` : '未上传', 'danger');
      } },
      { title: '已配评委', width: '84px', align: 'right', mono: true, sortName: 'expert_count', render: p => String(p.expert_count) },
      { title: '已提交', width: '84px', align: 'right', mono: true, sortName: 'submitted_count', render: p => `${p.submitted_count}/${p.expert_count}` },
      { title: '状态', width: '92px', sortName: 'status', render: p => projTag(p.status) },
      { title: '操作', width: '168px', render: p => h('div', { class: 'ops', onclick: e => e.stopPropagation() },
        h('button', { class: 'btn sm', onclick: () => openDetail(ctx, p.id, reloadList) }, '详情'),
        h('button', { class: 'btn sm ghost', onclick: () => moveStatus(ctx, p, reloadList) }, '状态'),
        p.status === 'imported' ? h('button', { class: 'btn sm danger', onclick: () => removeProject(ctx, p, reloadList) }, '删除') : null) },
    ];
    const t = table({
      className: 'compact',
      /* 点表头 = 让服务端按这一列重取整张清单（三态：升 → 降 → 回默认序）；翻页与筛选都保持这一列。
         「完成人 / 完成单位」两列没箭头：它们是把姓名串按顿号现数出来的，库里没有这一列，服务端排不了。 */
      sortable: true,
      sortKey: st.sort || null,
      sortDir: st.dir,
      onSort: (name, dir) => { st.sort = name || ''; st.dir = dir === 'desc' ? 'desc' : 'asc'; st.page = 1; load(); },
      columns: cols,
      rows,
      onRow: p => openDetail(ctx, p.id, reloadList),
      empty: '没有符合条件的成果项目',
    });
    const sortedBy = cols.find(c => c.sortName === st.sort);
    clear(host).append(card(`成果清单（${d.total} 项）`, t, {
      tight: true,
      sub: sortedBy ? `已按「${sortedBy.title}」${st.dir === 'desc' ? '降序' : '升序'}（全部 ${d.total} 项一起排，不只这一页）` : '',
    }));
    host.append(card(null, pager({
      page: d.page, size: d.size, total: d.total,
      onPage: n => { st.page = n; load(); },
    }), { tight: true }));
  }

  await load();
  return wrap;
}

/* ================= 状态推进与删除 ================= */
let statusOpening = false;      // 详情请求返回前挡住连点，避免叠开两个状态弹层
async function moveStatus(ctx, p, after) {
  if (statusOpening) return;
  statusOpening = true;
  try {
  const nexts = projForwardNext(p.status);
  if (!nexts.length) { toast(`成果「${p.title}」当前为「${PROJ_LABEL[p.status]}」，没有可推进的状态`, 'warn'); return; }
  /* 合法边不等于业务事实齐备（例如零任务也能推进到已完成）。先把事实摊开，管理员自己判断。
     接口与合法边一律不动，这里只是把"当前有几条任务/几份材料/在哪个组"说清楚。 */
  const d = await api.get(`/api/projects/${p.id}`).catch(() => null);
  const tasks = listOf(d?.tasks).filter(t => t.status !== 'replaced');
  const submitted = tasks.filter(t => ['submitted', 'resubmitted'].includes(t.status)).length;
  const facts = d ? `当前：分组「${d.group?.name || '未分组'}」；生效任务 ${tasks.length} 条（已提交 ${submitted} 条）；材料 ${listOf(d.materials).length} 份。`
    : '';
  formModal({
    title: `变更成果状态 · ${p.title}`,
    intro: h('div', {}, `当前状态「${PROJ_LABEL[p.status]}」`,
      facts ? note(`${facts}状态修正只校验合法边，不代你判断业务是否齐备；零任务/缺材料也能推进，但看板与准备度会显示不一致。`) : null),
    fields: [{ name: 'to', label: '目标状态', type: 'select', required: true, value: nexts[0],
      options: nexts.map(s => ({ value: s, label: PROJ_LABEL[s] })) }],
    submitText: '提交变更',
    onSubmit: async v => {
      try {
        await api.post(`/api/projects/${p.id}/status`, { to: v.to });
        toastOk(`状态已变更为「${PROJ_LABEL[v.to]}」`);
        after && after();
      } catch (e) {
        if (e.status === 409) modal({ title: '状态不能这样变更', body: note(e.message, 'warn') });
        toastErr(e.message);
        throw new Error(e.message);
      }
    },
  });
  } finally { statusOpening = false; }
}

async function removeProject(ctx, p, after) {
  if (!await confirmBox({ title: '删除成果', danger: true, okText: '确认删除',
    message: `将删除成果「${p.title}」及其完成人、完成单位、推荐意见与材料记录。`,
    detail: '仅「已导入」状态、且没有评审任务记录的成果可以删除；已进入评审的成果与评分历史一律保留。' })) return;
  try { await api.del(`/api/projects/${p.id}`); toastOk('成果已删除'); after && after(); }
  catch (e) {
    if (e.status === 409) modal({ title: '不能删除', body: note(e.message, 'warn') });
    toastErr(e.message);
  }
}

/* ================= 手工新建 ================= */
function openCreate(ctx, categories, after) {
  formModal({
    title: '手工新建成果',
    size: 'wide',
    intro: '只填基本信息七项与挂接依据；受届次参数约束，超限将被拦截',
    fields: [
      { name: 'recommend_seq', label: '原始序号', type: 'number', hint: '管理员导入时的全部项目序号，可留空，允许与其他成果重复' },
      { name: 'title', label: '成果名称', required: true, colspan: true, placeholder: '与申报书一致' },
      { name: 'category_code', label: '类别代码', type: 'select', required: true, options: categories.map(c => ({ value: c.code, label: `${c.code} ${c.name}` })) },
      { name: 'first_member_name', label: '第一完成人姓名', required: true },
      { name: 'members_text', label: '成果完成人', colspan: true, placeholder: '张三、李四、王五', hint: '顿号分隔，第一位应与第一完成人一致' },
      { name: 'practice_years', label: '实践检验期（年）', type: 'number', step: '0.1' },
      { name: 'is_reform_outcome', label: '是否为教改项目转化成果', type: 'checkbox' },
      { name: 'recommend_unit', label: '推荐单位（挂接与回避依据）', colspan: true, hint: '一般为第一完成人所在单位；材料包按「推荐单位-第一完成人」命名文件夹' },
      { name: 'member_units', label: '成果参与单位（回避依据）', colspan: true, hint: '顿号或逗号分隔' },
    ],
    submitText: '创建成果',
    onSubmit: async v => {
      const body = { ...v, members_text: normMembers(v.members_text) };
      if (!String(body.first_member_name || '').trim()) body.first_member_name = (body.members_text || '').split('、')[0] || '';
      try {
        await api.post('/api/projects', { batch_id: ctx.store.batchId, ...body });
        toastOk('成果已创建，状态为「已导入」');
        after && after();
      } catch (e) {
        const issues = (e.extra && e.extra.issues) || [];
        if (issues.length) modal({ title: '基本信息超出届次参数', size: 'wide',
          body: h('div', {}, note(e.message, 'warn'), table({
            compact: true,
            columns: [
              { title: '字段', render: x => x.field },
              { title: '校验要求', render: x => x.reason },
              { title: '当前值', render: x => String(x.value ?? '—') },
            ], rows: issues,
          })) });
        throw new Error(e.message);
      }
    },
  });
}

/* ================= 导入向导 ================= */
import { openImportWizard, openPackageWizard, openMaterialsWizard } from '../flows/projects-import.js';

async function openDetail(ctx, id, after) {
  const body = h('div');
  const m = modal({ title: '成果详情', size: 'xwide', body });
  let tab = 'form';

  async function refresh(hint) {
    clear(body).append(skeleton(3));
    let d;
    try { d = await api.get(`/api/projects/${id}`); }
    catch (e) { clear(body).append(note(`详情加载失败：${e.message}`, 'danger')); toastErr(e.message); return; }
    const p = d.project;
    const titleText = `${p.recommend_seq ?? '—'} · ${p.title}`;
    const hd = m.el.querySelector('.modal-hd h3');
    if (hd) hd.textContent = titleText;
    const items = [
      { key: 'form', label: '完成人与单位' },
      { key: 'basic', label: '基本信息' },
      { key: 'materials', label: '评审材料（两份 PDF）', count: (d.materials || []).length },
      { key: 'tasks', label: '评委', count: (d.tasks || []).length },
      { key: 'trace', label: '日志' },
    ];
    const fill = async (key, host) => {
      tab = key;
      clear(host).append(skeleton(2));
      try {
        if (key === 'form') clear(host).append(summaryFormTab(d));
        else if (key === 'basic') clear(host).append(basicTab(ctx, d, () => { refresh(); after && after(); }, m));
        else if (key === 'materials') clear(host).append(materialsTab(ctx, d, () => { refresh(); after && after(); }));
        else if (key === 'tasks') clear(host).append(tasksTab(ctx, d));
        else clear(host).append(await traceTab(ctx, d));
      } catch (e) { clear(host).append(note(`加载失败：${e.message}`, 'danger')); toastErr(e.message); }
    };
    clear(body).append(tabs(items, fill, tab));
    if (hint) toastOk(hint);
  }
  await refresh();
  return m;
}

/* ---------- 汇总表信息（导入进来的明细：完成人 / 完成单位 / 意见 / 材料条目） ---------- */
/**
 * 七项基本信息统一在「基本信息」页展示与编辑，这一页不再重复一遍——
 * 同一个值出现在两页、其中一页是只读的，管理员改完不知道另一页为什么没变。
 */
function summaryFormTab(d) {
  const host = h('div');
  host.append(note('成果的基本信息（成果名称、单位推荐序号、第一完成人姓名、成果完成人、类别代码、实践检验期、是否为教改项目转化成果）在「基本信息」页查看与修改；这一页是汇总表带进来的明细。'));

  host.append(h('h4', { style: { margin: '16px 0 6px' } }, `完成人（${listOf(d.members).length} 人）`),
    table({ compact: true, sortable: true, rowKey: x => x.id || x.ordinal, columns: [
      { title: '序号', width: '60px', mono: true, sortValue: x => Number(x.ordinal) || 0, render: x => fmtN(x.ordinal, 0) },
      { title: '姓名', width: '140px', sortValue: x => x.name || '', render: x => x.name || '—' },
      { title: '工作单位', width: '220px', sortValue: x => x.work_unit || '', render: x => x.work_unit || '—' },
      { title: '职称', width: '120px', sortValue: x => x.prof_title || '', render: x => x.prof_title || '—' },
      { title: '主要贡献', sortValue: x => x.contribution || '', render: x => x.contribution || '—' },
    ], rows: listOf(d.members), empty: '尚未录入完成人' }));

  host.append(h('h4', { style: { margin: '16px 0 6px' } }, `完成单位（${listOf(d.units).length} 个）`),
    table({ compact: true, sortable: true, rowKey: x => x.id || x.ordinal || x.name, columns: [
      { title: '单位名称', width: '220px', sortValue: x => x.name || '', render: x => x.name },
      { title: '主管部门', width: '140px', sortValue: x => x.competent_dept || '', render: x => x.competent_dept || '—' },
      { title: '联系人', width: '100px', sortValue: x => x.contact || '', render: x => x.contact || '—' },
      { title: '电话', width: '120px', sortValue: x => x.phone || '', render: x => x.phone || '—' },
      { title: '主要贡献', sortValue: x => x.contribution || '', render: x => x.contribution || '—' },
    ], rows: listOf(d.units), empty: '尚未录入完成单位' }));

  // 推荐单位意见不再单列一节：它过去只被导入建成空占位行（界面上永远显示"尚未填写"），
  // 而这一节本来就在申报书 PDF 里，专家与管理员都在材料页看得到
  const mats = listOf(d.materials);
  const have = new Set(mats.map(x => x.kind));
  const missingKinds = kindOrder().filter(k => !have.has(k));
  host.append(h('h4', { style: { margin: '16px 0 6px' } }, '评审材料（两份 PDF）'),
    table({ compact: true, sortable: true, rowKey: 'id', columns: [
      { title: '材料', width: '260px', sortValue: x => x.name || '', render: x => x.name },
      { title: '类型', width: '120px', sortValue: x => KIND_LABEL[x.kind] || x.kind || '', render: x => tag(KIND_LABEL[x.kind] || x.kind, 'plain') },
      { title: '版本数', width: '80px', align: 'right', mono: true, sortValue: x => Number(x.version_count) || 0, render: x => fmtN(x.version_count, 0) },
      { title: '当前文件', width: '140px', sortValue: x => (x.current_version_id ? 1 : 0), render: x => (x.current_version_id ? pill('已有', 'ok') : pill('待上传', 'warn')) },
    ], rows: kindOrder().map(k => mats.find(x => x.kind === k)).filter(Boolean),
      empty: '尚未建立评审材料条目' }),
    missingKinds.length
      ? note(`缺少材料条目：${missingKinds.map(k => KIND_LABEL[k]).join('、')}。`, 'warn')
      : note('两份 PDF 条目齐备', 'ok'));
  return host;
}

/* ---------- 基本信息（就是那七项，清单由服务端字典下发） ---------- */
function basicTab(ctx, d, after, m) {
  const p = d.project;
  const kv = (k, v) => [h('div', { class: 'k' }, k), h('div', {}, v === null || v === undefined || v === '' ? h('span', { class: 'sub' }, '—') : v)];
  const host = h('div');
  const btn = h('button', { class: 'btn primary', onclick: () => editBasic(ctx, p, after) }, '编辑基本信息');
  const show = {
    title: () => h('b', {}, p.title),
    recommend_seq: () => fmtN(p.recommend_seq, 0),
    first_member_name: () => p.first_member_name,
    members_text: () => (p.members_text
      ? h('div', {}, p.members_text, h('span', { class: 'sub' }, `（${listOf(d.members).length || p.members_text.split('、').length} 人）`))
      : null),
    category_code: () => (p.category_code ? `${p.category_code} ${categoryLabel(p.category_code) || ''}`.trim() : null),
    practice_years: () => (p.practice_years == null ? null : `${p.practice_years} 年`),
    is_reform_outcome: () => yn(p.is_reform_outcome),
  };
  host.append(h('div', { class: 'row between' },
    h('div', { class: 'row' }, projTag(p.status),
      p.group ? tag(`评审组：${p.group.name}${p.group.group_seq ? `（组内第 ${p.group.group_seq} 项）` : ''}`, 'blue') : tag('未分组', 'grey'),
      p.is_reform_outcome ? tag('教改转化成果', 'plain') : null),
    btn));
  host.append(h('div', { class: 'kv mt4' },
    ...baseInfoFields().map(f => kv(f.label, (show[f.key] || (() => p[f.key]))()))));
  /* 推荐单位与参与单位不属于基本信息，但它们是材料挂接与回避校验的依据，缺了要能一眼看见 */
  host.append(h('h4', { style: { margin: '16px 0 6px' } }, '材料挂接与回避校验依据'),
    h('div', { class: 'kv' },
      ...kv('推荐单位', p.recommend_unit),
      ...kv('成果参与单位', p.member_units),
      ...kv('完成人明细', listOf(d.members).length ? h('span', { class: 'sub' }, `见「完成人与单位」页，共 ${listOf(d.members).length} 人`) : null)));
  host.append(h('div', { class: 'sub mt4' },
    `评审材料 ${listOf(d.materials).length} / 2 份（申报书与申报书附件）；来源：${p.source === 'import' ? '汇总表导入' : p.source === 'manual' ? '管理员手工新建' : p.source || '—'}；最近更新 ${fmtDT(p.updated_at) || '—'}。`));
  return host;
}

function editBasic(ctx, p, after) {
  formModal({
    title: `编辑基本信息 · ${p.title}`, size: 'wide',
    intro: '受届次参数约束；已汇总锁定后不可修改。成果名称、完成人、类别代码、实践检验期、教改转化之外的事实（详细内容、获奖、推广应用）以申报书 PDF 为准。',
    fields: [
      { name: 'title', label: '成果名称', value: p.title, required: true, colspan: true },
      { name: 'recommend_seq', label: '原始序号', type: 'number', value: p.recommend_seq ?? '', hint: '管理员导入时的全部项目序号，可留空，允许与其他成果重复' },
      { name: 'category_code', label: '类别代码', value: p.category_code || '', placeholder: '01..14',
        hint: categoryLabel(p.category_code) ? `当前：${categoryLabel(p.category_code)}；留空按原类别保留` : '留空表示不改类别' },
      { name: 'first_member_name', label: '第一完成人姓名', value: p.first_member_name || '' },
      { name: 'members_text', label: '成果完成人', value: p.members_text || '', colspan: true, hint: '按「张三、李四、王五」顿号分隔；第一位应与第一完成人一致' },
      { name: 'practice_years', label: '实践检验期（年）', type: 'number', step: '0.1', value: p.practice_years ?? '' },
      { name: 'is_reform_outcome', label: '是否为教改项目转化成果', type: 'checkbox', value: !!p.is_reform_outcome },
      { name: 'recommend_unit', label: '推荐单位（挂接与回避依据）', value: p.recommend_unit || '', colspan: true },
      { name: 'member_units', label: '成果参与单位（回避依据）', value: p.member_units || '', colspan: true, hint: '顿号或逗号分隔' },
    ],
    onSubmit: async v => {
      const body = { ...v };
      if (body.category_code) body.category_code = String(body.category_code).trim();
      else delete body.category_code;   // 留空表示不改类别，避免被后端置空
      body.members_text = normMembers(body.members_text);
      if (!String(body.first_member_name || '').trim()) {
        body.first_member_name = (body.members_text || '').split('、')[0] || '';
      }
      try { await api.patch(`/api/projects/${p.id}`, body); toastOk('基本信息已更新'); after && after(); }
      catch (e) {
        const issues = (e.extra && e.extra.issues) || [];
        if (issues.length) modal({ title: '基本信息超出届次参数', size: 'wide',
          body: h('div', {}, note(e.message, 'warn'), table({
            compact: true,
            columns: [
              { title: '字段', render: x => x.field },
              { title: '校验要求', render: x => x.reason },
              { title: '当前值', render: x => String(x.value ?? '—') },
            ], rows: issues,
          })) });
        throw new Error(e.message);
      }
    },
  });
}

/** 与后端 normMembersText 同口径：分隔符统一成顿号，去空去重名之前的空白 */
function normMembers(raw) {
  return String(raw ?? '').split(/[、,，;；\n]+/).map(s => s.trim()).filter(Boolean).join('、');
}

/* ---------- 材料（仅两份 PDF：申报书 + 申报书附件） ---------- */
function materialsTab(ctx, d, after) {
  const p = d.project;
  const host = h('div');
  const mats = listOf(d.materials);
  /* 删除按钮只在"尚未分发给专家"时露出：评审已开始后界面上改材料走「上传新版本」（触发重评），
     不走删除。注意 removeMaterial 接口本身在评审中仍可用——导入流程的"撤销附件→补挂"依赖它，
     所以这里是 UI 显隐取舍，不是接口级禁令，别在后端补一道挡已分发的闸。 */
  const activeTasks = listOf(d.tasks).filter(t => t.status !== 'replaced');
  const canRemove = activeTasks.length === 0 && !['summarized', 'locked'].includes(p.status);
  const have = new Set(mats.map(x => x.kind));
  const missingKind = kindOrder().filter(k => !have.has(k));
  const noFile = kindOrder().map(k => mats.find(x => x.kind === k))
    .filter(Boolean).filter(x => !x.current_version_id || !Number(x.version_count));

  if (missingKind.length || noFile.length) {
    host.append(note(h('div', {}, h('b', {}, '材料尚未齐备：'),
      missingKind.length ? h('div', {}, `缺少条目 ${missingKind.map(k => KIND_LABEL[k]).join('、')}`) : null,
      noFile.length ? h('div', {}, `${noFile.map(x => x.name).join('、')} 尚无版本文件`) : null), 'warn'));
  } else {
    host.append(note('两份评审材料均已建立且有当前版本文件', 'ok'));
  }
  /* 已分发后删除按钮不露出（见上方 canRemove）：管理员需要知道改材料的完整路径，
     否则只会看到"没有删除按钮"。这里只补操作指引，不改显隐判据与接口。 */
  if (activeTasks.length) {
    host.append(note('该成果已分发给专家：如需更正材料内容，请用「上传新版本」（会触发评委重评）；'
      + '若任务尚未评分，可先在「分组与评委」页收回，再回到本页删除材料条目。'));
  }
  /* 材料被移除后任务状态不会自动变（专家端仍显示已提交），但汇总按 versionSetDrift 判旧分不计入。
     这不是缺陷而是既有口径；界面必须把"为什么分不算"说清楚，否则只剩一张看不懂的表。 */
  if (Number(d.removed_materials) > 0) {
    host.append(note(`该成果已有 ${d.removed_materials} 份材料被移除：若专家任务仍显示「已提交」，`
      + '这些旧分不计入汇总（评审依据已变）。请补挂材料或上传新版本，让相关专家重评后再汇总。', 'warn'));
  }

  host.append(h('div', { class: 'row mb0' },
    h('button', { class: 'btn', onclick: () => addMaterial(ctx, p, after) }, '新增材料条目'),
    h('span', { class: 'sub' }, `共 ${mats.length} 份材料条目`)));

  for (const mat of mats) {
    const vHost = h('div');
    const toggle = h('button', { class: 'btn sm ghost' }, '查看历史版本');
    let loaded = false;
    toggle.onclick = async () => {
      if (loaded) { const hidden = vHost.hidden = !vHost.hidden; toggle.textContent = hidden ? '查看历史版本' : '收起历史版本'; return; }
      clear(vHost).append(skeleton(2));
      try {
        const r = await api.get(`/api/materials/${mat.id}/versions`);
        loaded = true;
        clear(vHost).append(table({
          compact: true, sortable: true, rowKey: 'id',
          columns: [
            { title: '版本', width: '60px', mono: true, sortValue: v => Number(v.ver_no) || 0, render: v => `v${v.ver_no}` },
            { title: '文件名', sortValue: v => v.file_name || '', render: v => h('div', {}, v.file_name, v.is_current ? h('span', { class: 'tag ok', style: { marginLeft: '6px' } }, '当前版') : null) },
            { title: '大小', width: '84px', align: 'right', mono: true, sortValue: v => Number(v.size_bytes) || 0, render: v => fmtSize(v.size_bytes) },
            { title: '变更性质', width: '96px', sortValue: v => v.change_type || '', render: v => tag(CHANGE_LABEL[v.change_type] || v.change_type, CHANGE_CLS[v.change_type] || 'grey') },
            { title: '说明', sortValue: v => v.change_note || '', render: v => v.change_note || '—' },
            { title: '上传时间', width: '130px', sortValue: v => v.created_at || '', render: v => fmtDT(v.created_at) },
            { title: '操作', width: '176px', render: v => h('div', { class: 'ops' },
              h('button', { class: 'btn sm', onclick: () => previewVersion(v) }, '预览'),
              v.is_current ? null : h('button', { class: 'btn sm ghost', onclick: () => revert(ctx, mat, v, after) }, '恢复为此版')) },
          ],
          rows: r.versions || [], empty: '该材料尚无版本，请上传文件',
        }));
        toggle.textContent = '收起历史版本';
      } catch (e) { clear(vHost).append(note(`版本加载失败：${e.message}`, 'danger')); toastErr(e.message); }
    };
    host.append(h('div', { style: { border: '1px solid var(--line)', borderRadius: '8px', padding: '12px 14px', marginTop: '12px' } },
      h('div', { class: 'row between' },
        h('div', { class: 'row' }, h('b', {}, mat.name), tag(KIND_LABEL[mat.kind] || mat.kind, 'plain'),
          mat.current_version_id ? pill('已有当前版', 'ok') : pill('待上传', 'warn'),
          h('span', { class: 'sub' }, `${mat.version_count} 个版本`)),
        h('div', { class: 'row' },
          mat.current_version_id
            ? h('button', { class: 'btn sm primary', onclick: () => previewVersion({ id: mat.current_version_id }) }, '预览当前版')
            : null,
          toggle, h('button', { class: 'btn sm', onclick: () => uploadVersion(ctx, mat, after) }, '上传新版本'),
          canRemove ? h('button', { class: 'btn sm danger', onclick: () => removeMaterialEntry(mat, p, after) }, '删除') : null)),
      vHost));
  }
  return host;
}

/** 删除"尚未分发"的材料条目：软删除，历史版本保留，重新导入同名材料可恢复 */
async function removeMaterialEntry(mat, p, after) {
  if (!await confirmBox({ title: '删除材料', danger: true, okText: '确认删除',
    message: `将从成果「${p.title}」的材料清单中移除「${mat.name}」。`,
    detail: '仅"尚未分发给专家"的材料可以删除。删除后不再出现在专家评审页；历史版本仍保留在库中，重新导入同名材料可恢复。' })) return;
  try {
    await api.post(`/api/materials/${mat.id}/remove`, { reason: '管理员删除未分发材料' });
    toastOk('材料已删除');
    after && after();
  } catch (e) {
    if (e.status === 409) modal({ title: '不能删除', body: note(e.message, 'warn') });
    toastErr(e.message);
  }
}

function uploadVersion(ctx, mat, after) {
  const fileIn = h('input', { type: 'file', accept: '.pdf' });
  const noteIn = h('textarea', { rows: 3, placeholder: '本次更新内容说明' });
  let type = 'supplement';
  const radio = v => h('input', { type: 'radio', name: `chg-${mat.id}`, value: v, checked: type === v, onchange: () => { type = v; } });
  const err = h('div', { class: 'err-text' });
  const m = modal({
    title: `上传新版本 · ${mat.name}`, size: 'wide',
    body: h('div', {},
      h('div', { class: 'field' },
        h('label', {}, '补充附件'),
        h('label', { class: 'check' }, radio('supplement'), '增加附件或补充说明，实质内容未变，不触发重评。')),
      h('div', { class: 'field' },
        h('label', {}, '实质修改'),
        h('label', { class: 'check' }, radio('substantive'), '成果正文、数据或结论发生变化。',
          h('b', { style: { color: 'var(--danger)' } }, '已提交评分的专家将全部置为「需重评」，历史分数保留并与新分数同时展示。'))),
      h('div', { class: 'field' }, h('label', {}, '材料文件（PDF）'), fileIn),
      h('div', { class: 'field' }, h('label', {}, '更新说明'), noteIn),
      err),
    footer: h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => m.close() }, '取消'),
      h('button', { class: 'btn primary', onclick: async e => {
        const f = fileIn.files[0];
        if (!f) { err.textContent = '请选择材料文件'; return; }
        if (!noteIn.value.trim()) { err.textContent = '请填写更新说明'; return; }
        if (type === 'substantive' && !await confirmBox({ title: '确认为实质修改', danger: true, okText: '确认上传',
          message: '实质修改会触发已提交专家重评，评审进度将回退。', detail: '请确认材料内容确已发生变化' })) return;
        const btn = e.target; btn.disabled = true;
        try {
          const fd = new FormData();
          fd.append('file', f);
          fd.append('change_type', type);
          fd.append('note', noteIn.value.trim());
          const r = await api.form(`/api/materials/${mat.id}/versions`, fd);
          const rc = (r.recheck && r.recheck.count) || 0;
          if (rc > 0) toast(`材料已更新，已触发 ${rc} 位专家重评`, 'warn', 5200);
          else toastOk(r.notice || `已生成 v${r.ver_no}`);
          m.close();
          after && after();
        } catch (er) { err.textContent = er.message; toastErr(er.message); }
        finally { btn.disabled = false; }
      } }, '上传')) });
}

function addMaterial(ctx, p, after) {
  const kindSel = h('select', {}, ...kindOrder().map(k => h('option', { value: k }, KIND_LABEL[k])));
  const nameIn = h('input', { type: 'text', value: KIND_LABEL.application });
  kindSel.addEventListener('change', () => { nameIn.value = KIND_LABEL[kindSel.value] || nameIn.value; });
  formModal({
    title: '新增材料条目',
    intro: '评审材料仅两份 PDF：申报书与申报书附件',
    fields: [
      { name: 'kind', label: '材料类型', type: 'custom', node: kindSel, required: true },
      { name: 'name', label: '材料名称', type: 'custom', node: nameIn, colspan: true, required: true,
        hint: '一般与类型同名' },
    ],
    submitText: '建立材料条目',
    onSubmit: async () => {
      const kind = kindSel.value, name = String(nameIn.value || '').trim();
      if (!['application', 'annex'].includes(kind)) throw new Error('评审材料只能是申报书或申报书附件');
      if (!name) throw new Error('请填写材料名称');
      try {
        await api.post('/api/materials', { project_id: p.id, kind, name });
        toastOk('材料条目已建立');
        after && after();
      } catch (e) { toastErr(e.message); throw new Error(e.message); }
    },
  });
}

function revert(ctx, mat, v, after) {
  formModal({
    title: `恢复为 v${v.ver_no} · ${mat.name}`,
    intro: `将以 v${v.ver_no} 内容新建版本，不改写历史`,
    fields: [
      { name: 'change_type', label: '本次恢复的变更性质', type: 'select', required: true, value: 'substantive',
        options: [{ value: 'supplement', label: '补充附件（不触发重评）' }, { value: 'substantive', label: '实质修改（已提交专家置为需重评）' }] },
      { name: 'note', label: '恢复原因', required: true, colspan: true, placeholder: '如：v3 版数据有误，回退至 v1' },
    ],
    submitText: '确认恢复',
    onSubmit: async x => {
      try {
        const r = await api.post(`/api/materials/${mat.id}/revert`, { ver_no: v.ver_no, change_type: x.change_type, note: x.note });
        const rc = (r.recheck && r.recheck.count) || 0;
        if (rc > 0) toast(`已恢复为 v${r.ver_no}，并触发 ${rc} 位专家重评`, 'warn', 5200);
        else toastOk(`已以 v${v.ver_no} 内容生成 v${r.ver_no}`);
        after && after();
      } catch (e) { toastErr(e.message); throw new Error(e.message); }
    },
  });
}

async function previewVersion(v) {
  let t;
  try { t = await api.get(`/api/materials/versions/${v.id}/preview-token`); }
  catch (e) { toastErr(e.message); return; }
  if (t.need_pdf) { askPdf(v, t); return; }
  if (!t.inline) { toast(`该格式（.${t.ext}）不支持在线预览，请打包后线下查看`, 'warn'); return; }
  if (!openPreview(t.preview_url, t.file_name || '材料预览')) toast('已在当前页内打开预览（新窗口被拦截）', 'warn', 3600);
}

function askPdf(v, t) {
  const fileIn = h('input', { type: 'file', accept: '.pdf' });
  const err = h('div', { class: 'err-text' });
  const m = modal({
    title: '需要 PDF 预览伴生文件',
    body: h('div', {},
      note(`本版本为 .${v.ext || t.ext}，请上传同内容 PDF；原件与版本链不受影响`),
      h('div', { class: 'field' }, h('label', {}, 'PDF 文件'), fileIn), err),
    footer: h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => m.close() }, '取消'),
      h('button', { class: 'btn primary', onclick: async () => {
        const f = fileIn.files[0];
        if (!f) { err.textContent = '请选择 PDF 文件'; return; }
        const fd = new FormData(); fd.append('file', f);
        try {
          await api.form(`/api/materials/versions/${v.id}/preview-file`, fd);
          m.close(); toastOk('预览文件已挂载');
          previewVersion(v);
        } catch (e) { err.textContent = e.message; }
      } }, '上传并预览')),
  });
}

/* ---------- 评委 ---------- */
function tasksTab(ctx, d) {
  const rows = listOf(d.tasks);
  const staleByRemoved = Number(d.removed_materials) > 0
    && rows.some(t => ['submitted', 'resubmitted'].includes(t.status));
  return h('div', {},
    staleByRemoved ? note(`有 ${d.removed_materials} 份材料已被移除，下面这些"已提交"任务的旧分不计入汇总；`
      + '补挂材料或上传新版本后需重评。', 'warn') : null,
    table({
      compact: true, sortable: true, rowKey: 'id',
      columns: [
        { title: '专家', sortValue: t => t.expert_name || '', render: t => t.expert_name },
        { title: '单位', sortValue: t => t.org_name || '', render: t => t.org_name || '—' },
        { title: '分配方式', sortValue: t => ASSIGN_LABEL[t.assign_method] || t.assign_method || '', render: t => ASSIGN_LABEL[t.assign_method] || t.assign_method },
        { title: '分配时间', sortValue: t => t.assigned_at || '', render: t => fmtDT(t.assigned_at) },
        { title: '状态', sortValue: t => t.status || '', render: t => tag(TASK_LABEL[t.status] || t.status, TASK_CLS[t.status] || 'grey') },
      ], rows, empty: '该成果尚未分配评委',
    }),
    h('div', { class: 'row mt4' },
      h('button', { class: 'btn sm', onclick: () => ctx.go('assign', { tab: 'groups' }) }, '前往按组派发'),
      h('button', { class: 'btn sm ghost', onclick: () => ctx.go('assign', { tab: 'matrix' }) }, '矩阵核对与个别微调')));
}

/* ---------- 日志 ---------- */
async function traceTab(ctx, d) {
  const host = h('div');
  const r = await api.get(`/api/audit/trace/project/${d.project.id}`);
  const rows = (r.trace || []).slice().reverse();
  if (!rows.length) return empty('该成果暂无操作留痕');
  return h('div', {},
    note(`共 ${rows.length} 条留痕，按时间倒序。`),
    h('div', { class: 'timeline' }, ...rows.map(a => h('div', { class: 'ev' },
      h('div', {}, `${a.actor_name || a.actor_role || '系统'} · ${auditActionLabel(a.action)}`,
        a.object_label ? h('span', { class: 'sub' }, `（${a.object_label}）`) : null),
      h('div', { class: 't' }, fmtDT(a.created_at))))));
}
