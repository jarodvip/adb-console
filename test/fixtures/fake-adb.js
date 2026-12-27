#!/usr/bin/env node
'use strict';

/**
 * 测试用的假 adb —— 只在 npm test 中通过 ADB_PATH 指给服务端使用，不参与运行时。
 * 按参数模拟 monitor / apps / files / logcat 用到的命令，
 * 设备端文件系统映射到 FAKE_FS_ROOT 指定的本机目录。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = process.env.FAKE_FS_ROOT || path.join(os.tmpdir(), 'fake-adb-fs');
// FAKE_SERIALS 支持逗号分隔的多台设备（总览墙联调用），默认单台
const SERIALS = (process.env.FAKE_SERIALS || process.env.FAKE_SERIAL || 'FAKE123')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const SERIAL = SERIALS[0];
const MODELS = ['Fake TV Box', '客厅电视盒子', '书房投影仪'];
let CURRENT = SERIAL;
// 存在该文件时 shell 命令报连接层错误，用来模拟 adb 宿主卡死、验证自动恢复
const NET_DOWN_FILE = process.env.FAKE_NET_DOWN_FILE || '';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
// FAKE_SHOT_BLACK=1 时 screencap 出一张全黑 PNG（模拟部分 TV 固件只能截到黑帧）
const PNG_BLACK = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAFoEvQfAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
  'base64',
);
const SHOT_BLACK = process.env.FAKE_SHOT_BLACK === '1';

const PKG_APK = {
  'com.android.settings': '/system/app/Settings/Settings.apk',
  'com.example.fake': '/data/app/com.example.fake-1/base.apk',
};
const PACKAGES = Object.keys(PKG_APK).sort();

/* ---------------- 基础工具 ---------------- */

function hostPath(p) {
  const clean = path.posix.normalize('/' + String(p || '').replace(/^\/+/, ''));
  return path.join(ROOT, clean);
}

function ensureFs() {
  fs.mkdirSync(hostPath('/sdcard/Documents'), { recursive: true });
  const hello = hostPath('/sdcard/hello.txt');
  if (!fs.existsSync(hello)) fs.writeFileSync(hello, 'hello from fake\n');
  for (const apk of Object.values(PKG_APK)) {
    const full = hostPath(apk);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (!fs.existsSync(full)) fs.writeFileSync(full, 'FAKEAPK\n');
  }
}

/** 每次 shell 采集递增一次，让 CPU / 网络计数有差值（按设备分开计数） */
function nextTick(serial = CURRENT) {
  const file = path.join(ROOT, `.tick-${String(serial).replace(/[^\w.-]/g, '_')}`);
  let n = 0;
  try {
    n = Number(fs.readFileSync(file, 'utf8')) || 0;
  } catch {
    /* 首次 */
  }
  n += 1;
  try {
    fs.writeFileSync(file, String(n));
  } catch {
    /* 忽略 */
  }
  return n;
}

function serialIndex(serial = CURRENT) {
  const i = SERIALS.indexOf(serial);
  return i < 0 ? 0 : i;
}

/** 简单 shell 分词：支持单/双引号 */
function tokenize(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of String(cmd)) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/* ---------------- 数据片段 ---------------- */

function devicesOut() {
  // 文件每行是 "<序列号>"（从列表里拔掉）或 "<序列号> offline|unauthorized"（挂成离线/未授权），
  // 用来验证总览墙的灰显与最后在线时间
  const overrides = new Map();
  const dropFile = process.env.FAKE_DROP_FILE || '';
  if (dropFile) {
    try {
      for (const raw of fs.readFileSync(dropFile, 'utf8').split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const [serial, state] = line.split(/\s+/);
        overrides.set(serial, state || 'gone');
      }
    } catch {
      /* 文件不存在视为全部在线 */
    }
  }
  const lines = ['List of devices attached'];
  SERIALS.forEach((serial, i) => {
    const state = overrides.get(serial) || 'device';
    if (state === 'gone') return;
    if (state === 'device') {
      lines.push(`${serial} device product:fakeproduct model:Fake_TV${i + 1} device:fakebox transport_id:${i + 1}`);
    } else {
      lines.push(`${serial} ${state}`);
    }
  });
  lines.push('');
  return lines.join('\n');
}

function loadInfoOut(serial = CURRENT) {
  const model = MODELS[serialIndex(serial) % MODELS.length];
  const size = serialIndex(serial) === 1 ? '1080x1920' : '1920x1080';
  return [
    '@@PROPS',
    `[ro.product.model]: [${model}]`,
    '[ro.product.manufacturer]: [FakeCorp]',
    '[ro.product.brand]: [fake]',
    '[ro.product.device]: [fakebox]',
    '[ro.build.version.release]: [11]',
    '[ro.build.version.sdk]: [30]',
    '[ro.build.display.id]: [RQ1A.210105.003]',
    `[ro.serialno]: [${serial}]`,
    '@@WMS',
    `Physical size: ${size}`,
    '@@WMD',
    'Physical density: 320',
    '',
  ].join('\n');
}

