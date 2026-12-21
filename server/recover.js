'use strict';

/**
 * 无线设备连接失效时的自动恢复。
 *
 * 长时间运行的 adb 宿主进程会卡住某台无线设备的 socket：电视网络可达、5555 端口也开着，
 * 但 `adb shell` 一直报 "No route to host"。此时 disconnect + connect 往往无效，
 * 只有 kill-server / start-server 换个新宿主进程才能恢复。
 *
 * Recoverer 只做判断，真正的 adb 调用由 Monitor 执行：
 *  - 连续 threshold 次网络类错误 → 'reconnect'（disconnect + connect）
 *  - 仍不恢复且超过冷却时间 → 'restart'（重启 adb 宿主并重连记住的设备）
 */

const NET_ERROR_RE =
  /no route to host|connection refused|failed to connect|cannot connect|unable to connect|device offline|device .*not found|connection reset|network is unreachable|connect failed|timed out|timeout|connection closed|error: closed|protocol fault/i;

/** 无线设备 serial 形如 192.168.1.66:5555 */
const isWireless = (serial) => /^[^\s:]+:\d{1,5}$/.test(String(serial || ''));

/** 是否是典型的连接层错误（设备本身没挂，是 adb 通道坏了） */
const isNetError = (msg) => NET_ERROR_RE.test(String(msg || ''));

class Recoverer {
  constructor({ threshold = 2, cooldownMs = 5 * 60 * 1000 } = {}) {
    this.threshold = Math.max(1, threshold);
    this.cooldownMs = cooldownMs;
    this.failures = new Map();
    this.reconnected = new Set();
    this.lastRestart = 0;
  }

  /**
   * 记录一次采集结果；返回需要执行的动作。
   * 同一轮故障中：第 threshold 次 → 'reconnect'，若重连后仍在失败，
   * 再攒够 threshold 次 → 'restart'（受冷却时间约束）。
   */
  observe(serial, error) {
    if (!isWireless(serial)) return null;
    if (!error) {
      this.failures.delete(serial);
      this.reconnected.delete(serial);
      return null;
    }
    if (!isNetError(error)) return null;
    const n = (this.failures.get(serial) || 0) + 1;
    this.failures.set(serial, n);
    if (n < this.threshold) return null;

    if (!this.reconnected.has(serial)) {
      this.reconnected.add(serial);
      this.failures.set(serial, 0);
      return 'reconnect';
    }
    if (Date.now() - this.lastRestart < this.cooldownMs) return null;
    this.failures.set(serial, 0);
    return 'restart';
  }

  /** 已对某台设备执行了动作，清掉计数避免下一步立刻再触发 */
  clear(serial) {
    this.failures.delete(serial);
  }

  /** 重启过 adb 之后，整轮恢复流程重新开始 */
  markRestart() {
    this.lastRestart = Date.now();
    this.failures.clear();
    this.reconnected.clear();
  }
}

module.exports = { Recoverer, isWireless, isNetError };
