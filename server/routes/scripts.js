'use strict';
/* 域 3：脚本 —— 列表 / 版本 / 详情 / 发布 / 启停 / 清理 / 日志 / 运行态。
 * 版本角色：shadow（影子，至多1）+ production（正式，至多1）+ archive（归档）。 */
const express = require('express');
const { store, executor, connector, hub } = require('../lib/runtime');
const { computeDiff } = require('../lib/diff');
const { scriptDetail } = require('../lib/script-detail');
const { validateScript } = require('../scripts/validate');
const topology = require('../scripts/topology');
const context = require('../scripts/context');

/* 拓扑展示补充（单脚本图 / 全局图共用）：从 HA 连接器的全量实体缓存取 friendly_name，
 * 不额外请求 HA。只作用于接口返回，不污染内存观测数据——HA 侧重命名后下一次刷新即可反映；
 * HA 未就绪 / 实体已删除 / 没有 friendly_name 时不生成映射，前端回退显示实体 ID。 */
function entityLabelsFor(ids) {
  const entityLabels = {};
  for (const id of ids) {
    const name = connector.getState(id)?.attributes?.friendly_name;
    if (name && name !== id) entityLabels[id] = { name, label: `${name}（${id}）` };
  }
  return entityLabels;
}

/* 全量脚本名映射（两处共用）：跨脚本 call/taskDep 边的目标脚本节点用它显示友好名 */
function scriptNamesMap() {
  return Object.fromEntries(store.list().map((s) => [String(s.id), s.name || String(s.id)]));
}

/* 读取上下文键的写者映射（chip 角标用）：'global.<key>' -> 写者脚本 id；无写者为 null。
 * 单写者约定下写者即事实源；读侧不隔离（get/watch 只收 production 派发），一律查
 * production 写者。展示层 join，不进观测存储；写者尚未盖章（存量键未重写）时为 null。 */
function contextWritersFor(group) {
  const map = {};
  for (const entry of group.contextReads || []) {
    if (!String(entry).startsWith('global.')) continue;
    map[entry] = context.writerOf(String(entry).slice('global.'.length), false);
  }
  return map;
}

function topologyForDisplay(sid) {
  const result = topology.get(sid);
  const ids = new Set();
  for (const group of Object.values(result.topology || {})) {
    for (const id of [...(group.reads || []), ...(group.writes || [])]) ids.add(String(id));
    group.contextWriters = contextWritersFor(group); // chip 角标：键 -> 写者
  }
  return { ...result, entityLabels: entityLabelsFor(ids), scriptNames: scriptNamesMap() };
}

/* 全局拓扑展示：只取每个脚本的正式（production）通道——用户口径：全局图只看正式运行态。
 * 补脚本名（左侧列表同源）与覆盖所有脚本的实体展示名；两者都不落盘，仅作用于接口返回。
 * 只有影子、还没正式发布过的脚本不出现在全局图里（符合"只画正式"口径）。
 * 空组（发布后待观测/版本重置）不返回：图上只画"当前版本已观测到的事实"，
 * 该脚本会从全局图消失一段时间，跑起来后重新长出。 */
function topologyForGlobalDisplay() {
  const all = topology.all();
  const names = scriptNamesMap();
  const scripts = {};
  const ids = new Set();
  for (const [sid, byMode] of Object.entries(all.scripts || {})) {
    const group = byMode && byMode.production;
    if (!group) continue;
    const hasData = (group.reads?.length || group.writes?.length
      || group.contextReads?.length || group.contexts?.length
      || group.calls?.length || group.taskDeps?.length) ? true : false;
    if (!hasData) continue;
    /* running：该版本有正式实例在跑（发布/停止后为 false，节点据此淡化显示） */
    const prodRun = executor.runningVersions(sid).find((r) => r.mode === 'production');
    scripts[sid] = {
      ...group,
      name: names[sid] || sid,
      running: !!prodRun && Number(prodRun.version) === Number(group.version),
    };
    for (const id of [...(group.reads || []), ...(group.writes || [])]) ids.add(String(id));
  }
  return { updatedAt: all.updatedAt, scripts,
    entityLabels: entityLabelsFor(ids),
    scriptNames: names };
}

