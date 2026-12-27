'use strict';

/** 把一段带 @@MARK 标记的 shell 输出切成 { STAT: [...], MEM: [...], ... } */
function splitSections(out) {
  const sections = {};
  let current = null;
  for (const rawLine of String(out).split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const marker = /^@@(\w+)$/.exec(line.trim());
    if (marker) {
      current = marker[1];
      sections[current] = sections[current] || [];
      continue;
    }
    if (current) sections[current].push(line);
  }
  return sections;
}

/** 解析 `adb devices -l` */
/** adb devices 认识的连接状态；其余按无效行跳过，避免把残留输出当成设备 */
const DEVICE_STATES = new Set([
  'device',
  'offline',
  'unauthorized',
  'authorizing',
  'connecting',
  'recovery',
  'sideload',
  'bootloader',
  'unknown',
]);

function parseDevices(out) {
  const devices = [];
  for (const raw of String(out).split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const [serial, state, ...rest] = parts;
    if (!DEVICE_STATES.has(state)) continue;
    const info = {};
    for (const token of rest) {
      const idx = token.indexOf(':');
      if (idx > 0) info[token.slice(0, idx)] = token.slice(idx + 1);
    }
    devices.push({ serial, state, info });
  }
  return devices;
}

const round1 = (v) => Math.round(v * 10) / 10;

function cpuLineFields(line) {
  const f = line.trim().split(/\s+/);
  const nums = f.slice(1).map(Number);
  if (nums.length < 4 || nums.some(Number.isNaN)) return null;
  const idle = (nums[3] || 0) + (nums[4] || 0);
  const total = nums.slice(0, 8).reduce((a, b) => a + (b || 0), 0);
  return { idle, total };
}

/** 解析 /proc/stat 第一行，返回累计 total / idle */
function parseCpuStat(lines) {
  const line = lines.find((l) => l.startsWith('cpu '));
  return line ? cpuLineFields(line) : null;
}

/** 解析 /proc/stat：总体 + 每个核心 */
function parseCpuAll(lines) {
  let total = null;
  const cores = [];
  for (const line of lines) {
    if (line.startsWith('cpu ')) {
      total = cpuLineFields(line);
    } else if (/^cpu\d+\s/.test(line)) {
      const m = /^cpu(\d+)\s/.exec(line);
      const fields = cpuLineFields(line);
      if (m && fields) cores.push({ idx: Number(m[1]), ...fields });
    }
  }
  return { total, cores };
}

/** CPU 使用率（0~100），基于两次累计值的差值 */
function cpuPercent(prev, cur) {
  if (!prev || !cur) return null;
  const dTotal = cur.total - prev.total;
  if (dTotal <= 0) return null;
  const dIdle = cur.idle - prev.idle;
  return round1(Math.min(100, Math.max(0, (1 - dIdle / dTotal) * 100)));
}

/** 解析 /proc/meminfo */
function parseMeminfo(lines) {
  const kv = {};
  for (const raw of lines) {
    const m = /^(\w+):\s+(\d+)/.exec(raw);
    if (m) kv[m[1]] = Number(m[2]) * 1024;
  }
  const total = kv.MemTotal || 0;
  let available = kv.MemAvailable;
  if (available === undefined) available = (kv.MemFree || 0) + (kv.Buffers || 0) + (kv.Cached || 0);
  const used = Math.max(0, total - available);
  return { total, used, available, percent: total ? round1((used / total) * 100) : 0 };
}

/** 解析 /proc/uptime，返回秒 */
function parseUptime(lines) {
  const first = String(lines[0] || '').trim().split(/\s+/)[0];
  const v = Number(first);
  return Number.isFinite(v) ? v : null;
}

/** 解析 /proc/loadavg */
function parseLoad(lines) {
  const f = String(lines[0] || '').trim().split(/\s+/);
  if (f.length < 4) return null;
  const [running, tasks] = (f[3] || '0/0').split('/');
  return {
    l1: round1(Number(f[0]) || 0),
    l5: round1(Number(f[1]) || 0),
    l15: round1(Number(f[2]) || 0),
    running: Number(running) || 0,
    tasks: Number(tasks) || 0,
  };
}

/** 解析 /proc/net/dev，汇总除 lo 外的收发字节数 */
function parseNet(lines) {
  let rx = 0;
  let tx = 0;
  for (const raw of lines) {
    const m = /^\s*([^:\s]+):\s*(.+)$/.exec(raw);
    if (!m || m[1] === 'lo') continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    if (f.length < 9 || f.some(Number.isNaN)) continue;
    rx += f[0];
    tx += f[8];
  }
  return { rx, tx };
}

const BATTERY_STATUS = { 1: 'Unknown', 2: 'Charging', 3: 'Discharging', 4: 'Not charging', 5: 'Full' };
const BATTERY_PLUGGED = { 0: '', 1: 'AC', 2: 'USB', 4: '无线' };

