/** 操作日志：关键操作全程留痕，可按届次/操作人/对象类型/动作检索并导出 */
import { api } from '../api.js';
import { h, card, table, tag, note, fmtDT, toast, toastErr, modal, pager, debounce, clear, put } from '../ui.js';
import { auditActionLabel, auditObjectLabel } from '../domain.js';

export const title = '操作日志';

/** 角色文案只在日志页出现一处，且与登录态绑定，留在界面层；动作与对象的中文由服务端字典下发（见 domain.js） */
const ROLE_LABEL = { admin: '管理员', expert: '评审专家', system: '系统' };
const actionLabel = auditActionLabel;
const objectLabel = auditObjectLabel;

export async function render(ctx) {
  const wrap = h('div');
  const q = { batch_id: ctx.store.batchId || '', actor_id: '', object_type: '', action: '', from: '', to: '', page: 1, size: 50 };
  const listHost = h('div');

  let dict = { actions: [], object_types: [], actors: [] };
  try { dict = await api.get('/api/audit/actions'); }
  catch (e) { toastErr(e.message); }

  const actionEl = h('input', { type: 'search', placeholder: '动作关键字，如 assign', style: { width: '190px' } });
  actionEl.addEventListener('input', debounce(() => { q.action = actionEl.value.trim(); q.page = 1; refresh(); }, 320));
  const batchEl = h('select', { style: { width: '240px' }, onchange: e => { q.batch_id = e.target.value; q.page = 1; refresh(); } },
    h('option', { value: '' }, '全部届次'), ...(ctx.store.batches || []).map(b => h('option', { value: b.id, selected: b.id === q.batch_id }, `${b.year} · ${b.name}`)));
  const actorEl = h('select', { style: { width: '170px' }, onchange: e => { q.actor_id = e.target.value; q.page = 1; refresh(); } },
    h('option', { value: '' }, '全部操作人'), ...(dict.actors || []).map(a => h('option', { value: a.id }, `${a.name}（${ROLE_LABEL[a.role] || a.role}）`)));
  const objEl = h('select', { style: { width: '160px' }, onchange: e => { q.object_type = e.target.value; q.page = 1; refresh(); } },
    h('option', { value: '' }, '全部对象类型'), ...(dict.object_types || []).map(t => h('option', { value: t }, objectLabel(t))));
  const fromEl = h('input', { type: 'date', style: { width: '160px' }, onchange: e => { q.from = e.target.value; q.page = 1; refresh(); } });
  /* q.to 只存纯日期，' 23:59:59' 由 buildQuery 在查询/导出时各补一次，
     免得输入时拼一遍、刷新时又拼一遍，而导出拿了没拼过的原值。 */
  const toEl = h('input', { type: 'date', style: { width: '160px' }, onchange: e => { q.to = e.target.value; q.page = 1; refresh(); } });

  /** 快捷时间档：查日志的人几乎总是从"今天/这一周"开始，不该先让他自己算日期 */
  const dayStr = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const quick = (label, days, today = false) => h('button', {
    class: 'btn sm ghost', onclick: () => {
      const now = new Date();
      /* "今天"和"全部"以前都传 days=0，结果都查成了全部；今天要两端都落在当天，全部才是双空 */
      q.from = today ? dayStr(now) : (days === 0 ? '' : dayStr(new Date(now.getTime() - days * 86400000)));
      q.to = today ? dayStr(now) : '';
      fromEl.value = q.from; toEl.value = q.to; q.page = 1; refresh();
    },
  }, label);
  const quickRow = h('div', { class: 'row', style: { gap: '4px' } },
    quick('今天', 0, true), quick('近 3 天', 2), quick('近 7 天', 6), quick('近 30 天', 29), quick('全部', 0));
  /** 动作分布由服务端按整个筛选条件统计（不是当前这一页），点一下即把该动作填进筛选 */
  const facetHost = h('div', { class: 'row', style: { gap: '6px', flexWrap: 'wrap' } });

  wrap.append(card(null, h('div', { class: 'col', style: { gap: '10px' } },
    h('div', { class: 'row between' },
      h('div', { class: 'row' }, batchEl, actorEl, objEl, actionEl,
        h('span', { class: 'row', style: { gap: '4px' } }, fromEl, h('span', { class: 'sub' }, '至'), toEl),
        h('button', { class: 'btn', onclick: () => {
          q.batch_id = ''; q.actor_id = actorEl.value = ''; q.object_type = objEl.value = ''; q.action = actionEl.value = '';
          q.from = fromEl.value = ''; q.to = toEl.value = ''; q.page = 1; refresh();
        } }, '重置条件')),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary sm', onclick: () => exportAudit() }, '导出操作日志'))),
    /* 摘要条：这批筛选结果一共做了什么、跨了多长时间；点一个动作就等于按它筛 */
    h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap' } }, facetHost, quickRow))));
  wrap.append(listHost);
  refresh();
  return wrap;

  function paintFacet(f) {
    clear(facetHost);
    const acts = (f?.actions || []).slice(0, 6);
    if (!acts.length) { facetHost.append(h('span', { class: 'sub' }, '当前筛选条件下暂无留痕')); return; }
    const span = f.first_at && f.last_at && f.first_at !== f.last_at ? `${fmtDT(f.first_at)} — ${fmtDT(f.last_at)}` : '';
    /* 同上：数组不是 Node，原生 append 会把它 String() 成 [object HTMLSpanElement],… 印到界面上 */
    put(facetHost, h('span', { class: 'sub' }, '这批记录都在做什么：'),
      ...acts.map(a => h('button', { class: 'btn sm ghost', title: `只看 ${a.action}`,
        onclick: () => { actionEl.value = a.action; q.action = a.action; q.page = 1; refresh(); } },
        `${actionLabel(a.action)} ${a.count}`)),
      span ? h('span', { class: 'sub' }, `时间跨度 ${span}`) : null);
  }

  /** 刷新与导出共用一份筛选：结束时刻在这里补一次，两处口径一致 */
  function buildQuery() {
    const query = { batch_id: q.batch_id, actor_id: q.actor_id, object_type: q.object_type, action: q.action };
    if (q.from) query.from = q.from;
    if (q.to) query.to = `${q.to} 23:59:59`;
    return query;
  }

  async function refresh() {
    const query = { ...buildQuery(), page: q.page, size: q.size };
    listHost.replaceChildren(card('操作记录', h('div', { class: 'skel' })));
    try {
      const d = await api.get('/api/audit', query);
      const rows = d.logs || [];
      paintFacet(d.facets);
      listHost.replaceChildren(card(`操作记录（共 ${d.total} 条）`, table({
        compact: true, rows, empty: q.batch_id
          ? '当前届次暂无留痕记录'
          : '没有符合条件的操作记录',
        columns: [
          { title: '时间', nowrap: true, render: r => fmtDT(r.created_at) },
          { title: '操作人', nowrap: true, render: r => h('div', { class: 'row', style: { gap: '4px' } },
            r.actor_name || (r.actor_role === 'system' ? '系统' : '—'),
            tag(ROLE_LABEL[r.actor_role] || r.actor_role || '未知角色', r.actor_role === 'system' ? 'grey' : 'blue')) },
          /* 一句话摘要排在最前：管理员顺着读就知道发生了什么，不用自己拼 detail 的键值对。
             服务端没给摘要（老数据/未登记的 detail 结构）时退回原来的键值写法，绝不空着。 */
          { title: '做了什么', render: r => h('div', {}, h('span', {}, r.summary || brief(r.detail) || actionLabel(r.action)),
            h('div', { class: 'sub mono' }, r.action)) },
          { title: '对象类型', nowrap: true, render: r => objectLabel(r.object_type) },
          { title: '对象', render: r => r.object_label || (r.object_id ? String(r.object_id).slice(0, 8) : '—') },
          { title: '', render: r => h('div', { class: 'ops' }, h('button', { class: 'btn sm ghost', onclick: () => showDetail(r) }, '查看')) },
        ],
        onRow: r => showDetail(r),
      }), { sub: `第 ${d.page} 页 · 每页 ${d.size} 条 · 当前筛选命中 ${d.total} 条` }),
      pager({ page: d.page, size: d.size, total: d.total, onPage: p => { q.page = p; refresh(); } }));
    } catch (e) {
      listHost.replaceChildren(card('操作记录', note(`日志查询失败：${e.message}`, 'danger')));
      toastErr(e.message);
    }
  }

  function brief(detail) {
    if (!detail || typeof detail !== 'object') return '';
    const keys = Object.keys(detail);
    if (!keys.length) return '';
    const parts = keys.slice(0, 4).map(k => {
      const v = detail[k];
      const s = Array.isArray(v) ? `[${v.length} 项]` : typeof v === 'object' && v !== null ? '{…}' : String(v);
      return `${k}=${s.length > 28 ? s.slice(0, 28) + '…' : s}`;
    });
    return parts.join(' · ') + (keys.length > 4 ? ` 等 ${keys.length} 项` : '');
  }

  function showDetail(r) {
    const json = JSON.stringify(r.detail ?? {}, null, 2);
    const m = modal({ title: `${actionLabel(r.action)} · ${fmtDT(r.created_at)}`, size: 'wide',
      body: h('div', {},
        h('div', { class: 'kv', style: { marginBottom: '12px' } },
          h('span', { class: 'k' }, '操作人'), h('span', {}, `${r.actor_name || '系统'}（${ROLE_LABEL[r.actor_role] || r.actor_role || '—'}）`),
          h('span', { class: 'k' }, '动作代码'), h('span', { class: 'mono' }, r.action),
          h('span', { class: 'k' }, '对象'), h('span', {}, `${objectLabel(r.object_type)} · ${r.object_label || r.object_id || '—'}`),
          h('span', { class: 'k' }, '对象 ID'), h('span', { class: 'mono' }, r.object_id || '—'),
          h('span', { class: 'k' }, '届次'), h('span', { class: 'mono' }, batchName(r.batch_id)),
          h('span', { class: 'k' }, '来源 IP'), h('span', { class: 'mono' }, r.ip || '—'),
          h('span', { class: 'k' }, '记录 ID'), h('span', { class: 'mono' }, r.id)),
        h('pre', { style: { margin: '0', padding: '12px', background: 'var(--muted-bg)', border: '1px solid var(--line)', borderRadius: '6px', fontSize: '13px', lineHeight: '1.7', whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, json)),
      footer: h('div', { class: 'row between' },
        r.object_id ? h('button', { class: 'btn', onclick: () => openTrace(r, m) }, '查看该对象全部轨迹') : h('span', {}),
        h('div', { class: 'row' },
          r.object_type === 'project' && r.object_id ? h('button', { class: 'btn', onclick: () => ctx.go('projects', { id: r.object_id }) }, '打开成果') : null,
          r.object_type === 'account' && r.object_id ? h('button', { class: 'btn', onclick: () => ctx.go('experts') }, '打开专家管理') : null,
          h('button', { class: 'btn primary', onclick: () => m.close() }, '关闭'))) });
  }

  function batchName(id) {
    if (!id) return '不限届次';
    const b = (ctx.store.batches || []).find(x => x.id === id);
    return b ? `${b.year} · ${b.name}` : id;
  }

  async function openTrace(r, fromDlg) {
    try {
      const d = await api.get(`/api/audit/trace/${encodeURIComponent(r.object_type)}/${encodeURIComponent(r.object_id)}`);
      /* 详情弹层可能已经被关掉（Esc/点遮罩），这时再弹一层轨迹窗口就成了幽灵弹层 */
      if (fromDlg && !fromDlg.el.isConnected) return;
      const rows = d.trace || [];
      const m = modal({ title: `对象轨迹：${objectLabel(r.object_type)} · ${r.object_label || String(r.object_id).slice(0, 10)}`, size: 'wide',
        body: h('div', {},
          note(`共 ${rows.length} 条`),
          rows.length ? h('div', { class: 'timeline' }, ...rows.map(x => h('div', { class: 'ev' },
            h('div', {}, `${x.actor_name || '系统'} · ${actionLabel(x.action)}`),
            h('div', { class: 'sub' }, brief(x.detail_json ? safeParse(x.detail_json) : x.detail)),
            h('div', { class: 't' }, fmtDT(x.created_at))))) : h('div', { class: 'empty' }, '该对象暂无留痕记录')),
        footer: h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: () => m.close() }, '关闭')) });
    } catch (e) { toastErr(e.message); }
  }

  function safeParse(s) { try { return JSON.parse(s); } catch { return {}; } }

  async function exportAudit() {
    /* 导出必须与屏幕上的筛选同一口径：另起一份只带届次/操作人/对象类型，
       会让"近 7 天 + 某动作"筛出的结果导出成全部日志。日期同样经 buildQuery 补结束时刻。 */
    const query = buildQuery();
    toast('已开始下载');
    try { await api.download('/api/export/audit', query); }
    catch (e) { toastErr(e.message); }
  }
}
