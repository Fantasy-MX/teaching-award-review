import { Router } from 'express';
import multer from 'multer';
import { patchMulterNames } from '../lib/upload.mjs';
import config from '../config.mjs';
import { db } from '../db/index.mjs';
import { h, ok } from '../lib/http.mjs';
import { requireRole, signPreview, verifyPreview } from '../lib/auth.mjs';
import { clean, sha256 } from '../lib/util.mjs';
import { badRequest, notFound, forbidden, assert } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { getStorage, mimeOf, INLINE_EXT, CONVERT_EXT } from '../lib/storage.mjs';
import { parseRange, contentRange } from '../lib/range.mjs';
import { get as cacheGet, set as cacheSet } from '../lib/authz-cache.mjs';
import { addVersion, attachPreview, removeMaterial, listVersions, ensureMaterial } from '../services/material.mjs';
import { getParams, materialMaxBytes } from '../lib/params.mjs';

const r = Router();
const admin = requireRole('admin');
const upload = patchMulterNames(multer({ storage: multer.memoryStorage(), limits: { fileSize: config.storage.maxBytes } }), { fileSize: config.storage.maxBytes });

/**
 * 材料查看权：专家仅限本人被分配项目。
 * 结果进极短 TTL 缓存（默认 4 秒）——专家长时间翻阅时浏览器会连续发很多区间请求，
 * 每个都查一次库会把鉴权变成热点。分配关系一变（派发/替换/名单调整）由 assign 侧
 * 调 invalidate('view:') 立即作废，收紧权限不等 TTL。
 */
const VIEW_KEY = 'view:';
async function canView(account, projectId) {
  if (account.role === 'admin') return { ok: true, as: 'admin' };
  const key = `${VIEW_KEY}${account.id}:${projectId}`;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;
  const t = await db.get('SELECT id FROM assign_task WHERE project_id = ? AND expert_id = ? AND active_key IS NOT NULL AND status <> ?',
    [projectId, account.id, 'replaced']);
  return cacheSet(key, t ? { ok: true, as: 'expert', task_id: t.id } : { ok: false });
}

async function batchSizeCheck(batchId) {
  const p = await getParams(batchId).catch(() => ({}));
  return {
    allowed: String(p.material_allowed_ext || config.storage.allowed.join(',')).split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    maxBytes: materialMaxBytes(p),
  };
}

/**
 * 专家侧字段白名单：storage_key / sha256 / preview_key / uploaded_by 属于管理侧信息，
 * 对材料查看权之外的内容一律不下发（最小授权，减少信息暴露面）。
 */
const EXPERT_MAT_KEYS = ['id', 'project_id', 'kind', 'name', 'sort', 'status'];
const EXPERT_VER_KEYS = ['id', 'material_id', 'project_id', 'ver_no', 'file_name', 'ext', 'mime',
  'size_bytes', 'change_type', 'change_note', 'is_current', 'created_at'];
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => k in obj).map(k => [k, obj[k]]));

/** 项目材料清单（含当前版与历史版） */
r.get('/', requireRole(), h(async (req, res) => {
  const projectId = clean(req.query.project_id, 32);
  assert(projectId, '请指定成果');
  const access = await canView(req.account, projectId);
  if (!access.ok) throw forbidden('你只能查看自己被分配成果的材料');
  const isExpert = req.account.role !== 'admin';
  /* 专家只看"在用"的材料：已移除条目的版本链虽然还在（管理侧要能核对与恢复），
     但列给专家会让专家对着一份管理员已判定作废的 PDF 打分。 */
  const mats = await db.all(
    `SELECT * FROM material WHERE project_id = ? ${isExpert ? "AND status = 'active'" : ''} ORDER BY sort, name`, [projectId]);
  for (const m of mats) {
    m.versions = await listVersions(m.id);
    m.current = m.versions.find(v => v.is_current) || null;
    if (isExpert) {
      m.versions = m.versions.map(v => pick(v, EXPERT_VER_KEYS));
      m.current = m.current ? pick(m.current, EXPERT_VER_KEYS) : null;
    }
  }
  ok(res, { materials: isExpert ? mats.map(m => pick(m, [...EXPERT_MAT_KEYS, 'versions', 'current'])) : mats,
    can_manage: req.account.role === 'admin' });
}));

