/** DOM 与交互原语（零依赖） */
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const SVG = {};
export function h(tag, props, ...kids) {
  if (typeof tag === 'function') return tag(props || {}, kids);
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected' || k === 'multiple') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(9)) {
    if (kid === null || kid === undefined || kid === false || kid === '') continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
export const frag = (...kids) => { const f = document.createDocumentFragment(); f.append(...kids.flat(9).filter(Boolean)); return f; };
/**
 * 安全版 append：`h()` 会过滤 null/undefined/false，但原生的 `Element.append(null)`
 * 把非 Node 参数一律转成字符串——于是"有条件才拼一块"的写法会在界面上真的印出 `null` 两个字
 * （导入结果页就是这么冒出 nullnull 的，管理员看到一头雾水）。
 * 凡是参数里可能出现 `: null` 的拼装，一律用 put(host, …) 而不是 host.append(…)。
 */
export const put = (host, ...kids) => {
  for (const k of kids.flat(9)) {
    if (k === null || k === undefined || k === false || k === '') continue;
    host.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return host;
};
export const clear = n => { while (n && n.firstChild) n.removeChild(n.firstChild); return n; };
export const $ = sel => document.querySelector(sel);

/* ---------- 轻提示 ---------- */
export function toast(msg, type = '', ms = 3200) {
  const host = $('#toast-host');
  if (!host) { console[type === 'err' ? 'error' : 'log'](msg); return; }
  const t = h('div', { class: `toast ${type}` }, msg);
  host.append(t);
  setTimeout(() => { t.style.transition = 'opacity .25s'; t.style.opacity = '0'; setTimeout(() => t.remove(), 260); }, ms);
}
export const toastErr = m => toast(m, 'err', 5200);
export const toastOk = m => toast(m, 'ok');

/* ---------- 弹层 ---------- */
/* 弹层打开时锁定页面滚动，栈深归零后恢复；仅内部实现，不影响调用方。 */
let modalDepth = 0, savedOverflow = '';
function pushScrollLock() {
  modalDepth++;
  if (modalDepth === 1) { savedOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden'; }
}
function popScrollLock() {
  modalDepth = Math.max(0, modalDepth - 1);
  if (modalDepth === 0) document.body.style.overflow = savedOverflow;
}
const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * size: ''|'wide'|'xwide'；新增可选 autofocus（默认 true）与 onOpen 回调，其余签名不变。
 */
/**
 * 打开只读预览：优先新标签；拿不到新窗口（被拦截、或宿主环境不支持多标签）时，
 * 退回同页全屏遮罩内嵌 iframe —— 材料照样能看，且绝不把专家正在填写的评分页顶掉。
 */
export function openPreview(url, title = '材料预览') {
  let win = null;
  try {
    /* 不能用 features 里的 noopener：规范规定带 noopener 时 window.open 返回 null，
       新标签其实已经打开，调用方却误判为"被拦截"，于是在原页又弹一层同页预览遮罩
       （返回原窗口时看到的就是这个遮罩）。这里先正常打开拿到句柄，再立刻切断 opener。 */
    win = window.open(url, '_blank');
    if (win) { try { win.opener = null; } catch { /* 跨域时忽略 */ } }
  } catch { win = null; }
  if (win) return true;
  const frame = h('iframe', { src: url, title, style: { width: '100%', height: '78vh', border: '0', background: '#fff', display: 'block' } });
  /* 内嵌时 iframe 里的 Esc 不能 history.back()（会连评分页一起退掉），改为请父页关遮罩 */
  const onMsg = e => {
    if (e.source !== frame.contentWindow) return;
    if (e?.data?.type === 'taar-preview-close') { window.removeEventListener('message', onMsg); m.close(); }
  };
  const m = modal({
    title, size: 'xwide',
    body: h('div', {}, frame),
    footer: h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: () => m.close() }, '关闭预览')),
    /* 关闭按钮/Esc/切页都要摘监听：只在 iframe 发消息时摘，会让每次同页预览残留一个监听 */
    onClose: () => window.removeEventListener('message', onMsg),
  });
  window.addEventListener('message', onMsg);
  return false;
}

