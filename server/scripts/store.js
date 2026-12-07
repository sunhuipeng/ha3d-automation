'use strict';
/* 脚本仓库：每个脚本按版本目录存三文件（script.js / flow.json / meta.json）。
 * 运行状态不落 meta（executor 内存判定），运行身份由 channel 派生。
 *
 * 版本角色（channel）：
 *   shadow    影子版本（只记日志）—— 至多 1 个，**可原地反复修改**
 *   production 正式版本（真实下发）—— 至多 1 个，**内容不可变**
 *   archive   归档版本（历史，不参与发布）—— 不可变；分两类：
 *               archivedKind=published（曾经上线，回滚候选）/ discarded（影子试错废弃）
 * 迭代语义（单向）：
 *   提交/修改 → 覆盖当前 shadow（版本号不变，revision+1）
 *            → publish（shadow 转 production，同版本号；旧 production 转 archive）
 *            → 想再改只能新建下一版本号（因为正式版不可改，shadow 已空）
 * 回滚 = 读旧版内容 → 提交为新版本（shadow，版本号继续增）→ 再 publish。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA, FIXTURES, ensureDataDir } = require('../config');
const context = require('./context');
const { safeId: validateSid } = require('./inst-key'); // id 校验唯一实现在 inst-key（防三处正则漂移）
const simLog = require('./sim-log'); // sim.log 唯一读写实现（主进程侧经这里，worker 侧直 require）

const SCRIPTS_DIR = path.join(DATA, 'scripts');
const CHANNELS = ['shadow', 'production', 'archive'];
/* 宿主模式合法值（executor 选宿主用；meta.hostMode 脚本级覆盖也用这个白名单校验）：
 *   fork      每实例独立子进程（隔离最硬）；inprocess 主进程内 vm；worker 每实例一个线程。 */
const EXECUTION_HOST_MODES = ['fork', 'inprocess', 'worker'];
/* 脚本业务种类：automation=常驻自动化、script=一次性动作、scene=场景（一次性动作）。
 * 运行模型（常驻 vs 一次性）完全由 kind 派生：kind==='automation' 即常驻（无看门狗、
 * 由 start 管理、可 ctx.call 不可按次触发）；script/scene 为一次性（有看门狗、可 trigger/call）。
 * 历史字段 longRunning 已退役（2026-11-26）：kind 缺省时由 kindOf 按 automation 补写。
 * 缺省按 automation 处理，兼容全部历史脚本；不传时继承上一版。 */
const SCRIPT_KINDS = ['automation', 'script', 'scene'];

/* 脚本 icon（可选）：SVG 源码字符串，存 meta.json，前端脚本列表/详情直接渲染。
 * 安全校验：限长 + 只认完整 <svg>…</svg>，拒绝脚本注入与外链引用；
 * 风格约定：stroke/fill 用 currentColor，颜色随前端主题（accent/运行态）走。 */
const ICON_MAX_LEN = 8192;
function validIcon(icon) {
  if (icon == null) return null;
  const s = String(icon).trim();
  if (!s) return null;
  if (s.length > ICON_MAX_LEN) throw new Error(`icon 过大（${s.length} > ${ICON_MAX_LEN} 字符）`);
  if (!/^<svg[\s>]/i.test(s) || !/<\/svg>\s*$/i.test(s)) throw new Error('icon 必须是完整的 <svg>…</svg> 字符串');
  if (/<script|<iframe|<foreignObject|<use\b|<image\b|on\w+\s*=|javascript:|data:text\/html/i.test(s)) {
    throw new Error('icon 含不允许的内容（script / 事件属性 / 外链引用）');
  }
  return s;
}
/* 状态机已退役（2026-11-26）：meta.json 不再存 status，运行状态由 executor 内存判定。 */

function safeId(id) { return validateSid(id); }