function statsOut(cmd, serial = CURRENT) {
  const t = nextTick(serial);
  const idx = serialIndex(serial);
  const idle = 6000 + t * 120;
  const busy = 4000 + t * 360 + idx * 2400;
  const rx = 5_000_000 + t * 250_000 + idx * 1_000_000;
  const tx = 900_000 + t * 120_000;
  const lines = [
    '@@STAT',
    `cpu  ${busy} 0 0 ${idle} ${idle} 0 0 0 0 0`,
    `cpu0 ${busy / 2} 0 0 ${idle / 2} ${idle / 2} 0 0 0 0 0`,
    `cpu1 ${busy / 2} 0 0 ${idle / 2} ${idle / 2} 0 0 0 0 0`,
    '@@MEM',
    'MemTotal:        4125678 kB',
    'MemFree:          812000 kB',
    `MemAvailable:    ${2_000_000 - idx * 800_000} kB`,
    'Buffers:           64000 kB',
    'Cached:          1100000 kB',
    '@@UP',
    `${600 + t * 3}.28 123456.78`,
    '@@NET',
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '   lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0',
    `wlan0: ${rx} 4000 0 0 0 0 0 0 ${tx} 3000 0 0 0 0 0 0`,
    '@@LOAD',
    '0.35 0.52 0.61 2/450 12345',
  ];
  if (cmd.includes('@@BAT')) {
    lines.push(
      '@@BAT',
      'Current Battery Service state:',
      '  AC powered: false',
      '  USB powered: true',
      '  status: 2',
      '  present: true',
      `  level: ${Math.max(5, 87 - idx * 30)}`,
      '  scale: 100',
      '  voltage: 4000',
      '  temperature: 250',
    );
  }
  if (cmd.includes('@@PWR')) lines.push('@@PWR', 'mWakefulness=Awake', 'mScreenOn=true');
  if (cmd.includes('@@TH')) lines.push('@@TH', '42000');
  if (cmd.includes('@@PS')) {
    lines.push(
      '@@PS',
      '  PID %CPU %MEM NAME',
      '  4242  12.5  3.2 com.example.fake',
      '   900   4.1  1.8 system_server',
    );
  }
  if (cmd.includes('@@DF')) {
    lines.push(
      '@@DF',
      'Filesystem     1K-blocks     Used Available Use% Mounted on',
      '/dev/block/dm-0   2000000  1500000    500000  75% /data',
      '/dev/block/dm-2    100000    20000     80000  20% /system',
    );
  }
  if (cmd.includes('@@IP')) {
    lines.push(
      '@@IP',
      '2: wlan0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc pfifo_fast state UP',
      '    inet 10.10.10.107/24 brd 10.10.10.255 scope global wlan0',
    );
  }
  lines.push('');
  return lines.join('\n');
}

function lsLong(dir) {
  const host = hostPath(dir);
  let names;
  try {
    names = fs.readdirSync(host);
  } catch {
    return null;
  }
  const lines = ['total ' + names.length];
  for (const name of names) {
    const st = fs.lstatSync(path.join(host, name));
    const perm = st.isDirectory() ? 'drwxrwx---' : '-rw-rw----';
    const size = st.isDirectory() ? 4096 : st.size;
    lines.push(`${perm} 2 u0_a123 u0_a123 ${size} 2024-06-01 12:00 ${name}`);
  }
  return lines.join('\n') + '\n';
}

function dumpPackage(pkg) {
  if (!PKG_APK[pkg]) return '';
  return [
    `Packages:`,
    `Package [${pkg}] (a1b2c3):`,
    `  userId=10123`,
    `  versionCode=3 minSdk=29 targetSdk=33`,
    `  versionName=1.2.3`,
    `  firstInstallTime=2024-05-01 12:00:00`,
    `  lastUpdateTime=2024-06-01 12:00:00`,
    `  dataDir=/data/user/0/${pkg}`,
    '',
  ].join('\n');
}

/* ---------------- 命令处理 ---------------- */

