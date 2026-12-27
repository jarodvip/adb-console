'use strict';

/**
 * 端到端集成测试：用 fake-adb 起真实服务，覆盖 HTTP 接口、WebSocket 推送与 logcat。
 * 不需要真实设备。
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const WebSocket = require('ws');

const REPO = path.join(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'fake-adb.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function until(fn, timeout = 15000, step = 100) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await fn();
    if (value) return value;
    await sleep(step);
  }
  throw new Error(`等待超时（${timeout}ms）`);
}

async function getJSON(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

function postJSON(url, body) {
  return getJSON(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

function putJSON(url, body) {
  return getJSON(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

/** 解出 zip 里的全部文件：走中央目录 → local header → (deflateRaw) 解压 */
function parseZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd > 0, '找不到 zip 的 EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(off), 0x02014b50, '中央目录签名');
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const usize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    assert.equal(buf.readUInt32LE(lho), 0x04034b50, 'local header 签名');
    assert.equal(method, 8, 'deflate');
    const dataStart = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = zlib.inflateRawSync(buf.subarray(dataStart, dataStart + csize));
    assert.equal(raw.length, usize, '解压后大小');
    files.push({ name, content: raw.toString('utf8') });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

describe('服务端集成（fake adb）', () => {
  let proc;
  let base;
  let tmp;
  let dev = null;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adbmon-e2e-'));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, ['server/index.js'], {
      cwd: REPO,
      env: {
        ...process.env,
        HOME: path.join(tmp, 'home'),
        ADB_PATH: FIXTURE,
        ADBMON_DATA_DIR: path.join(tmp, 'data'),
        FAKE_FS_ROOT: path.join(tmp, 'fs'),
        PORT: String(port),
        HOST: '127.0.0.1',
        POLL_MS: '200',
        ALERT_CPU: '1', // 假设备 CPU 约 70%，确保告警链路被覆盖

      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    proc.stdout.on('data', (d) => (log += d));
    proc.stderr.on('data', (d) => (log += d));

    try {
      await until(async () => {
        if (proc.exitCode != null) throw new Error(`服务提前退出：${log}`);
        try {
          const { status, body } = await getJSON(`${base}/api/health`);
          return status === 200 && body.ok;
        } catch {
          return false;
        }
      }, 10000, 80);

      // 等到第 3 次轮询后才有进程表（monitor 按快慢分频采集）
      dev = await until(async () => {
        const { body } = await getJSON(`${base}/api/devices`);
        const d = body.devices && body.devices[0];
        return d && d.metrics && d.metrics.procs && d.metrics.procs.length ? d : null;
      }, 15000, 80);
    } catch (err) {
      proc.kill('SIGKILL');
      throw new Error(`${err.message}\n服务输出：\n${log}`);
    }
  });

  after(async () => {
    if (proc && proc.exitCode == null && proc.signalCode == null) {
      proc.kill('SIGTERM');
      await until(() => proc.exitCode != null || proc.signalCode != null, 5000, 50).catch(() => proc.kill('SIGKILL'));

    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('健康检查与设备快照', async () => {
    const health = await getJSON(`${base}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.adbPath, FIXTURE);
    assert.equal(health.body.adbError, null);
    assert.equal(health.body.online, 1);
    assert.equal(health.body.alerting, 1);

    assert.deepEqual(dev.alerts.map((a) => a.type), ['cpu']);
    const snap = await getJSON(`${base}/api/devices`);
    assert.deepEqual(snap.body.thresholds, { cpu: 1, mem: 90, temp: 80 });

    assert.equal(dev.serial, 'FAKE123');
    assert.equal(dev.state, 'device');
    assert.equal(dev.info.model, 'Fake TV Box');
    assert.equal(dev.info.brand, 'FakeCorp');
    assert.equal(dev.info.android, '11');
    assert.equal(dev.info.resolution, '1920x1080');
    assert.equal(dev.info.density, '320');

    assert.equal(typeof dev.metrics.cpu, 'number');
    assert.ok(dev.metrics.cpu >= 0 && dev.metrics.cpu <= 100);
    assert.equal(dev.metrics.cores.length, 2);
    assert.equal(dev.metrics.mem.total, 4125678 * 1024);
    assert.equal(dev.metrics.battery.level, 87);
    assert.equal(dev.metrics.screen, 'Awake');
    assert.equal(dev.metrics.temp, 42);
    assert.equal(dev.metrics.procs[0].name, 'com.example.fake');
    assert.equal(typeof dev.metrics.rxRate, 'number');
  });

  it('磁盘、IP 等信息', async () => {
    const d = await until(async () => {
      const { body } = await getJSON(`${base}/api/devices`);
      const item = body.devices[0];
      return item && item.metrics.disks && item.metrics.disks.length ? item : null;
    }, 8000, 80);

    const data = d.metrics.disks.find((x) => x.mount === '/data');
    assert.ok(data, '应有 /data 分区');
    assert.equal(data.pct, 75);
    assert.equal(d.info.ip, '10.10.10.107');
  });

  it('文件浏览、下载与上传', async () => {
    const list = await getJSON(`${base}/api/fs/FAKE123/list?path=/sdcard`);
    assert.equal(list.status, 200);
    assert.equal(list.body.path, '/sdcard');
    const names = list.body.entries.map((e) => e.name);
    assert.ok(names.includes('Documents'));
    assert.ok(names.includes('hello.txt'));
    assert.equal(list.body.entries.find((e) => e.name === 'Documents').type, 'dir');

    const dl = await fetch(`${base}/api/fs/FAKE123/download?path=/sdcard/hello.txt`);
    assert.equal(dl.status, 200);
    assert.equal(await dl.text(), 'hello from fake\n');

    const up = await fetch(`${base}/api/fs/FAKE123/upload?dir=/sdcard&name=uploaded.txt`, {
      method: 'PUT',
      body: 'uploaded content',
    });
    assert.equal(up.status, 200);
    assert.equal((await up.json()).ok, true);

    const again = await fetch(`${base}/api/fs/FAKE123/download?path=/sdcard/uploaded.txt`);
    assert.equal(await again.text(), 'uploaded content');
  });

  it('文件新建、重命名与删除', async () => {
    const mk = await postJSON(`${base}/api/fs/FAKE123/mkdir`, { path: '/sdcard/NewDir' });
    assert.equal(mk.body.ok, true);

    const list = await getJSON(`${base}/api/fs/FAKE123/list?path=/sdcard`);
    assert.ok(list.body.entries.some((e) => e.name === 'NewDir' && e.type === 'dir'));

    const rn = await postJSON(`${base}/api/fs/FAKE123/rename`, {
      from: '/sdcard/uploaded.txt',
      to: '/sdcard/renamed.txt',
    });
    assert.equal(rn.body.ok, true);
    const dl = await fetch(`${base}/api/fs/FAKE123/download?path=/sdcard/renamed.txt`);
    assert.equal(await dl.text(), 'uploaded content');

    const del = await postJSON(`${base}/api/fs/FAKE123/delete`, { paths: ['/sdcard/NewDir', '/sdcard/renamed.txt'] });
    assert.equal(del.body.ok, true);
    const gone = await getJSON(`${base}/api/fs/FAKE123/list?path=/sdcard/renamed.txt`);
    assert.equal(gone.status, 404);
  });

  it('文件接口的校验与错误', async () => {
    assert.equal((await postJSON(`${base}/api/fs/FAKE123/mkdir`, { path: '/' })).status, 400);
    assert.equal((await postJSON(`${base}/api/fs/FAKE123/delete`, { paths: [] })).status, 400);
    assert.equal((await getJSON(`${base}/api/fs/NOPE/list`)).status, 404);
    assert.equal((await fetch(`${base}/api/fs/FAKE123/download?path=relative.txt`)).status, 400);
    assert.equal((await getJSON(`${base}/api/fs/FAKE123/list?path=/sdcard/hello.txt`)).status, 404);
  });

  it('在线编辑：保存文本并自动备份 .bak', async () => {
    // 新文件：没有可备份的原文件
    const created = await putJSON(`${base}/api/fs/FAKE123/write`, { path: '/sdcard/edit.txt', content: 'first version\n', encoding: 'utf8' });
    assert.equal(created.status, 200);
    assert.equal(created.body.ok, true);
    assert.equal(created.body.backup, null);

    // 覆盖已有文件：先备份为 .bak
    const edited = await putJSON(`${base}/api/fs/FAKE123/write`, { path: '/sdcard/edit.txt', content: 'second version\n' });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.backup, '/sdcard/edit.txt.bak');
    assert.match(edited.body.message, /\.bak/);

    const now = await fetch(`${base}/api/fs/FAKE123/download?path=/sdcard/edit.txt`);
    assert.equal(await now.text(), 'second version\n');
    const bak = await fetch(`${base}/api/fs/FAKE123/download?path=/sdcard/edit.txt.bak`);
    assert.equal(await bak.text(), 'first version\n');

    const list = await getJSON(`${base}/api/fs/FAKE123/list?path=/sdcard`);
    assert.ok(list.body.entries.some((e) => e.name === 'edit.txt.bak'));
  });

  it('在线编辑：超过 256KB 拒绝且不改动原文件', async () => {
    const big = 'a'.repeat(256 * 1024 + 1);
    const r = await putJSON(`${base}/api/fs/FAKE123/write`, { path: '/sdcard/edit.txt', content: big });
    assert.equal(r.status, 413);
    assert.match(r.body.message, /256KB/);

    const dl = await fetch(`${base}/api/fs/FAKE123/download?path=/sdcard/edit.txt`);
    assert.equal(await dl.text(), 'second version\n');
    assert.equal((await putJSON(`${base}/api/fs/FAKE123/write`, { path: '' })).status, 400);
  });

  it('批量下载：打包 zip 内容正确', async () => {
    const dir = path.join(tmp, 'fs', 'sdcard');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'zip-a.txt'), 'alpha\n');
    fs.writeFileSync(path.join(dir, 'zip-b.txt'), 'beta beta\n');

    const res = await fetch(`${base}/api/fs/FAKE123/zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: ['/sdcard/zip-a.txt', '/sdcard/zip-b.txt'] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    assert.match(res.headers.get('content-disposition') || '', /attachment/);

    const files = parseZip(Buffer.from(await res.arrayBuffer()));
    assert.equal(files.length, 2);
    const byName = Object.fromEntries(files.map((f) => [f.name, f.content]));
    assert.equal(byName['sdcard/zip-a.txt'], 'alpha\n');
    assert.equal(byName['sdcard/zip-b.txt'], 'beta beta\n');

    assert.equal((await postJSON(`${base}/api/fs/FAKE123/zip`, { paths: ['/sdcard/missing-file.bin'] })).status, 400);
  });

  it('批量下载：合计超过 200MB 拒绝', async () => {
    const big = path.join(tmp, 'fs', 'sdcard', 'zip-huge.bin');
    const fd = fs.openSync(big, 'w');
    fs.ftruncateSync(fd, 201 * 1024 * 1024); // 稀疏文件，瞬间建成
    fs.closeSync(fd);
    try {
      const r = await postJSON(`${base}/api/fs/FAKE123/zip`, { paths: ['/sdcard/zip-huge.bin'] });
      assert.equal(r.status, 413);
      assert.match(r.body.message, /200MB/);
    } finally {
      fs.unlinkSync(big);
    }
  });

  it('应用列表与详情', async () => {
    const list = await getJSON(`${base}/api/apps/FAKE123`);
    assert.equal(list.status, 200);
    assert.equal(list.body.packages.length, 2);
    assert.equal(list.body.packages.find((p) => p.pkg === 'com.example.fake').system, false);
    assert.equal(list.body.packages.find((p) => p.pkg === 'com.android.settings').system, true);

    const detail = await getJSON(`${base}/api/apps/FAKE123/detail?pkg=com.example.fake`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.versionName, '1.2.3');
    assert.equal(detail.body.versionCode, '3');
    assert.equal(detail.body.targetSdk, '33');
    assert.equal(detail.body.apkSize, 8);
    assert.equal(detail.body.dataDir, '/data/user/0/com.example.fake');
  });

  it('应用操作与 APK 导出', async () => {
    for (const action of ['start', 'stop', 'clear', 'uninstall']) {
      const r = await postJSON(`${base}/api/apps/FAKE123/action`, { action, pkg: 'com.example.fake' });
      assert.equal(r.status, 200, action);
      assert.equal(r.body.ok, true, action);
    }
    assert.equal((await postJSON(`${base}/api/apps/FAKE123/action`, { action: 'nope', pkg: 'com.example.fake' })).status, 400);
    assert.equal((await getJSON(`${base}/api/apps/FAKE123/detail?pkg=..%2Fetc`)).status, 400);

    const apk = await fetch(`${base}/api/apps/FAKE123/apk?pkg=com.example.fake`);
    assert.equal(apk.status, 200);
    assert.match(apk.headers.get('content-disposition') || '', /attachment/);
    assert.equal(await apk.text(), 'FAKEAPK\n');
  });

  it('电源操作与截图', async () => {
    for (const action of ['wake', 'sleep', 'stayon', 'stayoff', 'reboot', 'poweroff']) {
      const r = await postJSON(`${base}/api/devices/FAKE123/power`, { action });
      assert.equal(r.status, 200, action);
      assert.equal(r.body.ok, true, action);
    }
    assert.equal((await postJSON(`${base}/api/devices/FAKE123/power`, { action: 'nuke' })).status, 400);
    assert.equal((await postJSON(`${base}/api/devices/NOPE/power`, { action: 'wake' })).status, 404);

    const shot = await fetch(`${base}/api/screenshot/FAKE123`);
    assert.equal(shot.status, 200);
    assert.equal(shot.headers.get('content-type'), 'image/png');
    const buf = Buffer.from(await shot.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  });

  it('APK 安装：成功与失败信息翻译', async () => {
    const put = (name, body) => fetch(`${base}/api/apps/FAKE123/install?name=${encodeURIComponent(name)}`, { method: 'PUT', body });

    const ok = await put('demo.apk', 'PK\u0003\u0004 demo apk content');
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.file, 'demo.apk');
    assert.match(okBody.message, /成功/);

    const sig = await put('bad.apk', 'FAIL_SIGNATURE apk content');
    const sigBody = await sig.json();
    assert.equal(sigBody.ok, false);
    assert.equal(sigBody.code, 'INSTALL_FAILED_UPDATE_INCOMPATIBLE');
    assert.match(sigBody.message, /签名不一致/);

    const downgrade = await (await put('old.apk', 'FAIL_DOWNGRADE apk content')).json();
    assert.equal(downgrade.ok, false);
    assert.match(downgrade.message, /降级/);

    const notApk = await (await put('tiny.apk', 'abc')).json();
    assert.equal(notApk.ok, false);
    assert.match(notApk.message, /不是有效的 APK/);

    // 设备不存在时直接拒绝（响应先回，请求体可能未被读取，连接重置也算拒绝）
    const missing = await fetch(`${base}/api/apps/NOPE/install?name=x.apk`, {
      method: 'PUT',
      body: 'abc',
      signal: AbortSignal.timeout(5000),
    }).catch((e) => e);
    if (!(missing instanceof Error)) assert.equal(missing.status, 404);
  });

  it('连接、扫描与断开', async () => {
    const c = await postJSON(`${base}/api/connect`, { host: '10.10.10.107' });
    assert.equal(c.body.ok, true);
    assert.equal(c.body.target, '10.10.10.107:5555');
    assert.equal((await postJSON(`${base}/api/connect`, { host: 'http://evil' })).status, 400);

    const scan = await postJSON(`${base}/api/scan`, {});
    assert.equal(scan.status, 200);
    assert.equal(scan.body.devices.length, 1);

    assert.equal((await postJSON(`${base}/api/disconnect`, { serial: '10.10.10.107:5555' })).status, 200);
    assert.equal((await postJSON(`${base}/api/disconnect`, { serial: 'FAKE123' })).status, 400);
  });

  it('WebSocket 快照与 logcat 推送', async () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    const seen = [];

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待 logcat 超时')), 8000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        seen.push(msg);
        if (msg.type === 'snapshot') ws.send(JSON.stringify({ type: 'logcat:start', serial: 'FAKE123' }));
        if (msg.type === 'logcat:lines' && msg.lines.some((l) => l.includes('FATAL EXCEPTION'))) {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.ok(seen.some((m) => m.type === 'logcat:status' && m.running === true));
    assert.ok(seen.filter((m) => m.type === 'snapshot').every((m) => m.devices.length === 1));

    ws.send(JSON.stringify({ type: 'logcat:stop', serial: 'FAKE123' }));
    ws.close();
  });
});

describe('自动恢复（模拟 adb 通道卡死）', () => {
  let proc;
  let base;
  let tmp;
  let downFile;
  let log = '';
  const recovers = [];

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adbmon-recover-'));
    downFile = path.join(tmp, 'net-down');
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, ['server/index.js'], {
      cwd: REPO,
      env: {
        ...process.env,
        HOME: path.join(tmp, 'home'),
        ADB_PATH: FIXTURE,
        ADBMON_DATA_DIR: path.join(tmp, 'data'),
        FAKE_FS_ROOT: path.join(tmp, 'fs'),
        FAKE_SERIAL: '10.10.10.107:5555',
        FAKE_NET_DOWN_FILE: downFile,
        PORT: String(port),
        HOST: '127.0.0.1',
        POLL_MS: '150',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => (log += d));
    proc.stderr.on('data', (d) => (log += d));

    try {
      await until(async () => {
        if (proc.exitCode != null) throw new Error(`服务提前退出：${log}`);
        try {
          const { status, body } = await getJSON(`${base}/api/health`);
          return status === 200 && body.ok;
        } catch {
          return false;
        }
      }, 10000, 80);
      await until(async () => {
        try {
          const { body } = await getJSON(`${base}/api/devices`);
          const d = body.devices && body.devices[0];
          return d && d.serial === '10.10.10.107:5555' && d.metrics.cpu != null ? d : null;
        } catch {
          return null;
        }
      }, 15000, 80);
    } catch (err) {
      proc.kill('SIGKILL');
      throw new Error(`${err.message}\n服务输出：\n${log}`);
    }
  });

  after(async () => {
    if (proc && proc.exitCode == null && proc.signalCode == null) {
      proc.kill('SIGTERM');
      await until(() => proc.exitCode != null || proc.signalCode != null, 5000, 50).catch(() => proc.kill('SIGKILL'));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('连续连接错误后先自动重连，仍失败则重启 adb，通道恢复后指标回来', async () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'recover') recovers.push(msg);
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket 连接超时')), 5000);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('error', reject);
    });

    // 让 fake adb 的 shell 全部报 "device not found"，模拟 adb 宿主卡死
    fs.writeFileSync(downFile, '1');

    await until(() => recovers.some((r) => r.action === 'reconnect') && recovers.some((r) => r.action === 'restart'), 20000, 80);

    const devDown = (await getJSON(`${base}/api/devices`)).body.devices[0];
    assert.equal(devDown.state, 'device');
    assert.ok(devDown.error, '通道故障期间应记录采集错误');
    assert.ok(devDown.alerts.some((a) => a.type === 'error'), '通道故障应出现在告警里');

    for (const r of recovers) {
      assert.equal(r.serial, '10.10.10.107:5555');
      assert.equal(typeof r.message, 'string');
      assert.ok(r.message.length > 0);
    }

    // 通道恢复后监控应自愈，不需要人工干预
    fs.unlinkSync(downFile);
    const healthy = await until(async () => {
      const { body } = await getJSON(`${base}/api/devices`);
      const d = body.devices && body.devices[0];
      return d && !d.error && d.metrics.cpu != null ? d : null;
    }, 15000, 100);
    assert.equal(healthy.state, 'device');
    assert.equal(healthy.alerts.filter((a) => a.level === 'error').length, 0);

    ws.close();
  });
});

describe('多设备（总览墙数据源）', () => {
  let proc;
  let base;
  let tmp;
  let log = '';
  const SERIALS = ['10.10.10.107:5555', 'FAKE123', '192.168.1.23:5555'];

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adbmon-multi-'));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, ['server/index.js'], {
      cwd: REPO,
      env: {
        ...process.env,
        HOME: path.join(tmp, 'home'),
        ADB_PATH: FIXTURE,
        ADBMON_DATA_DIR: path.join(tmp, 'data'),
        FAKE_FS_ROOT: path.join(tmp, 'fs'),
        FAKE_SERIALS: SERIALS.join(','),
        PORT: String(port),
        HOST: '127.0.0.1',
        POLL_MS: '150',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => (log += d));
    proc.stderr.on('data', (d) => (log += d));

    try {
      await until(async () => {
        if (proc.exitCode != null) throw new Error(`服务提前退出：${log}`);
        try {
          const { status, body } = await getJSON(`${base}/api/health`);
          return status === 200 && body.ok;
        } catch {
          return false;
        }
      }, 10000, 80);
    } catch (err) {
      proc.kill('SIGKILL');
      throw new Error(`${err.message}\n服务输出：\n${log}`);
    }
  });

  after(async () => {
    if (proc && proc.exitCode == null && proc.signalCode == null) {
      proc.kill('SIGTERM');
      await until(() => proc.exitCode != null || proc.signalCode != null, 5000, 50).catch(() => proc.kill('SIGKILL'));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('同时上报多台设备，型号与指标各自独立', async () => {
    const devices = await until(async () => {
      try {
        const { body } = await getJSON(`${base}/api/devices`);
        const list = body.devices || [];
        return list.length === SERIALS.length && list.every((d) => d.metrics.cpu != null) ? list : null;
      } catch {
        return null;
      }
    }, 15000, 100);

    assert.deepEqual(
      devices.map((d) => d.serial),
      SERIALS,
    );
    for (const d of devices) {
      assert.equal(d.state, 'device');
      assert.ok(d.info && d.info.model, `${d.serial} 应带型号`);
    }
    const models = new Set(devices.map((d) => d.info.model));
    assert.ok(models.size > 1, '不同设备应能区分型号');

    // 假设备的可用内存按序号递减，因此内存占用占比要能区分开来
    const mems = devices.map((d) => d.metrics.mem.percent);
    assert.equal(new Set(mems).size, SERIALS.length, '每台设备的内存占用应各自独立');
  });
});

describe('截图接口（在线 / 离线）', () => {
  let proc;
  let base;
  let tmp;
  let dropFile;
  let failFile;
  let log = '';

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adbmon-shot-'));
    dropFile = path.join(tmp, 'drop.txt');
    fs.writeFileSync(dropFile, '');
    failFile = path.join(tmp, 'devices-fail.txt');
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, ['server/index.js'], {
      cwd: REPO,
      env: {
        ...process.env,
        HOME: path.join(tmp, 'home'),
        ADB_PATH: FIXTURE,
        ADBMON_DATA_DIR: path.join(tmp, 'data'),
        FAKE_FS_ROOT: path.join(tmp, 'fs'),
        FAKE_SERIAL: 'FAKE123',
        FAKE_DROP_FILE: dropFile,
        FAKE_DEVICES_FAIL_FILE: failFile,
        PORT: String(port),
        HOST: '127.0.0.1',
        POLL_MS: '200',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => (log += d));
    proc.stderr.on('data', (d) => (log += d));

    try {
      await until(async () => {
        if (proc.exitCode != null) throw new Error(`服务提前退出：${log}`);
        try {
          const { status, body } = await getJSON(`${base}/api/health`);
          return status === 200 && body.ok;
        } catch {
          return false;
        }
      }, 10000, 80);
    } catch (err) {
      proc.kill('SIGKILL');
      throw new Error(`${err.message}\n服务输出：\n${log}`);
    }
  });

  after(async () => {
    if (proc && proc.exitCode == null && proc.signalCode == null) {
      proc.kill('SIGTERM');
      await until(() => proc.exitCode != null || proc.signalCode != null, 5000, 50).catch(() => proc.kill('SIGKILL'));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('adb devices 本身失败时设备标记为未知，而不是继续展示旧数据', async () => {
    fs.writeFileSync(failFile, '1');
    const unknown = await until(async () => {
      try {
        const { body } = await getJSON(`${base}/api/devices`);
        const d = body.devices && body.devices.find((x) => x.serial === 'FAKE123');
        return d && d.state === 'unknown' ? d : null;
      } catch {
        return null;
      }
    }, 15000, 100);
    assert.match(unknown.error, /adb 异常/);
    assert.equal((await getJSON(`${base}/api/health`)).body.ok, true);

    // 恢复后状态自动回到 device，且旧的“adb 异常”提示被清掉
    fs.rmSync(failFile, { force: true });
    const back = await until(async () => {
      try {
        const { body } = await getJSON(`${base}/api/devices`);
        const d = body.devices && body.devices.find((x) => x.serial === 'FAKE123');
        return d && d.state === 'device' && !d.error ? d : null;
      } catch {
        return null;
      }
    }, 15000, 100);
    assert.equal(back.state, 'device');
  });

  it('下载不存在的文件返回 JSON 错误，而不是 200 空文件', async () => {
    const r = await fetch(`${base}/api/fs/FAKE123/download?path=/sdcard/missing.txt`);
    assert.equal(r.status, 500);
    assert.match(r.headers.get('content-type') || '', /application\/json/);
    const body = await r.json();
    assert.equal(body.ok, false);
    assert.match(body.message, /No such file|读取失败/);
  });

  it('应用操作拒绝原型链上的方法名（如 toString）', async () => {
    const r = await postJSON(`${base}/api/apps/FAKE123/action`, { pkg: 'com.example.fake', action: 'toString' });
    assert.equal(r.status, 400);
    assert.equal(r.body.ok, false);
    assert.match(r.body.message, /不支持的操作/);
  });

  it('非法 JSON 请求体返回 JSON 格式的 400', async () => {
    const r = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{oops',
    });
    assert.equal(r.status, 400);
    assert.match(r.headers.get('content-type') || '', /application\/json/);
    const body = await r.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'bad_json');
  });

  it('请求体超过 JSON 上限时返回 413 too_large', async () => {
    const r = await fetch(`${base}/api/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'x'.repeat(2 * 1024 * 1024) }),
    });
    assert.equal(r.status, 413);
    const body = await r.json();
    assert.equal(body.code, 'too_large');
  });

  it('未知的 /api 路径返回 JSON 404', async () => {
    const r = await fetch(`${base}/api/does-not-exist`);
    assert.equal(r.status, 404);
    assert.match(r.headers.get('content-type') || '', /application\/json/);
    assert.equal((await r.json()).code, 'not_found');
  });

  it('WS 收到畸形帧只关闭该连接，服务端继续可用', async () => {
    // 用裸 TCP 手写握手 + 畸形帧：ws 客户端只会发合法帧，造不出协议违规
    const port = Number(new URL(base).port);
    const sock = net.connect(port, '127.0.0.1');
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    let resp = '';
    sock.on('data', (d) => (resp += d.toString('latin1')));
    sock.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    await until(() => resp.includes('\r\n\r\n'), 5000, 50);
    assert.match(resp, /101/);

    // 非法 opcode 0xF 且未 mask：ws 接收器会抛错，没有 error 监听的旧版本直接打崩进程
    sock.write(Buffer.from([0x8f, 0x00]));
    const ended = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 4000);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      sock.once('close', done);
      sock.once('end', done);
    });
    try {
      sock.destroy();
    } catch {
      /* 已关闭 */
    }
    assert.equal(ended, true, '畸形帧后服务端应关闭该连接');

    // 服务端进程还活着，新连接依然能正常收到快照
    const health = await getJSON(`${base}/api/health`);
    assert.equal(health.status, 200);

    const ws2 = new WebSocket(base.replace('http', 'ws') + '/ws');
    const snap = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待快照超时')), 5000);
      ws2.once('message', (m) => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(m.toString()));
        } catch (err) {
          reject(err);
        }
      });
      ws2.once('error', reject);
    });
    ws2.close();
    assert.equal(snap.type, 'snapshot');
  });

  it('在线时返回 PNG，离线时 409 并带状态文案', async () => {
    // 等 monitor 采到设备（首次 list 成功后才进 devices map）
    await until(async () => {
      try {
        const { body } = await getJSON(`${base}/api/devices`);
        return body.devices && body.devices.some((d) => d.serial === 'FAKE123') ? true : null;
      } catch {
        return null;
      }
    }, 15000, 100);

    // 在线：截图可取
    const ok = await fetch(`${base}/api/screenshot/FAKE123`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/png');

    // 模拟设备离线（fake-adb 按 drop 文件每轮读取，改完立刻生效）
    // 离线设备会被 monitor 移出 devices map → 接口回 404；若仍在 map（状态刚变更的一轮内）则 409
    fs.writeFileSync(dropFile, 'FAKE123 offline');
    const shotAfter = await until(async () => {
      try {
        const r = await fetch(`${base}/api/screenshot/FAKE123`);
        return [404, 409].includes(r.status) ? r : null;
      } catch {
        return null;
      }
    }, 15000, 100);
    assert.ok([404, 409].includes(shotAfter.status), `离线截图应 404/409，实际 ${shotAfter.status}`);
    const body = await shotAfter.json();
    assert.equal(body.ok, false);
    assert.match(body.message, /offline|设备不存在/);
  });
});

describe('鉴权与只读模式（ADBMON_TOKEN / ADBMON_READONLY）', () => {
  const TOKEN = 'e2e-s3cret';
  const servers = [];
  let log = '';
  let baseAuth;
  let baseRo;
  let wsBase;

  async function startServer(extraEnv, tag) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `adbmon-${tag}-`));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, ['server/index.js'], {
      cwd: REPO,
      env: {
        ...process.env,
        HOME: path.join(tmp, 'home'),
        ADB_PATH: FIXTURE,
        ADBMON_DATA_DIR: path.join(tmp, 'data'),
        FAKE_FS_ROOT: path.join(tmp, 'fs'),
        FAKE_SERIAL: 'FAKE123',
        PORT: String(port),
        HOST: '127.0.0.1',
        POLL_MS: '200',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => (log += d));
    proc.stderr.on('data', (d) => (log += d));
    servers.push({ proc, tmp });

    const bearer = { headers: { authorization: `Bearer ${TOKEN}` } };
    await until(async () => {
      if (proc.exitCode != null) throw new Error(`服务提前退出：${log}`);
      try {
        const { body } = await getJSON(`${base}/api/auth/status`);
        return body && body.ok ? body : null;
      } catch {
        return null;
      }
    }, 10000, 80);
    // 等 monitor 采到设备，截图/文件接口才有意义
    await until(async () => {
      try {
        const { body } = await getJSON(`${base}/api/devices`, bearer);
        return body.devices && body.devices.length ? true : null;
      } catch {
        return null;
      }
    }, 15000, 100);
    return base;
  }

  before(async () => {
    baseAuth = await startServer({ ADBMON_TOKEN: TOKEN }, 'auth');
    wsBase = baseAuth.replace('http', 'ws');
    baseRo = await startServer({ ADBMON_TOKEN: TOKEN, ADBMON_READONLY: '1' }, 'ro');
  });

  after(async () => {
    for (const { proc, tmp } of servers) {
      if (proc.exitCode == null && proc.signalCode == null) {
        proc.kill('SIGTERM');
        await until(() => proc.exitCode != null || proc.signalCode != null, 5000, 50).catch(() => proc.kill('SIGKILL'));
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('无令牌 HTTP 401；Bearer、?token= 与 cookie 均可通过', async () => {
    const st = await getJSON(`${baseAuth}/api/auth/status`);
    assert.equal(st.status, 200);
    assert.equal(st.body.auth, true);
    assert.equal(st.body.readonly, false);

    const no = await getJSON(`${baseAuth}/api/devices`);
    assert.equal(no.status, 401);
    assert.equal(no.body.code, 'unauthorized');

    const wrong = await getJSON(`${baseAuth}/api/devices`, { headers: { authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);

    const ok = await getJSON(`${baseAuth}/api/devices`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(ok.status, 200);
    assert.ok(Array.isArray(ok.body.devices));

    const viaQuery = await fetch(`${baseAuth}/api/devices?token=${encodeURIComponent(TOKEN)}`);
    assert.equal(viaQuery.status, 200);
    const setCookie = viaQuery.headers.get('set-cookie') || '';
    assert.match(setCookie, /adbmon_token=/);
    assert.match(setCookie, /SameSite=Lax/);

    const viaCookie = await fetch(`${baseAuth}/api/devices`, { headers: { cookie: setCookie.split(';')[0] } });
    assert.equal(viaCookie.status, 200);
  });

  it('截图与文件下载接口同样受鉴权保护', async () => {
    assert.equal((await fetch(`${baseAuth}/api/screenshot/FAKE123`)).status, 401);
    assert.equal((await fetch(`${baseAuth}/api/fs/FAKE123/download?path=/sdcard/hello.txt`)).status, 401);

    const shot = await fetch(`${baseAuth}/api/screenshot/FAKE123`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(shot.status, 200);
    assert.equal(shot.headers.get('content-type'), 'image/png');

    const dl = await fetch(`${baseAuth}/api/fs/FAKE123/download?path=/sdcard/hello.txt`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(dl.status, 200);
  });

  it('WS 握手：无 ?token= 被拒，带令牌收到快照', async () => {
    const denied = await new Promise((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws`);
      ws.on('open', () => resolve('open'));
      ws.on('unexpected-response', (req, res) => resolve(`status:${res.statusCode}`));
      ws.on('error', () => resolve('error'));
      setTimeout(() => resolve('timeout'), 5000);
    });
    assert.notEqual(denied, 'open', '无令牌不应建立 WS 连接');
    assert.notEqual(denied, 'timeout', '无令牌应立刻被拒而不是挂起');
    assert.match(String(denied), /status:401|error/);

    const ws = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(TOKEN)}`);
    const snap = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS 快照超时')), 5000);
      ws.on('message', (raw) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(raw)));
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    ws.close();
    assert.equal(snap.type, 'snapshot');
    assert.ok(Array.isArray(snap.devices) && snap.devices.length, '带令牌应收到设备快照');
  });

  it('只读模式：读接口正常，写接口 403 并带「只读模式」提示', async () => {
    const bearer = { headers: { authorization: `Bearer ${TOKEN}` } };
    const st = await getJSON(`${baseRo}/api/auth/status`);
    assert.deepEqual([st.body.auth, st.body.readonly], [true, true]);

    const list = await getJSON(`${baseRo}/api/fs/FAKE123/list?path=/sdcard`, bearer);
    assert.equal(list.status, 200);

    const del = await getJSON(`${baseRo}/api/fs/FAKE123/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer.headers },
      body: JSON.stringify({ paths: ['/sdcard/hello.txt'] }),
    });
    assert.equal(del.status, 403);
    assert.equal(del.body.code, 'readonly');
    assert.match(del.body.message, /只读模式/);

    const put = await fetch(`${baseRo}/api/fs/FAKE123/write`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...bearer.headers },
      body: JSON.stringify({ path: '/sdcard/ro.txt', content: 'x' }),
    });
    assert.equal(put.status, 403);
  });

  it('鉴权优先于只读：无令牌的写操作返回 401 而不是 403', async () => {
    const r = await fetch(`${baseRo}/api/fs/FAKE123/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paths: ['/sdcard/hello.txt'] }),
    });
    assert.equal(r.status, 401);
  });
});