/** 当前打开的弹层：切换页面时统一关掉，避免上一个页面的弹层残留成"幽灵窗口" */
const OPEN_MODALS = new Set();
/**
 * 关掉所有弹层（confirmBox 也走 modal，onClose 会把 Promise 以 false 结算，不会吊死）。
 *
 * closable:false 的弹层（只有首登强制改密这一处）默认**不关**：render() 一开头就调它，
 * 而登录成功的那一路会连着走两次 render()（loadMe → render，normalizeRoute 改 hash 又 render），
 * 上一版把刚弹出的强制改密自己关掉了，界面于是带着初始口令直接进入打分——
 * 强制改密这条闸就这么静默失效了。传 { force: true } 才连硬闸一起关（退出/换号用）。
 */
export function closeAllModals({ force = false } = {}) {
  [...OPEN_MODALS].forEach(c => { if (!force && c.pinned) return; try { c(); } catch { /* 忽略 */ } });
}

export function modal({ title, body, footer, size = '', closable = true, onClose, autofocus = true, onOpen } = {}) {
  const host = $('#modal-host');
  const back = document.activeElement;
  let mask;
  const close = () => {
    if (!mask.isConnected) return;
    mask.remove();
    OPEN_MODALS.delete(close);
    document.removeEventListener('keydown', onKey);
    popScrollLock();
    try { if (back && back.focus) back.focus(); } catch { /* 元素可能已卸载 */ }
    onClose && onClose();
  };
  /* OPEN_MODALS 是插入序：最后加入的就是栈顶。嵌套弹层（如基本信息校验框）
     只能由栈顶处理 Esc/Tab，否则一次按键会同时关掉两层或把焦点圈串到下层。 */
  const isTop = () => [...OPEN_MODALS].at(-1) === close;
  const onKey = e => {
    if (e.key === 'Escape' && closable) {
      /* 输入法的候选框同样吃 Esc：composition 期间（以及 IME 的 keyCode 229）按 Esc
         只是取消候选词，不能顺手把整个弹层关掉——编辑中文时那看起来就是"界面闪退"。 */
      if (e.isComposing || e.keyCode === 229) return;
      if (isTop()) close();
      return;
    }
    if (e.key !== 'Tab') return;                      // 焦点圈定在弹层内
    if (!isTop()) return;
    const items = [...mask.querySelectorAll(FOCUSABLE)].filter(el => el.offsetParent !== null);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1], cur = document.activeElement;
    if (e.shiftKey && (cur === first || !mask.contains(cur))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && cur === last) { e.preventDefault(); first.focus(); }
  };
  /* 只有"按下点也在遮罩上"才算点击遮罩。输入框里拖选文字、鼠标在弹层外松开时，
     click 的 target 会变成遮罩——原写法会把整个编辑弹层关掉（表现为"一删内容就闪退"）。 */
  let pressOnMask = false;
  mask = h('div', {
    class: 'mask', role: 'dialog', 'aria-modal': 'true', 'aria-label': String(title ?? 'dialog'),
    onPointerDown: e => { pressOnMask = e.target === mask; },
    onClick: e => {
      if (e.target === mask && pressOnMask && closable) close();
      pressOnMask = false;
    },
  },
    h('div', { class: `modal ${size}` },
      h('div', { class: 'modal-hd' }, h('h3', {}, title), closable ? h('span', { class: 'x', role: 'button', tabindex: '0', title: '关闭', onClick: close, onKeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); close(); } } }, '×') : null),
      h('div', { class: 'modal-bd' }, body instanceof Node ? body : String(body ?? '')),
      footer ? h('div', { class: 'modal-ft' }, footer instanceof Node ? footer : null) : null));
  host.append(mask);
  close.pinned = !closable;          // 硬闸弹层：不参与"切页面顺手关掉"，见 closeAllModals
  OPEN_MODALS.add(close);
  document.addEventListener('keydown', onKey);
  pushScrollLock();
  if (autofocus) {
    const want = mask.querySelector('[autofocus]')
      || mask.querySelector('.modal-bd input:not([type=checkbox]):not([type=radio]):not([disabled]), .modal-bd textarea, .modal-bd select')
      || mask.querySelector('.modal-ft .btn.primary') || mask.querySelector('.modal-ft .btn');
    if (want) requestAnimationFrame(() => { try { want.focus(); } catch { /* 忽略 */ } });
  }
  onOpen && onOpen(mask);
  return { close, el: mask };
}

