'use strict';
/* 一键启动：后端(8100) + 前端 Vite(5176, HMR)，无需额外依赖。
 * 用 --dev-mode 参数区分两种启动方式：
 *   npm run dev        → 普通模式，不注入 HA3D_DEV_MODE
 *   npm run dev:local  → 开发模式，注入 process.env.HA3D_DEV_MODE = 'true'
 * 后端直接跑 server/index.js；前端 cwd 固定在 client/，Vite 才会读到
 * client/vite.config.js 与 index.html；--host 127.0.0.1 避免 Vite 只绑 ::1。
 */
const { spawn } = require('node:child_process');
const path = require('node:path');

const DEV_MODE = process.argv.includes('--dev-mode');
if (DEV_MODE) process.env.HA3D_DEV_MODE = 'true';

const root = path.resolve(__dirname, '..');
const children = [];

function start(name, cmd, args, cwd) {
  const child = spawn(cmd, args, {
    cwd: cwd || root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  children.push(child);
  child.on('exit', (code) => {
    if (code && code !== 0) shutdown(code);
  });
}

function shutdown(code = 0) {
  children.forEach((c) => { if (!c.killed) c.kill(); });
  process.exit(code);
}

process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());

console.log(`[dev-all] 启动方式：${DEV_MODE ? '开发模式 (HA3D_DEV_MODE=true)' : '普通模式'}`);

// 后端：环境变量已在本进程顶部写入，子进程自然继承
start('api', process.execPath, [path.join(root, 'server', 'index.js')]);
// 前端：Vite HMR，代理 /api /mcp /ws 到 8100
start('web', path.join(root, 'client', 'node_modules', '.bin', 'vite'), ['--host', '127.0.0.1'], path.join(root, 'client'));