/** 新建材料（评审过程中临时增加 1-2 份材料，需求明确支持） */
r.post('/', admin, h(async (req, res) => {
  const projectId = clean(req.body?.project_id, 32);
  const kind = String(req.body?.kind || 'other');
  const name = clean(req.body?.name, 200);
  assert(projectId && name, '请指定成果与材料名称');
  assert(['application', 'annex'].includes(kind), '评审材料只能是申报书或申报书附件');
  const proj = await db.get('SELECT batch_id FROM project WHERE id = ?', [projectId]);
  if (!proj) throw notFound('成果不存在');
  const m = await ensureMaterial({ projectId, kind, name, sort: (await db.get('SELECT COUNT(*) AS c FROM material WHERE project_id = ?', [projectId]))?.c || 0 });
  await audit(req, { action: 'material.create', objectType: 'material', objectId: m.id, objectLabel: name, batchId: proj.batch_id,
    detail: { project_id: projectId, kind, restored: !!m.restored || false } });
  ok(res, { material: m, restored: !!m.restored,
    note: m.restored ? '该材料此前被移除，已恢复为在用状态（历史版本全部保留），请直接上传新版本'
      : (m.created_at ? '材料已就绪，请上传首个版本' : '') });
}));

/** 上传新版本（禁止覆盖旧版） */
r.post('/:id/versions', admin, upload.single('file'), h(async (req, res) => {
  const mat = await db.get('SELECT * FROM material WHERE id = ?', [req.params.id]);
  if (!mat) throw notFound('材料不存在');
  if (!req.file) throw badRequest('未收到文件');
  const proj = await db.get('SELECT batch_id FROM project WHERE id = ?', [mat.project_id]);
  const changeType = String(req.body?.change_type || 'supplement');
  assert(['initial', 'supplement', 'substantive'].includes(changeType), '变更性质只能是 首次/补充附件/实质修改');
  const out = await addVersion({
    projectId: mat.project_id, materialId: mat.id, buffer: req.file.buffer, fileName: req.file.originalname,
    changeType, note: clean(req.body?.note, 500), actorId: req.account.id, batchSizeCheck: await batchSizeCheck(proj.batch_id),
  });
  await audit(req, { action: 'material.upload_version', objectType: 'material', objectId: mat.id, objectLabel: mat.name,
    batchId: proj.batch_id, detail: { ...out, file: req.file.originalname, change_type: changeType } });
  ok(res, { ...out,
    notice: changeType === 'substantive'
      ? `已生成新版本；${out.recheck.count} 位已提交评分的专家任务已置为「需重评」，未打分的专家直接看到新版`
      : '已生成新版本（补充附件，不触发重评）' });
}));

/** Word 等不可内联材料：管理员上传 PDF 预览伴生文件 */
r.post('/versions/:versionId/preview-file', admin, upload.single('file'), h(async (req, res) => {
  if (!req.file) throw badRequest('未收到 PDF 文件');
  const out = await attachPreview({ versionId: req.params.versionId, buffer: req.file.buffer, fileName: req.file.originalname, actorId: req.account.id });
  await audit(req, { action: 'material.attach_preview', objectType: 'material_version', objectId: req.params.versionId, detail: out });
  ok(res, out);
}));

