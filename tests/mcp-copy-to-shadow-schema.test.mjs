import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { buildTools } from '../server/mcp/tools.js';

/* 抓 automation_copy_to_shadow 注册时的 zod shape，验证工具确实注册且参数形状正确 */
function copySchema() {
  const shapes = {};
  const names = [];
  const server = { tool: (name, _desc, shape) => { names.push(name); shapes[name] = shape; } };
  buildTools(server, { connector: {}, executor: {} });
  assert.ok(names.includes('automation_copy_to_shadow'), 'copy_to_shadow 工具已注册');
  return z.object(shapes['automation_copy_to_shadow']);
}

test('MCP copy_to_shadow：合法参数通过校验', () => {
  assert.doesNotThrow(() => copySchema().parse({ scriptId: 's2countd', fromVersion: 3, confirmed: true }));
});

test('MCP copy_to_shadow：confirmed 必须为 true、fromVersion 必须正整数', () => {
  assert.throws(() => copySchema().parse({ scriptId: 'x', fromVersion: 3, confirmed: false }));
  assert.throws(() => copySchema().parse({ scriptId: 'x', fromVersion: 0, confirmed: true }));
  assert.throws(() => copySchema().parse({ scriptId: 'x', fromVersion: -1, confirmed: true }));
});
