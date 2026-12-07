'use strict';
/* 日志生命周期回归：发布转正式时清该版本的影子/仿真残留；删归档版本时清全部日志产物；
 * 定时清理兜底删除孤儿日志。手法同 channel.test.mjs：require 前把 config.DATA 指向临时目录。 */
import { createRequire } from 'node:module';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ha3d-loglife-'));
const config = require('../server/config');
config.DATA = tmpRoot;
const store = require('../server/scripts/store');

const FLOW = { version: 1, nodes: [{ id: 'n1', type: 'trigger' }], edges: [] };
const SCRIPT = 'ctx.log("info","unit");';
function submit(id) {
  return store.submit(id, { name: id, script: SCRIPT, flow: FLOW, kind: 'automation' });
}
function seedLogs(id, v, tag) {
  store.appendLog(id, v, { level: 'warn', message: `${tag}-run` });
  store.appendSimLog(id, v, { level: 'info', message: `${tag}-sim` });
  fs.mkdirSync(path.dirname(store.simCrashFile(id, v)), { recursive: true });
  fs.writeFileSync(store.simCrashFile(id, v), JSON.stringify({ tag }));
}
function assertClean(id, v) {
  assert.deepEqual(store.readLogs(id, v), [], `v${v} 运行日志应清空`);
  assert.deepEqual(store.readSimLogs(id, v), [], `v${v} 仿真日志应清空`);
  assert.equal(fs.existsSync(store.simCrashFile(id, v)), false, `v${v} 崩溃快照应删除`);
}

test('发布转正式：清掉该版本影子期的运行日志、仿真日志与崩溃快照，正式日志从零开始', () => {
  submit('pub');
  seedLogs('pub', 1, 'shadow');
  assert.equal(store.readLogs('pub', 1).length, 1, '前置：影子期确实有日志');
  assert.equal(store.readSimLogs('pub', 1).length, 1);

  store.publish('pub');
  assert.equal(store.getMeta('pub', 1).channel, 'production');
  assertClean('pub', 1);

  store.appendLog('pub', 1, { level: 'info', message: 'production-only' });
  assert.match(store.readLogs('pub', 1)[0].message, /production-only/, '发布后的正式日志正常写入');
});

test('旧正式转归档后日志暂留，删除该归档版本时三件套一并清除', () => {
  submit('arch'); store.publish('arch');       // v1 正式
  seedLogs('arch', 1, 'prod');
  submit('arch');                              // v2 影子
  store.publish('arch');                       // v2 正式，v1 归档
  assert.equal(store.getMeta('arch', 1).channel, 'archive');
  assert.equal(store.readLogs('arch', 1).length, 1, '归档版本的日志在发布时不动');
  assert.equal(store.readSimLogs('arch', 1).length, 1);

  store.removeVersion('arch', 1);
  assertClean('arch', 1);
  assert.deepEqual(store.listVersions('arch'), [2], '只删目标归档版本');
  assert.equal(store.getMeta('arch', 2).channel, 'production', '正式版本不受影响');
});

test('定时清理兜底：孤儿版本的 sim.log / sim.crash.json 也删除，存活版本不受影响', () => {
  submit('orph'); store.publish('orph');
  seedLogs('orph', 1, 'alive');
  const rt = path.join(tmpRoot, 'runtime', 'orph');
  fs.writeFileSync(path.join(rt, 'v99.log'), 'stale\n');
  fs.writeFileSync(path.join(rt, 'v99.sim.log'), 'stale\n');
  fs.writeFileSync(path.join(rt, 'v99.sim.crash.json'), '{}');

  const r = store.cleanupRuntimeLogs();
  assert.equal(r.removed, 3, '三个孤儿日志产物都清掉');
  assert.equal(fs.existsSync(path.join(rt, 'v99.log')), false);
  assert.equal(fs.existsSync(path.join(rt, 'v99.sim.log')), false);
  assert.equal(fs.existsSync(path.join(rt, 'v99.sim.crash.json')), false);
  assert.equal(store.readLogs('orph', 1).length, 1, '存活版本日志保留');
  assert.equal(store.readSimLogs('orph', 1).length, 1);
});

test('低频兜底拆分：orphans=false 只截断不删孤儿，周级全量扫描才删', () => {
  const rt = path.join(tmpRoot, 'runtime', 'ghost');
  fs.mkdirSync(rt, { recursive: true });
  fs.writeFileSync(path.join(rt, 'v1.log'), 'x'.repeat(600 * 1024));
  fs.writeFileSync(path.join(rt, 'v1.sim.log'), 'stale\n');

  const quick = store.cleanupRuntimeLogs({ orphans: false });
  assert.equal(quick.truncated, 1, '高频模式仍做超限截断');
  assert.equal(quick.removed, 0, '高频模式不扫孤儿');
  assert.equal(fs.existsSync(path.join(rt, 'v1.sim.log')), true);

  const weekly = store.cleanupRuntimeLogs();
  assert.equal(weekly.removed, 2, '周级全量扫描删掉孤儿日志');
  assert.equal(fs.existsSync(path.join(rt, 'v1.log')), false);
  assert.equal(fs.existsSync(path.join(rt, 'v1.sim.log')), false);
});

test('按时间清理：超过 3 天的旧行删掉，最近 2~3 天完整保留', () => {
  submit('timed');
  const rt = path.join(tmpRoot, 'runtime', 'timed');
  fs.mkdirSync(rt, { recursive: true });
  const day = 24 * 3600 * 1000;
  const now = Date.now();
  const rows = [
    { ts: now - 5 * day, message: 'five-days-old' },
    { ts: now - 4 * day, message: 'four-days-old' },
    { ts: now - 2 * day, message: 'two-days-old' },
    { ts: now - 3600 * 1000, message: 'one-hour-old' },
  ];
  fs.writeFileSync(path.join(rt, 'v1.log'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n');

  const r = store.cleanupRuntimeLogs({ orphans: false });
  assert.ok(r.truncated >= 1, '旧行被清理');
  assert.deepEqual(store.readLogs('timed', 1).map((x) => x.message), ['two-days-old', 'one-hour-old'], '近 3 天原样保留');
});