/** 申请预览票据（短时有效；服务端裁决权限，URL 不含存储路径） */
r.get('/versions/:versionId/preview-token', requireRole(), h(async (req, res) => {
  const ver = await db.get('SELECT v.*, m.project_id, m.kind, m.name, m.status AS material_status FROM material_version v JOIN material m ON m.id = v.material_id WHERE v.id = ?', [req.params.versionId]);
  if (!ver) throw notFound('材料版本不存在');
  const access = await canView(req.account, ver.project_id);
  if (!access.ok) throw forbidden('你只能查看自己被分配成果的材料');
  /* M-04：已移除材料不再对专家开放（列表里看不到，但持版本 ID 仍能开票/取流）。
     管理员保留访问，便于事后再看已移除材料的原件。 */
  if (req.account.role === 'expert' && ver.material_status !== 'active') throw forbidden('该材料已移除，无法查看');
  /* 取流留痕（2026-11-07 五视角审阅·安全）：水印/禁下载是前端"防君子"口径，原件字节理论上可被保存；
     补一条"谁在何时为哪份材料开了预览票"的审计，异常事后可追溯。只记开票不记每个 Range 分片，避免日志爆量。 */
  await audit(req, { action: 'material.preview_open', objectType: 'material_version', objectId: ver.id, objectLabel: ver.name || ver.file_name || '',
    detail: { project_id: ver.project_id, kind: ver.kind } });
  const token = signPreview(ver.id, req.account.id);
  const inline = INLINE_EXT.has(ver.ext) || !!ver.preview_key;
  const watermark = `${req.account.name} · ${req.account.login_name}`;
  /* preview_url 必须自带 v：preview.html 以 (v,t) 两者为准做二次核验，
     早先只给 t，管理员从项目页点开就报「预览链接不完整」。
     **水印文字不进 URL**：姓名与登录账号一旦拼在地址里，就会留在浏览器历史、代理日志与截图里，
     而且任何人都能改写它来伪造"别人看过的"水印。水印由下面的接口按票据当场返回。 */
  const previewUrl = `/preview.html?${new URLSearchParams({
    v: ver.id, t: token, name: ver.file_name || '',
  })}`;
  /* 预览页要按"这份文件实际有多大"决定是整份取进来显示百分比、还是交给查看器按页取数，
     所以这里给的是**流接口真正会发出去的字节数**：Word/文档材料在线渲染的是伴生 PDF，
     库里 size_bytes 记的是原文件，两者不是一个数。
     这里一律以 stat 为准（一次取数，与 stream 接口同一次开销），而不是"库里那个数先用着"：
     库里的 size_bytes 是上传时按**当时那份**记的，而线性化等入库后重排会改变字节数，
     以陈旧值当总数会画出"99% 之后又跳回 40%"那种更吓人的假进度（2026-10-20 交叉复核提出）。
     stat 取不到才退回 size_bytes——界面那条路自己会降级成不确定进度，预览不能因为问不到体积就失败。 */
  const usePdf = !INLINE_EXT.has(ver.ext) && !!ver.preview_key;
  let streamBytes = Number(ver.size_bytes) || 0;
  try {
    const st = await (await getStorage()).stat(usePdf ? ver.preview_key : ver.storage_key);
    if (st?.size) streamBytes = st.size;
  } catch { /* 对象不存在/驱动不支持 stat：按上面的说明退回 */ }
  /* MB→字节要整数：配置写成 0.5 这种小数时下发非整数"字节数"，
     前端拿它做除法会算出 NaN%（数值可以由部署方写成什么样，判据就得先替它兜住） */
  const bufferMaxBytes = Math.round(config.preview.bufferMaxMb * 1048576);
  /* 浏览器端缓存的三个入参：查看人（同一台公用电脑换人不能命中上一位的缓存）、
     总容量上限（0 = 关闭，前端据此直接走网络）、以及"这份材料会不会被缓存"——
     文件本身不随票据过期而失效，所以缓存允许跨票据存在；退出登录时前端整体清空。 */
  const cacheMaxBytes = Math.round(config.preview.cacheMaxMb * 1048576);
  /* 浏览器缓存键里的**内容指纹**（2026-10-22 交叉复核 #3）。
     原先键只到「查看人 + 版本 + 字节数」，而"字节数"当不了内容标识：
     批量导入的「同名覆盖」（`replaceCurrentVersion`）复用的是同一行 `material_version`，
     version_id 不变，换上来那份只要**长度恰好相同**，键就一模一样——浏览器继续端出旧那份 PDF，
     管理员自己都会看到"明明改了却还没改"，界面一句提示都没有。
     判据换成存储键的摘要：存储键是**内容寻址**的（`buildKey` 里带 sha256 前缀），内容一变键就变。
     取的是"实际渲染那一份"的键（Word 材料是伴生 PDF），所以伴生文件被重挂也会让指纹变。
     下发的是摘要而不是键本身——预览这条接口从不暴露存储路径（见上面 preview_url 那段注释）。 */
  const renderedKey = String((usePdf ? ver.preview_key : ver.storage_key) || '');
  ok(res, {
    token,
    preview_url: previewUrl,
    file_url: `/api/materials/stream/${ver.id}?t=${encodeURIComponent(token)}`,
    ext: ver.ext, inline, file_name: ver.file_name, size_bytes: ver.size_bytes,
    /* 在线**渲染**的是什么格式：Word/文档材料走伴生 PDF，界面据此决定要不要挂 `#toolbar=0`
       （原先只看 ext，伴生 PDF 那条路把浏览器查看器的工具栏连同下载按钮一起露出来了——
       与"材料只可在线预览、不可下载"相违，2026-10-20 修）。`ext` 保持原样不动，
       别处的"该格式不支持在线预览"这类文案读的还是上传时那个后缀。 */
    render_ext: usePdf ? 'pdf' : (ver.ext || 'pdf'),
    /* 渲染用的字节数与"整份取进浏览器"的上限：都由服务端下发，界面不写死数字（需求方口径：数值不写死）。
       上限为 0 时预览页一律走区间取数——这条开关是给带宽小、机器弱的部署方自己关掉的。 */
    stream_bytes: streamBytes, buffer_max_bytes: bufferMaxBytes,
    viewer: req.account.login_name || req.account.id, cache_max_bytes: cacheMaxBytes,
    /* 内容指纹：前端把它放进 IndexedDB 缓存键（`material-cache.js` 的 keyOf）。
       没有它就没有"同长度替换"的失效判据，见上面那段注释 */
    content_tag: renderedKey ? sha256(renderedKey).slice(0, 16) : '',
    need_pdf: !inline && CONVERT_EXT.has(ver.ext),
    watermark,
    expires_in: config.preview.ttlSeconds,
    download: false,
  });
}));