export function confirmBox({ title = '请确认', message, okText = '确定', danger = false, detail }) {
  return new Promise(resolve => {
    /* 结算只能发生一次，且必须由"谁先决定"的一方定值：
       点按钮会先 close()，而 close() 会触发 onClose —— 若不在这里挡住，
       onClose 的 resolve(false) 会抢在 resolve(true) 之前把 Promise 结算成"取消"，
       表现就是"点确定没反应"。 */
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    const m = modal({ title,
      onClose: () => done(false),
      body: h('div', {}, h('p', { class: 'modal-msg' }, message), detail ? h('div', { class: 'note' }, detail) : null),
      footer: h('div', { class: 'row end' },
        h('button', { class: 'btn', onClick: () => { done(false); m.close(); } }, '取消'),
        h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, onClick: () => { done(true); m.close(); } }, okText)) });
  });
}

/**
 * 表单弹层。fields: [{name,label,type,options,value,required,hint,colspan,placeholder,min,max,step,rows}]
 * type: text|textarea|number|select|checkbox|date|datetime|password|static|custom(node)
 */
export function formModal({ title, fields, submitText = '保存', size = '', intro, closable = true, onSubmit }) {
  const inputs = {};
  /* intro 允许直接给一个节点：需要把"这件事的代价"摊开给管理员看时（勾选了哪些成果、
     各有几条待评任务），一句话的提示条不够用，但表单本身仍然只负责收集字段。 */
  const body = h('div', {},
    intro ? (intro instanceof Node ? intro : h('div', { class: 'note' }, intro)) : null,
    h('div', { class: 'form-grid' }, ...fields.map(f => {
      const cell = buildField(f, inputs);
      if (f.colspan) cell.style.gridColumn = `1 / -1`;
      return cell;
    })));
  const err = h('div', { class: 'err-text' });
  const btn = h('button', { class: 'btn primary', type: 'button' }, submitText);
  const m = modal({ title, size, body, closable,
    footer: h('div', { class: 'row between' }, err, h('div', { class: 'row' },
      closable ? h('button', { class: 'btn', onClick: () => m.close() }, '取消') : null, btn)) });
  btn.onclick = async () => {
    const values = {};
    for (const f of fields) {
      const i = inputs[f.name];
      if (!i) continue;
      values[f.name] = i.type === 'checkbox' ? i.checked : i.type === 'number' ? (i.value === '' ? null : Number(i.value)) : i.value;
      if (f.required && (values[f.name] === '' || values[f.name] === null)) { err.textContent = `${f.label} 为必填项`; i.focus(); return; }
    }
    btn.disabled = true; err.textContent = '';
    try { await onSubmit(values); m.close(); }
    catch (e) { err.textContent = e.message || '保存失败'; }
    finally { btn.disabled = false; }
  };
  return { close: m.close, modal: m };
}