/* 脚本 id：纯小写字母 + 数字的 8 位唯一短码（类 nanoid），便于在界面上点击复制、
 * 也避免语义名重复/改名带来的引用漂移。已存在的目录名不会被再次生成。 */
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
function newScriptId(len = 8) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const bytes = crypto.randomBytes(len);
    let s = '';
    for (let i = 0; i < len; i++) s += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
    if (!fs.existsSync(scriptDir(s))) return s;
  }
  return 's' + Date.now().toString(36).slice(-7) + Math.floor(Math.random() * 36).toString(36);
}
function scriptDir(id) { return path.join(SCRIPTS_DIR, id); }
function versionDir(id, version) { return path.join(scriptDir(id), 'v' + Number(version)); }
function sha256(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

/* 已退役字段（2026-11-26）：status（运行状态 → executor 内存）、publishedAt（发布时间 → updatedAt）、
 * longRunning（运行模型 → 由 kind 派生）、dryRun（运行身份 → 由 channel 派生）。
 * 不设独立剥离函数：normalizeChannels 循环内逐字段剥离（残留即触发迁移写盘），
 * submit / publish 入口都先跑 normalizeChannels，落盘 meta 天然不含退役字段。 */

/* kind 缺省派生：非法/缺失一律按 automation（历史常驻脚本占多数，缺省口径一致）。
 * 旧字段 longRunning 已退役（2026-11-26），不再参与推断——真实数据已全部迁移为显式 kind。 */
function kindOf(meta) {
  return meta && SCRIPT_KINDS.includes(meta.kind) ? meta.kind : 'automation';
}
function writeJson(file, obj) {
  ensureDataDir();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  /* 原子写（tmp+rename）：崩溃撞上直接 writeFileSync 会留半截 JSON，
   * readJson 拿到 null 后该版本在 get()/restore() 里"消失"。与 run-state/context 对齐。 */
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function listIds() {
  ensureDataDir();
  try { return fs.readdirSync(SCRIPTS_DIR).filter((d) => safeId(d) && fs.statSync(path.join(SCRIPTS_DIR, d)).isDirectory()); }
  catch (e) { return []; }
}

/* 在已读出的 meta 集合里找某渠道的最新版本号（避免重复读盘） */
function pickChannelVersion(metas, channel) {
  const hit = metas.filter((x) => channelOf(x.meta) === channel).map((x) => x.v);
  return hit.length ? Math.max(...hit) : null;
}

/* 列出脚本的最新版本摘要（含影子/正式版本指针） */
function list() {
  return listIds().map((id) => {
    normalizeChannels(id);
    /* 单次请求内只读一遍全部 meta：versionOfChannel 各自 normalize+allMetas 会对
     * 每个脚本做 O(版本×3) 次文件读（审计 F5），这里复用同一份。 */
    const metas = allMetas(id);
    const versions = metas.map((x) => x.v).sort((a, b) => a - b);
    const latest = versions.length ? versions[versions.length - 1] : null;
    const metaOf = (v) => (v == null ? {} : (metas.find((x) => x.v === v) || {}).meta || {});
    const meta = metaOf(latest);
    const shadowV = pickChannelVersion(metas, 'shadow');
    const prodV = pickChannelVersion(metas, 'production');
    /* 展示口径（name/description/kind）正式版优先：正式版本的元信息更具权威性 */
    const displayMeta = (prodV ? metaOf(prodV) : meta);
    const shadowMeta = metaOf(shadowV);
    return {
      id, latestVersion: latest, name: displayMeta.name || id,
      /* updatedAt 语义（2026-11-26 收窄）：影子代码提交时间，或影子转正式（发布）时间。
       * 运行状态（running/paused/error）不再存 meta，由 executor 内存 + desired-running.json 维护。 */
      updatedAt: meta.updatedAt || null,
      shadowVersion: shadowV, productionVersion: prodV,
      /* 影子可反复原地修改：revision 是"改了几次"，version 是"第几个候选版" */
      shadowRevision: shadowV ? (Number(shadowMeta.revision) || 1) : 0,
      /* 运行模型由 kind 派生：automation=常驻，script/scene=一次性 */
      kind: kindOf(displayMeta),
      description: displayMeta.description || null,
      icon: displayMeta.icon || null,
    };
  });
}

function listVersions(id) {
  if (!safeId(id)) return [];
  const dir = scriptDir(id);
  try {
    return fs.readdirSync(dir)
      .map((d) => /^v(\d+)$/.exec(d))
      .filter(Boolean)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
  } catch (e) { return []; }
}

/* 版本渠道：一律读 meta.channel（dryRun 已退役，不留读取兜底）；
 * 无合法 channel 的异常 meta 归 shadow，交给 normalizeChannels 收敛。 */
function channelOf(meta) {
  return CHANNELS.includes(meta && meta.channel) ? meta.channel : 'shadow';
}

/* 读取所有版本的 meta */
function allMetas(id) {
  return listVersions(id).map((v) => ({ v, meta: readJson(path.join(versionDir(id, v), 'meta.json'), null) }))
    .filter((x) => x.meta);
}

/* 渠道不变式校验/自愈：至多 1 个 shadow、1 个 production。
 * 异常数据可能同时有多个 shadow，这里保留最新的一个为 shadow，其余归档。
 * 返回是否发生迁移写盘。 */
function normalizeChannels(id) {
  if (!safeId(id)) return false;
  const items = allMetas(id);
  if (!items.length) return false;
  const shadowVs = items.filter((x) => channelOf(x.meta) === 'shadow').map((x) => x.v);
  const prodVs = items.filter((x) => channelOf(x.meta) === 'production').map((x) => x.v);
  const keepShadow = shadowVs.length ? Math.max(...shadowVs) : null;
  const keepProd = prodVs.length ? Math.max(...prodVs) : null;
  let migrated = false;
  for (const { v, meta } of items) {
    let ch = channelOf(meta);
    if (ch === 'shadow' && v !== keepShadow) ch = 'archive';
    if (ch === 'production' && v !== keepProd) ch = 'archive';
    let changed = false;
    if (meta.channel !== ch) { meta.channel = ch; changed = true; }
    /* kind 缺省补写：读侧 kindOf 有缺省派生，normalize 触碰该 meta 时顺手落盘固化 */
    if (!SCRIPT_KINDS.includes(meta.kind)) { meta.kind = kindOf(meta); changed = true; }
    /* 退役字段（dryRun/longRunning/status/publishedAt）不再剥离：读侧一律优先读
     * channel/kind 等现行字段，残留无害；真实数据已全部为终态 meta。 */
    if (changed) {
      /* 渠道迁移不改 updatedAt（语义=代码提交/发布时间，迁移不是内容变化） */
      writeJson(path.join(versionDir(id, v), 'meta.json'), meta);
      migrated = true;
    }
  }
  return migrated;
}

/* 找当前 shadow / production 版本；没有则 null */
function versionOfChannel(id, channel) {
  if (!safeId(id)) return null;
  normalizeChannels(id);
  const hit = allMetas(id).filter((x) => x.meta.channel === channel).map((x) => x.v);
  return hit.length ? Math.max(...hit) : null;
}

function detailedVersions(id) {
  if (!safeId(id)) return [];
  normalizeChannels(id);
  return allMetas(id).map(({ v, meta }) => {
    const ch = channelOf(meta);
    return {
      version: v, channel: ch,
      name: meta.name || id,
      /* revision：影子被原地修改过几次（1 = 只提交过一次）；production/archive 恒为 1 */
      revision: Number(meta.revision) || 1,
      /* mutable：只有影子可覆盖修改；正式/归档内容不可变 */
      mutable: ch === 'shadow',
      /* 归档分类：published = 曾经上线过（回滚候选），discarded = 影子试错废弃。
       * archivedKind 在归档动作发生时写入；缺失按 discarded 处理。 */
      archivedKind: ch === 'archive' ? (meta.archivedKind || 'discarded') : null,
      sha256: meta.sha256 || null,
      createdAt: meta.createdAt || null, updatedAt: meta.updatedAt || null,
      description: meta.description || null,
    };
  }).sort((a, b) => b.version - a.version);
}

function get(id, version) {
  if (!safeId(id)) return null;
  const vs = listVersions(id);
  const v = version == null ? (vs.length ? vs[vs.length - 1] : null) : Number(version);
  if (v == null || !vs.includes(v)) return null;
  const dir = versionDir(id, v);
  const meta = readJson(path.join(dir, 'meta.json'), null);
  if (!meta) return null;
  const script = (() => { try { return fs.readFileSync(path.join(dir, 'script.js'), 'utf8'); } catch (e) { return ''; } })();
  const flow = readJson(path.join(dir, 'flow.json'), null);
  return { id, version: v, meta, script, flow };
}

function validateFlow(flow) {
  if (!flow || typeof flow !== 'object') return 'flow.json 缺失或不是对象';
  if (!Array.isArray(flow.nodes) || !Array.isArray(flow.edges)) return 'flow.json 需要 nodes / edges 数组';
  const allowed = new Set(['trigger', 'condition', 'action', 'delay', 'announce']);
  const ids = new Set();
  for (const n of flow.nodes) {
    if (!n || typeof n !== 'object') return '节点不是对象';
    if (!n.id || typeof n.id !== 'string') return '节点缺少 id';
    if (ids.has(n.id)) return '节点 id 重复：' + n.id;
    ids.add(n.id);
    if (!allowed.has(n.type)) return '未知节点类型：' + n.type;
  }
  for (const e of flow.edges) {
    if (!e || !ids.has(e.from) || !ids.has(e.to)) return '连线指向不存在的节点';
  }
  return null;
}

/* 提交脚本。两种行为：
 * ① **修改当前影子**（默认）：已存在 shadow 且未指定 newVersion、未显式指定非影子通道
 *    → 原地覆盖该版本：版本号不变、meta.revision+1、sha256/flow/meta 更新。
 *    影子的反复修改不再消耗版本号（"影子下可以一直改"）。
 * ② **分配新版本号**：newVersion=true，或显式 channel=production/archive，
 *    或当前没有影子 → version = max(existing)+1。
 * 通道不变式：影子至多 1 个（覆盖不再产生第二个）；推送新影子时旧影子归档。
 * 版本内容不可变只针对 production / archive —— 由 publish 之后 shadow 已空 + 
 * 覆盖仅命中 shadow 来保证。 */
function submit(id, { name, script, flow, description, channel, newVersion, hostMode, icon, kind, runnerTimeoutMs, restartable, baseSha256 }) {
  /* dryRun / longRunning 旧参数不再接收：语义分别由 channel / kind 派生，
   * 兼容层"接收即丢弃"只会给调用方"已生效"的错觉（审计 D5）。 */
  const sid = id ? safeId(id) : newScriptId();
  if (!sid) throw new Error('脚本 id 非法（仅允许字母数字 _ -，1–64 位）');
  if (typeof script !== 'string' || !script.trim()) throw new Error('脚本内容不能为空');
  const flowError = validateFlow(flow);
  if (flowError) throw new Error(flowError);
  /* 脚本级宿主覆盖（三值对称）：提交即校验，fail-fast；不传则从被覆盖的上一版继承
   * （与 kind 同策略），保证影子反复迭代不丢配置。 */
  if (hostMode != null && !EXECUTION_HOST_MODES.includes(hostMode)) {
    throw new Error(`hostMode 非法：${hostMode}（仅允许 ${EXECUTION_HOST_MODES.join(' / ')}）`);
  }
  if (kind != null && !SCRIPT_KINDS.includes(kind)) {
    throw new Error(`kind 非法：${kind}（仅允许 ${SCRIPT_KINDS.join(' / ')}）`);
  }
  /* 脚本级运行超时：一次性脚本含长延时（如吸氧 30 分钟）时避免全局 60s 看门狗误杀。
   * 下限 1s、上限 24h，防止误传 0 / 负数 / 超大值导致实例永不回收。 */
  if (runnerTimeoutMs != null) {
    const t = Number(runnerTimeoutMs);
    if (!Number.isFinite(t) || t < 1000 || t > 24 * 3600 * 1000) {
      throw new Error(`runnerTimeoutMs 非法：${runnerTimeoutMs}（允许 1000–86400000 毫秒）`);
    }
  }
  /* icon 同样 fail-fast：传了但不合法直接拒绝提交；不传则从继承源继承（见下方 meta 组装） */
  const iconSvg = validIcon(icon);
  normalizeChannels(sid);
  const explicitCh = CHANNELS.includes(channel) ? channel : null;
  const currentShadow = versionOfChannel(sid, 'shadow');
  /* 只有"显式要 production/archive"或 newVersion 才强制开新号；
   * 显式 channel:'shadow' 与不传等价（都是影子），仍走原地覆盖。 */
  const forceNew = !!newVersion || (explicitCh != null && explicitCh !== 'shadow');
  const overwrite = !forceNew && currentShadow != null;

  const vs = listVersions(sid);
  const version = overwrite ? currentShadow : (vs.length ? vs[vs.length - 1] + 1 : 1);
  const ch = overwrite ? 'shadow' : (explicitCh || 'shadow');
  const prevMeta = overwrite ? (readJson(path.join(versionDir(sid, version), 'meta.json'), null) || {}) : null;
  /* 乐观锁（可选，防陈旧缓存覆盖）：提交方声明"我基于哪个 sha256 的影子做的修改"。
   * 前端解锁编辑/其他 MCP 会话都可能改过影子；长时间未同步缓存的提交方一旦声明了
   * 旧 sha256，在此拒绝而不是悄悄覆盖。同步在 store.submit 单线程内完成，无竞态窗口。
   *  - 覆盖影子时：声明值 ≠ 影子当前 meta.sha256 → 拒绝，提示重新拉取最新内容；
   *  - 声明了但当前没有影子（影子可能已发布/被清理）→ 同样拒绝，先 get_script_status 确认。 */
  if (baseSha256 != null) {
    const declared = String(baseSha256);
    if (!overwrite) {
      throw new Error(`baseSha256 校验失败：当前没有影子版本（可能已发布或被清理）。请先 get_script_status 确认最新状态后再提交`);
    }
    if (prevMeta.sha256 && prevMeta.sha256 !== declared) {
      throw new Error(`影子版本 v${version} 已被其他途径修改（当前 sha256=${prevMeta.sha256}，提交方声明 ${declared}）：你的内容可能基于陈旧缓存，请先重新拉取最新脚本内容并合并修改后再提交`);
    }
  }
  /* hostMode 继承源：覆盖影子时是该影子自身；新开版本号时是最近一版（任意 channel）——
   * 保证“影子 → 发布 → 再开新影子”的迭代链不丢宿主配置。 */
  const inheritMeta = prevMeta
    || (vs.length ? (readJson(path.join(versionDir(sid, vs[vs.length - 1]), 'meta.json'), null)) : null);

  // 推送新影子时把旧影子归档（至多一个影子）；覆盖模式不存在这个问题
  if (!overwrite && ch === 'shadow') {
    const oldShadow = versionOfChannel(sid, 'shadow');
    if (oldShadow != null) {
      const om = readJson(path.join(versionDir(sid, oldShadow), 'meta.json'), null);
      if (om) {
        om.channel = 'archive';
        om.archivedKind = 'discarded';
        writeJson(path.join(versionDir(sid, oldShadow), 'meta.json'), om);
      }
    }
  }

  const dir = versionDir(sid, version);
  ensureDataDir();
  fs.mkdirSync(dir, { recursive: true });
  // 强制 flow.scriptId 与实际目录 id 绑定，避免图与代码漂移（B8）
  const boundFlow = { ...flow, scriptId: sid };
  fs.writeFileSync(path.join(dir, 'script.js'), script);
  writeJson(path.join(dir, 'flow.json'), boundFlow);
  const now = new Date().toISOString();
  /* updatedAt 语义（2026-11-26 收窄）：本版本的"内容定稿时间"——影子提交时=提交时间。
   * 不再携带 status（运行状态由 executor 内存 + desired-running.json 维护），
   * 也不随状态迁移/渠道迁移/归档而改写。 */
  const meta = {
    id: sid, version, name: String(name || (prevMeta && prevMeta.name) || sid),
    createdAt: (prevMeta && prevMeta.createdAt) || now,
    updatedAt: now,
    sha256: sha256(script),
    /* 运行模型由 kind 派生（automation=常驻，script/scene=一次性），不再单独存 longRunning。
     * 业务种类：跟随版本持久化；未传时从继承源继承，全新脚本缺省 automation。 */
    kind: kind != null ? kind : kindOf(inheritMeta),
    /* 脚本级超时覆盖：跟随版本持久化；未传时从继承源继承，未设置过则由 executor 用全局值 */
    runnerTimeoutMs: runnerTimeoutMs != null ? Number(runnerTimeoutMs)
      : ((inheritMeta && inheritMeta.runnerTimeoutMs) || undefined),
    /* 可重入触发（对齐 HA script 的 mode:restart）：重复按次触发时先停旧实例再启新实例。
     * 用于"再点一次即取消"的长任务脚本（如吸氧 30 分钟）；缺省 false 保持防重复保护。 */
    restartable: restartable == null ? !!(inheritMeta && inheritMeta.restartable) : !!restartable,
    /* 脚本级宿主覆盖：跟随版本持久化；未显式传入时从继承源（覆盖影子自身 / 最近一版）继承 */
    hostMode: (hostMode != null ? hostMode : (inheritMeta && inheritMeta.hostMode)) || undefined,
    channel: ch,
    revision: overwrite ? (Number(prevMeta.revision) || 1) + 1 : 1,
    ...(description ? { description: String(description) }
      : (prevMeta && prevMeta.description ? { description: prevMeta.description } : {})),
    /* icon 展示属性：显式传入合法值则更新；不传则从继承源继承（与 hostMode 同策略，迭代不丢图标） */
    ...(iconSvg ? { icon: iconSvg }
      : (inheritMeta && inheritMeta.icon ? { icon: inheritMeta.icon } : {})),
  };
  writeJson(path.join(dir, 'meta.json'), meta);
  return { ...get(sid, version), overwritten: overwrite };
}

/* 删除整个脚本：全部版本目录 + 运行日志目录 + 本脚本 ctx.local 命名空间。
 * 仅允许删除未运行脚本（executor.removeScript 已拦截运行实例）。
 * ctx.global 为共享命名空间（键无法归属到单个脚本）不清理；被删脚本写过的
 * global 键若无消费者，由使用者自行确认清理（如迁移场景的 waterHeater.*）。
 * 返回 { id }。 */
function removeScript(id) {
  const sid = safeId(id);
  if (!sid) throw new Error('脚本 id 非法');
  const dir = scriptDir(sid);
  if (!fs.existsSync(dir)) throw new Error('脚本不存在：' + sid);
  fs.rmSync(dir, { recursive: true, force: true });
  const rt = path.join(DATA, 'runtime', sid);
  if (fs.existsSync(rt)) fs.rmSync(rt, { recursive: true, force: true });
  context.removeScript(sid);
  return { id: sid };
}

/* 发布影子版本为正式版本：旧正式转归档；新正式 dryRun=false。
 * version 省略时取当前影子版本。返回 {version, previousProduction}。 */
function publish(id, version) {
  const sid = safeId(id);
  if (!sid) throw new Error('脚本 id 非法');
  normalizeChannels(sid);
  const targetV = version == null ? versionOfChannel(sid, 'shadow') : Number(version);
  if (targetV == null) throw new Error('没有可发布的影子版本');
  const targetMeta = readJson(path.join(versionDir(sid, targetV), 'meta.json'), null);
  if (!targetMeta) throw new Error('影子版本不存在：v' + targetV);
  if (channelOf(targetMeta) !== 'shadow') throw new Error('只能发布影子版本（v' + targetV + ' 当前为 ' + channelOf(targetMeta) + '）');

  const oldProd = versionOfChannel(sid, 'production');
  if (oldProd != null && oldProd !== targetV) {
    const pm = readJson(path.join(versionDir(sid, oldProd), 'meta.json'), null);
    if (pm) {
      pm.channel = 'archive';
      pm.archivedKind = 'published'; // 曾经上线，回滚候选（不再写 publishedAt）
      writeJson(path.join(versionDir(sid, oldProd), 'meta.json'), pm);
    }
  }
  targetMeta.channel = 'production';
  /* dryRun 不再落盘：正式身份由 channel=production 派生 */
  /* updatedAt 语义收窄：发布动作=影子转正式的时间，是唯一允许再次改写 updatedAt 的场景。
   * 不再写 publishedAt / status（运行状态由运行时维护）。 */
  targetMeta.updatedAt = new Date().toISOString();
  writeJson(path.join(versionDir(sid, targetV), 'meta.json'), targetMeta);
  /* 发布即清影子期残留：同一版本号在发布前是影子，可能跑过 follow 影子与 simulate 仿真，
   * 三份日志（运行日志 / 仿真日志 / 仿真崩溃快照）都挂在这个版本下。转正式后必须从干净
   * 记录开始，否则正式日志里混着「影子·拦截写操作」和仿真条目，事后分不清哪次是真下发。
   * 旧正式版本转归档后其日志保留，等该归档版本被删除时再一并清掉。 */
  removeVersionLogs(sid, targetV);
  return { version: targetV, previousProduction: oldProd != null && oldProd !== targetV ? oldProd : null, meta: get(sid, targetV).meta };
}

/* 清理版本。不可变对象（正式版）与工作副本（影子）都不允许删除：
 *   - production：线上真相源，删了就没有可回滚的锚点；
 *   - shadow：工作副本，直接覆盖修改即可，删掉会让下个提交复用版本号（破坏"版本号=候选版序号"）；
 *   - 正在运行：删除后运行实例失去落盘锚点（executor 层也会拦，这里双保险）。
 * 只允许清理 archive（历史）。返回被删版本信息。 */
function removeVersion(id, version) {
  const sid = safeId(id);
  if (!sid) throw new Error('脚本 id 非法');
  const v = Number(version);
  if (!Number.isInteger(v) || v < 1) throw new Error('版本号非法');
  const dir = versionDir(sid, v);
  if (!fs.existsSync(dir)) throw new Error('版本不存在：v' + v);
  const meta = readJson(path.join(dir, 'meta.json'), null);
  const ch = channelOf(meta || {});
  if (ch === 'production') throw new Error('正式版本不可删除（v' + v + '）：请先发布新版本使其自动归档');
  if (ch === 'shadow') throw new Error('影子版本是工作副本（v' + v + '），不能删除：直接重新提交即可覆盖修改');
  /* 运行守卫不在这里做：运行真相在 executor 内存（running map），
   * executor.removeVersion 已先行拦截 */
  fs.rmSync(dir, { recursive: true, force: true });
  removeVersionLogs(sid, v);
  return { scriptId: sid, version: v, removed: true };
}

/* 复制正式/归档版本为新影子：读历史原文另开版本号。
 * 硬守卫"仅当没有影子时才能复制"（用户口径：线上没有影子版本时，才可从正式或归档复制一份影子，版本号+1）。
 * 有影子时直接拒绝（影子本就是可原地改的工作副本，无需再复制；避免多影子/覆盖歧义）。
 * 主要给"影子已发布掉、想基于某个历史版本重新起一版影子"的场景用；不自动发布。
 * source 必须是 production 或 archive（含 published/discarded），内容原样复制。 */
function copyToShadow(id, fromVersion) {
  const sid = safeId(id);
  if (!sid) throw new Error('脚本 id 非法');
  normalizeChannels(sid);
  const currentShadow = versionOfChannel(sid, 'shadow');
  if (currentShadow != null) {
    throw new Error(`当前已有影子版本 v${currentShadow}：有影子时不能复制，请直接修改该影子，或发布/清理后再复制`);
  }
  const v = Number(fromVersion);
  if (!Number.isInteger(v) || v < 1) throw new Error('复制源版本号非法');
  const src = get(sid, v);
  if (!src) throw new Error('复制源版本不存在：v' + v);
  const fromCh = channelOf(src.meta);
  if (fromCh === 'shadow') throw new Error('复制源不能是当前影子版本（v' + v + '）');
  const rec = submit(sid, {
    name: src.meta.name, script: src.script, flow: src.flow,
    kind: kindOf(src.meta),
    hostMode: src.meta.hostMode,
    runnerTimeoutMs: src.meta.runnerTimeoutMs,
    restartable: src.meta.restartable,
    icon: src.meta.icon,
    description: `复制自 v${v}（${fromCh === 'production' ? '正式版' : '历史归档版'}）`,
    newVersion: true,
  });
  return { ...rec, fromVersion: v, fromChannel: fromCh };
}

/* 状态迁移（2026-11-26 移除）：meta.json 不再存 status 字段——运行状态
 * （running/paused/error）由 executor 内存判定，重启恢复清单由
 * data/runtime/desired-running.json 维护，meta 里落状态只会造成频繁写盘与过期快照。
 * setStatus / VALID_TRANSITIONS / healStaleStatuses 一并退役：调用方（executor）
 * 已改为内存记录 + WS 广播，读方（列表/详情/版本接口）由 executor.runtimeStatus 合成。 */

/* 可读日志：data/runtime/<id>/v<n>.log */
function logFile(id, version) { return path.join(DATA, 'runtime', String(id), 'v' + Number(version) + '.log'); }

/* 仿真日志独立文件（§5）：与线上运行日志分开落盘，避免「仿真通过」被误读成真实运行记录。
 * 只由 simulate 实例的 worker 写入，会话开始时覆盖（虚拟世界本身不持久化，日志也一样）。 */
function simLogFile(id, version) { return path.join(DATA, 'runtime', String(id), 'v' + Number(version) + '.sim.log'); }

/* 仿真崩溃只读快照（§5.2）：worker 崩溃/脚本异常终止前同步落盘，供事后只看不改。
 * 每次重新进入仿真时清掉，避免读到上一次的陈旧现场。 */
function simCrashFile(id, version) { return path.join(DATA, 'runtime', String(id), 'v' + Number(version) + '.sim.crash.json'); }

/* 删除某版本在 runtime 下的全部日志产物（三件套，统一出口防漏）：
 *   v<n>.log              运行日志（影子期写操作拦截记录也在这里）
 *   v<n>.sim.log          仿真日志
 *   v<n>.sim.crash.json   仿真崩溃快照
 * 调用方：publish（清影子期残留）/ removeVersion（删归档版本）/ cleanupRuntimeLogs（孤儿兜底）。
 * 行级安全：id 与 version 必须已校验，非法值直接跳过，不拼进路径。 */
function removeVersionLogs(id, version) {
  if (!safeId(id) || !Number.isInteger(version) || version < 1) return;
  for (const file of [logFile(id, version), simLogFile(id, version), simCrashFile(id, version)]) {
    try { fs.rmSync(file, { force: true }); } catch (e) { /* 日志清理失败不影响主流程 */ }
  }
}

/* 崩溃快照的实际写入在 worker 侧（worker-runner 的 writeCrashSnapshot，脚本异常终止前同步落盘）；
 * 主进程只负责 readSimCrash / clearSimCrash 的读取与清理。 */

function readSimCrash(id, version) {
  if (!safeId(id) || !Number.isInteger(version) || version < 1) return null;
  try { return JSON.parse(fs.readFileSync(simCrashFile(id, version), 'utf8')); } catch (e) { return null; }
}

function clearSimCrash(id, version) {
  try { fs.unlinkSync(simCrashFile(id, version)); return true; } catch (e) { return false; }
}

/* 仿真用例（fixture，P2 sim_export）：skill/.fixtures/<脚本id>/<用例名>.json
 * 直接放 skill 目录（可复用资产与导出落点合一），不再有 data/fixtures 副本；
 * pack-skill 打包默认跳过 .fixtures/.scripts，要分发请手动拷贝。
 * 用例名限制字符集，避免 ../ 路径穿越；只允许字母数字与 _ . -。 */
const FIXTURE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

function fixtureDir(id) { return path.join(FIXTURES, String(id)); }

function fixtureFile(id, name) {
  if (!safeId(id) || !FIXTURE_NAME.test(String(name || ''))) return null;
  return path.join(fixtureDir(id), String(name) + '.json');
}

function writeFixture(id, name, data) {
  const file = fixtureFile(id, name);
  if (!file) throw new Error('用例名非法（只允许字母数字与 _ . -，最长 64）：' + name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  return file;
}

function readFixture(id, name) {
  const file = fixtureFile(id, name);
  if (!file) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function listFixtures(id) {
  if (!safeId(id)) return [];
  try {
    return fs.readdirSync(fixtureDir(id))
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const name = f.slice(0, -5);
        const data = readFixture(id, name) || {};
        return { name, steps: (data.steps || []).length, writes: ((data.expected || {}).writes || []).length };
      });
  } catch (e) { return []; }
}

function readLogLines(file, limit) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit).map((line) => { try { return JSON.parse(line); } catch (e) { return { level: 'raw', message: line }; } });
  } catch (e) { return []; }
}

