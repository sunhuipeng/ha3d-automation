'use strict';
/* HTTP 端点 smoke：POST /api/script/:id/save-shadow（源码面板「解锁编辑」保存入口）。
 * 前端保存只走这个端点（不经过 MCP），必须验证整条链：
 * 路由挂载 → validateScript 静态校验 → executor.submitScript 影子原地覆盖
 * （版本号不变、revision+1、flow.json 原样保留、meta.sha256 重算）。
 * 无影子（只有正式）时拒绝：正式/归档内容不可变，与版本模型一致。 */
import { createRequire } from 'node:module';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
process.env.HA3D_DEV_MODE = 'true';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ha3d-routes-saveshadow-'));
const config = require('../server/config');
config.DATA = tmpRoot;
const express = require('express');
const store = require('../server/scripts/store');
const scriptRoutes = require('../server/routes/scripts');

const FLOW = { version: 1, nodes: [{ id: 'n_start', type: 'trigger' }], edges: [] };
const SCRIPT_V1 = "ctx.log('info', 'save-shadow v1');\nawait ctx.keepAlive();\n";
const SCRIPT_V2 = "ctx.log('info', 'save-shadow v2 edited');\nawait ctx.keepAlive();\n";

let server = null;
let base = '';
test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', scriptRoutes());
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { if (server) server.close(); });

async function post(pathname, body) {
  const r = await fetch(base + pathname, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  return { status: r.status, body: await r.json() };
}

test('save-shadow：没有影子版本（只有正式）时 400 拒绝', async () => {
  store.submit('ssprod', { name: '仅正式', script: SCRIPT_V1, flow: FLOW, channel: 'production', kind: 'automation' });
  const r = await post('/api/script/ssprod/save-shadow', { script: SCRIPT_V2 });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /没有影子版本/);
});

test('save-shadow：影子原地覆盖——版本号不变、revision+1、flow 保留、sha256 重算', async () => {
  const sid = 'ssok';
  const rec = store.submit(sid, { name: '影子编辑', script: SCRIPT_V1, flow: FLOW, kind: 'automation' });
  const before = store.get(sid, rec.version);
  assert.equal(before.meta.revision, 1);

  const r = await post(`/api/script/${sid}/save-shadow`, { script: SCRIPT_V2 });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.version, rec.version, '版本号不变（原地覆盖）');
  assert.equal(r.body.overwritten, true);
  assert.equal(r.body.revision, 2, 'revision+1');

  const after = store.get(sid, rec.version);
  assert.equal(after.script, SCRIPT_V2, 'script.js 已更新');
  assert.deepEqual(after.flow, { ...FLOW, scriptId: sid }, 'flow.json 原样保留（仅 scriptId 绑定）');
  assert.equal(after.meta.name, '影子编辑', 'name 继承影子自身');
  assert.notEqual(after.meta.sha256, before.meta.sha256, 'sha256 已按新内容重算');
  const crypto = require('node:crypto');
  assert.equal(after.meta.sha256,
    crypto.createHash('sha256').update(SCRIPT_V2).digest('hex'), 'sha256 与新 script.js 内容一致');
});

test('save-shadow：静态校验不过 400，内容不被改写', async () => {
  const sid = 'ssbad';
  const rec = store.submit(sid, { name: '校验拦截', script: SCRIPT_V1, flow: FLOW, kind: 'automation' });
  const r = await post(`/api/script/${sid}/save-shadow`, { script: "eval('evil')\n" });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /静态校验未通过/);
  assert.equal(store.get(sid, rec.version).script, SCRIPT_V1, '原内容未被改写');
});

test('save-shadow：空内容 400；新开影子后保存不再需要 fromVersion', async () => {
  const sid = 'ssempty';
  store.submit(sid, { name: '空内容', script: SCRIPT_V1, flow: FLOW, kind: 'automation' });
  const r1 = await post(`/api/script/${sid}/save-shadow`, { script: '   ' });
  assert.equal(r1.status, 400);
  assert.match(r1.body.error, /脚本内容不能为空/);
  const r2 = await post(`/api/script/${sid}/save-shadow`, {});
  assert.equal(r2.status, 400);
});
