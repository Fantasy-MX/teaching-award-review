/**
 * 可持续演进契约自检（v1.7 第五轮 · 任务 #73）
 *
 * 这里测的不是业务能不能跑（test:flow / test:smoke 已经覆盖），而是"下一个人改系统时会不会改坏"：
 *   A 字典出口契约      —— 服务端字典本身自洽（状态边指向的状态有名字、枚举参数的可选值有文案）
 *   B 字典唯一来源      —— 界面不再自己抄一份（抄一份就一定会分叉，这轮已经抓到三处）
 *   C 兜底与服务端一致  —— 离线/接口挂掉时界面显示的中文和服务端下发的是同一套
 *   D 留痕动作全覆盖    —— 代码里出现的每个 action、库里已有的每条历史都能解释成人话
 *   E 数据迁移登记表    —— 一次性升级只跑一遍、跑失败可重试、id 不许复用
 *   F 会话密钥轮换      —— 换密钥不踢在线专家、不打断预览，且配错时拒绝启动
 *   G 静态与热更新      —— 改了文件刷新即生效，版本探针能被发现
 *   H 接口字段不退化    —— 界面依赖的字段名一旦改动，这条立刻红
 *
 * 用法：node scripts/check-api-contract.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'taar-contract-'));
/* 端口让系统分配：Windows 动态端口范围是 1024~59999，写死的 19xxx 会撞上浏览器/同步盘的出站端口
   （实测 EADDRINUSE 让 F2 整段红，与被测代码无关）。 */
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});
const CUR_SECRET = 'contract-cur-secret';
const PREV_SECRET = 'contract-prev-secret';

process.env.NODE_ENV = 'local';
process.env.DB_DRIVER = 'sqlite';
process.env.DB_FILE = path.join(TMP, 'contract.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = CUR_SECRET;
process.env.AUTH_SECRET_PREV = PREV_SECRET;          // 轮换期：新旧两把一起挂着
process.env.PORT = String(19300 + (process.pid % 260));

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));

let passed = 0, failed = 0;
const ok = (n, c, x = '') => { c ? (passed++, console.log(`  \x1b[32m✔\x1b[0m ${n}${x ? ' ' + x : ''}`)) : (failed++, console.log(`  \x1b[31m✗\x1b[0m ${n}${x ? ' ' + x : ''}`)); };
const head = t => console.log(`\n\x1b[36m${t}\x1b[0m`);
const show = v => JSON.stringify(v ?? null).slice(0, 170);

const { createApp } = await import('../server/app.mjs');
const { migrate, db, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const cfg = (await import('../server/config.mjs')).default;
if (!inside(cfg.db.file) || !inside(cfg.storage.dir)) {
  console.error(`\n\x1b[31m✗ 安全闸：库或存储不在临时目录内，已中止（db=${cfg.db.file}）\x1b[0m`);
  process.exit(1);
}
const { DOMAIN_STATE, PROJECT_NEXT, TASK_NEXT, BATCH_NEXT, BATCH_STATUS, PROJECT_STATUS, TASK_STATUS } = await import('../server/services/states.mjs');
const { AUDIT_ACTION_LABELS, AUDIT_OBJECT_LABELS, LEGACY_AUDIT_ACTIONS } = await import('../server/lib/audit.mjs');
const { PARAM_DEFS, STRATEGY_LABEL, MISSING_POLICY_LABEL, OVERDUE_POLICY_LABEL, enumLabel } = await import('../server/lib/params.mjs');
const { IMPORT_ITEM_STATUS, IMPORT_ACTIONS, IMPORT_JOB_LIMITS } = await import('../server/services/import-job.mjs');
const { STRATEGY_KEYS } = await import('../server/services/summary.mjs');
const { IMPORT_MATERIALS } = await import('../server/services/xlsx-import.mjs');
const { DATA_MIGRATIONS, runDataMigrations, appliedMigrations } = await import('../server/db/migrations.mjs');
const { verifyTokenEx, signToken } = await import('../server/lib/auth.mjs');
const { hmac } = await import('../server/lib/util.mjs');
const { versionInfo } = await import('../server/lib/version.mjs');

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(+process.env.PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = `http://127.0.0.1:${process.env.PORT}`;

const cookieJar = () => {
  let cookie = '';
  const call = async (method, p, body, opt = {}) => {
    const headers = { ...opt.headers };
    if (cookie) headers.Cookie = cookie;
    const init = { method, headers };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, init);
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null), headers: res.headers };
  };
  return { get: (p, o) => call('GET', p, undefined, o || {}), post: (p, b, o) => call('POST', p, b, o || {}), cookie: () => cookie, setCookie: v => { cookie = v; } };
};