/* 带游标的日志分页（前端上翻加载更早）：before = { ts, ord }，ord 是同一毫秒内的序号——
 * 高频脚本一毫秒会落多条日志，只用 ts 当游标会漏掉同毫秒兄弟行，必须二元组一起比。
 * 追加写不动历史行、超限截断只砍头部，所以 (ts, ord) 游标天然稳定（offset 行号会被追加推走）。
 * 返回 { logs, hasMore, cursor }：cursor 指向本页第一条，前端原样传回 before 续翻。 */
function pageLogLines(file, limit, before) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const parsed = lines.map((line) => { try { return JSON.parse(line); } catch (e) { return { level: 'raw', message: line }; } });
    let lastTs;
    let ord = 0;
    for (const e of parsed) {
      ord = (e.ts != null && e.ts === lastTs) ? ord + 1 : 0;
      if (e.ts != null) lastTs = e.ts;
      e._ord = ord;
    }
    let list = parsed;
    if (before && Number.isFinite(before.ts)) {
      const bOrd = Math.max(0, Number(before.ord) || 0);
      /* 残行（level:raw 无 ts）按位置原样保留：比 before 早的部分参与分页 */
      list = parsed.filter((e) => e.ts == null
        || e.ts < before.ts
        || (e.ts === before.ts && e._ord < bOrd));
    }
    const page = list.slice(-limit);
    const first = page[0];
    return {
      logs: page,
      hasMore: list.length > page.length,
      cursor: (first && first.ts != null) ? { ts: first.ts, ord: first._ord || 0 } : null,
    };
  } catch (e) { return { logs: [], hasMore: false, cursor: null }; }
}

