'use strict';
/* 框架层回归（2026-12-09，仿真下暴露的两处 bug）：
 *  ① ctx.cancel 把 clk.clearTimeout 裸传进 unregisterTimer → 丢 this，VirtualClock 里
 *     this._timers 为 undefined，仿真必抛；follow 用原生 clearTimeout 无症状。
 *  ② conv() 只用 instanceof Error 判 Error，跨 realm 的 Error 判不出来 → 掉进普通对象
 *     分支，message/stack 非枚录取不到，脚本只看到空对象（"异步回调异常：[object Object]"），
 *     真正的崩溃原因被吞掉。
 * 两条都直接接线 core + VirtualClock + SimSession 跑，不经 executor/worker。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SRV = path.join(import.meta.dirname, '../server');
const { createCore } = require(path.join(SRV, 'scripts/runner-core'));
const { VirtualClock } = require(path.join(SRV, 'sim/clock'));
const { createSimSession } = require(path.join(SRV, 'sim/session'));

/* 起一个仿真实例：core 与 session 共用一个虚拟时钟，request 本地闭环应答。 */
function bootSim(script, { seed = { entities: {} }, startAt = '2026-12-09T19:00:00+08:00' } = {}) {
  let core = null;
  const clock = new VirtualClock({ startAt });
  const session = createSimSession({
    scriptId: 'regress',
    startAt,
    seed,
    clock,
    dispatch: (m) => { if (core) core.handleMessage(m); },
    onControlLog: () => {},
  });
  const emit = (msg) => {
    if (msg.type === 'request') {
      const reply = session.request(msg);           // sim-host 同步应答
      Promise.resolve().then(() => core.handleMessage(reply));
      return;
    }
    if (msg.type === 'simWrite') { session.recordWrite(msg); return; }
    if (msg.type === 'log') { session.recordLog(msg); return; }
    /* 仿真不进真实订阅表 */
    if (msg.type === 'subscribe' || msg.type === 'contextSubscribe' || msg.type === 'contextUnsubscribe') return;
  };
  core = createCore({ emit, clock });
  core.handleMessage({ type: 'run', script, meta: { sid: 'regress', simulate: true, dryRun: true } });
  return { core, session };
}

test('ctx.cancel 在仿真下真的取消定时器（clearer 不得裸传丢 this）', async () => {
  const { core, session } = bootSim(`
    ctx.actions({ ping: async () => {} });
    const id = ctx.after(1000, () => { ctx.log('info', 'TIMER-FIRED'); });
    ctx.cancel(id);
    ctx.log('info', 'canceled');
    await ctx.keepAlive();
  `);
  const r = await session.runSteps([{ op: 'advance', ms: 3000 }], { coreState: () => core.simState() });

  const texts = (r.final.logs || []).map((l) => l.message);
  /* 修复前：ctx.cancel 抛 TypeError，脚本顶层异常中止，定时器留在表里 3000ms 内必触发 */
  assert.equal(texts.some((t) => t.includes('TIMER-FIRED')), false, '被 cancel 的定时器不得触发：' + texts.join(' | '));
  assert.equal(texts.some((t) => t.includes('canceled')), true, 'cancel 之后的语句必须继续执行：' + texts.join(' | '));
  const errs = (r.final.logs || []).filter((l) => l.level === 'error');
  assert.deepEqual(errs.map((l) => l.message), [], '不得有 error 日志');
  core.destroy();
});

test('跨 realm Error 的 message 不得被吞成 [object Object]（双重 conv）', async () => {
  /* 宿主抛 Error → invoke 里 conv 成 realm Error → ctx.lock 的 promise 再 reject 时
   * 又 conv 一次。第二次 conv 遇到 realm Error，instanceof(宿主 Error) 不成立。 */
  const { core, session } = bootSim(`
    ctx.actions({ ok: async () => {} });
    ctx.watch('sensor.probe', async () => {
      await ctx.lock('k', async () => {
        await ctx.write('notRegistered', '故意未注册的动作', 'n_err');
      });
    });
    await ctx.keepAlive();
  `, { seed: { entities: { 'sensor.probe': { state: '0' } } } });

  const r = await session.runSteps([
    { op: 'inject_entity', entityId: 'sensor.probe', state: '1' },
    { op: 'advance', ms: 400 },  // 越过 ctx.watch 缺省 300ms 防抖
  ], { coreState: () => core.simState() });

  const errs = (r.final.logs || []).filter((l) => l.level === 'error');
  const text = errs.map((l) => l.message).join(' | ');
  assert.ok(errs.length > 0, '应该记录一条 error 日志');
  assert.equal(text.includes('[object Object]'), false, '异常文案不得退化成 [object Object]：' + text);
  assert.ok(text.includes('未注册的动作'), '必须保留原始 message：' + text);
  core.destroy();
});