/**
 * 材料字节的防外泄响应头（2026-11-07 轻量加固，方案 B）。
 * 只加头：不改 PDF 字节、不动 Range 流式 / 线性化 / 12h 本地缓存 / 2h 票据这些既定折中。
 * · 票据就放在 URL 的 ?t= 里，PDF 内点外链时浏览器默认会把这个完整地址当 Referer 发出去，
 *   no-referrer 把这条"票据随外链外泄"的路径关掉（全局 same-origin 只挡跨站，这里更严）。
 * · CORP + Cache-Control: private 让 CDN / 共享代理既不跨站吐字节、也不把带身份的响应存起来。
 * · Vary: Cookie：带会话取流时会校验票面账号与当前登录账号一致，响应随会话变化，
 *   合并进 Vary（不覆盖上游可能已有的 Accept-Encoding）避免中间的缓存把一个账号的字节回给另一个。
 * 边界：这些只提高门槛，**挡不住已授权专家的"另存为"** —— 字节到了浏览器就一定存得下来。
 */
function antiLeakHeaders(res) {
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  const prev = String(res.getHeader('Vary') || '').split(',').map(s => s.trim()).filter(Boolean);
  res.setHeader('Vary', [...new Set([...prev, 'Cookie'])].join(', '));
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
}

/**
 * 材料流：只允许 inline，严禁下载；票据绑定版本与查看人，二次校验权限。
 *
 * 并发关键改动：原先 `storage.get()` 把整份 PDF 读进内存再 res.end(buf)。
 * 十几位专家同时长时间翻阅几十 MB 的申报书时，内存占用是"并发数 × 文件大小"，
 * 1c1g 实例必然被打爆；而且浏览器内置 PDF 查看器本来就按字节区间取数，
 * 不支持 Range 时它还会整份重取。现在改为按区间流式搬运，单请求内存与文件大小无关。
 * 安全口径不变：无票据 403、票据与版本绑定、非分配项目 403、inline 不可下载、no-store、水印。
 */