function readLogs(id, version, limit = 200) {
  /* M6：入口校验 id 与 version，避免 ../ 路径穿越跨脚本读日志。 */
  if (!safeId(id) || !Number.isInteger(version) || version < 1) return [];
  return readLogLines(logFile(id, version), limit);
}

/* 读仿真日志：同样的逐行 JSON 格式，只换路径前缀。前端在仿真实例运行时切到这份日志。 */
function readSimLogs(id, version, limit = 200) {
  if (!safeId(id) || !Number.isInteger(version) || version < 1) return [];
  return readLogLines(simLogFile(id, version), limit);
}

/* 分页读取（HTTP 路由用）：sim=true 读仿真日志；before 为空时等价 readLogs 但带 hasMore */
function readLogPage(id, version, { sim = false, limit = 100, before = null } = {}) {
  if (!safeId(id) || !Number.isInteger(version) || version < 1) {
    return { logs: [], hasMore: false, cursor: null };
  }
  const file = sim ? simLogFile(id, version) : logFile(id, version);
  return pageLogLines(file, limit, before);
}

function appendLog(id, version, entry) {
  const file = logFile(id, version);
  ensureDataDir();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ ts: Date.now(), ...entry }) + '\n');
}

/* 仿真日志追加（主进程侧）：会话级框架日志（如 [模式切换]）也写进 v<n>.sim.log，
 * 与 worker 的脚本日志同文件，前端才能按同一份虚拟时刻展示、刷新后不丢。
 * 文件生命周期统一由主进程 start(simulate) 时 clearSimLog 清空，worker 改为追加写。 */
