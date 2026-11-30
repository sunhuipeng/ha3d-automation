'use strict';
/* global.watch 写者状态折叠专项测试（2026-11-27 全链路改造②③）：
 * 注册 withMeta 拉写者缓存 + 回放带真实 writerSid；contextWriterState 事件折叠进
 * 同一回调（info.type='writerState'，value=prev=当前存量值）；非 running 持续
 * debounceMs 才上报（到点 taskStatus 复查），恢复 running 立即上报并取消计时。
 * 复用 mock 宿主模式（fork runner.js，不连接真实 HA）。 */
import { fork } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(__dirname, '../server/scripts/runner.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runWithMockHost(script, { meta = {}, onRequest, onSubscribe } = {}) {
  return new Promise((resolve) => {
    const child = fork(RUNNER, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env, HA3D_RUNNER: '1' } });
    const logs = [];
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch (e) {}
      resolve({ logs, text: logs.map((l) => l.message).join('\n') });
    };
    child.on('message', (msg) => {
      if (msg.type === 'request') {
        Promise.resolve()
          .then(() => onRequest ? onRequest(msg.action, msg.data, child) : null)
          .then((result) => child.send({ type: 'reply', id: msg.id, ok: true, result }))
          .catch((e) => child.send({ type: 'reply', id: msg.id, ok: false, error: String(e && e.message || e) }));
      }
      if (msg.type === 'log') logs.push(msg);
      if (msg.type === 'contextSubscribe' && onSubscribe) onSubscribe(msg, child);
      if (msg.type === 'done') finish();
    });
    timer = setTimeout(finish, 6000);
    child.send({ type: 'run', script, meta: { version: 1, dryRun: true, sid: 'consumer', ...meta } });
  });
}

const KEY = 'home.p';

test('注册回放带存储的真实写者身份（withMeta）', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      ctx.log('info', 'W:' + v + ':' + prev + ':' + info.writerSid + ':' + (info.source || 'event'));
    }, null);
    await ctx.sleep(150);
  `, {
    onRequest: (action) => (action === 'contextGet'
      ? { v: 'on', w: 'm7orioe9', ws: 'running' }  // 宿主 withMeta 回执：值 + 写者 + 写者状态
      : null),
  });
  assert.match(text, /W:on:null:m7orioe9:replay/, '回放 info.writerSid 来自存储层写者章');
});

test('写者失效防抖：短抖动取消不上报；持续失效到点复查后上报 down', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      ctx.log('info', 'W:' + (info.type || 'value') + ':' + (info.state || info.source || 'ev') + ':' + v + ':' + prev);
    }, null, { debounceMs: 150 });
    await ctx.sleep(800);
  `, {
    onRequest: (action, data) => {
      if (action === "contextGet") return data.withMeta ? { v: "on", w: "m7", ws: "running" } : "on";
      if (action === 'taskStatus') return { state: data.scriptId === 'm7' ? 'stopped' : 'running' }; // 到点复查仍失效
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'stopped', namespace: 'production' }), 100);  // 失效（起防抖）
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'running', namespace: 'production' }), 220);  // 120ms 内恢复：取消
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'stopped', namespace: 'production' }), 320);  // 真失效：持续 >150ms
    },
  });
  const seq = (text.match(/W:[a-zA-Z]+:[a-zA-Z]+/g) || []).join(',');
  assert.equal(seq,
    'W:value:replay,W:writerState:running,W:writerState:stopped',
    '实际序列：' + seq);
  assert.match(text, /W:writerState:stopped:on:on/, 'down 事件 value=prev=当前存量值（旧消费者兼容形态）');
});

test('防抖到点复查已恢复 running → 不上报 down（静默复位）', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      if (info.type === 'writerState') ctx.log('info', 'WS:' + info.state);
    }, null, { debounceMs: 120 });
    await ctx.sleep(500);
  `, {
    onRequest: (action, data) => {
      if (action === "contextGet") return data.withMeta ? { v: "on", w: "m7", ws: "running" } : "on";
      /* 防抖到点复查：写者实际已恢复 running（模拟漏收 up 事件的竞态） */
      if (action === 'taskStatus') return { state: 'running' };
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'stopped', namespace: 'production' }), 50);
    },
  });
  assert.doesNotMatch(text, /WS:stopped/, '复查 running：不上报 down');
  assert.doesNotMatch(text, /WS:running/, '静默复位：也不上报多余 up');
});

test('写者重启（down 已上报后）恢复 running 立即上报 up', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      if (info.type === 'writerState') ctx.log('info', 'WS:' + info.state + ':' + info.reason);
    }, null, { debounceMs: 100 });
    await ctx.sleep(700);
  `, {
    onRequest: (action, data) => {
      if (action === "contextGet") return data.withMeta ? { v: "on", w: "m7", ws: "running" } : "on";
      if (action === 'taskStatus') return { state: 'stopped' };
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'stopped', namespace: 'production' }), 50);   // 失效
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: "m7", state: "running", namespace: "production", reason: "started" }), 300);  // 到点上报后恢复
    },
  });
  const seq = (text.match(/WS:(running|stopped)/g) || []).join(',');
  assert.equal(seq, 'WS:stopped,WS:running', '实际序列：' + seq);
  assert.match(text, /WS:running:started/, 'up 事件保留宿主 reason');
});