function buildField(f, inputs) {
  const wrap = h('div', { class: 'field' }, h('label', {}, f.label, f.required ? h('span', { class: 'req' }, '*') : null));
  let el;
  if (f.type === 'textarea') el = h('textarea', { rows: f.rows || 4, placeholder: f.placeholder || '', value: f.value ?? '', disabled: f.disabled });
  else if (f.type === 'select') {
    el = h('select', { disabled: f.disabled }, h('option', { value: '' }, f.placeholder || '请选择'),
      ...(f.options || []).map(o => h('option', { value: o.value ?? o, selected: String(o.value ?? o) === String(f.value ?? '') }, o.label ?? o)));
  } else if (f.type === 'checkbox') el = h('input', { type: 'checkbox', checked: !!f.value, disabled: f.disabled });
  else if (f.type === 'custom') el = f.node;
  else el = h('input', { type: f.type === 'number' ? 'number' : f.type === 'datetime' ? 'datetime-local' : f.type || 'text',
    value: f.value ?? '', placeholder: f.placeholder || '', min: f.min, max: f.max, step: f.step, disabled: f.disabled });
  if (f.type === 'checkbox') { wrap.append(h('label', { class: 'check' }, el, f.hint || '')); }
  else {
    if (el.tagName === 'TEXTAREA' && f.max) {
      const c = h('div', { class: 'counter' });
      const upd = () => { const n = el.value.replace(/\s/g, '').length; c.textContent = `${n} / ${f.max}`; c.classList.toggle('over', n > f.max); };
      el.addEventListener('input', upd); upd();
      wrap.append(el, c);
      inputs[f.name] = el; f._counter = upd;
      return wrap;
    }
    wrap.append(el);
  }
  if (f.hint && f.type !== 'checkbox') wrap.append(h('div', { class: 'sub' }, f.hint));
  inputs[f.name] = el;
  return wrap;
}

/* ---------- 列表 / 表格 ---------- */
/*
 * 签名保持兼容。可选参数：
 *   rowClass(row,i)          行样式
 *   sortable                 表头可点击排序（三态循环：默认序 → 升序 → 降序）
 *   sortKey / sortDir        初始排序列与方向
 * 列可用 sortValue(row) 指定排序取值；缺省则取 column.key 对应字段。
 * 排序开启时勾选状态按 rowKey 跟随数据行，因此 sortable 表格必须给稳定的 rowKey。
 *
 * 服务端分页的表（成果清单、专家名单）多传一个 `onSort(name, dir)`：
 *   传了它 = **排序由服务端做**（`name` 取列的 `sortName`，没有则取 `key`），组件只负责
 *   画箭头并把列名/方向交回调用方去重新取数，**绝不在前端再排一遍**——每页只有几十行，
 *   前端排出来的"升序"翻页后会变成上下颠倒的错乱，而且看着像真的。
 *   没传 = 原来的纯前端三态排序，行为与老调用方完全一致。
 */