function shell(cmd) {
  if (cmd.includes('@@PROPS')) return loadInfoOut(CURRENT);
  if (cmd.includes('@@STAT')) return statsOut(cmd, CURRENT);

  if (/^\s*ls\s+-la\s/.test(cmd)) {
    const tokens = tokenize(cmd);
    const dir = tokens[2] || '/';
    const out = lsLong(dir);
    return out === null ? `ls: ${dir}: No such file or directory\n` : out;
  }
  if (cmd.startsWith('mkdir -p')) {
    for (const token of tokenize(cmd).slice(2)) fs.mkdirSync(hostPath(token), { recursive: true });
    return '';
  }
  if (cmd.startsWith('rm -rf')) {
    for (const token of tokenize(cmd).slice(2)) fs.rmSync(hostPath(token), { recursive: true, force: true });
    return '';
  }
  if (cmd.startsWith('mv ')) {
    const [, from, to] = tokenize(cmd);
    fs.renameSync(hostPath(from), hostPath(to));
    return '';
  }
  if (cmd.startsWith('cp ')) {
    const [, from, to] = tokenize(cmd);
    if (!fs.existsSync(hostPath(from))) return `cp: ${from}: No such file or directory\n`;
    fs.mkdirSync(path.dirname(hostPath(to)), { recursive: true });
    fs.copyFileSync(hostPath(from), hostPath(to));
    return '';
  }
  if (cmd.startsWith('pm list packages')) {
    return PACKAGES.map((pkg) => `package:${PKG_APK[pkg]}=${pkg}`).join('\n') + '\n';
  }
  if (cmd.startsWith('pm path ')) {
    const pkg = tokenize(cmd).find((t) => PKG_APK[t]);
    return pkg ? `package:${PKG_APK[pkg]}\n` : '';
  }
  if (cmd.startsWith('dumpsys package')) {
    const pkg = tokenize(cmd).find((t) => PKG_APK[t]);
    return pkg ? dumpPackage(pkg) : '';
  }
  if (cmd.startsWith('stat -c')) {
    const file = tokenize(cmd).find((t) => t.startsWith('/'));
    try {
      return String(fs.statSync(hostPath(file)).size) + '\n';
    } catch {
      return '';
    }
  }
  if (cmd.startsWith('monkey ')) return 'Events injected: 1\n';
  if (cmd.startsWith('pm clear')) return 'Success\n';
  if (cmd.startsWith('pm uninstall')) return 'Success\n';
  return '';
}

function push(local, dest) {
  const target = hostPath(dest);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(local, target);
  process.stdout.write(`${local}: 1 file pushed, 0 skipped.\n`);
}

function execOut(cmd) {
  if (/screencap/.test(cmd)) {
    process.stdout.write(SHOT_BLACK ? PNG_BLACK : PNG);
    return;
  }
  const tokens = tokenize(cmd);
  if (tokens[0] === 'cat') {
    const file = hostPath(tokens[1]);
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      process.stderr.write(`cat: ${tokens[1]}: No such file or directory\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(buf);
    return;
  }
  process.stdout.write('');
}

function logcat() {
  const lines = [
    '06-01 12:00:00.000  1234  1234 I FakeTag: hello logcat',
    '06-01 12:00:00.100  1234  1234 E FakeTag: something failed',
    '06-01 12:00:00.200  1234  1234 F FakeTag: FATAL EXCEPTION: main',
  ];
  process.stdout.write(lines.join('\n') + '\n');
  const timer = setInterval(() => {
    process.stdout.write('06-01 12:00:01.000  1234  1234 I FakeTag: tick\n');
  }, 200);
  const stop = () => {
    clearInterval(timer);
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

/**
 * 模拟 `adb install`：文件内容里带特定标记时返回对应的失败码，
 * 便于集成测试覆盖失败信息翻译；其它情况返回成功。
 */
function install(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    process.stdout.write('adb: failed to open file\nFailure [INSTALL_FAILED_INVALID_URI]\n');
    process.exitCode = 1;
    return;
  }
  const body = buf.toString('utf8');
  const fail = (code) => {
    process.stdout.write(`Failure [${code}]\n`);
    process.exitCode = 1;
  };
  if (body.includes('FAIL_DOWNGRADE')) return fail('INSTALL_FAILED_VERSION_DOWNGRADE');
  if (body.includes('FAIL_SIGNATURE')) return fail('INSTALL_FAILED_UPDATE_INCOMPATIBLE');
  if (buf.length < 8) return fail('INSTALL_PARSE_FAILED_NOT_APK');
  process.stdout.write('Performing Streamed Install\nSuccess\n');
}

/* ---------------- 入口 ---------------- */

function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === '-s') {
    CURRENT = argv[1] || CURRENT;
    argv.splice(0, 2);
  }
  const [cmd, ...rest] = argv;

  switch (cmd) {
    case 'devices': {
      // FAKE_DEVICES_FAIL_FILE 存在时模拟 `adb devices` 整体失败（adb 宿主挂掉 / 端口被占）
      const failFile = process.env.FAKE_DEVICES_FAIL_FILE || '';
      if (failFile && fs.existsSync(failFile)) {
        process.stderr.write('error: cannot connect to adb server\n');
        process.exitCode = 1;
        break;
      }
      process.stdout.write(devicesOut());
      break;
    }
    case 'connect':
      process.stdout.write(`connected to ${rest[0]}\n`);
      break;
    case 'disconnect':
      process.stdout.write(`disconnected ${rest[0]}\n`);
      break;
    case 'pair':
      process.stdout.write(`Successfully paired to ${rest[0]} [guid=fake-guid]\n`);
      break;
    case 'kill-server':
    case 'start-server':
    case 'reboot':
      break;
    case 'push':
      push(rest[0], rest[1]);
      break;
    case 'install':
      install(rest[rest.length - 1]);
      break;
    case 'exec-out':
      execOut(rest.join(' '));
      break;
    case 'shell':
      if (NET_DOWN_FILE && fs.existsSync(NET_DOWN_FILE)) {
        process.stderr.write(`error: device '${CURRENT}' not found\n`);
        process.exitCode = 1;
        break;
      }
      ensureFs();
      process.stdout.write(shell(rest.join(' ')));
      break;
    case 'logcat':
      logcat();
      break;
    default:
      break;
  }
}

main();