/** 解析 `dumpsys battery` */
function parseBattery(lines) {
  const fields = {};
  for (const raw of lines) {
    const m = /^\s*([A-Za-z][A-Za-z0-9 _/-]*?):\s*(.*)$/.exec(raw);
    if (!m) continue;
    fields[m[1].trim().toLowerCase()] = m[2].trim();
  }
  if (!('level' in fields)) return null;
  const level = Number(fields.level);
  const temperature = fields.temperature !== undefined ? round1(Number(fields.temperature) / 10) : null;
  return {
    level: Number.isFinite(level) ? level : null,
    temperature: Number.isFinite(temperature) ? temperature : null,
    status: BATTERY_STATUS[Number(fields.status)] || null,
    plugged: BATTERY_PLUGGED[Number(fields.plugged)] ?? '',
  };
}

/** 解析 `dumpsys power | grep …` 的熄屏/亮屏状态 */
function parsePower(lines) {
  for (const raw of lines) {
    let m = /mWakefulness=(\w+)/.exec(raw);
    if (m) {
      if (m[1] === 'Awake' || m[1] === 'Dreaming') return 'Awake';
      if (m[1] === 'Asleep' || m[1] === 'Dozing') return 'Asleep';
      return m[1];
    }
    m = /mScreenOn=(true|false)/.exec(raw);
    if (m) return m[1] === 'true' ? 'Awake' : 'Asleep';
    m = /mScreenState=(\w+)/.exec(raw);
    if (m) return m[1] === 'ON' ? 'Awake' : 'Asleep';
  }
  return null;
}

/** 解析温度传感器数值（可能是毫度 / 十分之一度 / 度） */
function parseThermal(lines) {
  for (const raw of lines) {
    const v = parseFloat(raw);
    if (!Number.isFinite(v)) continue;
    if (v > 1500) return round1(v / 1000);
    if (v > 150) return round1(v / 10);
    return round1(v);
  }
  return null;
}

const LOOPBACK_RE = /^(127\.|0\.|::1)/;

/** 从 `ip -4 addr`（或 ifconfig）输出里取本机 IPv4，优先 wlan/eth */
function parseIp(lines) {
  const candidates = [];
  for (const raw of lines) {
    const m = /\binet (?:addr:)?(\d{1,3}(?:\.\d{1,3}){3})/.exec(raw);
    if (!m) continue;
    const ip = m[1];
    if (LOOPBACK_RE.test(ip)) continue;
    const tail = raw.trim().split(/\s+/);
    candidates.push({ ip, iface: tail[tail.length - 1] });
  }
  if (!candidates.length) return '';
  const preferred = candidates.find((c) => /^(wlan|eth|wifi|rmnet)/i.test(c.iface));
  return (preferred || candidates[0]).ip;
}

/** 解析 getprop 输出 */
function parseProps(out) {
  const props = {};
  for (const raw of String(out).split('\n')) {
    const m = /^\[([^\]]+)\]:\s*\[(.*)\]\s*$/.exec(raw.replace(/\r$/, ''));
    if (m) props[m[1]] = m[2];
  }
  return props;
}

/* ---------------- 存储 ---------------- */

const DF_SKIP_FS = /^(tmpfs|devtmpfs|none|proc|sysfs|cgroup|devpts|selinuxfs|debugfs|tracefs|configfs|funcfs|bpf|mqueue|hugetlbfs|anon_inodefs|pstore|sdcardfs)$/i;
const DF_SKIP_MOUNT = /^\/(?:mnt\/(?:asec|obb|runtime|user|installer|media_rw|sandbox|pass_through)|proc|sys|dev\/shm)(?:\/|$)/;
const DF_PRIORITY = ['/data', '/storage/emulated/0', '/storage/emulated', '/sdcard', '/', '/system', '/vendor', '/cache', '/product', '/system_ext'];

/** 解析 `df -k`，过滤 tmpfs 等虚拟挂载，按重要性排序 */
function parseDf(lines) {
  const seen = new Map();
  for (const raw of lines) {
    const f = raw.trim().split(/\s+/);
    if (f.length < 6) continue;
    const fsName = f[0];
    const sizeKB = Number(f[1]);
    const usedKB = Number(f[2]);
    const pct = parseInt(f[4], 10);
    const mount = f[5];
    if (!Number.isFinite(sizeKB) || !Number.isFinite(usedKB) || sizeKB <= 0) continue;
    if (DF_SKIP_FS.test(fsName) || DF_SKIP_MOUNT.test(mount)) continue;
    if (seen.has(mount)) continue;
    seen.set(mount, {
      fs: fsName,
      mount,
      size: sizeKB * 1024,
      used: usedKB * 1024,
      avail: Math.max(0, (sizeKB - usedKB) * 1024),
      pct: Number.isFinite(pct) ? pct : round1((usedKB / sizeKB) * 100),
    });
  }
  const rank = (m) => {
    const i = DF_PRIORITY.indexOf(m);
    return i === -1 ? 99 : i;
  };
  return [...seen.values()]
    .sort((a, b) => rank(a.mount) - rank(b.mount) || b.size - a.size)
    .slice(0, 8);
}

