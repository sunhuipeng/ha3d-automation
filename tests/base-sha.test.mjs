'use strict';
/* store.submit 的 baseSha256 乐观锁：防"长时间未同步缓存 / 用户解锁编辑手改过影子"
 * 的陈旧内容悄悄覆盖最新影子。声明 sha256 与影子当前 meta.sha256 不符 → 拒绝；
 * 声明了但当前没有影子（已发布/被清理）→ 同样拒绝。带对则正常原地覆盖。 */
import { createRequire } from 'node:module';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ha3d-base-sha-'));
const config = require('../server/config');
config.DATA = tmpRoot;
const store = require('../server/scripts/store');

const FLOW = { version: 1, nodes: [{ id: 'n_start', type: 'trigger' }], edges: [] };
const V1 = "ctx.log('info', 'base-sha v1');\n";
const V2 = "ctx.log('info', 'base-sha v2');\n";
const V3 = "ctx.log('info', 'base-sha v3');\n";

test('baseSha256 正确时正常原地覆盖，revision+1', () => {
  const rec = store.submit('shaok', { name: '乐观锁', script: V1, flow: FLOW, kind: 'automation' });
  const sha1 = store.get('shaok', rec.version).meta.sha256;
  const r = store.submit('shaok', { script: V2, flow: FLOW, baseSha256: sha1 });
  assert.equal(r.version, rec.version, '版本号不变');
  assert.equal(r.meta.revision, 2);
  assert.equal(r.script, V2);
});

test('baseSha256 与影子当前内容不符 → 拒绝，内容不被改写', () => {
  const rec = store.submit('shabad', { name: '乐观锁错', script: V1, flow: FLOW, kind: 'automation' });
  /* 模拟其他途径（前端解锁编辑）改过影子：sha256 已变 */
  store.submit('shabad', { script: V2, flow: FLOW });
  const cur = store.get('shabad', rec.version).meta.sha256;
  assert.throws(
    () => store.submit('shabad', { script: V3, flow: FLOW, baseSha256: 'deadbeef' }),
    /已被其他途径修改.*重新拉取/,
    '声明陈旧 sha256 必须被拒',
  );
  assert.equal(store.get('shabad', rec.version).script, V2, '影子内容保持最新，未被覆盖');
  /* 用当前真实 sha256 再交：成功 */
  const ok = store.submit('shabad', { script: V3, flow: FLOW, baseSha256: cur });
  assert.equal(ok.script, V3);
});

test('声明 baseSha256 但当前没有影子 → 拒绝（影子可能已发布/清理）', () => {
  store.submit('shanone', { name: '乐观锁无影', script: V1, flow: FLOW, kind: 'automation' });
  store.publish('shanone'); // 影子转正式，无影子了
  assert.throws(
    () => store.submit('shanone', { script: V2, flow: FLOW, baseSha256: 'deadbeef' }),
    /没有影子版本/,
  );
  /* 不带 baseSha256：行为不变，新开影子版本 */
  const r = store.submit('shanone', { script: V2, flow: FLOW });
  assert.notEqual(r.version, 1, '新开版本号（旧影子已发布成正式）');
});

test('不声明 baseSha256：行为与原来完全一致（兼容存量调用）', () => {
  const rec = store.submit('shaold', { name: '兼容', script: V1, flow: FLOW, kind: 'automation' });
  const r = store.submit('shaold', { script: V2, flow: FLOW });
  assert.equal(r.version, rec.version);
  assert.equal(r.meta.revision, 2);
});