test('注册时写者已非 running：同样过防抖后才上报（启动即失效场景）', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      if (info.type === 'writerState') ctx.log('info', 'WS:' + info.state);
    }, null, { debounceMs: 120 });
    await ctx.sleep(500);
  `, {
    onRequest: (action, data) => {
      if (action === "contextGet") return data.withMeta ? { v: "on", w: "m7", ws: "stopped" } : "on"; // 注册即写者已停
      if (action === 'taskStatus') return { state: 'stopped' };
      return null;
    },
  });
  const seq = (text.match(/WS:(running|stopped)/g) || []).join(',');
  assert.equal(seq, 'WS:stopped', '实际序列：' + seq);
});

test('null 兜底消费者：writerState 事件被当作"值没变的通知"消化，裁决不变', async () => {
  const { text } = await runWithMockHost(`
    /* audr 旧版回调形态：不认识 writerState，按值变化处理（defaultValue 显式传 null = 无兜底） */
    ctx.global.watch('${KEY}', (v, prev, info) => {
      ctx.log('info', 'FACT:' + (v === true) + ':type=' + (info.type || 'none'));
    }, null, { debounceMs: 100 });
    await ctx.sleep(400);
  `, {
    onRequest: (action, data) => {
      if (action === "contextGet") return data.withMeta ? { v: true, w: "m7", ws: "running" } : true;
      if (action === 'taskStatus') return { state: 'stopped' };
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: true, prev: true, scriptId: 'm7', state: 'stopped', namespace: 'production' }), 50);
    },
  });
  const seq = (text.match(/FACT:(true|false):type=\w+/g) || []).join(',');
  assert.equal(seq, 'FACT:true:type=none,FACT:true:type=writerState', '实际序列：' + seq);
});

test('写者章迟到补建：注册时写者未知，首个带 writerSid 的值事件补建缓存，后续 down 正常防抖上报', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      const kind = info.type || 'value';
      ctx.log('info', 'E:' + kind + ':' + (info.state || info.source || 'ev'));
    }, null, { debounceMs: 120 });
    await ctx.sleep(900);
  `, {
    onRequest: (action, data) => {
      /* 注册时桶值无写者（存量键未重写的过渡窗口）：withMeta 回 w=null */
      if (action === 'contextGet') return data.withMeta ? { v: true, w: null, ws: null } : true;
      if (action === 'taskStatus') return { state: 'stopped' }; // 防抖到点复查仍失效
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      /* 先来一个带 writerSid 的值事件（写者首次重写）→ 补建缓存；
       * 随后 down：修复前会因缓存缺失被静默吞掉（up 报、down 不报的不对称） */
      setTimeout(() => child.send({ type: 'contextChange', scope: 'global', key: KEY, value: true, prev: true, writerSid: 'm7', namespace: 'production' }), 50);
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: true, prev: true, scriptId: 'm7', state: 'stopped', namespace: 'production' }), 200);  // 起防抖
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: true, prev: true, scriptId: 'm7', state: 'running', namespace: 'production' }), 260);   // 抖动恢复：取消
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: true, prev: true, scriptId: 'm7', state: 'stopped', namespace: 'production' }), 380);   // 真失效：到点上报
    },
  });
  const seq = (text.match(/E:(value|writerState):(replay|ev|running|stopped)/g) || []).join(',');
  assert.equal(seq, 'E:value:replay,E:value:ev,E:writerState:running,E:writerState:stopped', '实际序列：' + seq);
});

/* ---------------- defaultValue 兜底（2026-11-29：watch(key, cb, defaultValue, opts?)）---------------- */

