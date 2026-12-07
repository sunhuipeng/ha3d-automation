'use strict';
/* 复制为影子：仅当没有影子时，可从任意正式/归档版本复制出新影子（版本号+1）。
 * 与 rollback 的关键差别：多了"无影子"硬守卫；fromVersion 可任选归档版本。
 * 手法同 channel.test.mjs：require store 之前把 DATA 指到临时目录。 */
import { createRequire } from 'node:module';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ha3d-copy-'));
const config = require('../server/config');
config.DATA = tmpRoot;
const store = require('../server/scripts/store');

const FLOW = { version: 1, nodes: [{ id: 'n1', type: 'trigger' }], edges: [] };
function submit(id, script, extra = {}) {
  return store.submit(id, { name: id, script, flow: FLOW, kind: 'automation', ...extra });
}

/* 造一个"无影子、1 正式 + 多归档"的脚本：
 * v1 正式（原始脚本）→ v2 影子（改动）→ 发布 v2（v1 归档 published）
 * → v3 影子（再改）→ 显式新版本 v4（v3 归档 discarded）→ 发布 v4（v2 归档 published）
 * 终态：正式 v4、归档 v1/v2/v3，无影子。 */
function seedHistory(id) {
  submit(id, 'ctx.log("info","v1");');
  store.publish(id, 1);
  submit(id, 'ctx.log("info","v2");');
  store.publish(id, 2);
  submit(id, 'ctx.log("info","v3");');
  submit(id, 'ctx.log("info","v4");', { newVersion: true });
  store.publish(id, 4);
  assert.equal(store.versionOfChannel(id, 'shadow'), null);
  assert.equal(store.versionOfChannel(id, 'production'), 4);
}

test('从当前正式版复制为新影子：版本号+1、原文一致、不自动发布', () => {
  seedHistory('copy1');
  const rec = store.copyToShadow('copy1', 4);
  assert.equal(rec.version, 5, '版本号在最大版本上 +1');
  assert.equal(rec.fromVersion, 4);
  assert.equal(rec.fromChannel, 'production');
  assert.equal(rec.meta.channel, 'shadow', '产物是影子');
  assert.equal(store.versionOfChannel('copy1', 'production'), 4, '正式版未被改动');
  assert.equal(store.versionOfChannel('copy1', 'shadow'), 5, '新版本成为唯一影子');
  assert.equal(store.get('copy1', 5).script, store.get('copy1', 4).script, '脚本原文一致');
  assert.deepEqual(store.get('copy1', 5).flow, store.get('copy1', 4).flow, '流程原文一致');
  assert.match(rec.meta.description, /复制自 v4/);
});

test('归档版本任选其一：可从多个归档中任选一个复制，不限定当前正式版', () => {
  seedHistory('copy2');
  const byV = new Map(store.detailedVersions('copy2').map((x) => [x.version, x]));
  assert.equal(byV.get(1).channel, 'archive');
  assert.equal(byV.get(2).channel, 'archive');
  assert.equal(byV.get(3).channel, 'archive');

  // 任选 v1（曾上线归档）
  const a = store.copyToShadow('copy2', 1);
  assert.equal(a.version, 5);
  assert.equal(a.fromChannel, 'archive');
  assert.equal(store.get('copy2', 5).script, 'ctx.log("info","v1");');
  assert.equal(store.versionOfChannel('copy2', 'shadow'), 5);

  // 影子用掉后发布掉，再任选 v3（试错废弃归档）复制
  store.publish('copy2', 5);
  const b = store.copyToShadow('copy2', 3);
  assert.equal(b.version, 6, '版本号继续递增');
  assert.equal(b.fromChannel, 'archive');
  assert.equal(store.get('copy2', 6).script, 'ctx.log("info","v3");', 'v3 归档原文被复制');

  // 再来一次：选 v2（曾上线归档），仍可任选
  // 先把 v6 影子发布（旧正式 v5 自动归档），才能再次复制
  store.publish('copy2', 6);
  const c = store.copyToShadow('copy2', 2);
  assert.equal(c.version, 7);
  assert.equal(store.get('copy2', 7).script, 'ctx.log("info","v2");');
});

test('有影子时复制被拒绝（影子本就可原地改）', () => {
  seedHistory('copy3');
  const shadow = submit('copy3', 'ctx.log("info","working");');
  assert.equal(store.versionOfChannel('copy3', 'shadow'), shadow.version);
  assert.throws(
    () => store.copyToShadow('copy3', 1),
    /当前已有影子版本/,
    '有影子时直接拒绝，不归档、不覆盖',
  );
  // 拒绝后影子仍是原来的那个
  assert.equal(store.versionOfChannel('copy3', 'shadow'), shadow.version);
  assert.equal(store.get('copy3', shadow.version).script, 'ctx.log("info","working");');
});

test('守卫顺序：先判有无影子，再有影子也不允许把影子自身当源', () => {
  seedHistory('copy4');
  const shadow = submit('copy4', 'ctx.log("info","s");');
  // 即便指定的是影子版本号，也应该先被"已有影子"守卫拒绝
  assert.throws(() => store.copyToShadow('copy4', shadow.version), /当前已有影子版本/);
});

test('源版本不存在 / 版本号非法时报错', () => {
  seedHistory('copy5');
  assert.throws(() => store.copyToShadow('copy5', 999), /不存在/);
  assert.throws(() => store.copyToShadow('copy5', 0), /非法/);
  assert.throws(() => store.copyToShadow('copy5', 'abc'), /非法/);
});