export function table({ columns, rows = [], empty = '暂无数据', compact = false, onRow, selectable = false, onSelect, rowKey = 'id', className = '', rowClass, sortable = false, sortKey = null, sortDir = null, onSort }) {
  const cellCls = c => (c.align === 'center' ? 'center' : c.align === 'right' ? 'right' : '') + (c.mono ? ' mono' : '') + (c.nowrap ? ' nowrap' : '');
  const selected = new Set();
  const originIndex = new Map();
  rows.forEach((r, i) => originIndex.set(r, i));
  const keyOf = r => {
    if (!r) return originIndex.get(r);
    const k = typeof rowKey === 'function' ? rowKey(r) : r[rowKey];
    return k !== undefined && k !== null ? k : originIndex.get(r);
  };
  let order = null;                                   // { col: 列下标, dir: 1|-1 }
  const remote = typeof onSort === 'function';        // 排序交给服务端：组件不重排行，只报状态
  const sortNameOf = c => (c.sortName || c.key || null);
  const canSortOf = c => (remote ? !!sortNameOf(c) : !!(c.sortValue || c.key));

  const valueOf = (c, r) => (c.sortValue ? c.sortValue(r) : c.key ? r[c.key] : null);
  function sorted(list) {
    if (remote) return list.slice();                  // 服务端已经按这一列排好了，前端不再动行序
    if (!order) return list.slice();
    const col = columns[order.col];
    const tagged = list.map((r, i) => ({ r, i, v: valueOf(col, r) }));
    const miss = v => v === null || v === undefined || v === '';
    tagged.sort((a, b) => {
      if (miss(a.v) && miss(b.v)) return a.i - b.i;
      if (miss(a.v)) return 1;                        // 空值恒排最后，方向翻转也不动它
      if (miss(b.v)) return -1;
      const x = Number(a.v), y = Number(b.v);
      const d = Number.isFinite(x) && Number.isFinite(y)
        ? x - y
        : String(a.v).localeCompare(String(b.v), 'zh-Hans-CN');
      return (d || (a.i - b.i)) * order.dir;
    });
    return tagged.map(t => t.r);
  }

  const head = h('tr');
  const body = h('tbody');
  let headBox = null;
  let syncMobileSort = () => {};                    // 窄屏排序下拉与表头共用同一份 order

  /** 只刷新表头全选框的状态：行内勾选变化时不能整表重绘，否则会打断正在输入的分数与焦点 */
  function syncHead() {
    if (!headBox) return;
    const shown = sorted(rows);
    const n = shown.reduce((k, r) => k + (selected.has(keyOf(r)) ? 1 : 0), 0);
    headBox.checked = shown.length > 0 && n === shown.length;
    headBox.indeterminate = n > 0 && n < shown.length;
  }

  /**
   * 定下排序状态并重绘；服务端排序时把（列名, 方向）交回调用方去重新取数。
   * `next = null` 表示回到默认顺序。这里**只**在 remote 模式下回调，
   * 组件自己绝不猜调用方要排哪一列，也不碰 rows 的顺序。
   */
  function setOrder(next) {
    order = next;
    redraw();
    if (remote) onSort(order ? sortNameOf(columns[order.col]) : null, order ? (order.dir === 1 ? 'asc' : 'desc') : null);
  }

  /**
   * 三态：首次点某列 → 该列默认方向 → 反向 → 第三次回到默认顺序。
   * dir 单独无法区分"首次"和"已反向"，所以用 step 记一次翻转，避免升序优先的列永远到不了降序。
   *
   * 服务端排序（remote）时 step 记不住：调用方每次取完数都会重建表格，`step` 一律从 1 开始，
   * 于是"第三次点"又落回"首次"那一支，永远退不回默认序（表现为升→降→升→降的死循环）。
   * 这里改用**方向本身**当状态：与这一列的默认方向相同 → 翻到反向；已经是非默认方向 → 取消。
   */
  function applyOrder(ci) {
    const c = columns[ci];
    const first = c.sortFirst === 'desc' ? -1 : 1;
    if (remote) {
      if (!order || order.col !== ci) setOrder({ col: ci, dir: first, step: 1 });
      else if (order.dir === first) setOrder({ col: ci, dir: -first, step: 2 });
      else setOrder(null);
      return;
    }
    let next;
    if (!order || order.col !== ci) next = { col: ci, dir: first, step: 1 };
    else if (order.step === 1) next = { col: ci, dir: -order.dir, step: 2 };
    else next = null;
    setOrder(next);
  }

  function redraw() {
    clear(head); clear(body);
    headBox = null;
    if (selectable) {
      const shown = sorted(rows);
      const box = h('input', { type: 'checkbox', 'aria-label': '全选' });
      box.onchange = e => {
        shown.forEach(r => { if (e.target.checked) selected.add(keyOf(r)); else selected.delete(keyOf(r)); });
        onSelect && onSelect([...selected]);
        redraw();                                 // 整表重绘，让行内勾选框跟上表头
      };
      head.append(h('th', { style: { width: '38px' } }, box));
      headBox = box;
    }
    columns.forEach((c, ci) => {
      const canSort = sortable && canSortOf(c);
      const on = order && order.col === ci;
      const th = h('th', {
        style: c.width ? { width: c.width } : null,
        class: `${c.align === 'right' ? 'right' : c.align === 'center' ? 'center' : ''}${canSort ? ' srt' : ''}${on ? ' on' : ''}`,
        title: canSort ? (remote ? '点击按本列对全部数据排序，再点切换方向，第三次回到默认顺序' : '点击按本列排序，再点切换方向，第三次取消排序') : null,
        tabindex: canSort ? '0' : null,
        /* L-9：不设 role="button"。ARIA 规定 aria-sort 只对 columnheader/rowheader 生效，
           一旦把角色改成 button，读屏就不再播报排序状态——键盘操作由 tabindex+keydown 保留。 */
        'aria-sort': canSort ? (on ? (order.dir === 1 ? 'ascending' : 'descending') : 'none') : null,
        dataset: { label: c.title },   // 与 td 同一份列名：fixed 布局下宽度规则要挂在 th 上才生效
      }, c.title);
      if (canSort) {
        th.append(h('span', { class: 'srt-i' }, on ? (order.dir === 1 ? '▲' : '▼') : '⇅'));
        th.addEventListener('click', () => applyOrder(ci));
        th.addEventListener('keydown', e => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault(); applyOrder(ci);
        });
      }
      head.append(th);
    });
    sorted(rows).forEach((r, i) => {
      const tr = h('tr', { class: rowClass ? rowClass(r, i) || '' : '' },
        /* data-label 是给窄屏"表格变卡片"用的：手机上横着滚一张 10 列的表没法读，
           改成一行一张卡、每格前面带上列名。列名只在表头渲染一次，这里只是把同一份标题再挂到格子上，
           不额外造文案，也就不会出现表头与卡片标签两种说法。 */
        selectable ? h('td', { class: 'td-pick', dataset: { label: '选择' } }, h('input', { type: 'checkbox', 'aria-label': '选择本行', checked: selected.has(keyOf(r)), onclick: e => {
          e.stopPropagation(); const k = keyOf(r); e.target.checked ? selected.add(k) : selected.delete(k);
          onSelect && onSelect([...selected]); syncHead();
        } })) : null,
        ...columns.map(c => h('td', { style: c.align === 'right' ? { textAlign: 'right' } : null, class: `${cellCls(c)}${c.title ? '' : ' td-raw'}`.trim(), dataset: { label: c.title || '' } },
          c.render ? c.render(r, i) : (r[c.key] === null || r[c.key] === undefined || r[c.key] === '' ? '—' : String(r[c.key])))));
      /* 行点击与行内按钮是两件事：按钮自己已经处理了动作，再冒泡到行上会"一次点击开两个弹层"
         ——例如日志页每行的「查看」按钮：第一次点关闭只关掉上面那层，看起来就是要点两次。 */
      if (onRow) {
        tr.style.cursor = 'pointer';
        tr.addEventListener('click', e => {
          if (e.target.closest('button, a, input, select, textarea, label, summary')) return;
          onRow(r, i);
        });
      }
      body.append(tr);
    });
    if (!rows.length) body.append(h('tr', {}, h('td', { colspan: columns.length + (selectable ? 1 : 0) }, h('div', { class: 'empty' }, h('div', { class: 'big' }, '—'), empty))));
    syncHead();
    syncMobileSort();
  }
  if (sortable && sortKey) {
    const ci = columns.findIndex(c => c.key === sortKey || c.sortName === sortKey);
    /* 初始排序视作"已按默认方向排好一次"，所以带 step:1：
       否则 applyOrder 里的 `order.step === 1` 恒为假，第一次点表头会直接落到"取消排序"，
       与"升→降→取消"的三态语义不符。 */
    if (ci >= 0) order = { col: ci, dir: sortDir === 'asc' ? 1 : -1, step: 1 };
  }
  redraw();

  const wrap = h('div', { class: 'table-wrap' });
  if (sortable) {
    /* ≤760px 时表头被隐藏（表格变卡片），排序就没了入口。给一个只在窄屏出现的小下拉，
       选项与可排序表头同源（判据同为 canSortOf，否则会出现"下拉能选、表头点不动"的两张皮），
       三态里的"取消排序"对应这里的"默认顺序"。 */
    const sortSel = h('select', { class: 'tbl-sort-mobile', 'aria-label': '排序方式' },
      h('option', { value: '' }, '默认顺序'),
      ...columns.flatMap((c, ci) => canSortOf(c)
        ? [h('option', { value: `${ci}:asc` }, `${c.title} 升序`), h('option', { value: `${ci}:desc` }, `${c.title} 降序`)]
        : []));
    sortSel.onchange = e => {
      if (!e.target.value) setOrder(null);
      else {
        const [ci, dir] = e.target.value.split(':');
        setOrder({ col: Number(ci), dir: dir === 'asc' ? 1 : -1, step: 1 });
      }
    };
    syncMobileSort = () => { sortSel.value = order ? `${order.col}:${order.dir === 1 ? 'asc' : 'desc'}` : ''; };
    syncMobileSort();                             // 初始排序（sortKey）也要在下拉里选中
    wrap.append(sortSel);
  }
  wrap.append(h('table', { class: `tbl ${compact ? 'compact' : ''} ${className}` }, h('thead', {}, head), body));
  wrap.getSelected = () => [...selected];
  /**
   * 换一批数据重绘（前端搜索/筛选用）。
   * 保留排序状态与已选行：筛选时不该把用户刚点好的排序和勾选清掉。
   */
  wrap.setRows = next => {
    rows = Array.isArray(next) ? next : [];
    originIndex.clear();
    rows.forEach((r, i) => originIndex.set(r, i));
    redraw();
  };
  wrap.getRows = () => rows;
  wrap.setSort = (name, dir) => {
    const ci = columns.findIndex(c => c.key === name || c.sortName === name);
    if (ci < 0) return;
    /* step:1 不能少：预设排序视作"已经按默认方向排过一次"，
       否则首次点表头会直接落到第三态"取消排序"。 */
    order = { col: ci, dir: dir === 'asc' ? 1 : -1, step: 1 };
    redraw();
  };
  /* 报出去的列名以 sortName 优先：服务端排序时它才是接口认识的名字（`key` 可能是渲染字段名） */
  wrap.getSort = () => (order ? { name: columns[order.col].sortName ?? columns[order.col].key ?? null, dir: order.dir === 1 ? 'asc' : 'desc' } : null);
  return wrap;
}