/* ---------------- 进程 ---------------- */

/** 解析 `ps -A -o PID,%CPU,%MEM,NAME`，按 CPU 降序取前 10 */
function parsePs(lines) {
  const out = [];
  for (const raw of lines) {
    const f = raw.trim().split(/\s+/);
    if (f.length < 4) continue;
    const pid = Number(f[0]);
    if (!Number.isInteger(pid)) continue;
    const cpu = Number(f[1]);
    const mem = Number(f[2]);
    out.push({ pid, cpu: Number.isFinite(cpu) ? round1(cpu) : null, mem: Number.isFinite(mem) ? round1(mem) : null, name: f.slice(3).join(' ') });
  }
  return out.filter((p) => p.cpu != null).sort((a, b) => b.cpu - a.cpu).slice(0, 10);
}

/* ---------------- 分辨率 ---------------- */

function parseWmSize(lines) {
  for (const raw of lines) {
    const m = /(Override|Physical) size:\s*(\d+x\d+)/.exec(raw);
    if (!m) continue;
    if (m[1] === 'Override') return m[2];
    var physical = m[2];
  }
  return typeof physical === 'string' ? physical : '';
}

function parseWmDensity(lines) {
  // `wm density` 通常输出多行，用户手动改过的 Override 才是当前生效值；
  // 之前取第一个匹配（往往是 Physical），导致界面显示的分辨率/密度与设备实际不符。
  for (const raw of lines) {
    const m = /Override density:\s*(\d+)/i.exec(raw);
    if (m) return m[1];
  }
  for (const raw of lines) {
    const m = /density:\s*(\d+)/i.exec(raw);
    if (m) return m[1];
  }
  return '';
}

/* ---------------- 文件 ---------------- */

/** 解析 `ls -la`，目录优先再按名称排序 */
function parseLs(lines) {
  const entries = [];
  for (const raw of lines) {
    if (!raw || raw.startsWith('total ')) continue;
    const m = /^([-dlcbps])([rwxsStTlLa-]{9})\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+|,)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.*)$/.exec(raw);
    if (!m) continue;
    let name = m[9];
    let link = null;
    const li = name.indexOf(' -> ');
    if (li >= 0) {
      link = name.slice(li + 4);
      name = name.slice(0, li);
    }
    if (name === '.' || name === '..') continue;
    entries.push({
      name,
      type: m[1] === 'd' ? 'dir' : m[1] === 'l' ? 'link' : 'file',
      mode: m[1] + m[2],
      owner: m[4],
      group: m[5],
      size: Number(m[6]) || 0,
      mtime: `${m[7]} ${m[8]}`,
      link,
    });
  }
  entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
  return entries;
}

/* ---------------- 应用 ---------------- */

/** 解析 `pm list packages -f`：package:/path/base.apk=com.pkg */
function parsePmPackages(out) {
  const packages = [];
  for (const raw of String(out).split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line.startsWith('package:')) continue;
    const body = line.slice('package:'.length);
    const eq = body.lastIndexOf('=');
    if (eq > 0) {
      packages.push({ apk: body.slice(0, eq), pkg: body.slice(eq + 1) });
    } else {
      packages.push({ apk: '', pkg: body });
    }
  }
  return packages.sort((a, b) => a.pkg.localeCompare(b.pkg));
}

/** 解析 `pm path`，取第一个 APK 路径 */
function parsePmPath(out) {
  for (const raw of String(out).split('\n')) {
    const m = /^package:(.+)$/.exec(raw.trim());
    if (m) return m[1].trim();
  }
  return '';
}

/** 解析 `dumpsys package <pkg>` 中的关键字段 */
function parsePackageDump(out) {
  const pick = (re) => {
    const m = re.exec(out);
    return m ? m[1].trim() : null;
  };
  return {
    versionName: pick(/versionName=(\S+)/),
    versionCode: pick(/versionCode=(\d+)/),
    firstInstallTime: pick(/firstInstallTime=([^\n]+)/),
    lastUpdateTime: pick(/lastUpdateTime=([^\n]+)/),
    dataDir: pick(/dataDir=([^\s]+)/),
    targetSdk: pick(/targetSdk=(\d+)/),
    minSdk: pick(/minSdk=(\d+)/),
  };
}

module.exports = {
  splitSections,
  parseDevices,
  parseCpuStat,
  parseCpuAll,
  cpuPercent,
  parseMeminfo,
  parseUptime,
  parseLoad,
  parseNet,
  parseBattery,
  parsePower,
  parseThermal,
  parseIp,
  parseProps,
  parseDf,
  parsePs,
  parseWmSize,
  parseWmDensity,
  parseLs,
  parsePmPackages,
  parsePmPath,
  parsePackageDump,
};
