'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const P = require('../server/parse');

const FIXTURE = `@@STAT
cpu  1797720 15287 470191 3365873 21434 269 23630 0 0 0
cpu0 897 12 1 100 0 0 0 0 0 0
@@MEM
MemTotal:        3995964 kB
MemFree:          285640 kB
MemAvailable:     912300 kB
Buffers:            5304 kB
Cached:           733280 kB
@@UP
12345.67 45678.90
@@NET
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
 wlan0: 5000000 4000 0 0 0 0 0 0 300000 2000 0 0 0 0 0 0
@@BAT
Current Battery Service state:
  AC powered: false
  USB powered: true
  level: 87
  scale: 100
  temperature: 331
  status: 3
  plugged: 2
@@PWR
  mWakefulness=Awake
@@TH
42800
@@IP
1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN
    inet 127.0.0.1/8 scope host lo
2: wlan0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc pfifo state UP
    inet 192.168.1.66/24 brd 192.168.1.255 scope global dynamic wlan0
`;

test('splitSections 按标记切分', () => {
  const s = P.splitSections(FIXTURE);
  assert.deepEqual(Object.keys(s), ['STAT', 'MEM', 'UP', 'NET', 'BAT', 'PWR', 'TH', 'IP']);
  assert.equal(s.UP[0], '12345.67 45678.90');
});

test('parseCpuStat 解析累计 total/idle', () => {
  const s = P.splitSections(FIXTURE);
  const stat = P.parseCpuStat(s.STAT);
  assert.ok(stat);
  assert.equal(stat.idle, 3365873 + 21434);
  assert.equal(stat.total, 1797720 + 15287 + 470191 + 3365873 + 21434 + 269 + 23630);
});

test('parseMeminfo 计算已用内存', () => {
  const s = P.splitSections(FIXTURE);
  const mem = P.parseMeminfo(s.MEM);
  assert.equal(mem.total, 3995964 * 1024);
  assert.equal(mem.used, (3995964 - 912300) * 1024);
  assert.equal(mem.percent, Math.round(((mem.used / mem.total) * 100) * 10) / 10);
});

test('parseMeminfo 在没有 MemAvailable 时回退', () => {
  const mem = P.parseMeminfo(['MemTotal: 1000 kB', 'MemFree: 200 kB', 'Buffers: 100 kB', 'Cached: 100 kB']);
  assert.equal(mem.available, 400 * 1024);
  assert.equal(mem.used, 600 * 1024);
});

test('parseUptime', () => {
  assert.equal(P.parseUptime(['12345.67 45678.90']), 12345.67);
});

test('parseNet 忽略 lo 并汇总收发字节', () => {
  const s = P.splitSections(FIXTURE);
  assert.deepEqual(P.parseNet(s.NET), { rx: 5000000, tx: 300000 });
});

test('parseBattery', () => {
  const s = P.splitSections(FIXTURE);
  assert.deepEqual(P.parseBattery(s.BAT), {
    level: 87,
    temperature: 33.1,
    status: 'Discharging',
    plugged: 'USB',
  });
});

test('parsePower 识别亮屏/熄屏', () => {
  assert.equal(P.parsePower(['  mWakefulness=Awake']), 'Awake');
  assert.equal(P.parsePower(['  mWakefulness=Asleep']), 'Asleep');
  assert.equal(P.parsePower(['    mScreenOn=true']), 'Awake');
  assert.equal(P.parsePower([]), null);
});

test('parseThermal 兼容毫度', () => {
  assert.equal(P.parseThermal(['42800']), 42.8);
  assert.equal(P.parseThermal(['310']), 31);
});

test('parseIp 跳过回环并优先 wlan', () => {
  const s = P.splitSections(FIXTURE);
  assert.equal(P.parseIp(s.IP), '192.168.1.66');
});

test('parseDevices 解析 serial/state 与 -l 信息', () => {
  const out = [
    'List of devices attached',
    '192.168.1.66:5555\tdevice product:TVBox model:TVAirBox_X1 device:box',
    'emulator-5554\toffline',
    'ABC123\tunauthorized',
    '',
  ].join('\n');
  const devices = P.parseDevices(out);
  assert.equal(devices.length, 3);
  assert.deepEqual(devices[0], {
    serial: '192.168.1.66:5555',
    state: 'device',
    info: { product: 'TVBox', model: 'TVAirBox_X1', device: 'box' },
  });
  assert.equal(devices[1].state, 'offline');
  assert.deepEqual(devices[2], { serial: 'ABC123', state: 'unauthorized', info: {} });
});

test('parseProps', () => {
  const props = P.parseProps('[ro.product.model]: [TVAirBox X1]\r\n[ro.build.version.release]: [12]\r\n[empty]: []\r\n');
  assert.equal(props['ro.product.model'], 'TVAirBox X1');
  assert.equal(props['ro.build.version.release'], '12');
  assert.equal(props['empty'], '');
});