test('兜底状态机：down 进兜底送默认值；恢复 running 仍送兜底值（不绕过）；真值写入才作废', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      ctx.log('info', 'W:' + (info.type || 'value') + ':' + (info.state || info.source || 'ev')
        + ':v=' + v + ':prev=' + prev + ':d=' + (info.usingDefault === true)
        + ':c=' + (info.defaultCleared === true));
    }, false, { debounceMs: 120 });
    await ctx.sleep(1100);
  `, {
    onRequest: (action, data) => {
      if (action === 'contextGet') return data.withMeta ? { v: 'on', w: 'm7', ws: 'running' } : 'on';
      if (action === 'taskStatus') return { state: 'stopped' };
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      /* 50ms down → 120ms 后确认进兜底；300ms running（未写真值）→ 仍兜底；
       * 600ms 写者写基线同值 'on'（contextChange）→ 作废兜底送真值 + defaultCleared；
       * 800ms 再 down → 走防抖 120ms 后再次兜底（再兜底闭环）。 */
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'stopped', namespace: 'production' }), 50);
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'running', namespace: 'production' }), 300);
      setTimeout(() => child.send({ type: 'contextChange', scope: 'global', key: KEY, value: 'on', prev: 'on', writerSid: 'm7', namespace: 'production', baseline: true }), 600);
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'stopped', namespace: 'production' }), 800);
    },
  });
  const seq = (text.match(/W:\w+:\w+:v=[^:]+:prev=[^:]+:d=\w+:c=\w+/g) || []).join(',');
  assert.equal(seq,
    'W:value:replay:v=on:prev=null:d=false:c=false,'
    + 'W:writerState:stopped:v=false:prev=on:d=true:c=false,'
    + 'W:writerState:running:v=false:prev=on:d=true:c=false,'
    + 'W:value:ev:v=on:prev=on:d=false:c=true,'
    + 'W:writerState:stopped:v=false:prev=on:d=true:c=false',
    '实际序列：' + seq);
});

test('兜底态下回放不误清：注册回放先到，down 确认后进兜底', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      ctx.log('info', 'R:' + (info.type || 'value') + ':' + (info.state || info.source || 'ev')
        + ':d=' + (info.usingDefault === true) + ':c=' + (info.defaultCleared === true));
    }, false, { debounceMs: 120 });
    await ctx.sleep(700);
  `, {
    onRequest: (action, data) => {
      if (action === 'contextGet') return data.withMeta ? { v: 'on', w: 'm7', ws: 'stopped' } : 'on';
      if (action === 'taskStatus') return { state: 'stopped' };
      return null;
    },
  });
  const seq = (text.match(/R:\w+:\w+:d=\w+:c=\w+/g) || []).join(',');
  assert.equal(seq, 'R:value:replay:d=false:c=false,R:writerState:stopped:d=true:c=false',
    '回放不兜底不清、down 确认才进兜底，实际序列：' + seq);
});

test('defaultValue 函数形式：兜底时刻 realm 内同步调用（可累积调用态）', async () => {
  const { text } = await runWithMockHost(`
    let calls = 0;
    ctx.global.watch('${KEY}', (v, prev, info) => {
      if (info.type === 'writerState') ctx.log('info', 'D:v=' + v + ':prev=' + prev + ':d=' + (info.usingDefault === true));
    }, () => 'safe:' + (++calls), { debounceMs: 120 });
    await ctx.sleep(500);
  `, {
    onRequest: (action, data) => {
      if (action === 'contextGet') return data.withMeta ? { v: 'on', w: 'm7', ws: 'running' } : 'on';
      if (action === 'taskStatus') return { state: 'stopped' };
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'stopped', namespace: 'production' }), 50);
    },
  });
  assert.match(text, /D:v=safe:1:prev=on:d=true/, '兜底值为函数返回值，info.usingDefault=true');
});