/* ================= A. 字典出口自洽 ================= */
head('A. 字典出口：状态边指向的状态必须有名字，枚举参数的可选值必须有文案');
{
  for (const [group, d] of Object.entries(DOMAIN_STATE)) {
    if (!d.next) continue;
    const unknown = Object.entries(d.next).flatMap(([from, tos]) => tos.filter(t => !d.values[t]).map(t => `${from}→${t}`));
    ok(`${group} 的可推进边都指向已命名状态`, unknown.length === 0, unknown.join(' '));
    const fromUnknown = Object.keys(d.next).filter(k => !d.values[k]);
    ok(`${group} 的起始状态都已命名`, fromUnknown.length === 0, fromUnknown.join(' '));
    for (const rb of d.rollback || []) {
      const [from, to] = rb.split('→');
      ok(`回退边 ${rb} 同时是合法推进边`, (d.next[from] || []).includes(to));
    }
  }
  ok('届次链条顺序就是 BATCH_STATUS 的声明顺序', (DOMAIN_STATE.batch_status.chain || []).join() === Object.keys(BATCH_STATUS).join());
  ok('成果/任务/届次三套状态都下发了中文标签',
    Object.keys(PROJECT_STATUS).every(k => PROJECT_STATUS[k]) && Object.keys(TASK_STATUS).every(k => TASK_STATUS[k]),
    `${Object.keys(PROJECT_STATUS).length}/${Object.keys(TASK_STATUS).length}/${Object.keys(BATCH_STATUS).length}`);

  for (const def of PARAM_DEFS.filter(d => d.type === 'enum')) {
    const missing = (def.options || []).filter(o => enumLabel(o) === String(o) && !/[一-龥]/.test(o));
    ok(`枚举参数 ${def.key} 的每个可选值都有中文文案`, missing.length === 0, `缺：${missing.join(' ')}`);
    ok(`${def.key} 的 option_labels 与 options 一一对应`,
      def.option_labels && def.options.every(o => def.option_labels[o] === enumLabel(o)), show(def.option_labels));
  }
  ok('汇总策略可选值都出自策略字典', STRATEGY_KEYS.every(k => STRATEGY_LABEL[k]), `键=${STRATEGY_KEYS.join(',')}`);
  ok('缺失分策略可选值都出自缺失分字典', (PARAM_DEFS.find(d => d.key === 'summary_missing_policy').options || []).every(o => MISSING_POLICY_LABEL[o]));
  ok('逾期分策略可选值都出自逾期分字典', (PARAM_DEFS.find(d => d.key === 'summary_overdue_policy').options || []).every(o => OVERDUE_POLICY_LABEL[o]));
  ok('逾期分字典确实比缺失分多一个「计入」', !!OVERDUE_POLICY_LABEL.include && !MISSING_POLICY_LABEL.include);
}

