'use strict';

/** 读取并夹紧告警阈值（CPU/内存/温度为百分比或摄氏度） */
function num(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function loadThresholds(env = process.env) {
  return {
    cpu: num(env.ALERT_CPU, 90, 1, 100),
    mem: num(env.ALERT_MEM, 90, 1, 100),
    temp: num(env.ALERT_TEMP, 80, 20, 120),
  };
}

const round1 = (v) => Math.round(v * 10) / 10;

const STATE_TEXT = {
  offline: '离线',
  unauthorized: '未授权',
  bootloader: 'bootloader 模式',
  recovery: 'recovery 模式',
  sideload: 'sideload 模式',
};

/**
 * 计算单台设备的告警。dev 形如 monitor 内部结构：
 * { serial, state, metrics: { cpu, mem: { percent }, temp }, error }
 * 返回 [{ type, level, value?, threshold?, message }]
 */
function computeAlerts(dev, thresholds) {
  const alerts = [];
  if (!dev) return alerts;

  if (dev.state !== 'device') {
    alerts.push({
      type: 'offline',
      level: 'error',
      message: `设备${STATE_TEXT[dev.state] || '状态异常'}（${dev.state}）`,
    });
    // 非在线状态下的残留指标没有意义，不再触发阈值告警
    return alerts;
  }
  if (dev.error) {
    alerts.push({ type: 'error', level: 'error', message: `采集失败：${dev.error}` });
  }

  const m = dev.metrics || {};
  if (typeof m.cpu === 'number' && m.cpu > thresholds.cpu) {
    alerts.push({
      type: 'cpu',
      level: 'warn',
      value: round1(m.cpu),
      threshold: thresholds.cpu,
      message: `CPU ${round1(m.cpu)}% 超过 ${thresholds.cpu}%`,
    });
  }
  if (m.mem && typeof m.mem.percent === 'number' && m.mem.percent > thresholds.mem) {
    alerts.push({
      type: 'mem',
      level: 'warn',
      value: round1(m.mem.percent),
      threshold: thresholds.mem,
      message: `内存 ${round1(m.mem.percent)}% 超过 ${thresholds.mem}%`,
    });
  }
  if (typeof m.temp === 'number' && m.temp > thresholds.temp) {
    alerts.push({
      type: 'temp',
      level: 'warn',
      value: round1(m.temp),
      threshold: thresholds.temp,
      message: `温度 ${round1(m.temp)}°C 超过 ${thresholds.temp}°C`,
    });
  }
  return alerts;
}

module.exports = { loadThresholds, computeAlerts };