test('defaultValue 函数抛错：降级为存量值（不兜底）+ warn 日志，不中断写者状态派发', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      if (info.type === 'writerState') ctx.log('info', 'D:v=' + v + ':d=' + (info.usingDefault === true));
    }, () => { throw new Error('boom'); }, { debounceMs: 120 });
    await ctx.sleep(500);
  `, {
    onRequest: (action, data) => {
      if (action === 'contextGet') return data.withMeta ? { v: 'on', w: 'm7', ws: 'running' } : 'on';
      if (action === 'taskStatus') return { state: 'stopped' };
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'stopped', namespace: 'production' }), 50);
    },
  });
  assert.match(text, /D:v=on:d=false/, '抛错降级：value=存量值、无兜底标记');
  assert.match(text, /defaultValue 函数执行失败/, '降级必须留 warn 日志');
});

test('defaultValue 函数返回 undefined：按无兜底处理（value=存量值、无标记、无 warn）', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      if (info.type === 'writerState') ctx.log('info', 'D:v=' + v + ':d=' + (info.usingDefault === true));
    }, () => undefined, { debounceMs: 120 });
    await ctx.sleep(500);
  `, {
    onRequest: (action, data) => {
      if (action === 'contextGet') return data.withMeta ? { v: 'on', w: 'm7', ws: 'running' } : 'on';
      if (action === 'taskStatus') return { state: 'stopped' };
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'stopped', namespace: 'production' }), 50);
    },
  });
  assert.match(text, /D:v=on:d=false/, 'undefined = 无兜底');
  assert.doesNotMatch(text, /defaultValue 函数/, 'undefined 是合法语义，不该告警');
});

test('多消费者同 key：各有各的兜底策略（有默认值者收兜底值，null 无兜底者收存量值）', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v) => ctx.log('info', 'A:v=' + v), 'defA', { debounceMs: 120 });
    ctx.global.watch('${KEY}', (v) => ctx.log('info', 'B:v=' + v), null, { debounceMs: 120 });
    await ctx.sleep(500);
  `, {
    onRequest: (action, data) => {
      if (action === 'contextGet') return data.withMeta ? { v: 'on', w: 'm7', ws: 'running' } : 'on';
      if (action === 'taskStatus') return { state: 'stopped' };
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: 'on', prev: 'on', scriptId: 'm7', state: 'stopped', namespace: 'production' }), 50);
    },
  });
  assert.match(text, /A:v=defA/, '消费者 A 收到自己的兜底值');
  assert.match(text, /B:v=on/, '消费者 B（显式 null 无兜底）收存量值');
});

test('defaultValue 必填：缺省第三参直接抛错；对象第三参按 defaultValue 消费（形状判定已删）', async () => {
  const { text } = await runWithMockHost(`
    let msg1 = '', msg2 = '';
    try { ctx.global.watch('${KEY}', (v) => {}); } catch (e) { msg1 = e.message; }
    try { ctx.global.watch('${KEY}', (v) => {}, { debounceMs: 120 }); } catch (e) { msg2 = e.message; }
    ctx.log('info', 'ERR1:' + (msg1 ? 'throw' : 'no'));
    ctx.log('info', 'ERR2:' + (msg2 ? 'throw' : 'no'));
    ctx.log('info', 'MSG:' + msg1.slice(0, 80));
    await ctx.sleep(200);
  `, {
    onRequest: (action, data) => {
      if (action === 'contextGet') return data.withMeta ? { v: 'on', w: 'm7', ws: 'running' } : 'on';
      return null;
    },
  });
  assert.match(text, /ERR1:throw/, '缺省 defaultValue 抛错（必填校验）');
  assert.match(text, /ERR2:no/, '对象第三参「存在」即合法 defaultValue，不再做 opts 形状判定');
  assert.match(text, /MSG:ctx\.global\.watch 的 defaultValue 必填/, '报错信息给出显式表态指引');
});

test('桶无值 + 写者失效：down 事件 value=默认值、prev=null（原形态 value=null 无法裁决）', async () => {
  const { text } = await runWithMockHost(`
    ctx.global.watch('${KEY}', (v, prev, info) => {
      if (info.type === 'writerState') ctx.log('info', 'D:v=' + v + ':prev=' + prev + ':d=' + (info.usingDefault === true));
    }, 'seed', { debounceMs: 120 });
    await ctx.sleep(500);
  `, {
    onRequest: (action, data) => {
      /* 桶无值：executor 实际形态 v=null + empty=true（IPC 会剥掉 v:undefined，靠 empty 标记区分） */
      if (action === 'contextGet') return data.withMeta ? { v: null, w: 'm7', ws: 'running', empty: true } : undefined;
      if (action === 'taskStatus') return { state: 'stopped' };
      return null;
    },
    onSubscribe: (msg, child) => {
      if (msg.key !== KEY) return;
      setTimeout(() => child.send({ type: 'contextWriterState', scope: 'global', key: KEY, value: null, prev: null, scriptId: 'm7', state: 'stopped', namespace: 'production' }), 50);
    },
  });
  assert.match(text, /D:v=seed:prev=null:d=true/, '桶无值时兜底值是唯一可裁决的输入');
  assert.doesNotMatch(text, /:source=replay|D:v=null/, '桶无值不回放，down 不送 null');
});
