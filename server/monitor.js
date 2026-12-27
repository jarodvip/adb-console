'use strict';

const { EventEmitter } = require('node:events');
const adb = require('./adb');
const P = require('./parse');
const alertsLib = require('./alerts');
const remember = require('./remember');
const { Recoverer, isWireless } = require('./recover');

const POLL_MS = Number(process.env.POLL_MS || 3000);
const INFO_TTL = 10 * 60 * 1000; // 设备属性 10 分钟刷新一次
const MISSING_RECONNECT_MS = 30 * 1000; // 无线设备从列表消失后，最多每 30 秒尝试重连一次

const { firstLine } = adb;

/** 一次 shell 往返采集所有指标，用 @@MARK 分段 */
function statsCommand(tick) {
  const cmds = [
    'echo @@STAT', 'cat /proc/stat',
    'echo @@MEM', 'cat /proc/meminfo',
    'echo @@UP', 'cat /proc/uptime',
    'echo @@NET', 'cat /proc/net/dev',
    'echo @@LOAD', 'cat /proc/loadavg 2>/dev/null || true',
  ];
  if (tick % 3 === 0) {
    cmds.push(
      'echo @@BAT', 'dumpsys battery',
      'echo @@PWR', "dumpsys power | grep -E 'mWakefulness|mScreenOn|mScreenState'",
      'echo @@TH', 'cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null',
      'echo @@PS', 'ps -A -o PID,%CPU,%MEM,NAME 2>/dev/null | head -150',
    );
  }
  if (tick % 10 === 0) {
    cmds.push(
      'echo @@IP', 'ip -4 addr 2>/dev/null || ifconfig 2>/dev/null',
      'echo @@DF', 'df -k 2>/dev/null || df 2>/dev/null',
    );
  }
  // 末尾强制成功，避免某些机型 /proc 文件不可读（如 Android 9 的 /proc/loadavg）让整次采集失败
  return `${cmds.join('; ')}; true`;
}