export function card(title, bodyNode, { actions, tight = false, sub } = {}) {
  return h('div', { class: 'card' },
    title ? h('div', { class: 'card-hd' }, h('h3', {}, title), sub ? h('span', { class: 'sub' }, sub) : null,
      h('span', { class: 'spacer' }), actions instanceof Node ? actions : null) : null,
    h('div', { class: `card-bd ${tight ? 'tight' : ''}` }, bodyNode));
}

export const stat = (k, v, d = '', cls = '') => h('div', { class: `stat ${cls}` }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v), d ? h('div', { class: 'd' }, d) : null);
export const tag = (text, cls = '') => h('span', { class: `tag ${cls}` }, text);
export const pill = (text, cls = 'grey') => h('span', { class: `pill ${cls}` }, text);
export const note = (content, cls = '') => h('div', { class: `note ${cls}` }, content instanceof Node ? content : String(content));
export const bar = (pct, cls = '') => {
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  return h('div', { class: 'bar', role: 'progressbar', 'aria-valuenow': String(Math.round(v)), 'aria-valuemin': '0', 'aria-valuemax': '100', title: `${Math.round(v * 10) / 10}%` },
    h('i', { class: cls, style: { width: `${v}%` } }));
};
export const skeleton = (n = 3) => h('div', { class: 'grid' }, ...Array.from({ length: n }, () => h('div', { class: 'skel' })));