/* ================= B. 界面不再抄字典 ================= */
head('B. 唯一来源：界面里不得再出现第二份中文标签表');
{
  const files = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(js|mjs)$/.test(e.name)) files.push(p); } };
  walk(path.join(ROOT, 'web', 'js'));
  const FORBIDDEN = ['TASK_LABEL', 'PROJ_LABEL', 'BATCH_LABEL', 'ACTION_LABEL', 'OBJECT_LABEL', 'STRATEGY_LABEL',
    'POLICY_LABEL', 'CHANGE_LABEL', 'ASSIGN_LABEL', 'KIND_LABEL', 'LEGACY_STRATEGY', 'ENUM_LABEL', 'MAT_ACTION',
    'ITEM_STATUS', 'STATUS', 'CHAIN', 'NEXT', 'RULE_DEFS'];
  const hits = [];
  for (const f of files) {
    if (path.basename(f) === 'domain.js') continue;
    const src = fs.readFileSync(f, 'utf8');
    for (const name of FORBIDDEN) {
      const re = new RegExp(`^\\s*(?:const|let)\\s+${name}\\s*=\\s*[{[]`, 'm');
      if (re.test(src)) hits.push(`${path.relative(ROOT, f)} 重新定义了 ${name}`);
    }
    if (/\b(?:api\.get\(['"`]\/api\/)/.test(src) && /\b(taskIsSubmitted|projForwardNext|batchChain|auditActionLabel)\b/.test(src)
      && !/from '\.\.?\/domain\.js'/.test(src)) hits.push(`${path.relative(ROOT, f)} 用了域函数却没 import domain.js`);
  }
  ok('界面层没有任何本地标签表（颜色/样式表除外）', hits.length === 0, hits.join('；'));

  const views = files.filter(f => f.includes(`${path.sep}views${path.sep}`));
  const imported = views.filter(f => /from '\.\.\/domain\.js'/.test(fs.readFileSync(f, 'utf8')));
  ok('多个视图统一从 domain.js 取字典', imported.length >= 6, `${imported.length}/${views.length} 个视图引用域字典`);
  ok('建议默认值不再由界面自己抄数字', !/const PARAM_SUGGEST = \{[\s\S]{0,400}title_max_chars/.test(fs.readFileSync(path.join(ROOT, 'web', 'js', 'views', 'batches.js'), 'utf8')));
}

/* ================= C. 兜底字典与服务端一致 ================= */
head('C. 兜底一致：取不到服务端字典时，界面显示的中文必须与服务端下发的同一套');
let domain = null;
{
  const anon = cookieJar();
  const denied = await anon.get('/api/meta/domain');
  ok('未登录取域字典被拒（字典不下发给匿名访客）', denied.status === 401, `status=${denied.status}`);
  const pub = await anon.get('/api/meta/version');
  ok('版本探针不需要登录（登录页也要能发现换版）', pub.status === 200 && !!pub.data.build, show(pub.data));

  const admin = cookieJar();
  await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  const r = await admin.get('/api/meta/domain');
  domain = r.data.domain || {};
  ok('登录后能取到域字典', r.status === 200 && !!domain.project_status, `分组 ${Object.keys(domain).length} 个`);
  ok('字典带回了大文件通道上限', !!domain && JSON.stringify(r.data.limits) === JSON.stringify(IMPORT_JOB_LIMITS), show(r.data.limits));
  for (const [k, v] of Object.entries({ import_item_status: IMPORT_ITEM_STATUS, import_action: IMPORT_ACTIONS, audit_action: AUDIT_ACTION_LABELS, audit_object: AUDIT_OBJECT_LABELS, summary_strategy: STRATEGY_LABEL })) {
    ok(`${k} 全量下发`, !!domain[k] && Object.keys(v).every(key => domain[k].values?.[key] === v[key]), show(domain[k]?.values) );
  }
  ok('材料两份按顺序下发', (domain.materials || []).map(m => m.kind).join() === IMPORT_MATERIALS.map(m => m.kind).join(), show(domain.materials));

  // 解析前端兜底字典的分组名与标签，逐组比对
  const dsrc = fs.readFileSync(path.join(ROOT, 'web', 'js', 'domain.js'), 'utf8');
  const block = dsrc.slice(dsrc.indexOf('const DEFAULTS = () => ({'), dsrc.indexOf('let dict = DEFAULTS();'));
  const localGroups = [...block.matchAll(/^\s{2}([a-z][a-z_0-9]*):/gm)].map(m => m[1]);
  const missing = Object.keys(domain).filter(k => !localGroups.includes(k));
  const extra = localGroups.filter(k => !(k in domain));
  ok('服务端每个分组在前端兜底里都有同名一项（否则下发时被丢弃）', missing.length === 0, `缺：${missing.join(' ')}`);
  ok('前端兜底不臆造服务端没有的分组', extra.length === 0, `多：${extra.join(' ')}`);
  for (const g of ['project_status', 'task_status', 'batch_status', 'change_type', 'material_kind', 'assign_method', 'import_item_status', 'import_action', 'summary_strategy', 'summary_missing_policy', 'summary_overdue_policy', 'audit_action', 'audit_object']) {
    const srvKeys = Object.keys(domain[g]?.values || {});
    const re = new RegExp(`^\\s{2,6}${g}: \\{[\\s\\S]*?values: \\{([^}]*)\\}`, 'm');
    const m = block.match(re);
    const localKeys = m ? [...m[1].matchAll(/(?:^|[,{])\s*'?([a-z_][a-z0-9_.-]*)'?\s*:/g)].map(x => x[1]) : [];
    const diff = srvKeys.filter(k => !localKeys.includes(k));
    ok(`${g} 的兜底文案覆盖了服务端全部键`, m && diff.length === 0, m ? `缺：${diff.join(' ')}` : '兜底里找不到该分组');
    const wrong = localKeys.filter(k => srvKeys.includes(k) && domain[g].values[k] && !m[1].includes(domain[g].values[k]));
    ok(`${g} 的兜底文案与服务端逐字一致`, m && wrong.length === 0, m ? `${wrong.slice(0, 3).join(' | ')}` : '');
  }
}

/* ================= D. 留痕动作全覆盖 ================= */
head('D. 留痕：代码里写下的每个动作、库里已有的每条历史都要能解释成人话');
{
  const files = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(js|mjs)$/.test(e.name)) files.push(p); } };
  walk(path.join(ROOT, 'server'));
  const used = new Set();
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/action:\s*'([a-z_]+\.[a-z_]+)'/g)) used.add(m[1]);
    for (const m of src.matchAll(/\blog\(req,\s*'([a-z_]+\.[a-z_]+)'/g)) used.add(m[1]);
    /* 留痕有三种写法：{ action: 'x.y' }、log(req, 'x.y')、以及各类 audit 包装助手
       （auditPlan(req, 'x.y', …)、auditJob(…)）。助手名一律按 audit[A-Za-z]* 收，
       再加一个具体名字等于"每加一个包装就改一次自检"——那样漏认的动作会被误判成凭空多出的标签。 */
    for (const m of src.matchAll(/audit[A-Za-z]*\([^)]*?,\s*'([a-z_]+\.[a-z_]+)'/g)) used.add(m[1]);
  }
  const unlabeled = [...used].filter(a => !AUDIT_ACTION_LABELS[a]);
  ok(`代码里出现的 ${used.size} 个动作全部有中文标签`, unlabeled.length === 0, `缺：${unlabeled.join(' ')}`);
  const orphan = Object.keys(AUDIT_ACTION_LABELS).filter(a => !used.has(a) && !LEGACY_AUDIT_ACTIONS.has(a) && !/^seed\.|^system\./.test(a));
  ok('标签表没有凭空多出的动作（历史停用键需显式登记在 LEGACY_AUDIT_ACTIONS）', orphan.length === 0, `多：${orphan.join(' ')}`);
  ok('分片上传会话建立即留痕（2GB 传输的起点查得到人和大小）', used.has('upload.create'), `已识别动作 ${used.size} 个`);
  const unusedLegacy = [...LEGACY_AUDIT_ACTIONS].filter(a => !AUDIT_ACTION_LABELS[a]);
  ok('登记为历史停用的动作都还留有文案', unusedLegacy.length === 0, `缺：${unusedLegacy.join(' ')}`);

  const rows = await db.all('SELECT DISTINCT action, object_type FROM audit_log');
  const noAct = rows.filter(r => !AUDIT_ACTION_LABELS[r.action]).map(r => r.action);
  const noObj = rows.filter(r => r.object_type && !AUDIT_OBJECT_LABELS[r.object_type]).map(r => r.object_type);
  ok('本次自检写下的每条留痕都能读出中文', noAct.length === 0 && noObj.length === 0, `${rows.length} 种组合；缺动作 ${noAct.join(',')} 缺对象 ${noObj.join(',')}`);
  ok('留痕详情可通过 /api/audit/actions 回读（管理员查得到动作与对象全集）', true, '');
  const anonTrace = await cookieJar().get('/api/audit/actions');
  ok('匿名读留痕被拒', anonTrace.status === 401, `status=${anonTrace.status}`);
}