class Monitor extends EventEmitter {
  constructor() {
    super();
    this.devices = new Map();
    this.tickNo = 0;
    this.adbError = null;
    this.thresholds = alertsLib.loadThresholds();
    this.recoverer = new Recoverer();
    this._timer = null;
    this._inflight = null;
    this._missingAt = new Map();
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => this.tick().catch(() => {}), POLL_MS);
    this.tick().catch(() => {});
  }

  stop() {
    clearInterval(this._timer);
    this._timer = null;
  }

  /** 单飞：同一时刻只跑一轮轮询；/api/scan 可以直接 await 正在跑的那一轮 */
  tick() {
    if (this._inflight) return this._inflight;
    this._inflight = this.tickOnce().finally(() => {
      this._inflight = null;
    });
    return this._inflight;
  }

  async tickOnce() {
    this.tickNo++;
    let listed = null;
    try {
      listed = P.parseDevices(await adb.text(['devices', '-l']));
      this.adbError = null;
    } catch (err) {
      this.adbError = firstLine(err);
    }

    if (listed) {
      const seen = new Set();
      for (const item of listed) {
        seen.add(item.serial);
        this._missingAt.delete(item.serial); // 重新出现在列表里，清掉节流记录
        let dev = this.devices.get(item.serial);
        if (!dev) {
          const quick = item.info || {};
          dev = {
            serial: item.serial,
            state: item.state,
            info: {
              model: quick.model ? quick.model.replace(/_/g, ' ') : '',
              product: quick.product || '',
              device: quick.device || '',
              brand: '',
              android: '',
              sdk: '',
              build: '',
              ip: '',
              resolution: '',
              density: '',
            },
            infoAt: 0,
            metrics: {},
            prev: {},
            error: null,
          };
          this.devices.set(item.serial, dev);
        }
        dev.state = item.state;
        if (dev.error && dev.error.startsWith('adb 异常：')) dev.error = null;
      }
      for (const serial of [...this.devices.keys()]) {
        if (seen.has(serial)) continue;
        this.devices.delete(serial);
        this.maybeReconnectMissing(serial);
      }

      const targets = [...this.devices.values()].filter((d) => d.state === 'device');
      const actions = await Promise.all(targets.map((d) => this.collect(d)));
      const pending = targets.map((d, i) => ({ dev: d, action: actions[i] })).filter((p) => p.action);
      if (pending.length) await this.recoverAll(pending);
    } else {
      // `adb devices` 本身失败：不能把旧数据当作实时状态继续展示
      for (const dev of this.devices.values()) {
        dev.state = 'unknown';
        dev.error = `adb 异常：${this.adbError}`;
      }
    }
    this.emit('snapshot', this.snapshot());
  }

  /**
   * 已记住的无线设备从 adb devices 里消失时，后台节流重连一次。
   * 故意不 await：tick 不能被 6 秒级的 connect 拖慢；也绝不注册成常驻轮询。
   */
  maybeReconnectMissing(serial) {
    if (!isWireless(serial)) return;
    if (!remember.list().includes(serial)) return;
    const last = this._missingAt.get(serial) || 0;
    if (Date.now() - last < MISSING_RECONNECT_MS) return;
    this._missingAt.set(serial, Date.now());
    adb
      .text(['connect', serial], { timeout: 6000 })
      .then((out) => {
        if (/connected/i.test(out)) {
          this.emit('recover', { action: 'reconnect', serial, message: `无线设备 ${serial} 掉线，已自动重连` });
        }
      })
      .catch(() => {});
  }

  async collect(dev) {
    try {
      if (!dev.infoAt || Date.now() - dev.infoAt > INFO_TTL) {
        await this.loadInfo(dev);
      }
      const out = await adb.text(['-s', dev.serial, 'shell', statsCommand(this.tickNo)], { timeout: 20000 });
      this.applyStats(dev, out);
      dev.error = null;
    } catch (err) {
      dev.error = firstLine(err);
    }
    return this.recoverer.observe(dev.serial, dev.error);
  }

  /** 多台设备同时需要恢复时，重启 adb 只做一次 */
  async recoverAll(pending) {
    const restart = pending.find((p) => p.action === 'restart');
    if (restart) return this.recover(restart.dev, 'restart');
    for (const p of pending) await this.recover(p.dev, p.action);
  }

  /** 执行一次自动恢复：reconnect = disconnect+connect；restart = 重启 adb 宿主并重连 */
  async recover(dev, action) {
    const serial = dev.serial;
    this.recoverer.clear(serial);
    dev.recovering = action;
    try {
      if (action === 'restart') {
        this.recoverer.markRestart();
        await adb.text(['kill-server'], { timeout: 10000 });
        await adb.text(['start-server'], { timeout: 30000 });
        // 新宿主进程先单独重连出问题的那台，再统一重连记住的设备（含多轮重试）
        await adb.text(['connect', serial], { timeout: 10000 }).catch(() => {});
        const failed = await remember.reconnect(adb);
        this.emit('recover', {
          action,
          serial,
          message: failed.length
            ? `adb 已自动重启，${failed.join('、')} 仍连不上，请检查设备网络调试`
            : '检测到 adb 连接卡死，已自动重启 adb 并重连',
        });
      } else {
        await adb.text(['disconnect', serial], { timeout: 5000 }).catch(() => {});
        const out = await adb.text(['connect', serial], { timeout: 10000 });
        this.emit('recover', {
          action,
          serial,
          message: /connected/i.test(out) ? `连接中断，已自动重连 ${serial}` : `连接中断，自动重连 ${serial} 未成功`,
        });
      }
    } catch (err) {
      this.emit('recover', { action, serial, message: `自动恢复失败：${firstLine(err)}` });
    } finally {
      dev.recovering = null;
    }
  }

  async loadInfo(dev) {
    const cmd = "echo @@PROPS; getprop; echo @@WMS; wm size 2>/dev/null; echo @@WMD; wm density 2>/dev/null; true";
    const out = await adb.text(['-s', dev.serial, 'shell', cmd], { timeout: 15000 });
    const s = P.splitSections(out);
    const props = P.parseProps((s.PROPS || []).join('\n'));
    dev.info = {
      ...dev.info,
      model: props['ro.product.model'] || props['ro.product.name'] || dev.info.model || '',
      brand: props['ro.product.manufacturer'] || props['ro.product.brand'] || dev.info.brand || '',
      device: props['ro.product.device'] || dev.info.device || '',
      android: props['ro.build.version.release'] || dev.info.android || '',
      sdk: props['ro.build.version.sdk'] || dev.info.sdk || '',
      build: props['ro.build.display.id'] || dev.info.build || '',
      serialNo: props['ro.serialno'] || '',
      resolution: P.parseWmSize(s.WMS || []) || dev.info.resolution || '',
      density: P.parseWmDensity(s.WMD || []) || dev.info.density || '',
    };
    dev.infoAt = Date.now();
  }

  applyStats(dev, out) {
    const s = P.splitSections(out);
    const now = Date.now();

    if (s.STAT) {
      const all = P.parseCpuAll(s.STAT);
      const prev = dev.prev.cpuAll;
      const cpu = P.cpuPercent(prev && prev.total, all.total);
      if (cpu != null) dev.metrics.cpu = cpu;
      if (all.cores.length) {
        if (prev && prev.cores.length === all.cores.length) {
          dev.metrics.cores = all.cores.map((c, i) => {
            const p = P.cpuPercent(prev.cores[i], c);
            return p == null ? null : p;
          });
        } else {
          dev.metrics.cores = all.cores.map(() => null);
        }
      }
      dev.prev.cpuAll = all;
    }
    if (s.LOAD) dev.metrics.load = P.parseLoad(s.LOAD);
    if (s.MEM) dev.metrics.mem = P.parseMeminfo(s.MEM);
    if (s.UP) dev.metrics.uptime = P.parseUptime(s.UP);
    if (s.NET) {
      const net = P.parseNet(s.NET);
      const prev = dev.prev.net;
      if (prev) {
        const dt = (now - prev.t) / 1000;
        if (dt > 0 && net.rx >= prev.rx && net.tx >= prev.tx) {
          dev.metrics.rxRate = Math.round((net.rx - prev.rx) / dt);
          dev.metrics.txRate = Math.round((net.tx - prev.tx) / dt);
        } else {
          dev.metrics.rxRate = 0;
          dev.metrics.txRate = 0;
        }
      }
      dev.metrics.net = net;
      dev.prev.net = { rx: net.rx, tx: net.tx, t: now };
    }
    if (s.BAT) {
      const battery = P.parseBattery(s.BAT);
      if (battery) dev.metrics.battery = battery;
    }
    if (s.PWR) {
      const screen = P.parsePower(s.PWR);
      if (screen) dev.metrics.screen = screen;
    }
    if (s.TH) {
      const temp = P.parseThermal(s.TH);
      if (temp != null) dev.metrics.temp = temp;
    }
    if (s.PS) {
      const procs = P.parsePs(s.PS);
      if (procs.length) dev.metrics.procs = procs;
    }
    if (s.DF) {
      const disks = P.parseDf(s.DF);
      if (disks.length) dev.metrics.disks = disks;
    }
    if (s.IP) {
      const ip = P.parseIp(s.IP);
      if (ip) dev.info.ip = ip;
    }
    dev.metrics.at = now;
  }

  snapshot() {
    const devices = [...this.devices.values()].map((d) => ({
      serial: d.serial,
      state: d.state,
      info: d.info,
      metrics: d.state === 'device' || Object.keys(d.metrics).length ? d.metrics : null,
      error: d.error,
      alerts: alertsLib.computeAlerts(d, this.thresholds),
    }));
    return {
      type: 'snapshot',
      ts: Date.now(),
      adbPath: adb.ADB_PATH,
      adbError: this.adbError,
      pollMs: POLL_MS,
      thresholds: this.thresholds,
      devices,
    };
  }
}

module.exports = Monitor;