function clearSimLog(id, version) {
  if (!safeId(id) || !Number.isInteger(version) || version < 1) return;
  simLog.clear(simLogFile(id, version)); // 读写契约统一在 sim-log.js（审计 3.6）
}
function appendSimLog(id, version, entry) {
  if (!safeId(id) || !Number.isInteger(version) || version < 1) return;
  simLog.appendLine(simLogFile(id, version), entry);
}

/* 运行时日志定时清理（data/runtime/<id>/ 下 v<n>.log / v<n>.sim.log / v<n>.sim.crash.json）：
 * ① 按时间清理旧行：JSON 行日志只删超过 RETENTION_MS 的条目，最近 2~3 天完整保留；
 *    体积上限仅作兜底安全阀（极端高频日志时保留尾部），不按大小直接砍掉近期记录；
 *    崩溃快照是小 JSON，不参与行级清理。
 * ② 孤儿删除：对应 data/scripts/<id>/v<n> 版本目录已不存在（版本被删/归档清理）→ 删该版本全部日志产物；
 * ③ 空目录收尾：脚本下日志全删后移除空 <id> 目录。desired-running.json 不动。
 * 返回 { truncated, removed }；由 index.js 启动 + 定时调用。 */
const RUNTIME_LOG_RETENTION_MS = 3 * 24 * 3600 * 1000;  // 保留最近 3 天（用户口径：2~3 天）
const RUNTIME_LOG_KEEP_BYTES = 512 * 1024;              // 兜底体积上限，不是主清理依据
const RUNTIME_LOG_FILE_RE = /^v(\d+)\.(log|sim\.log|sim\.crash\.json)$/;

