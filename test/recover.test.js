'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Recoverer, isWireless, isNetError } = require('../server/recover');

test('isWireless 只认 IP:端口 形式的无线设备', () => {
  assert.equal(isWireless('10.10.10.107:5555'), true);
  assert.equal(isWireless('192.168.1.8:5555'), true);
  assert.equal(isWireless('48272163100156904'), false);
  assert.equal(isWireless('emulator-5554'), false);
  assert.equal(isWireless(''), false);
});

test('isNetError 识别连接层错误，忽略业务错误', () => {
  assert.equal(isNetError("error: device '10.10.10.107:5555' not found"), true);
  assert.equal(isNetError('failed to connect to 10.10.10.107:5555: No route to host'), true);
  assert.equal(isNetError('device offline'), true);
  assert.equal(isNetError('error: closed'), true);
  assert.equal(isNetError('cat: /proc/loadavg: Permission denied'), false);
  assert.equal(isNetError(''), false);
});

test('有线设备永远不会触发自动恢复', () => {
  const r = new Recoverer();
  for (let i = 0; i < 10; i++) assert.equal(r.observe('48272163100156904', 'no route to host'), null);
});

test('连续 N 次网络错误先 reconnect，重连后仍失败再 restart', () => {
  const r = new Recoverer({ threshold: 2 });
  assert.equal(r.observe('10.0.0.2:5555', 'No route to host'), null);
  assert.equal(r.observe('10.0.0.2:5555', 'No route to host'), 'reconnect');
  assert.equal(r.observe('10.0.0.2:5555', 'No route to host'), null);
  assert.equal(r.observe('10.0.0.2:5555', 'No route to host'), 'restart');
});

test('一次采集成功就清零计数', () => {
  const r = new Recoverer({ threshold: 2, restartAfter: 3 });
  assert.equal(r.observe('10.0.0.2:5555', 'device offline'), null);
  assert.equal(r.observe('10.0.0.2:5555', null), null);
  assert.equal(r.observe('10.0.0.2:5555', 'device offline'), null);
  assert.equal(r.observe('10.0.0.2:5555', 'device offline'), 'reconnect');
});

test('业务错误（权限不足等）不计入连接故障', () => {
  const r = new Recoverer({ threshold: 1, restartAfter: 2 });
  assert.equal(r.observe('10.0.0.2:5555', 'Permission denied'), null);
  assert.equal(r.observe('10.0.0.2:5555', 'cannot read /proc/stat'), null);
});

test('restart 有冷却时间，冷却期内只 reconnect', () => {
  const r = new Recoverer({ threshold: 1, cooldownMs: 60000 });
  assert.equal(r.observe('10.0.0.2:5555', 'device offline'), 'reconnect');
  assert.equal(r.observe('10.0.0.2:5555', 'device offline'), 'restart');
  r.markRestart();
  // 重启后整轮流程重来：先 reconnect，冷却期内不会再 restart
  assert.equal(r.observe('10.0.0.2:5555', 'device offline'), 'reconnect');
  assert.equal(r.observe('10.0.0.2:5555', 'device offline'), null);
});

test('config 异常值被收敛（threshold 至少 1）', () => {
  const r = new Recoverer({ threshold: 0 });
  assert.equal(r.threshold, 1);
});