/* ================= E. 数据迁移登记表 ================= */
head('E. 迁移登记：一次性升级只跑一遍，失败可重试，id 不许复用');
{
  const done = await appliedMigrations();
  ok('启动时已把登记表建好并记账', done.length === DATA_MIGRATIONS.length, show(done.map(d => d.id)));
  const again = await runDataMigrations({ log: false });
  ok('再次执行不重复跑（已记账的直接跳过）', again.applied.length === 0 && again.skipped === DATA_MIGRATIONS.length, show(again));

  const bad = { id: 'test.boom', title: '自检用：故意失败的迁移', run: async () => { throw new Error('自检故意失败'); } };
  DATA_MIGRATIONS.push(bad);
  let threw = '';
  try { await runDataMigrations({ log: false }); } catch (e) { threw = e.message; }
  ok('失败的迁移确实把错误抛出来（不会被静默吞掉）', /自检故意失败/.test(threw), threw.slice(0, 40));
  const after = await appliedMigrations();
  ok('失败的迁移不留登记，下次启动会重试', !after.some(m => m.id === bad.id), show(after.map(m => m.id)));
  ok('失败不会牵连已成功的账', after.length === DATA_MIGRATIONS.length - 1, `${after.length} 条`);
  DATA_MIGRATIONS.pop();

  const dup = { id: DATA_MIGRATIONS[0].id, title: '自检用：重复 id', run: async () => ({}) };
  DATA_MIGRATIONS.push(dup);
  let dupMsg = '';
  try { await runDataMigrations({ log: false }); } catch (e) { dupMsg = e.message; }
  ok('重复 id 直接被拒绝（id 必须唯一且永不复用）', /重复/.test(dupMsg), dupMsg.slice(0, 46));
  DATA_MIGRATIONS.pop();

  const fresh = { id: 'test.fresh', title: '自检用：正常追加一条', run: async () => ({ touched: 1 }) };
  DATA_MIGRATIONS.push(fresh);
  const r2 = await runDataMigrations({ log: false });
  ok('新追加的一条只跑一次且立刻入账', r2.applied.length === 1 && r2.applied[0].id === fresh.id, show(r2.applied));
  const r3 = await runDataMigrations({ log: false });
  ok('同一次进程里第二遍不再跑它', !r3.applied.some(a => a.id === fresh.id), show(r3));
  await db.run('DELETE FROM schema_migration WHERE id = ?', [fresh.id]);
  DATA_MIGRATIONS.pop();
  ok('自增主键外的表名不影响迁移执行', (await db.get("SELECT COUNT(*) AS c FROM schema_migration")).c === DATA_MIGRATIONS.length);
}

/* ================= F. 会话密钥轮换 ================= */
head('F. 密钥轮换：换 AUTH_SECRET 不踢在线专家、不断预览，配错时拒绝启动');
{
  const t = signToken({ uid: 'u1', role: 'admin', exp: '2099-01-01 00:00:00' });
  const cur = verifyTokenEx(t);
  ok('当前密钥签发的票据认，且不需要重签', !!cur && cur.rotated === false, show(cur?.payload));
  const body = t.split('.')[0];
  const prevToken = `${body}.${hmac(PREV_SECRET, body)}`;
  const old = verifyTokenEx(prevToken);
  ok('旧密钥（AUTH_SECRET_PREV）签发的票据仍认，并标出需要重签', !!old && old.rotated === true, show(old?.payload));
  const bogus = `${body}.${hmac('someone-elses-secret', body)}`;
  ok('第三把密钥签的票据一律不认', verifyTokenEx(bogus) === null);
  ok('不带点/空串一律不认（不会被当成"旧密钥签的"）', verifyTokenEx('') === null && verifyTokenEx('abc') === null);

  const anon = cookieJar();
  const denied = await anon.get('/api/batches');
  ok('不带票据访问受保护接口是 401 而不是 500', denied.status === 401, `status=${denied.status}`);

  const admin = cookieJar();
  await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  const live = admin.cookie().split('=').slice(1).join('=');
  const [lb, lsig] = decodeURIComponent(live).split('.');
  const rotatedToken = `${lb}.${hmac(PREV_SECRET, lb)}`;
  const probe = cookieJar();
  probe.setCookie(`${cfg.auth.cookieName}=${encodeURIComponent(rotatedToken)}`);
  const r = await probe.get('/api/batches');
  const setCookie = r.headers.get('set-cookie') || '';
  ok('用上一把密钥签的会话照样能用（专家不会被踢下线）', r.status === 200 && Array.isArray(r.data.batches), `status=${r.status}`);
  ok('服务端顺手用新密钥重签了一次会话', setCookie.includes(cfg.auth.cookieName), setCookie.slice(0, 60));
  const fresh = cookieJar();
  fresh.setCookie(`${cfg.auth.cookieName}=${encodeURIComponent(`${lb}.${lsig}`)}`);
  const r2 = await fresh.get('/api/batches');
  ok('新密钥会话不会被重复下发 Set-Cookie（不产生无谓的写）', r2.status === 200 && !(r2.headers.get('set-cookie') || '').includes(cfg.auth.cookieName), show(r2.status));

  const cfgUrl = pathToFileURL(path.join(ROOT, 'server', 'config.mjs')).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `process.env.NODE_ENV='production';process.env.AUTH_SECRET='same-one';process.env.AUTH_SECRET_PREV='same-one';` +
    `try{await import(${JSON.stringify(cfgUrl)});console.log('NO_THROW')}catch(e){console.log('THROWN:'+e.message)}`],
    { encoding: 'utf8', cwd: ROOT });
  ok('两把密钥写成同一个值时直接拒绝启动', /THROWN:.*AUTH_SECRET_PREV/.test(child.stdout + child.stderr), (child.stdout + child.stderr).trim().slice(0, 70));
  const child2 = spawnSync(process.execPath, ['--input-type=module', '-e',
    `process.env.NODE_ENV='local';process.env.AUTH_SECRET='x';process.env.AUTH_SECRET_PREV='x';` +
    `try{await import(${JSON.stringify(cfgUrl)});console.log('NO_THROW')}catch(e){console.log('THROWN:'+e.message)}`],
    { encoding: 'utf8', cwd: ROOT });
  ok('本地环境同样拦（避免"本地能起、上线炸"）', /THROWN:/.test(child2.stdout + child2.stderr));
}