function pruneLogFile(file) {
  const before = fs.readFileSync(file, 'utf8');
  const cutoff = Date.now() - RUNTIME_LOG_RETENTION_MS;
  const kept = [];
  for (const line of before.split('\n')) {
    if (!line) continue;
    let ts = null;
    try {
      const entry = JSON.parse(line);
      if (Number.isFinite(entry && entry.ts)) ts = entry.ts;
    } catch (e) { /* 非 JSON 行保留，避免误删无法判定时间的内容 */ }
    if (ts != null && ts < cutoff) continue;   // 仅删可判定为过期的行
    kept.push(line);
  }
  let text = kept.length ? kept.join('\n') + '\n' : '';
  if (Buffer.byteLength(text) > RUNTIME_LOG_KEEP_BYTES) {
    /* 安全阀：极端高频写入时只留尾部，且从完整一行开始（与旧实现一致） */
    const buf = Buffer.from(text);
    const tail = buf.subarray(buf.length - RUNTIME_LOG_KEEP_BYTES).toString('utf8');
    const nl = tail.indexOf('\n');
    text = nl >= 0 ? tail.slice(nl + 1) : tail;
  }
  if (text === before) return false;
  fs.writeFileSync(file, text);
  return true;
}

/* orphans=false 时只做超限截断（高频定时器用）；孤儿扫描留给低频（周级）兜底定时器。
 * 主路径 publish / removeVersion 已同步删日志，孤儿扫描不是热路径。 */