r.get('/stream/:versionId', h(async (req, res) => {
  const claim = verifyPreview(req.query.t);
  if (!claim) throw forbidden('预览链接已失效，请重新打开材料');
  if (claim.v !== req.params.versionId) throw forbidden('预览票据与请求材料不匹配');
  const ver = await db.get(
    'SELECT v.id, v.ext, v.mime, v.size_bytes, v.storage_key, v.preview_key, v.file_name, m.project_id, m.name, m.status AS material_status'
    + ' FROM material_version v JOIN material m ON m.id = v.material_id WHERE v.id = ?', [req.params.versionId]);
  if (!ver) throw notFound('材料版本不存在');
  /* 取流时按票面账号回库确认"账号还在、还有效、还有查看权"——不读 req.account 也不走
     身份缓存。票据能活两小时，停用/降级/换角色必须在这两小时内立刻断掉全文来源。 */
  const acc = await db.get("SELECT id, role FROM account WHERE id = ? AND status = 'active'", [claim.e]);
  if (!acc) throw forbidden('无权查看该材料');
  /* M-04：专家侧不再取已移除材料的正文字节；管理员保留，便于追溯已移除材料。 */
  if (acc.role === 'expert' && ver.material_status !== 'active') throw forbidden('该材料已移除，无法查看');
  /* 票据是 bearer：链接进 URL/日志后可能被旁人拿到。带会话取流时强制票面账号==当前登录账号，
     堵住" logged-in 为 Y 却用 X 的票"这条路；无会话（新浏览器打开分享链接）仍按票面账号回库复核。 */
  if (req.account && req.account.id !== claim.e) throw forbidden('预览链接与当前登录账号不一致，请重新打开材料');
  const access = await canView(acc, ver.project_id);
  if (!access.ok) throw forbidden('无权查看该材料');

  const storage = await getStorage();
  const usePdf = !INLINE_EXT.has(ver.ext) && ver.preview_key;
  const key = usePdf ? ver.preview_key : ver.storage_key;
  const ext = usePdf ? 'pdf' : ver.ext;

  /* 文件总长度：优先用入库时记录的声明字节；缺失或伴生文件再问一次存储 */
  let size = Number(ver.size_bytes) || 0;
  if (!size || usePdf) size = (await storage.stat(key))?.size || 0;
  if (!size) throw notFound('文件不存在或已被移除');

  const range = parseRange(req.headers.range, size);
  if (range.kind === 'unsatisfiable') {
    res.setHeader('Content-Range', `bytes */${size}`);
    res.setHeader('Accept-Ranges', 'bytes');
    return res.status(416).end();
  }
  if (range.kind === 'invalid') throw badRequest('Range 请求头格式不正确（本接口只支持单区间 bytes=a-b）');

  const partial = range.kind === 'partial' || range.kind === 'too-wide';
  const start = partial ? range.start : 0;
  const end = partial ? range.end : size - 1;
  /* 整份取流（非 Range 分片）才记一条审计：分片请求一次预览会有几十条，记全了日志爆量且无额外信息。
     M12：bearer-only（无会话）时 req.account 为空，通过 actorOverride 把 actor/role 明确写成
     票据上的账号（claim.e）与其库中角色，不再落 actor_id=NULL、actor_role='system'，
     否则日志筛选与导出"操作人"列都查不到具体专家。带会话时票据账号必须与登录账号一致（上面已校验），
     结果相同。 */
  if (!partial) {
    await audit(req, { action: 'material.stream_full', objectType: 'material_version', objectId: ver.id, objectLabel: ver.name || '',
      actorOverride: { actorId: claim.e, actorRole: acc.role }, detail: { account: claim.e, bytes: size } });
  }

  const got = await storage.stream(key, { start, end, size });
  /* 驱动不支持流式（或对象不存在）时退回整读，保证功能不倒退，但常态不在此路径 */
  if (!got || !got.stream) {
    const buf = await storage.get(key);
    if (!buf) throw notFound('文件不存在或已被移除');
    /* 类型只由**我们自己的扩展名白名单**派生，绝不用上传方上报的 MIME：
       后缀与内容的一致性已在写入时验过（lib/file-signature.mjs），这里再把
       "客户端声称是什么就按什么发"这条路彻底封掉——否则将来任何一处把
       客户端 mime 写进 material_version.mime，材料流就变成同源执行脚本的入口。 */
    res.setHeader('Content-Type', mimeOf(ext) || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="preview-${ver.id.slice(0, 8)}.${ext}"`);
    antiLeakHeaders(res);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', buf.length);
    return res.end(buf);
  }

  res.status(partial ? 206 : 200);
  res.setHeader('Content-Type', mimeOf(ext) || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="preview-${ver.id.slice(0, 8)}.${ext}"`);
  antiLeakHeaders(res);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Length', got.end - got.start + 1);
  if (partial) res.setHeader('Content-Range', contentRange(got.start, got.end, size));

  /* 客户端中途关页面是常态（翻阅时频繁取消请求）：必须把上游流销毁，否则连接与句柄悬着 */
  const abort = () => { try { got.stream.destroy(); } catch { /* 已关闭 */ } };
  res.on('close', abort);
  got.stream.on('error', err => {
    console.warn(`[stream] 材料读取中断 ${ver.id}: ${err.message}`);
    abort();
    if (!res.headersSent) res.status(500).json({ error: 'INTERNAL', message: '材料读取失败，请重新打开' });
    else res.destroy();
  });
  got.stream.pipe(res);
}));

/** 查看历史版本内容（同样只读、同样不可下载） */
r.get('/:id/versions', admin, h(async (req, res) => {
  const mat = await db.get('SELECT * FROM material WHERE id = ?', [req.params.id]);
  if (!mat) throw notFound('材料不存在');
  ok(res, { material: mat, versions: await listVersions(mat.id) });
}));

/** 回滚到某历史版 = 以旧内容新建一版（不改写历史） */
r.post('/:id/revert', admin, h(async (req, res) => {
  const mat = await db.get('SELECT * FROM material WHERE id = ?', [req.params.id]);
  if (!mat) throw notFound('材料不存在');
  const verNo = Number(req.body?.ver_no);
  assert(verNo >= 1, '请指定要恢复的版本号');
  const src = (await listVersions(mat.id)).find(v => v.ver_no === verNo);
  if (!src) throw notFound('该版本不存在');
  const storage = await getStorage();
  const buf = await storage.get(src.storage_key);
  if (!buf) throw notFound('版本文件缺失');
  const proj = await db.get('SELECT batch_id FROM project WHERE id = ?', [mat.project_id]);
  const out = await addVersion({
    projectId: mat.project_id, materialId: mat.id, buffer: buf, fileName: src.file_name,
    changeType: String(req.body?.change_type || 'substantive'),
    note: `恢复自 v${verNo}：${clean(req.body?.note, 400) || '未填写说明'}`, actorId: req.account.id,
    batchSizeCheck: await batchSizeCheck(proj.batch_id),
  });
  await audit(req, { action: 'material.revert', objectType: 'material', objectId: mat.id, objectLabel: mat.name, batchId: proj.batch_id, detail: { from_ver: verNo, ...out } });
  ok(res, out);
}));

r.post('/:id/remove', admin, h(async (req, res) => {
  const out = await removeMaterial(req.params.id, req.account.id);
  await audit(req, { action: 'material.remove', objectType: 'material', objectId: req.params.id, detail: { reason: clean(req.body?.reason, 400) } });
  ok(res, out);
}));

/** 材料齐备性核查：申报书与申报书附件两份 PDF 是否建立、是否已有版本 */
r.get('/check/project/:projectId', admin, h(async (req, res) => {
  const projectId = clean(req.params.projectId, 32);
  const mats = await db.all("SELECT * FROM material WHERE project_id = ? AND status = 'active' ORDER BY sort", [projectId]);
  const need = [['application', '申报书'], ['annex', '申报书附件']];
  const missing = need.filter(([k]) => !mats.some(m => m.kind === k)).map(([, label]) => label);
  const withoutVersion = [];
  for (const m of mats) {
    const v = await db.get('SELECT COUNT(*) AS c FROM material_version WHERE material_id = ?', [m.id]);
    if (!v?.c) withoutVersion.push(m.name);
  }
  ok(res, { materials: mats, missing, without_version: withoutVersion, ready: missing.length === 0 && withoutVersion.length === 0 });
}));

export default r;