test('parseCpuAll 解析总体与每个核心', () => {
  const out = P.parseCpuAll([
    'cpu  100 10 20 1000 50 0 0 0 0 0',
    'cpu0 50 5 10 500 25 0 0 0 0 0',
    'cpu1 50 5 10 500 25 0 0 0 0 0',
    'intr 1 2 3',
  ]);
  assert.equal(out.total.total, 1180);
  assert.equal(out.total.idle, 1050);
  assert.equal(out.cores.length, 2);
  assert.deepEqual(out.cores.map((c) => c.idx), [0, 1]);
});

test('cpuPercent 用差值计算使用率', () => {
  assert.equal(P.cpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 300 }), 50);
  assert.equal(P.cpuPercent(null, { idle: 1, total: 2 }), null);
  assert.equal(P.cpuPercent({ idle: 1, total: 10 }, { idle: 1, total: 10 }), null);
});

test('parseLoad', () => {
  assert.deepEqual(P.parseLoad(['0.34 0.42 0.38 2/654 12345']), { l1: 0.3, l5: 0.4, l15: 0.4, running: 2, tasks: 654 });
  assert.equal(P.parseLoad([]), null);
});

test('parseDf 过滤虚拟挂载并按 /data 优先', () => {
  const out = P.parseDf([
    'Filesystem     1K-blocks     Used Available Use% Mounted on',
    'tmpfs            2000000     1000   1999000   1% /dev',
    '/dev/block/dm-1   1000000   400000    600000   40% /system',
    '/dev/block/dm-6  14647552 10251264   4396288   70% /data',
    '/dev/block/dm-7    500000   100000    400000   20% /cache',
    '/dev/fuse        14647552 10251264   4396288   70% /mnt/runtime/default/emulated',
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].mount, '/data');
  assert.equal(out[0].size, 14647552 * 1024);
  assert.equal(out[0].pct, 70);
});

test('parsePs 跳过非法行并按 CPU 降序', () => {
  const out = P.parsePs([
    'PID    %CPU   %MEM NAME',
    '1024    3.5    6.1 system_server',
    '2048   25.0    4.2 com.netflix.ninja',
    '512    NULL    0.3 adbd',
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].name, 'com.netflix.ninja');
  assert.equal(out[0].cpu, 25);
});

test('parseWmSize 优先取 Override', () => {
  assert.equal(P.parseWmSize(['Physical size: 1920x1080']), '1920x1080');
  assert.equal(P.parseWmSize(['Physical size: 1920x1080', 'Override size: 1280x720']), '1280x720');
  assert.equal(P.parseWmSize([]), '');
});

test('parseWmDensity', () => {
  assert.equal(P.parseWmDensity(['Physical density: 320']), '320');
  assert.equal(P.parseWmDensity(['Physical density: 320', 'Override density: 240']), '240');
});

test('parseDevices 跳过无法识别的状态行', () => {
  const out = [
    'List of devices attached',
    '????????????\tno permissions (user in plugdev group; are your udev rules wrong?)',
    'garbage line without state',
    'emulator-5554\tdevice',
  ];
  const devices = P.parseDevices(out.join('\n'));
  assert.deepEqual(devices.map((d) => d.serial), ['emulator-5554']);
});

test('parseLs 解析目录列表', () => {
  const out = P.parseLs([
    'total 8',
    'drwxr-xr-x 2 root root 4096 2024-01-01 12:00 Android',
    '-rw-r--r-- 1 root root  100 2024-01-01 12:00 file.txt',
    'lrwxrwxrwx 1 root root   21 2024-01-01 12:00 sdcard -> /storage/self/primary',
    'd--------- 2 root root 4096 2024-01-01 12:00 empty',
  ]);
  assert.equal(out.length, 4);
  assert.deepEqual(out.map((e) => e.name), ['Android', 'empty', 'file.txt', 'sdcard']);
  assert.equal(out[0].type, 'dir');
  assert.equal(out[2].size, 100);
  assert.equal(out[3].type, 'link');
  assert.equal(out[3].link, '/storage/self/primary');
});

test('parsePmPackages 解析 package 列表', () => {
  const out = P.parsePmPackages('package:/data/app/~~x==/com.a-1/base.apk=com.a\npackage:com.android.settings\n');
  assert.deepEqual(out, [
    { apk: '/data/app/~~x==/com.a-1/base.apk', pkg: 'com.a' },
    { apk: '', pkg: 'com.android.settings' },
  ]);
});

test('parsePmPath 与 parsePackageDump', () => {
  assert.equal(P.parsePmPath('package:/data/app/base.apk\n'), '/data/app/base.apk');
  const dump = P.parsePackageDump(`
    versionCode=8402 minSdk=23 targetSdk=31
      versionName=8.4.2
      firstInstallTime=2024-09-12 10:24:31
      lastUpdateTime=2025-01-03 09:11:02
      dataDir=/data/user/0/com.netflix.ninja
  `);
  assert.equal(dump.versionCode, '8402');
  assert.equal(dump.versionName, '8.4.2');
  assert.equal(dump.targetSdk, '31');
  assert.equal(dump.dataDir, '/data/user/0/com.netflix.ninja');
});