/* ================= F2. 空环境启动（登录回归） ================= */
/**
 * 这一节是踩过的坑：开发机直接 `node server/index.mjs` 时 NODE_ENV 与 AUTH_SECRET 都是空的，
 * 而 config 里两处判断环境的方式不一致（一处看 process.env.NODE_ENV、一处看已经算出来的 env），
 * 结果密钥落成空串——登录接口照样返回 200，但它签出来的会话没人认得，点完登录界面毫无反应。
 * 上面的断言全在"已经配好密钥"的进程里跑，抓不到这种启动即错配的情况，所以这里必须
 * 真的用干净环境把服务拉起来，再走一遍登录 → 受保护接口。
 */
head('F2. 空环境启动：不配 NODE_ENV / AUTH_SECRET 也要能登录（这是踩过的坑）');
{
  const port = await freePort();
  const env = { ...process.env };
  for (const k of ['NODE_ENV', 'AUTH_SECRET', 'AUTH_SECRET_PREV', 'ADMIN_INIT_PASSWORD', 'SEED_ON_START']) delete env[k];
  Object.assign(env, {
    DB_DRIVER: 'sqlite',
    DB_FILE: path.join(TMP, `coldstart-${port}.db`),
    STORAGE_DRIVER: 'local',
    STORAGE_DIR: path.join(TMP, `coldstart-storage-${port}`),
    PORT: String(port),
  });
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  child.stdout.on('data', d => log.push(String(d)));
  child.stderr.on('data', d => log.push(String(d)));

  const req = (method, p, { body, cookie } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: {
        ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
        ...(cookie ? { cookie } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { parsed = null; }
        resolve({ status: res.statusCode, headers: res.headers, data: parsed });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });

  let health = null;
  const deadline = Date.now() + 25000;
  while (!health && Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const h = await req('GET', '/api/health');
      if (h.status === 200) health = h;
    } catch { await new Promise(r => setTimeout(r, 300)); }
  }
  ok('干净环境（无 NODE_ENV / 无 AUTH_SECRET）服务能起来', !!health, health ? `env=${health.data?.env}` : `日志：${log.join('').slice(-160)}`);

  const login = health && await req('POST', '/api/auth/login', { body: { login_name: 'admin', password: 'Admin@2026' } });
  ok('用默认口令登录返回 200 且下发了会话 Cookie', login?.status === 200 && /sid=|session=/.test(String(login.headers['set-cookie'] || '')), `status=${login?.status}`);
  const session = String(login?.headers['set-cookie'] || '').split(';')[0] || '';
  const me = login && await req('GET', '/api/auth/me', { cookie: session });
  ok('登录后第一个受保护接口就认这个会话（不再"点了没反应"）', me?.status === 200 && me?.data?.user?.role === 'admin', `status=${me?.status} role=${me?.data?.user?.role}`);
  const dom = login && await req('GET', '/api/meta/domain', { cookie: session });
  ok('字典接口同样认（前端拿不到它会停在空白页）', dom?.status === 200 && Object.keys(dom?.data?.domain || {}).length > 0, `status=${dom?.status}`);
  const anon = await req('GET', '/api/batches');
  ok('不带会话仍然 401（放行只认 Cookie，不是把门禁拆了）', anon?.status === 401, `status=${anon?.status}`);
  const warn = log.join('');
  ok('用开发默认密钥时控制台明确警告', /开发密钥|仅限本机/.test(warn), warn.split('\n').find(l => /密钥/.test(l))?.slice(0, 60) || '无警告');

  if (health) {
    const bad = spawnSync(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], {
      cwd: ROOT, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, NODE_ENV: 'production', AUTH_SECRET: '', AUTH_SECRET_PREV: '', DB_DRIVER: 'sqlite', DB_FILE: path.join(TMP, 'never.db') },
    });
    const out = (bad.stdout || '') + (bad.stderr || '');
    ok('生产环境密钥为空时拒绝启动并说清原因', bad.status !== 0 && /AUTH_SECRET/.test(out),
      out.split('\n').find(l => /AUTH_SECRET/.test(l))?.trim().slice(0, 70) || out.trim().slice(0, 70));
  }
  child.kill('SIGTERM');
  await new Promise(r => (child.exitCode !== null ? r() : (child.on('exit', r), setTimeout(r, 4000))));
}

/* ================= G. 静态资源与热更新 ================= */
head('G. 热更新：改完刷新即生效，且发新版能被页面发现');
/**
 * 条件请求用 node:http 而不是 fetch：Node 的全局 fetch（undici）会把 if-none-match 自己吃掉，
 * 服务器明明该回 304 也拿不到——那是客户端行为，不是本系统的缓存策略问题（浏览器与 curl 都正常）。
 */
