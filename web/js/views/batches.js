/** 届次与参数：届次列表 / 届次参数 / 评分表 / 时间节点与状态 */
import { api } from '../api.js';
import { h, card, table, pill, note, fmtDT, fmtN, toast, toastOk, toastErr, modal, formModal, confirmBox, tabs, skeleton, clear } from '../ui.js';
import { BATCH_LABEL, batchChain, batchNext } from '../domain.js';

export const title = '届次与参数';

const LEVELS = ['校级', '省级', '国家级'];
const statusLabel = s => BATCH_LABEL[s] || s || '—';
const nextOf = s => batchNext(s);
/**
 * 建议默认值来自服务端（/api/batches/param-defs 的 presets = PARAM_PRESETS）。
 * 界面原先自己抄了一份数字做输入框提示，改后端预设忘了改这里，提示就会把管理员往错值上带。
 */
let PARAM_SUGGEST = {};
/**
 * 展示分组清单：只决定届次设置页「常用 / 高级」两档的呈现顺序，不是业务规则。
 * 评委数上下限、每位专家最多评审成果数、每个成果最少评委数已从系统中取消，
 * 后端不再提供这几项，故此处也不再列出。
 */
const COMMON_PARAM_KEYS = [
  'group_min_projects', 'group_max_projects',
  'material_max_mb', 'material_allowed_ext',
  'summary_strategy', 'summary_drop_high', 'summary_drop_low', 'summary_missing_policy', 'summary_overdue_policy',
];
/** 区分度规则：基于每位专家各成果总分的极差 / 标准差 / 同档占比（per_indicator_max_ratio 已废弃，不再出现） */
/**
 * 区分度规则的中文名、提示语与默认阈值一律来自服务端（GET /api/batches/:id/templates 的
 * rule_defs 与 defaults）。这里不再抄一份：抄了就会出现"界面写 6 分、服务端默认 10 分"这种两套口径。
 */
const toInputDT = s => (s ? String(s).slice(0, 16).replace(' ', 'T') : '');
const fromInputDT = s => (s ? String(s).replace('T', ' ') + (String(s).length <= 16 ? ':00' : '') : '');