module.exports = function scriptRoutes() {
  const r = express.Router();

  /* 列表：合并运行时真相 —— latestVersion（最新提交）/ productionVersion（线上）/
   * runningVersions（真正在跑的实例，正式与影子各至多一个）三者必须分开暴露。 */
  r.get('/scripts', (req, res) => res.json(
    store.list().map((s) => {
      const rvs = executor.runningVersions(s.id);
      /* 运行状态由 executor 内存合成（meta.json 已不存 status）：running / paused / error / stopped */
      return { ...s, status: executor.scriptRuntimeStatus(s.id), runningVersion: executor.runningVersion(s.id), runningVersions: rvs };
    }),
  ));

  /* 动作与场景候选列表（只给 Home 编辑页勾选用，只读）。
   * 口径：一次性脚本/场景（kind=script/scene），含影子候选——本地 dev 环境迁移项多为影子，
   * 让编辑页能先配好展示项；triggerable 标出是否有正式版（触发接口只认正式版）。
   * 不返回 script 正文、运行实例等管理信息：这是跨项目的最小只读面。 */
  r.get('/actions', (req, res) => {
    const items = store.list().filter((s) => s.kind !== 'automation').map((s) => ({
      id: s.id,
      name: s.name || s.id,
      kind: s.kind || 'automation',
      description: s.description || '',
      icon: s.icon || null,
      /* Home 侧用 svg 字段名存 SVG 源码（与自己的 mdi icon 字段区分），这里同源双写 */
      svg: s.icon || null,
      productionVersion: s.productionVersion || null,
      shadowVersion: s.shadowVersion || null,
      triggerable: !!s.productionVersion,
    }));
    res.json({ items });
  });

  /* 版本列表（含角色/运行状态/时间），供前端版本管理。
   * status 由 executor 内存合成（running/paused/error/stopped），meta.json 已不存。 */
  r.get('/script/:id/versions', (req, res) => res.json({
    scriptId: req.params.id,
    shadowVersion: store.versionOfChannel(req.params.id, 'shadow'),
    productionVersion: store.versionOfChannel(req.params.id, 'production'),
    runningVersion: executor.runningVersion(req.params.id),
    runningVersions: executor.runningVersions(req.params.id),
    versions: store.detailedVersions(req.params.id).map((v) => ({
      ...v,
      status: executor.versionRuntimeStatus(req.params.id, v.version),
    })),
  }));

  /* 版本 diff：服务端读两份落盘 script.js。from/to 为显式版本号；缺省时自动取当前正式 → 当前影子。
   * added/removed/changed 供头部统计与"无差异"判断；fromScript/toScript 为两版原文，
   * 供前端 CodeMirror merge（@codemirror/merge 自带 diff 算法，不再消费行配对数据）。 */
  r.get('/script/:id/diff', (req, res) => {
    const from = req.query.from != null ? Number(req.query.from) : store.versionOfChannel(req.params.id, 'production');
    const to = req.query.to != null ? Number(req.query.to) : store.versionOfChannel(req.params.id, 'shadow');
    const a = from != null ? store.get(req.params.id, from) : null;
    const b = to != null ? store.get(req.params.id, to) : null;
    if (!a || !b) return res.status(404).json({ error: '对比版本不存在（需明确指定存在的 from/to 版本号）' });
    const result = computeDiff(a.script, b.script);
    res.json({
      scriptId: req.params.id,
      from, to,
      fromChannel: store.channelOf(a.meta),
      toChannel: store.channelOf(b.meta),
      ...result,
      fromScript: a.script,
      toScript: b.script,
    });
  });

  r.get('/script/:id', (req, res) => {
    /* 详情组装与 MCP automation_get_script_status 共用 scriptDetail（审计 3.3） */
    const d = scriptDetail(req.params.id, { version: req.query.version ? Number(req.query.version) : undefined });
    if (!d) return res.status(404).json({ error: '脚本版本不存在' });
    res.json(d);
  });

  /* 运行时拓扑：executor 在真实拦截点观测到的实体读写与上下文写入，
   * 按 shadow/production 分组。数据是"运行一段时间后才逐步完整"的，前端要标注这一点。
   * 脚本没跑过则为空对象 {}，不是错误。 */
  r.get('/script/:id/topology', (req, res) => res.json(topologyForDisplay(req.params.id)));

  /* 实时取值：拓扑列表 hover 时按需拉取，每次请求都读当下内存/文件缓存，不做任何缓存。
   * kind=entity → HA 实体当前状态（三态：present / missing / unknown，unknown 表示 HA 未就绪）；
   * kind=context → 上下文当前值。global 读正式桶（与脚本内 ctx.global.get 口径一致，影子也读正式），
   * local 按 scriptId + 当前展示通道取对应命名空间。 */
  r.get('/topology/live', (req, res) => {
    try {
      const kind = String(req.query.kind || '');
      const id = String(req.query.id || '');
      const scriptId = String(req.query.scriptId || '');
      const mode = req.query.mode === 'shadow' ? 'shadow' : 'production';
      if (kind === 'entity') {
        if (!/^[a-z0-9_]+\.[a-z0-9_]+$/i.test(id)) return res.status(400).json({ error: '实体 id 非法' });
        const status = connector.entityStatus(id); // present / missing / unknown(HA 未就绪)
        const st = connector.getState(id);
        return res.json({
          kind, id, status, at: new Date().toISOString(),
          state: st ? st.state : null,
          attributes: st ? st.attributes : null,
        });
      }
      if (kind === 'context') {
        const dot = id.indexOf('.');
        const scope = dot > 0 ? id.slice(0, dot) : 'global';
        const key = dot > 0 ? id.slice(dot + 1) : id;
        if (scope !== 'global' && scope !== 'local') return res.status(400).json({ error: '上下文作用域非法' });
        if (scope === 'local' && !scriptId) return res.status(400).json({ error: 'local 上下文需要 scriptId' });
        const value = context.get(scope, scope === 'local' ? scriptId : null, key, mode !== 'production', undefined);
        return res.json({
          kind, id, scope, key, at: new Date().toISOString(),
          exists: value !== undefined, value: value === undefined ? null : value,
        });
      }
      return res.status(400).json({ error: '未知取值类型（kind=entity|context）' });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  /* 脚本提交统一走 MCP automation_submit_script（skill/tools/submit.cjs），
   * 不再提供 REST POST /api/scripts；校验与写盘逻辑只在 MCP 工具一处维护。 */
  r.post('/script/:id/start', (req, res) => {
    try {
      executor.start(req.params.id, req.body && req.body.version, connector);
      executor.broadcastRefresh(['scripts']);
      res.json({ ok: true, running: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  /* 一次性触发（Home 面板 / 场景入口 / 管理页）：
   * body.channel='shadow' 触发影子版本（写操作被执行器硬拦截只记日志，不改 HA 实体）；
   * 缺省只认正式版本；只认短脚本。dev 模式下设备写另由 devMode 闸拦截。 */
  r.post('/script/:id/trigger', (req, res) => {
    try {
      const ch = req.body && req.body.channel === 'shadow' ? 'shadow' : undefined;
      const result = executor.trigger(req.params.id, connector, ch);
      res.json({ ok: true, ...result });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  r.post('/script/:id/stop', (req, res) => {
    /* body.version 可选：给则只停该版本实例，不给停全部（正式+影子） */
    const v = req.body && req.body.version ? Number(req.body.version) : undefined;
    const ok = executor.stop(req.params.id, 'manual', v);
    executor.broadcastRefresh(['scripts']);
    res.json({ ok, running: executor.isRunning(req.params.id), runningVersions: executor.runningVersions(req.params.id) });
  });

  /* 切换影子验证方式（follow / simulate）：内部「暂停 → 等真正退出 → 按目标模式启动」，
   * 不做热切换；正式实例是另一个槽位、完全不受影响。前端切换按钮走这里，
   * MCP 侧对应 automation_switch_verify_mode。startAt/seed 仅 simulate 生效。 */
  r.post('/script/:id/verify-mode', async (req, res) => {
    try {
      const body = req.body || {};
      const mode = body.mode === 'simulate' ? 'simulate' : 'follow';
      const result = await executor.switchVerifyMode(req.params.id, mode, {
        startAt: body.startAt, seed: body.seed,
      });
      executor.broadcastRefresh(['scripts', 'script'], { scriptId: req.params.id });
      res.json({ ok: true, ...result });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  /* 发布影子版本为正式版本：{ version?, autoSwitch? }；省略版本则取当前影子。
   * 运行中是另一个版本时默认自动切换实例（停旧启新，失败回退）；autoSwitch=false 则严格报错。
   * 若发布的正是运行中的影子版本，则同版本热切为真实下发。 */
  r.post('/script/:id/publish', (req, res) => {
    try {
      const body = req.body || {};
      const version = body.version ? Number(body.version) : undefined;
      const result = executor.publish(req.params.id, version, { autoSwitch: body.autoSwitch !== false });
      res.json({ ok: true, ...result });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  /* 复制为影子：仅当没有影子时，才可从任意正式/归档版本复制出一份新影子（版本号+1）。
   * 有影子时拒绝（影子本就可原地改）；不自动发布、不自动启动。 */
  r.post('/script/:id/copy-to-shadow', (req, res) => {
    try {
      const from = req.body && req.body.fromVersion ? Number(req.body.fromVersion) : null;
      if (!from) return res.status(400).json({ error: '缺少 fromVersion（要复制的正式/归档版本号）' });
      const rec = executor.copyToShadow(req.params.id, from);
      executor.broadcastRefresh(['scripts', 'script'], { scriptId: rec.id, version: rec.version });
      res.json({
        ok: true, id: rec.id, version: rec.version,
        fromVersion: rec.fromVersion, fromChannel: rec.fromChannel,
        description: rec.meta.description,
      });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  /* 影子源码保存（源码面板「解锁编辑」入口）：只改 script.js，flow.json 原样保留。
   * 仅当存在影子版本时可保存（正式/归档内容不可变，与版本模型一致）；
   * 校验与提交复用 MCP automation_submit_script 同一条管线（validateScript → executor.submitScript）：
   * 影子原地覆盖（版本号不变、revision+1），运行中的影子实例会先停止。不自动发布、不自动启动。 */
  r.post('/script/:id/save-shadow', (req, res) => {
    try {
      const script = req.body && typeof req.body.script === 'string' ? req.body.script : '';
      if (!script.trim()) return res.status(400).json({ error: '脚本内容不能为空' });
      const sid = req.params.id;
      const shadowV = store.versionOfChannel(sid, 'shadow');
      if (shadowV == null) return res.status(400).json({ error: '没有影子版本：只有影子可编辑（正式/归档版本内容不可变）' });
      const src = store.get(sid, shadowV);
      if (!src) return res.status(400).json({ error: '影子版本不存在：v' + shadowV });
      const err = validateScript(script);
      if (err) return res.status(400).json({ error: '脚本静态校验未通过：' + err });
      /* baseSha256 乐观锁：前端编辑器总是基于详情接口刚读到的内容改，带上打开时的
       * meta.sha256 即可挡住"打开后影子被其他途径改过"的双编辑冲突。 */
      const rec = executor.submitScript(sid, {
        name: src.meta.name, script, flow: src.flow,
        baseSha256: req.body.baseSha256 != null ? String(req.body.baseSha256) : undefined,
      });
      executor.broadcastRefresh(['scripts', 'script'], { scriptId: rec.id, version: rec.version });
      res.json({ ok: true, id: rec.id, version: rec.version, revision: rec.meta.revision, overwritten: !!rec.overwritten, sha256: rec.meta.sha256 });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  /* 清理版本：禁止删除正在运行的版本 */
  r.delete('/script/:id/version/:version', (req, res) => {
    try {
      const result = executor.removeVersion(req.params.id, Number(req.params.version));
      res.json({ ok: true, ...result });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  /* 删除整个脚本（全部版本）：有实例在运行即拒绝，前端只在停止状态展示删除按钮 */
  r.delete('/script/:id', (req, res) => {
    try {
      const result = executor.removeScript(req.params.id);
      res.json({ ok: true, ...result });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  r.get('/script/:id/logs', (req, res) => {
    const v = req.query.version ? Number(req.query.version) : (store.listVersions(req.params.id).slice(-1)[0]);
    /* 默认只返回最近 100 行，避免打开面板时全量拉取；可用 ?limit= 覆盖。
     * source=sim 读仿真独立日志（v<n>.sim.log），前端在仿真实例运行时自动切换。
     * before=ts:ord 游标翻页：前端上翻到顶时带上上一页首条的游标，取更早的一页；
     * (ts, ord) 二元组是因为同一毫秒会有多条日志，只比 ts 会漏同毫秒兄弟行。 */
    const source = req.query.source === 'sim' ? 'sim' : 'real';
    const limit = Number(req.query.limit) || 100;
    let before = null;
    const m = /^(-?\d+):(\d+)$/.exec(String(req.query.before || ''));
    if (m) before = { ts: Number(m[1]), ord: Number(m[2]) };
    const page = store.readLogPage(req.params.id, v, { sim: source === 'sim', limit, before });
    res.json({ scriptId: req.params.id, version: v || null, source, ...page });
  });

  /* 全局运行拓扑：只汇总正式通道；前端全局视图手动拉取，不定时刷新 */
  r.get('/topology/all', (req, res) => res.json(topologyForGlobalDisplay()));

  return r;
};

/* 暴露给测试：验证展示名映射不会污染原始拓扑数据 */
module.exports.topologyForDisplay = topologyForDisplay;
module.exports.topologyForGlobalDisplay = topologyForGlobalDisplay;