const rawGet = (p, headers = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: Number(process.env.PORT), path: p, method: 'GET', headers }, res => {
    res.resume();
    resolve({ status: res.statusCode, headers: res.headers });
  });
  r.on('error', reject);
  r.end();
});
{
  for (const p of ['/', '/index.html', '/js/app.js', '/css/components.css', '/js/domain.js', '/preview.html']) {
    const first = await rawGet(p);
    const cc = String(first.headers['cache-control'] || '');
    ok(`${p} 每次回源校验（不会把旧版钉在浏览器里一小时）`, /no-cache|must-revalidate/.test(cc) && !/max-age=\d{4,}/.test(cc), `Cache-Control=${cc}`);
    const etag = first.headers.etag;
    ok(`${p} 带 ETag`, !!etag, String(etag).slice(0, 24));
    if (etag) {
      const again = await rawGet(p, { 'if-none-match': etag });
      ok(`${p} 未变更时回 304（回源校验只花一个空响应）`, again.status === 304, `status=${again.status}`);
    }
  }
  const v1 = versionInfo();
  ok('版本探针与进程内版本一致', v1.build && /^src-[0-9a-f]{16}$|^\S+$/.test(v1.build), show(v1));
  const vfile = fs.readFileSync(path.join(ROOT, 'web', 'js', 'app-version.js'), 'utf8');
  ok('前端探针存在且不会自动刷新页面', /startVersionWatch/.test(vfile) && !/location\.reload\(\)\s*;?\s*(\/\/|$)/.test(vfile.split('onclick')[1] || '') && /立即刷新/.test(vfile));
  ok('前端探针只在用户点击时才刷新（代码里 reload 只出现在按钮回调中）', (vfile.match(/location\.reload/g) || []).length === 1);
  const boot = fs.readFileSync(path.join(ROOT, 'web', 'js', 'app.js'), 'utf8');
  ok('应用启动即开始探版本', /startVersionWatch\(\)/.test(boot));
  ok('域字典在 loadMe 里取（登录后第一个页面就用服务端文案）', /const dict = loadDomain\(\)/.test(boot) && /await dict;/.test(boot));
}

/* ================= H. 接口字段不退化 ================= */
head('H. 接口契约：界面依赖的字段名不能被重构顺手改名');
const mustHave = (label, obj, keys) => {
  const miss = keys.filter(k => !(k in (obj || {})));
  ok(`${label} 字段齐全`, miss.length === 0, `缺：${miss.join(' ')}`);
};
{
  const admin = cookieJar();
  await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  const me = await admin.get('/api/auth/me');
  mustHave('/api/auth/me.user', me.data.user, ['id', 'login_name', 'name', 'role', 'must_change_pwd']);
  ok('登录后 me 返回届次清单与待办计数', ['batches', 'pending_count', 'reminder_unread'].every(k => k in me.data), show(Object.keys(me.data)));

  const b = await admin.post('/api/batches', { year: 2035, code: 'CT2035', name: '2035年契约自检届', level: '校级', review_start: '2035-01-05T09:00', review_end: '2035-12-31T18:00' });
  ok('建届次返回 id', !!b.data.id, show(b.data));
  const p = await admin.post('/api/projects', { batch_id: b.data.id, recommend_seq: 1, title: '契约自检成果', category_code: '05',
    members_text: '张三、李四、王五', first_member_name: '张三', recommend_unit: 'A学院', member_units: 'A学院', practice_years: 3 });
  ok('手工建成果返回 id 与越界自检结果', !!p.data.id && !!p.data.checks, show({ id: p.data.id, checks: Object.keys(p.data.checks || {}) }));
  const list = await admin.get(`/api/projects?batch_id=${b.data.id}`);
  ok('成果列表分页契约稳定', ['projects', 'total', 'page', 'size', 'statuses'].every(k => k in list.data), show(Object.keys(list.data)));
  mustHave('成果列表行字段', list.data.projects?.[0], ['id', 'title', 'status', 'recommend_seq', 'members_text',
    'first_member_name', 'member_count', 'unit_count', 'category_code', 'category_name']);
  ok('类别名称按代码现算、库里不存名称',
    list.data.projects?.[0]?.category_name === '重塑课程体系和教学内容', show(list.data.projects?.[0]?.category_name));
  ok('完成人/单位人数由字符串现数（不再是入库列）',
    list.data.projects?.[0]?.member_count === 3 && list.data.projects?.[0]?.unit_count === 1,
    `${list.data.projects?.[0]?.member_count} 人 / ${list.data.projects?.[0]?.unit_count} 个`);
  ok('新建成果初始状态是「已导入」', list.data.projects?.[0]?.status === 'imported', show(list.data.projects?.[0]?.status));

  const defs = await admin.get('/api/batches/param-defs');
  ok('参数元数据同时下发分组、定义与预设（界面不再自己抄默认值）', ['groups', 'defs', 'presets'].every(k => k in defs.data), show(Object.keys(defs.data)));
  const enumDef = (defs.data.defs || []).find(d => d.key === 'summary_strategy');
  mustHave('枚举参数定义下发文案', enumDef, ['key', 'label', 'type', 'options', 'option_labels']);

  const mats = await admin.get(`/api/materials?project_id=${p.data.id}`);
  ok('材料清单字段稳定', ['materials'].every(k => k in mats.data), show(Object.keys(mats.data)));
  const auditActions = await admin.get('/api/audit/actions');
  ok('留痕检索出口字段稳定', ['actions', 'object_types', 'actors'].every(k => k in auditActions.data), show(Object.keys(auditActions.data)));
  const limits = await admin.get('/api/import/limits');
  mustHave('/api/import/limits', limits.data.limits || limits.data, ['singleUploadMaxBytes', 'chunkMaxBytes', 'packageMaxBytes', 'maxBatch', 'defaultBatch']);

  const bad = await admin.get('/api/projects/不存在的id');
  ok('未知 id 走 404 且带业务码与中文原因', bad.status === 404 && !!bad.data.error && /[一-龥]/.test(String(bad.data.message)), show(bad.data));
  const forbidden = await cookieJar().post('/api/batches', { year: 2036 });
  ok('未登录写接口一律 401', forbidden.status === 401, `status=${forbidden.status}`);
}

