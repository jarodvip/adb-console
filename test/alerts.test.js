'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadThresholds, computeAlerts } = require('../server/alerts');

const THRESHOLDS = { cpu: 90, mem: 90, temp: 80 };
const online = (metrics = {}) => ({ state: 'device', metrics });

describe('告警阈值配置', () => {
  it('未配置时使用默认 90 / 90 / 80', () => {
    assert.deepEqual(loadThresholds({}), { cpu: 90, mem: 90, temp: 80 });
  });

  it('非法值回退默认、越界值被夹紧', () => {
    assert.equal(loadThresholds({ ALERT_CPU: '0' }).cpu, 1);
    assert.equal(loadThresholds({ ALERT_CPU: '200' }).cpu, 100);
    assert.equal(loadThresholds({ ALERT_CPU: 'abc' }).cpu, 90);
    assert.equal(loadThresholds({ ALERT_TEMP: '5' }).temp, 20);
    assert.equal(loadThresholds({ ALERT_MEM: '50' }).mem, 50);
  });
});

describe('告警计算', () => {
  it('低于阈值不告警', () => {
    assert.deepEqual(computeAlerts(online({ cpu: 50, mem: { percent: 40 }, temp: 60 }), THRESHOLDS), []);
  });

  it('恰好等于阈值不告警（严格大于才触发）', () => {
    assert.deepEqual(computeAlerts(online({ cpu: 90, mem: { percent: 90 }, temp: 80 }), THRESHOLDS), []);
  });

  it('CPU / 内存 / 温度越线分别产生 warn', () => {
    const alerts = computeAlerts(online({ cpu: 95.34, mem: { percent: 92 }, temp: 85 }), THRESHOLDS);
    assert.equal(alerts.length, 3);
    const byType = Object.fromEntries(alerts.map((a) => [a.type, a]));
    assert.equal(byType.cpu.level, 'warn');
    assert.equal(byType.cpu.value, 95.3);
    assert.equal(byType.cpu.threshold, 90);
    assert.match(byType.mem.message, /内存 92% 超过 90%/);
    assert.match(byType.temp.message, /85°C 超过 80°C/);
  });

  it('未授权 / 离线设备产生 error 告警', () => {
    const alerts = computeAlerts({ state: 'unauthorized', metrics: {} }, THRESHOLDS);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'offline');
    assert.equal(alerts[0].level, 'error');
    assert.match(alerts[0].message, /未授权/);
  });

  it('离线设备上的残留指标不再触发阈值告警', () => {
    const alerts = computeAlerts({ state: 'offline', metrics: { cpu: 99 } }, THRESHOLDS);
    assert.deepEqual(alerts.map((a) => a.type), ['offline']);
  });

  it('采集失败单独告警', () => {
    const alerts = computeAlerts({ state: 'device', metrics: {}, error: 'timeout' }, THRESHOLDS);
    assert.deepEqual(alerts.map((a) => a.type), ['error']);
    assert.match(alerts[0].message, /采集失败：timeout/);
  });

  it('空设备不报错', () => {
    assert.deepEqual(computeAlerts(null, THRESHOLDS), []);
  });
});