export async function render(ctx, params) {
  const wrap = h('div');
  let batches = [];
  try {
    const d = await api.get('/api/batches');
    batches = d.batches || [];
    if (d.auto_advanced?.length) toast(`系统已自动推进 ${d.auto_advanced.length} 个届次阶段`, 'ok', 4200);
  } catch (e) { toastErr(e.message); wrap.append(note(`届次列表加载失败：${e.message}`, 'danger')); return wrap; }

  const bid = params.id || ctx.store.batchId || batches[0]?.id || '';
  const batch = batches.find(b => b.id === bid);
  const TABS = ['list', 'params', 'template'];
  const initial = params.tab === 'timeline' ? 'params' : (TABS.includes(params.tab) ? params.tab : 'list');

  wrap.append(h('div', { class: 'row between', style: { marginBottom: '10px' } },
    h('div', { class: 'sub' }, batch
      ? `配置对象：${batch.year} · ${batch.name} · 当前状态「${statusLabel(batch.status)}」`
      : '尚未选择届次'),
    h('div', { class: 'row' },
      batch && batch.id !== ctx.store.batchId ? h('button', { class: 'btn sm', onclick: () => ctx.setBatch(batch.id) }, '设为当前届次') : null)));

  function open(tab) { ctx.go('batches', { id: bid, tab }); }

  /* ---------------- Tab 1：届次列表 ---------------- */
  async function listView() {
    const node = h('div');
    node.append(card('届次列表', table({
      sortable: true, rowKey: 'id',
      columns: [
        { title: '年份', sortValue: b => Number(b.year) || 0, key: 'year', mono: true, nowrap: true },
        { title: '编号', key: 'code', mono: true, nowrap: true },
        { title: '届次名称', sortValue: b => b.name || '', render: b => h('div', {}, h('b', {}, b.name), b.id === ctx.store.batchId ? pill('当前', 'blue') : null) },
        { title: '级别', key: 'level', nowrap: true },
        { title: '状态', sortValue: b => b.status || '', render: b => pill(statusLabel(b.status), b.status === 'reviewing' ? 'warn' : b.status === 'archived' ? 'grey' : 'blue') },
        { title: '评审起止', nowrap: true, sortValue: b => b.review_start || '', render: b => `${fmtDT(b.review_start)} ~ ${fmtDT(b.review_end)}` },
        { title: '成果数', mono: true, align: 'right', sortValue: b => Number(b.project_count) || 0, render: b => b.project_count },
        { title: '分组数', mono: true, align: 'right', sortValue: b => Number(b.group_count) || 0, render: b => b.group_count },
        { title: '专家数', mono: true, align: 'right', sortValue: b => Number(b.expert_count) || 0, render: b => b.expert_count },
        { title: '快照数', mono: true, align: 'right', sortValue: b => Number(b.snapshot_count) || 0, render: b => `${b.snapshot_count}${b.locked_count ? `（锁定 ${b.locked_count}）` : ''}` },
        { title: '操作', render: b => h('div', { class: 'ops' },
          h('button', { class: 'btn sm primary', onclick: () => ctx.go('batches', { id: b.id, tab: 'params' }) }, '设置'),
          h('button', { class: 'btn sm ghost', onclick: () => ctx.go('batches', { id: b.id, tab: 'template' }) }, '评分表'),
          h('button', { class: 'btn sm', onclick: () => advance(b) }, '推进状态'),
          h('button', { class: 'btn sm danger', onclick: () => removeBatch(b) }, '删除')) },
      ],
      rows: batches,
      empty: '尚无届次，请先新建届次',
    }), {
      actions: h('button', { class: 'btn primary sm', onclick: () => createBatch() }, '新建届次'),
      sub: '共 ' + batches.length + ' 个届次',
    }));
    return node;
  }

  function createBatch() {
    formModal({
      title: '新建届次', size: 'wide',
      intro: '届次编号全局唯一',
      fields: [
        { name: 'year', label: '届次年份', type: 'number', required: true, min: 2000, max: 2100, step: 1, placeholder: '如 2027' },
        { name: 'code', label: '届次编号', required: true, placeholder: '如 JXCG2027' },
        { name: 'level', label: '评审级别', type: 'select', required: true, options: LEVELS, value: '校级' },
        { name: 'name', label: '届次名称', required: true, colspan: true, placeholder: '如 2027年某某大学高等教育（本科）教学成果奖' },
        { name: 'review_start', label: '评审开始时间', type: 'datetime' },
        { name: 'review_end', label: '评审截止时间', type: 'datetime', hint: '开启评审前必须填写截止时间' },
      ],
      submitText: '创建届次',
      onSubmit: async v => {
        const r = await api.idem('/api/batches', {
          year: Number(v.year), code: v.code, name: v.name, level: v.level,
          review_start: fromInputDT(v.review_start), review_end: fromInputDT(v.review_end),
        });
        toastOk('届次已创建');
        ctx.go('batches', { id: r.id, tab: 'params' });
      },
    });
  }

  function advance(b) {
    const next = nextOf(b.status);
    if (!next.length) { toast(`届次「${b.name}」当前为「${statusLabel(b.status)}」，已是终态，无可推进的目标状态`, 'warn'); return; }
    formModal({
      title: '推进届次状态',
      intro: `当前状态：${statusLabel(b.status)}`,
      fields: [{ name: 'to', label: '目标状态', type: 'select', required: true, placeholder: '请选择目标状态',
        options: next.map(s => ({ value: s, label: statusLabel(s) })),
        hint: b.status === 'draft' ? '开启评审需先启用评分表模板并设置评审截止时间' : '' }],
      submitText: '确认推进',
      onSubmit: async v => {
        try {
          await api.idem(`/api/batches/${b.id}/status`, { to: v.to });
          toastOk(`届次状态已更新为「${statusLabel(v.to)}」`);
          ctx.reload();
        } catch (e) {
          if (e.status === 409) {
            if (await confirmBox({ title: '需要管理员确认', message: e.message, okText: '强制推进', danger: true,
              detail: '强制推进将绕过完整性校验，后果由操作人承担。' })) {
              await api.idem(`/api/batches/${b.id}/status`, { to: v.to, force: true });
              toastOk(`届次状态已强制更新为「${statusLabel(v.to)}」`);
              ctx.reload();
              return;
            }
            throw new Error('已取消推进');
          }
          throw e;
        }
      },
    });
  }

  /* ---------------- 删除届次：影响面预检 + 多轮确认 ----------------
   * 无业务数据的届次 1 轮即可删；只要沾了成果 / 分组 / 任务 / 评分 / 材料 / 快照，
   * 必须走完 3 轮确认（删除范围 → 各专家连带信息 → 输入届次编号并勾选承认）。
   * 服务端还会独立复核确认串与承认标记，前端绕过无效。
   */
  async function removeBatch(b) {
    let imp;
    try { imp = await api.get(`/api/batches/${b.id}/impact`); }
    catch (e) { toastErr(e.message); return; }

    const rounds = Number(imp.confirm_rounds) || 3;
    const last = rounds - 1;
    let step = 0;
    let busy = false;
    let closed = false;
    const codeIn = h('input', { type: 'text', autocomplete: 'off', placeholder: imp.needs_code ? `请输入届次编号 ${b.code}` : '本届次无需输入编号' });
    const ackBox = h('input', { type: 'checkbox' });
    const lockedBox = h('input', { type: 'checkbox' });
    const liveBox = h('input', { type: 'checkbox' });

    const head = h('div', { class: 'note warn' });
    const bodyEl = h('div');
    const foot = h('div', { class: 'row end' });
    const m = modal({ title: `删除届次 · 共 ${rounds} 轮确认`, size: 'wide', body: h('div', {}, head, bodyEl), footer: foot,
      onClose: () => { if (!closed) toast('已取消删除，届次与其中全部数据保持不变', 'warn'); } });

    function stepHead() {
      clear(head);
      head.append(h('b', {}, `第 ${step + 1} / ${rounds} 轮：`),
        step === 0 ? `即将删除届次「${b.year} ${b.name}」（编号 ${b.code}，状态 ${statusLabel(b.status)}）`
          : step === 1 ? '这些专家在本届次的全部相关信息会被连带清除，且不可恢复'
            : '最后确认：输入届次编号并勾选承认');
      if (imp.has_data) head.append(h('div', {}, `该届次已有业务数据（${imp.counts.project} 个成果 · ${imp.counts.task_active} 项在派任务 · ${imp.counts.submitted} 份有效评分），删除后无法找回。`));
      else head.append(h('div', {}, '该届次尚无业务数据，可直接删除。'));
    }

    function summaryTable() {
      if (!imp.lines.length) return h('div', { class: 'sub' }, '除届次本身、届次参数与评分表骨架外，没有其他数据。');
      return table({ compact: true, rowKey: 'label', columns: [
        { title: '连带删除内容', key: 'label' },
        { title: '数量', align: 'right', mono: true, render: x => String(x.value) },
        { title: '补充', render: x => x.extra || '—' },
      ], rows: imp.lines });
    }

    function expertTable() {
      if (!imp.experts.length) return h('div', { class: 'sub' }, '尚未有专家被分配到该届次，无专家侧影响。');
      return h('div', {},
        h('div', { class: 'sub', style: { marginBottom: '6px' } },
          `涉及 ${imp.experts.length} 位专家。下表「其他届次在评任务」列出的数据不受影响；本届次内的任务、草稿、已提交评分、单项明细、材料访问记录、站内提醒、回避校验留痕全部清除。`),
        table({ compact: true, rowKey: 'expert_id', columns: [
          { title: '专家', render: e => h('div', {}, h('b', {}, e.name), h('div', { class: 'sub mono' }, e.login_name)) },
          { title: '本届次在派任务', align: 'right', mono: true, render: e => e.active_count },
          { title: '本届次任务合计', align: 'right', mono: true, render: e => e.task_count },
          { title: '本届次已提交评分', align: 'right', mono: true, render: e => e.submission_count },
          { title: '其他届次在评任务（不受影响）', align: 'right', mono: true, render: e => e.other_batch_tasks },
        ], rows: imp.experts }));
    }

    function finalBlock() {
      const line = (box, text) => h('div', { style: { marginTop: '10px' } }, h('label', { class: 'check' }, box, h('span', {}, text)));
      return h('div', {},
        imp.needs_code
          ? h('div', { class: 'field' }, h('label', {}, `请输入届次编号「${b.code}」以确认`), codeIn)
          : h('div', { class: 'sub' }, '本届次为草稿且无业务数据，无需输入编号。'),
        line(ackBox, '我确认已了解：删除后该届次的成果、分组、材料、任务、评分与汇总快照将永久消失，各专家在本届次的全部相关信息同时清除，操作不可撤销。'),
        imp.locked_snapshot ? line(lockedBox, `我确认连带删除 ${imp.counts.snapshot_locked} 份已锁定的汇总快照。`) : null,
        imp.live ? line(liveBox, '我确认该届次正处于「评审中」，删除会立刻中断所有在评任务。') : null);
    }

    function paint() {
      stepHead();
      clear(bodyEl); clear(foot);
      if (rounds === 1) {
        /* 只有一轮时，删除范围与最终承认项必须同屏出现，否则承认勾选无处可点 */
        bodyEl.append(summaryTable(), finalBlock());
      } else if (step === 0) bodyEl.append(summaryTable());
      else if (step === 1) bodyEl.append(expertTable());
      else bodyEl.append(finalBlock());
      m.el.querySelector('.modal-hd h3').textContent = `删除届次 · 第 ${step + 1} / ${rounds} 轮`;

      foot.append(h('button', { class: 'btn', disabled: busy, onclick: () => m.close() }, '取消'));
      if (step < last) {
        foot.append(h('button', { class: `btn ${step === 0 ? '' : 'primary'}`, onclick: () => { step += 1; paint(); } },
          step === 0 ? `我已知晓删除范围，继续（第 ${step + 2} 轮）` : `我已核对专家侧影响，继续（第 ${step + 2} 轮）`));
      } else {
        foot.append(del);
        gate();
      }
    }

    /* 最终按钮与准入门槛：编号、承认勾选全部满足才可点，重复 paint 不会叠加监听 */
    const del = h('button', { class: 'btn danger', onclick: () => doDelete() }, `确认删除（不可恢复）`);
    function gate() {
      const okCode = !imp.needs_code || codeIn.value.trim() === b.code;
      const okAck = ackBox.checked;
      const okLocked = !imp.locked_snapshot || lockedBox.checked;
      const okLive = !imp.live || liveBox.checked;
      del.disabled = !(okCode && okAck && okLocked && okLive);
    }
    [codeIn, ackBox, lockedBox, liveBox].forEach(elx => elx.addEventListener('input', gate));
    [ackBox, lockedBox, liveBox].forEach(elx => elx.addEventListener('change', gate));

    async function doDelete() {
      if (busy) return;
      busy = true;
      del.disabled = true;
      try {
        const r = await api.del(`/api/batches/${b.id}`, {
          confirm_code: codeIn.value.trim(), ack: true,
          accept_locked: imp.locked_snapshot ? true : undefined,
          accept_live: imp.live ? true : undefined,
        });
        const d = r.deleted || {};
        closed = true;                     // 删除已成功：关闭弹层时不再触发"已取消"提示
        m.close();
        toastOk(`届次「${b.code}」已删除：清理成果 ${d.project ?? 0} · 在派任务 ${d.task_active ?? 0} · 评分版本 ${d.submission ?? 0} · 材料文件 ${d.files ?? 0} 个`);
        const rest = (await api.get('/api/batches')).batches || [];
        /* 当前届次被删（或正停在该届次的设置页）时先把上下文切到仍然存在的届次，再回列表，
           否则路由里残留的 id 会让设置页去请求已删除的届次并报「届次不存在」 */
        if (!rest.some(x => x.id === ctx.store.batchId)) {
          ctx.store.batchId = rest[0]?.id || '';
          localStorage.setItem('taar.batch', ctx.store.batchId);
        }
        ctx.go('batches', { tab: 'list' });
      } catch (e) {
        busy = false;
        toastErr(e.message);
        const need = e.extra && e.extra.need_ack;
        /* 服务端判定风险高于前端预检：亮出对应承认项，让管理员再确认一次 */
        if (e.status === 409 && need) {
          step = last;
          paint();
          if (need === 'locked') lockedBox.checked = true;
          if (need === 'live') liveBox.checked = true;
          gate();
        } else del.disabled = false;
      }
    }

    paint();
  }

  /* ---------------- Tab 2：届次设置（基本信息 + 时间节点 + 全部参数，一处填完一次保存） ---------------- */
  async function settingsView() {
    if (!bid) return note('尚未选择届次', 'warn');
    const [defs, cur, one] = await Promise.all([
      api.get('/api/batches/param-defs'),
      api.get(`/api/batches/${bid}/params`),
      api.get(`/api/batches/${bid}`),
    ]);
    const b = one.batch;
    const params = cur.params || {};
    const inputs = {};
    const base = { name: b.name, code: b.code, level: b.level, year: b.year, review_start: b.review_start, review_end: b.review_end };
    /** 建议默认值取服务端预设（按本届次级别选，取不到回到校级），界面不再有第二份数字 */
    PARAM_SUGGEST = (defs.presets && (defs.presets[b.level] || defs.presets['校级'])) || {};
    const chain = batchChain();

    const all = [];
    for (const g of defs.groups || []) for (const d of g.items || []) all.push(d);
    const common = COMMON_PARAM_KEYS.map(k => all.find(d => d.key === k)).filter(Boolean);
    const advanced = all.filter(d => !COMMON_PARAM_KEYS.includes(d.key));
    const unset = all.filter(d => params[d.key] === undefined || params[d.key] === null || params[d.key] === '');
    const usingDefault = all.length - unset.length;

    const node = h('div');

    /* ① 基本信息与时间节点 */
    const startEl = h('input', { type: 'datetime-local', value: toInputDT(base.review_start) });
    const endEl = h('input', { type: 'datetime-local', value: toInputDT(base.review_end) });
    startEl.addEventListener('input', () => { base.review_start = fromInputDT(startEl.value); });
    endEl.addEventListener('input', () => { base.review_end = fromInputDT(endEl.value); });
    node.append(card('① 届次基本信息与时间节点', h('div', {},
      h('div', { class: 'form-grid' },
        textField(base, 'name', '届次名称'),
        textField(base, 'code', '届次编号'),
        selectField(base, 'level', '评审级别', LEVELS),
        numField(base, 'year', '届次年份', 1),
        field2('评审开始时间', startEl),
        field2('评审截止时间', endEl)),
      h('div', { class: 'row mt4' },
        h('span', { class: 'sub' }, '当前状态'),
        ...chain.map((s, i) => h('span', { class: 'row', style: { gap: '4px' } },
          pill(statusLabel(s), s === b.status ? 'blue' : (chain.indexOf(b.status) > i ? 'ok' : 'grey')),
          i < chain.length - 1 ? h('span', { class: 'sub' }, '→') : null)),
        h('button', { class: 'btn sm', onclick: () => advance(b) }, '推进状态'),
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn sm danger', onclick: () => removeBatch(b) }, '删除本届次')))));

    /* ② 常用参数 */
    node.append(card('② 评审规则参数', h('div', { class: 'form-grid' }, ...common.map(d => paramField(d, params[d.key], inputs)))));

    /* ③ 高级参数：默认收起，绝大多数场景无需改动 */
    const advHost = h('div', { hidden: true });
    advHost.append(card('③ 数量与字数上限（高级）', h('div', { class: 'form-grid' }, ...advanced.map(d => paramField(d, params[d.key], inputs)))));
    const toggle = h('button', { class: 'btn sm' }, `展开高级设置（${advanced.length} 项）`);
    toggle.onclick = () => {
      advHost.hidden = !advHost.hidden;
      toggle.textContent = advHost.hidden ? `展开高级设置（${advanced.length} 项）` : '收起高级设置';
    };

    /* ④ 一键回到默认值 + 保存 */
    const fillDefaults = h('button', { class: 'btn sm' }, '全部按建议默认值填充');
    fillDefaults.onclick = () => {
      let n = 0;
      for (const d of all) {
        const el = inputs[d.key];
        if (!el || PARAM_SUGGEST[d.key] === undefined) continue;
        el.value = String(PARAM_SUGGEST[d.key]);
        n += 1;
      }
      toast(`已把 ${n} 项参数填入输入框，确认后点「保存届次设置」生效`, 'ok');
    };
    node.append(h('div', { class: 'row mb0' }, toggle, fillDefaults,
      h('span', { class: 'sub' }, `共 ${all.length} 项参数：已配置 ${usingDefault} 项，未配置 ${unset.length} 项（未配置的按建议默认值展示在输入框提示中）`)));
    node.append(advHost);
    node.append(h('div', { class: 'row mt4' },
      h('button', { class: 'btn primary', onclick: () => save() }, '保存届次设置'),
      h('span', { class: 'sub' }, '基本信息、时间节点与全部参数在此一次完成，无需切换其他页面')));
    return node;

    async function save() {
      const body = {};
      for (const [key, el] of Object.entries(inputs)) {
        const raw = el.value;
        if (raw === '' || raw === null) continue;
        body[key] = raw;
      }
      if (!String(base.name ?? '').trim()) { toast('届次名称不能为空', 'warn'); return; }
      if (!String(base.code ?? '').trim()) { toast('届次编号不能为空', 'warn'); return; }
      if (base.review_start && base.review_end && base.review_start > base.review_end) { toast('评审截止时间早于开始时间', 'warn'); return; }
      let changedBase;
      try {
        changedBase = await api.patch(`/api/batches/${bid}`, {
          name: base.name, code: base.code, level: base.level, year: Number(base.year),
          review_start: base.review_start, review_end: base.review_end,
        });
      } catch (e) { toastErr(`基本信息未保存：${e.message}`); return; }

      /* 两步各自负责自己的失败：参数写失败时基本信息已经落库，不能笼统报"保存失败"，
         重试也只重试参数这一步（重新 PATCH 基本信息只会白添一条留痕）。 */
      const saveParams = async () => (await api.put(`/api/batches/${bid}/params`, { params: body })).changed || [];
      if (Object.keys(body).length) {
        let changed;
        try { changed = await saveParams(); }
        catch (e) {
          const m = modal({
            title: '基本信息已保存，参数未保存',
            body: h('div', {}, note(`参数保存失败：${e.message}`, 'danger'),
              h('div', { class: 'sub', style: { marginTop: '6px' } }, '届次基本信息已经保存成功。点「重试参数保存」只重试参数，不会重复写基本信息。')),
            footer: h('div', { class: 'row end' },
              h('button', { class: 'btn', onclick: () => m.close() }, '稍后再说'),
              h('button', { class: 'btn primary', onclick: async () => {
                m.close();
                try { finish(await saveParams()); }
                catch (err) { toastErr(`参数仍未保存：${err.message}`); }
              } }, '重试参数保存')),
          });
          return;
        }
        finish(changed);
      } else finish([]);

      function finish(changed) {
        if (changed.length) {
          const m = modal({ title: `已保存（基本信息更新 ${changedBase.changed ?? 0} 项 · 参数更新 ${changed.length} 项）`, size: 'wide',
            body: table({ compact: true, columns: [
              { title: '参数', key: 'label' },
              { title: '原值', render: c => String(c.from ?? '未配置') },
              { title: '新值', render: c => String(c.to) }], rows: changed }),
            footer: h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: () => m.close() }, '知道了')) });
        } else if (changedBase.changed > 0) {
          /* 届次窗口改动会带着"没单独调过时间"的分组一起走（服务端逐组比对后才带，单独调过的不动），
             带了几组要在保存回执里说清楚——不然管理员看不出"延期已经传导"和"某个组仍钉在旧值"的差别 */
          const cg = Array.isArray(changedBase.carried_groups) ? changedBase.carried_groups : [];
          const sg = Array.isArray(changedBase.skipped_groups) ? changedBase.skipped_groups : [];
          toastOk(`届次基本信息已保存（更新 ${changedBase.changed} 项）`
            + (cg.length ? `；本组时间跟随届次的 ${cg.length} 个分组已一并更新：${cg.join('、')}` : '')
            + (sg.length ? `；${sg.length} 个分组因单独设过另一端时间、搬动会造成起止倒挂而保持原值：${sg.join('、')}` : ''));
        } else {
          toast('内容与当前值一致，未产生变更', 'warn');
        }
        ctx.reload();
      }
    }
  }

  function paramField(def, value, inputs) {
    const wrap = h('div', { class: 'field' }, h('label', {}, def.label));
    const suggest = PARAM_SUGGEST[def.key];
    let el;
    if (def.type === 'enum') {
      const opts = def.options || [];
      const cur = value === undefined || value === null ? '' : String(value);
      /**
       * 库里存的值不在当前可选范围内（多见于参数收窄后留下的旧值，如已停用的 weighted）：
       * 直接把它丢掉，下拉会显示第一个选项，管理员没动这一项也会在下一次保存时被改成别的策略。
       * 所以旧值照常列出来并标明"不在可选范围"，要改必须由管理员自己选。
       */
      const legacy = cur !== '' && !opts.includes(cur);
      el = h('select', {},
        ...(legacy ? [h('option', { value: cur, selected: true }, `${def.option_labels?.[cur] || cur}（当前值已不在可选范围，保存时需重新选择）`)] : []),
        ...opts.map(o => h('option', { value: o, selected: String(o) === cur }, def.option_labels?.[o] || o)));
    } else if (def.type === 'int' || def.type === 'float') {
      el = h('input', { type: 'number', step: def.type === 'int' ? '1' : '0.1', min: '0',
        value: value === undefined || value === null ? '' : String(value),
        placeholder: suggest === undefined ? (def.type === 'int' ? '非负整数' : '可含小数') : `默认 ${suggest}` });
    } else {
      el = h('input', { type: 'text', value: value ?? '', placeholder: suggest === undefined ? '' : `默认 ${suggest}` });
    }
    inputs[def.key] = el;
    wrap.append(el);
    const tips = [];
    if (def.hint) tips.push(def.hint);
    if (def.type === 'enum' && suggest !== undefined) tips.push(`建议 ${def.option_labels?.[String(suggest)] || suggest}`);
    if (tips.length) wrap.append(h('div', { class: 'sub' }, tips.join(' · ')));
    return wrap;
  }

  /* ---------------- Tab 3：评分表模板（一张表只属于当前这一个届次） ---------------- */
  async function templateView() {
    if (!bid) return note('尚未选择届次', 'warn');
    const d = await api.get(`/api/batches/${bid}/templates`);
    const templates = d.templates || [];
    const ruleDefs = d.rule_defs || [];
    const node = h('div');
    const who = batch ? `${batch.year} · ${batch.code} · ${batch.name}` : '当前届次';
    node.append(note(h('div', {},
      h('b', {}, `以下评分设置只作用于本届次：${who}`),
      h('div', {}, '每位专家对每个成果只打一个总分（0 ~ 满分）；必填：满分、连续覆盖 0 ~ 满分的分档、至少一条区分度规则。其他届次各有一套评分表，改动互不影响。'))));
    if (!templates.length) {
      node.append(card('评分表', h('div', { class: 'row' },
        h('div', { class: 'sub' }, '本届次尚无评分表。'),
        h('button', { class: 'btn primary', onclick: () => createTpl() }, '新建评分表骨架'))));
      return node;
    }
    for (const t of templates) node.append(tplEditor(t, ruleDefs));
    node.append(h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => createTpl() }, '新建评分表骨架')));
    return node;

    function createTpl() {
      formModal({ title: '新建评分表', intro: '按满分自动带出默认分档与区分度规则，保存后可逐届调整',
        fields: [
          { name: 'name', label: '模板名称', required: true, value: '教学成果奖评分表（百分制）' },
          { name: 'total_score', label: '满分', type: 'number', required: true, value: 100, min: 1, step: 1, hint: '默认百分制 100 分' },
        ], submitText: '创建',
        onSubmit: async v => { await api.idem(`/api/batches/${bid}/templates`, { name: v.name, total_score: Number(v.total_score) }); toastOk('评分表已创建（含默认分档与区分度规则）'); open('template'); } });
    }

    function tplEditor(t, ruleDefs) {
      const used = Number(t.used_by_sheets || 0);
      const defOf = key => ruleDefs.find(x => x.key === key) || {};
      const model = {
        name: t.name, total_score: t.total_score ?? 100,
        dims: (t.indicators || []).map(i => ({ code: i.code, name: i.name, max_score: i.max_score ?? null, weight: i.weight ?? null, min_score: i.min_score ?? 0, guide: i.guide ?? '' })),
        bands: (t.bands || []).map(b => ({ name: b.name, min: b.min_total, max: b.max_total })),
        rules: ruleDefs.map(def => {
          const r = (t.rules || []).find(x => x.rule_key === def.key) || {};
          return { key: def.key, threshold: r.threshold ?? null, action: r.action || def.default_action || 'warn', message: r.message || '', enabled: r.enabled === undefined ? true : !!r.enabled };
        }),
      };
      const head = h('div', { class: 'form-grid' },
        textField(model, 'name', '模板名称'),
        numField(model, 'total_score', '满分（百分制默认 100）', 1),
        h('div', { class: 'field' }, h('label', {}, '当前状态'),
          h('div', { class: 'row' }, t.status === 'active' ? pill('已启用', 'ok') : pill(t.status === 'archived' ? '已归档' : '草稿', 'grey'),
            h('span', { class: 'sub' }, `参考维度 ${model.dims.length} 项 · 分档 ${model.bands.length} 档 · 规则 ${model.rules.filter(r => r.enabled).length} 条`))));

      /* 参考维度仅作提示：只编辑名称与提示语；分值与占比不再录入，原有取值随请求原样透传。
         已有评分单在用这张表时维度不可整体替换（服务端同样会拒），这里就不给编辑入口。 */
      const dimTbl = editableTable([
        { title: '代号', width: '90px', render: i => h('span', { class: 'mono' }, i.code || '—') },
        { title: '参考维度名称', key: 'name', width: '220px', placeholder: '如 成果创新性' },
        { title: '提示语（展示给专家，可留空）', key: 'guide' },
      ], model.dims, { removable: used === 0, empty: '尚未配置参考维度' });

      const bandTbl = editableTable([
        { title: '档位名称', key: 'name', width: '150px', placeholder: '如 优秀' },
        { title: '总分下限（含）', key: 'min', type: 'number', width: '140px', step: '0.01' },
        { title: '总分上限（含）', key: 'max', type: 'number', width: '140px', step: '0.01' },
      ], model.bands, { removable: true, empty: '尚未配置分档，需连续覆盖 0~满分' });

      const ruleTbl = editableTable([
        { title: '区分度规则', width: '250px', render: r => h('div', {}, h('b', {}, defOf(r.key).label || r.key), h('div', { class: 'sub' }, defOf(r.key).hint || '')) },
        { title: '阈值', key: 'threshold', type: 'number', width: '100px', step: '0.01' },
        { title: '触发处理', type: 'select', key: 'action', width: '110px', options: [{ value: 'warn', label: '提示可继续' }, { value: 'block', label: '阻断提交' }] },
        { title: '提示文案', key: 'message' },
        { title: '启用', key: 'enabled', type: 'checkbox', width: '56px' },
      ], model.rules, { removable: false });

      const origDims = JSON.stringify(model.dims);

      /**
       * 「按默认值填充」向服务端要默认档位与规则阈值（按本表当前满分换算），
       * 数值不在前端算：满分改成 150 分时，前端自己按比例算是算不准的（档间留 0.01 的缝）。
       * 这里是原地改写数组，不能整体替换——表格组件持有的是同一个数组引用。
       */
      async function fillDefaults() {
        try {
          const dd = await api.get(`/api/batches/${bid}/templates`, { total: Number(model.total_score) || 100 });
          const defs = dd.defaults || {};
          model.bands.length = 0;
          (defs.bands || []).forEach(b => model.bands.push({ name: b.name, min: b.min, max: b.max }));
          model.rules.length = 0;
          (dd.rule_defs || []).forEach(def => {
            const r = (defs.rules || []).find(x => x.key === def.key) || {};
            model.rules.push({ key: def.key, threshold: r.threshold ?? def.default_threshold ?? null, action: r.action || 'warn', message: r.message || def.default_message || '', enabled: true });
          });
          bandTbl.redraw(); ruleTbl.redraw();
          toastOk(`已按满分 ${model.total_score} 分填好 ${model.bands.length} 个分档与 ${model.rules.length} 条区分度规则，确认后点「保存评分表」`);
        } catch (e) { toastErr(e.message); }
      }

      const body = h('div', {},
        head,
        h('h4', { style: { margin: '14px 0 6px' } }, '① 参考维度（仅作提示，可留空）'),
        h('div', { class: 'sub', style: { marginBottom: '6px' } },
          used ? `已有 ${used} 份评分单使用本表，参考维度不可整体替换；需要换维度请新建一张评分表` : '维度不参与计算；改名称即整体替换维度'),
        dimTbl.node,
        used ? null : h('div', { class: 'row mt4' }, h('button', { class: 'btn sm', onclick: () => { model.dims.push({ code: '', name: '', max_score: null, weight: null, min_score: 0, guide: '' }); dimTbl.redraw(); } }, '增加参考维度')),
        h('h4', { style: { margin: '16px 0 6px' } }, '② 评分档位与区分度'),
        h('div', { class: 'sub', style: { marginBottom: '6px' } },
          '分档须连续覆盖 0~满分；至少启用一条区分度规则。极差下限默认 10 分。'),
        bandTbl.node,
        h('div', { class: 'row mt4' },
          h('button', { class: 'btn sm', onclick: () => { model.bands.push({ name: '', min: null, max: null }); bandTbl.redraw(); } }, '增加分档'),
          h('button', { class: 'btn sm', onclick: () => fillDefaults() }, '按默认值填充分档与区分度')),
        h('div', { style: { marginTop: '12px' } }, ruleTbl.node));

      const actions = h('div', { class: 'row' },
        h('button', { class: 'btn sm primary', onclick: () => saveTpl() }, '保存评分表'),
        h('button', { class: 'btn sm', onclick: () => activateTpl() }, '启用'));

      function collect() {
        const total = Number(model.total_score);
        if (!(total > 0)) throw new Error('满分需为大于 0 的数值（百分制请填 100）');
        const dimsChanged = used === 0 && JSON.stringify(model.dims) !== origDims;
        if (dimsChanged) {
          for (const i of model.dims) {
            if (!String(i.name || '').trim()) throw new Error('存在名称为空的参考维度');
            if (i.max_score !== null && i.max_score !== '' && !(Number(i.max_score) > 0)) throw new Error(`维度「${i.name}」的参考分值需留空或大于 0`);
            if (i.weight !== null && i.weight !== '' && (Number(i.weight) < 0 || Number(i.weight) > 1)) throw new Error(`维度「${i.name}」的参考占比需留空或填 0~1 之间的小数`);
          }
        }
        if (!model.bands.length) throw new Error('至少需要配置一个分档（如 优秀/良好/一般/较差）');
        for (const b of model.bands) {
          if (!String(b.name || '').trim()) throw new Error('分档名称不可为空');
          if (b.min === null || b.min === '' || b.max === null || b.max === '') throw new Error(`分档「${b.name}」的上下限需填写`);
          if (Number(b.min) >= Number(b.max)) throw new Error(`分档「${b.name}」下限需小于上限`);
        }
        const sorted = model.bands.map(b => ({ name: b.name, min: Number(b.min), max: Number(b.max) })).sort((a, b) => a.min - b.min);
        if (sorted[0].min > 0) throw new Error(`最低分档应从 0 开始，当前为 ${sorted[0].min}`);
        if (sorted[sorted.length - 1].max < total) throw new Error(`最高分档应覆盖到满分 ${total}，当前为 ${sorted[sorted.length - 1].max}`);
        for (let k = 1; k < sorted.length; k++) {
          if (sorted[k].min <= sorted[k - 1].max) throw new Error(`分档「${sorted[k].name}」与「${sorted[k - 1].name}」区间重叠`);
          if (sorted[k].min > sorted[k - 1].max + 0.01) throw new Error(`分档「${sorted[k - 1].name}」与「${sorted[k].name}」之间有空隙（${sorted[k - 1].max}~${sorted[k].min}）`);
        }
        if (!model.rules.length) throw new Error('区分度规则清单未能从服务端取到，请刷新本页后重试');
        if (!model.rules.some(r => r.enabled)) throw new Error('至少需要启用一条区分度规则');
        for (const r of model.rules.filter(x => x.enabled)) {
          if (r.threshold === null || r.threshold === '') throw new Error(`已启用的区分度规则「${defOf(r.key).label || r.key}」需填写阈值`);
        }
        return {
          name: String(model.name || '').trim() || t.name,
          total_score: total,
          ...(dimsChanged ? {
            indicators: model.dims.map(i => ({
              code: i.code, name: i.name,
              max_score: (i.max_score === null || i.max_score === '') ? null : Number(i.max_score),
              weight: (i.weight === null || i.weight === '') ? null : Number(i.weight),
              min_score: (i.min_score === null || i.min_score === '') ? 0 : Number(i.min_score),
              guide: i.guide,
            })),
          } : {}),
          bands: model.bands.map(b => ({ name: b.name, min: b.min, max: b.max })),
          rules: model.rules.map(r => ({ key: r.key, threshold: r.threshold, action: r.action, message: r.message, enabled: !!r.enabled })),
        };
      }

      async function saveTpl() {
        let body;
        try { body = collect(); } catch (e) { toastErr(e.message); return; }
        try {
          await api.put(`/api/batches/${bid}/templates/${t.id}`, body);
          toastOk('评分表已保存');
          open('template');
        } catch (e) { toastErr(e.message); }
      }

      async function activateTpl() {
        try { await api.put(`/api/batches/${bid}/templates/${t.id}`, collect()); }
        catch (e) { toastErr(`启用前需先保存评分表：${e.message}`); return; }
        try {
          await api.idem(`/api/batches/${bid}/templates/${t.id}/activate`, {});
          toastOk('评分表已启用，本届次其余模板自动归档');
          open('template');
        } catch (e) { showProblems(e); }
      }

      return card(t.name, body, {
        actions,
        sub: `仅用于 ${batch ? batch.code : '本届次'} · 满分 ${fmtN(model.total_score, 0)} 分 · 每位专家一个整体总分 · 更新 ${fmtDT(t.updated_at)}`,
      });
    }
  }

  function showProblems(e) {
    const fromExtra = e.extra && Array.isArray(e.extra.problems) ? e.extra.problems : null;
    const list = fromExtra || String(e.message || '启用校验未通过').replace(/^.*?[：:]/, '').split('；').filter(Boolean);
    const m = modal({ title: '评分表启用校验未通过', size: 'wide',
      body: h('div', {},
        h('ul', { style: { margin: '8px 0 0', paddingLeft: '22px', lineHeight: '2' } }, ...list.map((p, i) => h('li', {}, String(p)))),
        (!list.length || list.join() !== e.message) && e.message ? note(e.message, 'danger') : null),
      footer: h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: () => m.close() }, '知道了')) });
  }

  /* ---------------- 通用小构件 ---------------- */
  function field2(label, nodeEl) { return h('div', { class: 'field' }, h('label', {}, label), nodeEl); }

  function textField(model, key, label) {
    const el = h('input', { type: 'text', value: model[key] ?? '' });
    el.addEventListener('input', () => { model[key] = el.value; });
    return h('div', { class: 'field' }, h('label', {}, label), el);
  }
  function numField(model, key, label, step) {
    const el = h('input', { type: 'number', step: step ? String(step) : 'any', value: model[key] ?? '' });
    el.addEventListener('input', () => { model[key] = el.value === '' ? null : Number(el.value); });
    return h('div', { class: 'field' }, h('label', {}, label), el);
  }
  function selectField(model, key, label, options) {
    const el = h('select', {}, ...options.map(o => h('option', { value: o, selected: String(o) === String(model[key] ?? '') }, o)));
    el.addEventListener('change', () => { model[key] = el.value; });
    return h('div', { class: 'field' }, h('label', {}, label), el);
  }

  function editableTable(cols, rows, opts = {}) {
    const removable = !!opts.removable;
    const tbody = h('tbody');
    const redraw = () => {
      clear(tbody);
      rows.forEach((row, i) => {
        tbody.append(h('tr', {},
          ...cols.map(c => h('td', {}, cell(c, row, i))),
          removable ? h('td', { class: 'ops' }, h('button', { class: 'btn sm ghost', onclick: () => { rows.splice(i, 1); redraw(); } }, '删除')) : null));
      });
      if (!rows.length) tbody.append(h('tr', {}, h('td', { colspan: cols.length + (removable ? 1 : 0) },
        h('div', { class: 'empty' }, opts.empty || '暂无数据行'))));
    };
    function cell(c, row) {
      if (c.render) return c.render(row);
      const key = c.key;
      if (c.type === 'select') {
        const el = h('select', {}, ...c.options.map(o => h('option', { value: o.value ?? o, selected: String(o.value ?? o) === String(row[key] ?? '') }, o.label ?? o)));
        el.addEventListener('change', () => { row[key] = el.value; });
        return el;
      }
      if (c.type === 'checkbox') {
        const el = h('input', { type: 'checkbox', checked: !!row[key], style: { width: 'auto' } });
        el.addEventListener('change', () => { row[key] = el.checked; });
        return el;
      }
      const el = h('input', { type: c.type === 'number' ? 'number' : 'text', step: c.step, value: row[key] ?? '', placeholder: c.placeholder || '' });
      el.addEventListener('input', () => { row[key] = c.type === 'number' ? (el.value === '' ? null : Number(el.value)) : el.value; });
      return el;
    }
    redraw();
    const node = h('div', { class: 'table-wrap' }, h('table', { class: 'tbl compact' },
      h('thead', {}, h('tr', {}, ...cols.map(c => h('th', { style: c.width ? { width: c.width } : null }, c.title)),
        removable ? h('th', { style: { width: '60px' } }, '') : null)),
      tbody));
    return { node, redraw, rows };
  }

  wrap.append(tabs([
    { key: 'list', label: '届次列表', count: batches.length },
    { key: 'params', label: '届次设置' },
    { key: 'template', label: '评分表' },
  ], async (key, body) => {
    clear(body);
    body.append(skeleton(3));
    try {
      const node = key === 'list' ? await listView() : key === 'params' ? await settingsView() : await templateView();
      clear(body);
      body.append(node);
    } catch (e) { clear(body); body.append(note(`加载失败：${e.message}`, 'danger')); toastErr(e.message); }
  }, initial));

  return wrap;
}