function cleanupRuntimeLogs({ orphans = true } = {}) {
  const runtimeDir = path.join(DATA, 'runtime');
  const out = { truncated: 0, removed: 0 };
  let entries = [];
  try { entries = fs.readdirSync(runtimeDir, { withFileTypes: true }); } catch (e) { return out; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;                    // desired-running.json 等跳过
    const dir = path.join(runtimeDir, ent.name);
    let files = [];
    try { files = fs.readdirSync(dir); } catch (e) { continue; }
    for (const f of files) {
      const m = RUNTIME_LOG_FILE_RE.exec(f);
      if (!m) continue;
      const file = path.join(dir, f);
      if (orphans) {
        const versionAlive = fs.existsSync(path.join(SCRIPTS_DIR, ent.name, 'v' + m[1]));
        if (!versionAlive) {
          try { fs.unlinkSync(file); out.removed += 1; } catch (e) {}
          continue;
        }
      }
      if (m[2] === 'sim.crash.json') continue;       // 单份小 JSON，不是追加日志，不做行级清理
      try { if (pruneLogFile(file)) out.truncated += 1; } catch (e) {}
    }
    if (orphans) {
      try {
        const rest = fs.readdirSync(dir);
        if (rest.length === 0) fs.rmdirSync(dir);
      } catch (e) {}
    }
  }
  return out;
}

function getMeta(id, version) {
  if (!safeId(id)) return null;
  return readJson(path.join(versionDir(id, version), 'meta.json'), null);
}

module.exports = {
  safeId, newScriptId, validateFlow, kindOf,
  list, listVersions, get, submit, publish, copyToShadow, removeVersion, removeScript, getMeta,
  channelOf, normalizeChannels, versionOfChannel, detailedVersions,
  readLogs, readSimLogs, readLogPage, appendLog, clearSimLog, appendSimLog, simLogFile, simCrashFile, readSimCrash, clearSimCrash, cleanupRuntimeLogs,
  writeFixture, readFixture, listFixtures,
  EXECUTION_HOST_MODES,
};