export const empty = (text = '暂无数据', hint = '') => h('div', { class: 'empty' }, h('div', { class: 'big' }, '—'), h('div', {}, text), hint ? h('div', { class: 'sub' }, hint) : null);

export function pager({ page, size, total, onPage }) {
  const pages = Math.max(1, Math.ceil(total / size));
  return h('div', { class: 'pager', role: 'navigation', 'aria-label': '分页' },
    h('span', {}, `共 ${total} 条`), h('span', { class: 'spacer' }),
    h('button', { class: 'btn sm', disabled: page <= 1, 'aria-label': '上一页', onClick: () => onPage(page - 1) }, '上一页'),
    h('span', { class: 'nowrap' }, `${page} / ${pages}`),
    h('button', { class: 'btn sm', disabled: page >= pages, 'aria-label': '下一页', onClick: () => onPage(page + 1) }, '下一页'));
}

export function tabs(items, onChange, initial) {
  let cur = initial || items[0]?.key;
  const host = h('div', { class: 'tabs', role: 'tablist' });
  const body = h('div');
  const root = h('div', {}, host, body);
  /** 激活指定页签；keyboard=true 时重绘后把焦点移到新页签，维持"只留一个可 Tab 到达"的 roving tabindex */
  const activate = (key, keyboard) => {
    cur = key;
    draw();
    onChange(cur, body, root);
    if (keyboard) { const t = host.querySelector('.tab.on'); if (t) t.focus(); }
  };
  const draw = () => {
    clear(host);
    items.forEach(it => {
      const i = items.findIndex(x => x.key === it.key);
      host.append(h('div', {
        class: `tab ${cur === it.key ? 'on' : ''}`, role: 'tab', 'aria-selected': cur === it.key ? 'true' : 'false',
        tabindex: cur === it.key ? '0' : '-1',
        onClick: () => activate(it.key, false),
        /* 页签是这些功能区（矩阵/日志/材料等）的唯一入口：Enter/Space 激活，
           方向键与 Home/End 在页签间移动并立即激活，键盘用户不必先切到别的控件再绕回来。 */
        onKeydown: e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(it.key, false); return; }
          let j = -1;
          if (e.key === 'ArrowRight') j = (i + 1) % items.length;
          else if (e.key === 'ArrowLeft') j = (i - 1 + items.length) % items.length;
          else if (e.key === 'Home') j = 0;
          else if (e.key === 'End') j = items.length - 1;
          if (j < 0 || j === i) return;
          e.preventDefault();
          activate(items[j].key, true);
        },
      },
        it.label, it.count !== undefined ? h('span', { class: 'n' }, `(${it.count})`) : null));
    });
  };
  draw();
  // root 已就绪后再首渲染，并把自身作为第三参回传，避免调用方闭包引用尚未赋值的变量
  onChange(cur, body, root);
  return root;
}