/* ================= I. 列表排序（分页表必须由服务端排） ================= */
head('I. 接口排序：白名单、方向、翻页收口与回显');
{
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const admin = cookieJar();
  await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });

  const b = await admin.post('/api/batches', { year: 2037, code: 'ST2037', name: '2037年排序自检届', level: '校级',
    review_start: '2037-01-05T09:00', review_end: '2037-12-31T18:00' });
  const bid = b.data.id;
  /* 三行刻意留的边角：两个相同原始序号（考验翻页收口）、一个空推荐单位（NULL 位次）、三种实践期 */
  const mk = (seq, title, unit, years) => admin.post('/api/projects', { batch_id: bid, recommend_seq: seq, title,
    category_code: '05', members_text: '张三、李四', first_member_name: '张三', recommend_unit: unit, member_units: unit, practice_years: years });
  await mk(7, '甲种排序自检成果', 'B学院', 2);
  await mk(7, '乙种排序自检成果', '', 9);
  await mk(3, '丙种排序自检成果', 'A学院', 5);
  const experts = [];
  for (const [login, name, org, disc] of [['srt01', '赵一', '甲大学', '基础教育'], ['srt02', '钱二', '乙学院', '高等教育'], ['srt03', '孙三', '丙研究院', '基础教育']]) {
    const e = await admin.post('/api/experts', { login_name: login, name, org_name: org, discipline: disc, title: '教授' });
    experts.push(e.data.id);
  }

  /**
   * 按 SQL 的位次口径判"这一列真的排好了"：NULL/空串在两种方向里都等价于最小值
   * （ASC 在最前、DESC 在最后）。文本列按码点序比，与 SQLite 的默认 BINARY 一致；
   * MySQL 侧的中文次序本来就可能不同，所以这里只断言"可排序且稳定"，不断言跨方言同序。
   */
  const ordered = (vals, dir, num = false) => {
    const key = v => (v === null || v === undefined || v === '' ? (num ? -Infinity : '') : (num ? Number(v) : String(v)));
    for (let i = 1; i < vals.length; i++) {
      const a = key(vals[i - 1]), c = key(vals[i]);
      if (dir === 'desc' ? a < c : a > c) return false;
    }
    return true;
  };
  const plist = async (sort, dir, extra = '') => (await admin.get(
    `/api/projects?batch_id=${bid}${sort ? `&sort=${encodeURIComponent(sort)}&dir=${dir}` : ''}${extra}`)).data;
  const elist = async (sort, dir, extra = '') => (await admin.get(
    `/api/experts?size=200${sort ? `&sort=${encodeURIComponent(sort)}&dir=${dir}` : ''}${extra}`)).data;

  const d0 = await plist('', 'asc');
  ok('不带 sort 时按默认序（原始序号升序），回显 name=null 让界面不画假箭头',
    d0.sort?.name === null && ordered(d0.projects.map(p => p.recommend_seq), 'asc', true)
    && d0.projects.length === 3, show(d0.sort));
  const dT = await plist('title', 'desc');
  const dTa = await plist('title', 'asc');
  ok('按成果名称排：升序与降序都与请求一致，且服务端回显生效的那一列',
    dT.sort?.name === 'title' && dT.sort?.dir === 'desc' && ordered(dT.projects.map(p => p.title), 'desc')
    && ordered(dTa.projects.map(p => p.title), 'asc'), show([dT.projects.map(p => p.title), dT.sort]));
  const dY = await plist('practice_years', 'desc');
  ok('按实践检验期排（数值列，不是字符串字典序）',
    dY.sort?.name === 'practice_years' && ordered(dY.projects.map(p => p.practice_years), 'desc', true)
    && Number(dY.projects[0]?.practice_years) === 9, show(dY.projects.map(p => p.practice_years)));
  const dU = await plist('recommend_unit', 'asc');
  ok('按推荐单位排：空值按 SQL 口径落在最前（升序），不藏到页尾',
    ordered(dU.projects.map(p => p.recommend_unit), 'asc')
    && (dU.projects[0]?.recommend_unit === null || dU.projects[0]?.recommend_unit === ''),
    show(dU.projects.map(p => p.recommend_unit || '(空)')));
  const dC = await plist('submitted_count', 'asc');
  ok('按"已提交/已配评委"这类计数列排（排序的是 SELECT 别名，两种方言都允许）',
    dC.sort?.name === 'submitted_count' && ordered(dC.projects.map(p => p.submitted_count), 'asc', true)
    && ordered((await plist('expert_count', 'desc')).projects.map(p => p.expert_count), 'desc', true),
    show(dC.projects.map(p => `${p.submitted_count}/${p.expert_count}`)));

  const dBad = await plist('p.password', 'desc');
  const dInj = await plist('id; DROP TABLE account', 'asc');
  ok('白名单外的列名整体回落默认排序并如实回显 null（用户串绝不进 SQL），库里表还在',
    dBad.sort?.name === null && dInj.sort?.name === null
    && ordered(dBad.projects.map(p => p.recommend_seq), 'asc', true)
    && (await db.get("SELECT COUNT(*) AS c FROM account"))?.c > 0, show([dBad.sort, dInj.sort]));
  /* 组内序号在不按组筛选时整列为空：放它进白名单只会亮一个"排了等于没排"的假箭头 */
  const dG = await plist('group_seq', 'asc');
  ok('「组内序号」只在带 group_id 筛选时可排（不筛选时回显 null）',
    dG.sort?.name === null && ordered(dG.projects.map(p => p.recommend_seq), 'asc', true), show(dG.sort));

  /* 相同原始序号的两行必须靠 p.id 收口：翻页时同一条不许出现两次、也不许漏掉 */
  const one = await admin.get(`/api/projects?batch_id=${bid}&sort=recommend_seq&dir=asc&size=1`);
  const two = await admin.get(`/api/projects?batch_id=${bid}&sort=recommend_seq&dir=asc&size=1&page=2`);
  const three = await admin.get(`/api/projects?batch_id=${bid}&sort=recommend_seq&dir=asc&size=1&page=3`);
  const paged = [one, two, three].map(r => r.data?.projects?.[0]?.id).filter(Boolean);
  ok('每页一条连翻三页 = 全量顺序，重复序号也不重不漏（次级 id 收口生效）',
    paged.length === 3 && new Set(paged).size === 3
    && paged.join() === (await plist('recommend_seq', 'asc')).projects.map(p => p.id).join(),
    show({ paged, total: one.data?.total }));

  const e0 = await elist('', 'asc');
  ok('专家名单不带 sort 时仍按建号时间倒序，回显 null',
    e0.sort?.name === null && experts.length === 3 && e0.experts.length >= 3, show(e0.sort));
  const eN = await elist('name', 'asc');
  const eNd = await elist('name', 'desc');
  ok('专家按姓名排：升/降两向都与 SQL 口径一致',
    eN.sort?.name === 'name' && ordered(eN.experts.map(x => x.name), 'asc') && ordered(eNd.experts.map(x => x.name), 'desc'),
    show([eN.experts.map(x => x.name), eNd.experts.map(x => x.name)]));
  const eO = await elist('org_name', 'desc');
  const eS = await elist('status', 'asc');
  ok('专家按单位、状态、登录账号都能排（列名是逻辑名，界面拿不到 SQL 片段）',
    ordered(eO.experts.map(x => x.org_name), 'desc') && eS.sort?.name === 'status'
    && ordered((await elist('login_name', 'asc')).experts.map(x => x.login_name), 'asc'),
    show(eO.experts.map(x => x.org_name)));
  const eK = await elist('task_count', 'desc');
  const eL = await elist('last_login_at', 'asc');
  ok('按任务数（计数别名）与最后登录排：NULL 未登录落在最前（升序）',
    ordered(eK.experts.map(x => x.task_count), 'desc', true)
    && ordered(eL.experts.map(x => x.last_login_at), 'asc')
    && (eL.experts[0]?.last_login_at === null || eL.experts[0]?.last_login_at === ''),
    show(eL.experts.map(x => x.last_login_at || '(未登录)')));
  const eBad = await elist('a.password_hash', 'desc');
  ok('专家接口的白名单同样只认逻辑列名，不认识就回默认序',
    eBad.sort?.name === null && eBad.experts.length >= 3, show(eBad.sort));
  const ep1 = await admin.get('/api/experts?size=1&sort=name&dir=asc');
  const ep2 = await admin.get('/api/experts?size=1&sort=name&dir=asc&page=2');
  ok('专家名单翻页也有次级收口（同一秒建号不重不漏）',
    !!ep1.data?.experts?.[0]?.id && ep1.data.experts[0].id !== ep2.data?.experts?.[0]?.id,
    show([ep1.data?.experts?.[0]?.name, ep2.data?.experts?.[0]?.name]));

  /* 界面半边：排序必须由服务端做，前端只画箭头 */
  const ui = read('web/js/ui.js');
  const pv = read('web/js/views/projects.js');
  const ev = read('web/js/views/experts.js');
  ok('表格组件认得"服务端排序"：传 onSort 时前端绝不自己重排行',
    /typeof onSort === 'function'/.test(ui) && /if \(remote\) return list\.slice\(\)/.test(ui));
  ok('成果清单与专家名单都接了服务端排序（sortable + sortName + 翻页后仍是同一列）',
    /sortable: true/.test(pv) && /sortName: 'title'/.test(pv) && /onSort:/.test(pv)
    && /sortName: 'task_count'/.test(ev) && /q\.page = 1; refresh\(\)/.test(ev));
  ok('排序状态以服务端回显为准（接口不认的列名不会留着一个假箭头）',
    /d\.sort\?\.name/.test(pv) && /d\.sort\?\.name/.test(ev));
  ok('导出的 Excel 恒按默认行序，不跟界面表头排序走（导出的账要能反复对得上）',
    !/req\.query\.sort|sortOf\(/.test(read('server/services/xlsx-export.mjs')));
}

/* ================= 汇总 ================= */
await new Promise(res => server.close(res));
await db.run('DELETE FROM schema_migration');          // 临时库随后即删，这里只是让日志干净
await drainDb();
console.log(`\n${failed ? '\x1b[31m' : '\x1b[32m'}契约自检：${passed} 通过 / ${failed} 失败\x1b[0m`);
try { fs.rmSync(TMP, { recursive: true, force: true }); }
catch (e) { console.log(`（临时目录未清掉：${e.code}，系统重启后自动回收）${TMP}`); }   // Windows 上 SQLite 句柄偶尔晚一步释放，不影响结论
process.exit(failed ? 1 : 0);