/* ---------- 格式化 ---------- */
export const fmtDT = s => (s ? String(s).slice(0, 16) : '—');
export const fmtD = s => (s ? String(s).slice(0, 10) : '—');
/**
 * 数值显示：d 是小数位。
 * 旧写法 `toFixed(d).replace(/\.?0+$/, '')` 在 d=0 时会把整数本身的尾零也剥掉——
 * 满分 100 显示成「1 分」、序号 100 显示成「1」，是会被管理员当成真数据的错。
 * 所以只有存在小数点时才去尾零，且 d=0 一律原样输出。
 */
export const fmtN = (v, d = 2) => {
  if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return '—';
  const s = Number(v).toFixed(d);
  return d > 0 ? s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') : s;
};
export const fmtSize = b => (b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : b > 1024 ? (b / 1024).toFixed(0) + ' KB' : (b || 0) + ' B');
export const pct = v => (v === null || v === undefined ? '—' : `${Math.round(v * 10) / 10}%`);
export const nowStamp = () => new Date().toLocaleString('zh-CN', { hour12: false });

export function debounce(fn, ms = 280) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

/** 状态色映射 */
export const PROJECT_CLS = { imported: 'grey', grouped: 'blue', reviewing: 'warn', done: 'ok', summarized: 'blue', locked: 'grey' };
export const TASK_CLS = { pending: 'grey', in_progress: 'warn', submitted: 'ok', needs_recheck: 'danger', resubmitted: 'ok', replaced: 'grey' };
export const CHANGE_CLS = { initial: 'grey', supplement: 'blue', substantive: 'danger' };

export { SVG };
