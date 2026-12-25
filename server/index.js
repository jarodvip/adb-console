'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const adb = require('./adb');
const alertsLib = require('./alerts');
const Monitor = require('./monitor');
const Logcat = require('./logcat');
const apps = require('./apps');
const deviceFiles = require('./files');
const remember = require('./remember');
const auth = require('./auth');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD || 4 * 1024 ** 3);
const AUTH_TOKEN = auth.tokenOf();
const READONLY = auth.isReadonly();
const { firstLine } = adb;

const monitor = new Monitor();
const logcat = new Logcat(adb.ADB_PATH);

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});
// 静态壳不参与鉴权：令牌输入框要靠它加载；设备数据全部走 /api 与 /ws
app.use(express.static(path.join(__dirname, '..', 'public')));

/** 前端先用它判断是否需要令牌 / 是否只读，所以必须放在鉴权中间件之前 */
app.get('/api/auth/status', (req, res) => res.json({ ok: true, auth: Boolean(AUTH_TOKEN), readonly: READONLY }));

if (AUTH_TOKEN) {
  app.use((req, res, next) => {
    if (!auth.hasValidToken(req, AUTH_TOKEN)) {
      res.set('WWW-Authenticate', 'Bearer realm="adbmon"');
      return res.status(401).json({ ok: false, code: 'unauthorized', message: '需要访问令牌：页面会提示输入，或用 Authorization: Bearer <ADBMON_TOKEN>' });
    }
    // 用 ?token= 通过认证后顺手下发 cookie，后续图片/下载直链无需再拼 token
    if (typeof req.query.token === 'string' && req.query.token) {
      res.set('Set-Cookie', auth.cookieHeader(AUTH_TOKEN));
    }
    next();
  });
}

if (READONLY) {
  app.use((req, res, next) => {
    if (auth.isReadOnlyMethod(req.method)) return next();
    res.status(403).json({ ok: false, code: 'readonly', message: '只读模式（ADBMON_READONLY=1）：该操作不可用' });
  });
}

app.use(express.json({ limit: '512kb' }));

const STARTED_AT = Date.now();

function getDevice(req, res) {
  const dev = monitor.devices.get(req.params.serial);
  if (!dev) {
    res.status(404).json({ ok: false, message: '设备不存在' });
    return null;
  }
  if (dev.state !== 'device') {
    res.status(409).json({ ok: false, message: `设备状态：${dev.state}` });
    return null;
  }
  return dev;
}

function fail(res, err) {
  const status = err.status || 500;
  res.status(status).json({ ok: false, message: err.message || firstLine(err) });
}

/* ---------------- 设备与总览 ---------------- */

app.get('/api/devices', (req, res) => res.json(monitor.snapshot()));

app.get('/api/health', (req, res) => {
  const devices = [...monitor.devices.values()];
  res.json({
    ok: true,
    uptime: Math.round((Date.now() - STARTED_AT) / 1000),
    adbPath: adb.ADB_PATH,
    adbError: monitor.adbError,
    devices: devices.length,
    online: devices.filter((d) => d.state === 'device').length,
    alerting: devices.filter((d) => alertsLib.computeAlerts(d, monitor.thresholds).length).length,
    thresholds: monitor.thresholds,
    logcatStreams: logcat.streams.size,
  });
});

app.post('/api/connect', async (req, res) => {
  const host = String((req.body && req.body.host) || '').trim();
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) {
    return res.status(400).json({ ok: false, message: '地址格式不正确，例如 192.168.1.66:5555' });
  }
  const target = host.includes(':') ? host : `${host}:5555`;
  try {
    // 个别设备首次 connect 会报 No route to host，重试一次
    let out = '';
    for (let i = 0; i < 2; i++) {
      out = (await adb.text(['connect', target], { timeout: 10000 })).trim();
      if (/connected/i.test(out)) break;
      await sleep(600);
    }
    const ok = /connected/i.test(out);
    if (ok) {
      remember.add(target);
      monitor.tick().catch(() => {});
    } else {
      remember.remove(target);
    }
    res.json({
      ok,
      target,
      message: ok ? `已连接 ${target}` : `${out || '连接失败'}，请确认设备在线且已开启网络调试`,
    });
  } catch (err) {
    res.status(500).json({ ok: false, message: firstLine(err) });
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/**
 * 重连上次记住的无线设备（服务启动 / adb 重启后）。
 * 多轮重试仍失败时重启一次 adb 宿主再试——adb 跑久了 socket 会卡死，
 * 表现就是设备明明在线、5555 也通，但 connect 一直报 No route to host。
 */
async function reconnectRemembered({ restartIfStuck = true } = {}) {
  let pending = await remember.reconnect(adb);
  if (pending.length && restartIfStuck) {
    console.warn(`无线设备重连失败，重启 adb 后再试一次: ${pending.join('、')}`);
    try {
      await adb.text(['kill-server'], { timeout: 10000 });
      await adb.text(['start-server'], { timeout: 30000 });
      pending = await remember.reconnect(adb);
    } catch (err) {
      console.warn(`重启 adb 失败: ${firstLine(err)}`);
    }
  }
  monitor.tick().catch(() => {});
  return pending;
}

app.post('/api/pair', async (req, res) => {
  const host = String((req.body && req.body.host) || '').trim();
  const code = String((req.body && req.body.code) || '').trim();
  if (!/^[A-Za-z0-9.-]+:\d{1,5}$/.test(host)) {
    return res.status(400).json({ ok: false, message: '需要「IP:配对端口」，可在设备「无线调试 → 使用配对码配对设备」中查看' });
  }
  if (!/^\d{4,8}$/.test(code)) {
    return res.status(400).json({ ok: false, message: '配对码应为 6 位数字' });
  }
  try {
    const out = (await adb.text(['pair', host, code], { timeout: 25000 })).trim();
    res.json({ ok: /paired/i.test(out), message: out || '配对失败，请检查地址与配对码' });
  } catch (err) {
    res.status(500).json({ ok: false, message: firstLine(err) });
  }
});

app.post('/api/scan', async (req, res) => {
  try {
    await monitor.tick();
    res.json({ ok: true, ...monitor.snapshot() });
  } catch (err) {
    res.status(500).json({ ok: false, message: firstLine(err) });
  }
});

app.post('/api/disconnect', async (req, res) => {
  const serial = String((req.body && req.body.serial) || '');
  if (!serial.includes(':')) {
    return res.status(400).json({ ok: false, message: '仅支持断开无线连接的设备' });
  }
  try {
    const out = (await adb.text(['disconnect', serial], { timeout: 10000 })).trim();
    remember.remove(serial);
    res.json({ ok: true, message: out || `已断开 ${serial}` });
  } catch (err) {
    res.status(500).json({ ok: false, message: firstLine(err) });
  }
});

app.post('/api/adb-restart', async (req, res) => {
  try {
    await adb.text(['kill-server'], { timeout: 10000 });
    await adb.text(['start-server'], { timeout: 30000 });
    reconnectRemembered().catch(() => {});
    res.json({ ok: true, message: 'adb 已重启，正在后台重连无线设备' });
  } catch (err) {
    res.status(500).json({ ok: false, message: firstLine(err) });
  }
});

app.post('/api/devices/:serial/wake', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  try {
    await adb.text(['-s', dev.serial, 'shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 10000 });
    res.json({ ok: true, message: '已发送唤醒指令' });
  } catch (err) {
    fail(res, err);
  }
});

const POWER_ACTIONS = {
  wake: { args: ['shell', 'input keyevent KEYCODE_WAKEUP'], message: '已发送唤醒指令' },
  sleep: { args: ['shell', 'input keyevent KEYCODE_SLEEP'], message: '已发送息屏指令' },
  reboot: { args: ['reboot'], message: '已发送重启指令，设备将在约 1 分钟内恢复（无线设备会自动重连）' },
  poweroff: { args: ['shell', 'reboot -p'], message: '已发送关机指令，部分机型会表现为重启' },
  stayon: { args: ['shell', 'svc power stayon true'], message: '已开启屏幕常亮' },
  stayoff: { args: ['shell', 'svc power stayon false'], message: '已关闭屏幕常亮' },
};

app.post('/api/devices/:serial/power', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  const action = String(req.body?.action || '');
  const preset = POWER_ACTIONS[action];
  if (!preset) return res.status(400).json({ ok: false, message: '未知电源操作' });
  try {
    await adb.text(['-s', dev.serial, ...preset.args], { timeout: 15000 });
    res.json({ ok: true, message: preset.message });
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/screenshot/:serial', async (req, res) => {
  const dev = monitor.devices.get(req.params.serial);
  if (!dev) return res.status(404).json({ ok: false, message: '设备不存在' });
  if (dev.state !== 'device') return res.status(409).json({ ok: false, message: `设备状态：${dev.state}` });
  try {
    const buf = await adb.buffer(['-s', dev.serial, 'exec-out', 'screencap', '-p'], { timeout: 20000 });
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'no-store');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ ok: false, message: firstLine(err) });
  }
});

/* ---------------- 应用管理 ---------------- */

app.get('/api/apps/:serial', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  try {
    const packages = await apps.list(dev.serial);
    res.json({ ok: true, packages });
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/apps/:serial/detail', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  try {
    const pkg = String(req.query.pkg || '');
    const data = await apps.detail(dev.serial, pkg);
    res.json({ ok: true, ...data });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/apps/:serial/action', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  const action = String((req.body && req.body.action) || '');
  const pkg = String((req.body && req.body.pkg) || '');
  try {
    const result = await apps.runAction(dev.serial, action, pkg);
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/apps/:serial/apk', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  try {
    const pkg = String(req.query.pkg || '');
    const apkPath = await apps.apkPath(dev.serial, pkg);
    await deviceFiles.streamTo(dev.serial, apkPath, res, `${pkg}.apk`);
  } catch (err) {
    if (!res.headersSent) fail(res, err);
    else res.end();
  }
});

/**
 * 安装 APK：请求体就是 APK 文件本体。
 * ?replace=1 覆盖安装（默认开）、?downgrade=1 允许降级、?testOnly=1 允许 testOnly APK
 */
app.put('/api/apps/:serial/install', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  if (declaredTooBig(req)) return fail(res, Object.assign(new Error(`文件超过 ${Math.round(MAX_UPLOAD / 1024 ** 3)}GB 上限`), { status: 413 }));
  let tmp;
  try {
    tmp = await receiveBody(req, res);
  } catch (err) {
    return fail(res, err);
  }
  try {
    const q = req.query || {};
    const result = await apps.install(dev.serial, tmp, {
      name: String(q.name || ''),
      replace: q.replace !== '0',
      downgrade: q.downgrade === '1',
      testOnly: q.testOnly === '1',
    });
    monitor.tick().catch(() => {});
    res.json(result);
  } catch (err) {
    fail(res, err);
  } finally {
    fs.promises.unlink(tmp).catch(() => {});
  }
});

/* ---------------- 文件管理 ---------------- */

app.get('/api/fs/:serial/list', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  try {
    const raw = String(req.query.path || '/sdcard');
    const data = await deviceFiles.list(dev.serial, raw);
    res.json({ ok: true, ...data });
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/fs/:serial/download', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  const target = String(req.query.path || '');
  if (!target.startsWith('/')) return res.status(400).json({ ok: false, message: '需要绝对路径' });
  await deviceFiles.streamTo(dev.serial, target, res, target);
});

/**
 * 把请求体流式写入临时文件，返回文件路径。
 * 失败时 reject 一个带 status 的错误，由调用方统一回包。
 */
function receiveBody(req, res, limit = MAX_UPLOAD) {
  const tmp = path.join(os.tmpdir(), `adbmon-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const ws = fs.createWriteStream(tmp);
  const tooBig = () => {
    const err = new Error(`文件超过 ${Math.round(limit / 1024 ** 3)}GB 上限`);
    err.status = 413;
    return err;
  };
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => fs.promises.unlink(tmp).catch(() => {});
    const end = (fn, arg, clean = true) => {
      if (done) return;
      done = true;
      if (clean) cleanup();
      fn(arg);
    };
    const abort = () => {
      ws.destroy();
      end(reject, new Error('上传中断'));
    };
    // 分块传输（chunked）时没有 Content-Length，按实际字节数兜底限制
    let received = 0;
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received <= limit || done) return;
      req.unpipe(ws);
      req.destroy();
      end(reject, tooBig());
    });
    req.on('aborted', abort);
    req.on('error', abort);
    ws.on('error', abort);
    req.pipe(ws);
    ws.on('finish', () => end(resolve, tmp, false));
  });
}

const declaredTooBig = (req) => Number(req.headers['content-length'] || 0) > MAX_UPLOAD;

app.put('/api/fs/:serial/upload', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  if (declaredTooBig(req)) return fail(res, Object.assign(new Error(`文件超过 ${Math.round(MAX_UPLOAD / 1024 ** 3)}GB 上限`), { status: 413 }));
  const dir = String(req.query.dir || '/sdcard');
  const name = String(req.query.name || 'upload.bin');
  let tmp;
  try {
    tmp = await receiveBody(req, res);
  } catch (err) {
    return fail(res, err);
  }
  try {
    const result = await deviceFiles.upload(dev.serial, dir, name, tmp);
    res.json({ ok: true, ...result });
  } catch (err) {
    fail(res, err);
  } finally {
    fs.promises.unlink(tmp).catch(() => {});
  }
});

app.post('/api/fs/:serial/mkdir', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  try {
    res.json(await deviceFiles.mkdir(dev.serial, (req.body && req.body.path) || ''));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/:serial/delete', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  try {
    res.json(await deviceFiles.remove(dev.serial, (req.body && req.body.paths) || []));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/:serial/rename', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  try {
    const body = req.body || {};
    res.json(await deviceFiles.rename(dev.serial, body.from || '', body.to || ''));
  } catch (err) {
    fail(res, err);
  }
});

/** 在线编辑文本文件（≤256KB）：写回前自动备份原文件为 .bak */
app.put('/api/fs/:serial/write', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  try {
    const body = req.body || {};
    if (typeof body.path !== 'string' || !body.path.trim()) return res.status(400).json({ ok: false, message: '需要绝对路径' });
    res.json(await deviceFiles.write(dev.serial, body.path, body.content ?? '', body.encoding));
  } catch (err) {
    fail(res, err);
  }
});

/** 批量下载：把所选文件打包成 zip 回传（合计 ≤200MB） */
app.post('/api/fs/:serial/zip', async (req, res) => {
  const dev = getDevice(req, res);
  if (!dev) return;
  try {
    const body = req.body || {};
    await deviceFiles.zipAll(dev.serial, Array.isArray(body.paths) ? body.paths : [], res);
  } catch (err) {
    fail(res, err);
  }
});

/* ---------------- WebSocket ---------------- */

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  // 握手阶段校验 ?token=（或 cookie），失败直接回 401，不建立连接
  verifyClient: (info, done) => {
    if (auth.hasValidToken(info.req, AUTH_TOKEN)) return done(true);
    done(false, 401, 'Unauthorized');
  },
});

function broadcast(obj) {
  const data = JSON.stringify(obj);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(data);
  }
}

monitor.on('snapshot', (snap) => {
  broadcast(snap);
  logcat.prune(new Set(snap.devices.map((d) => d.serial)));
});

monitor.on('recover', (evt) => {
  broadcast({ type: 'recover', ts: Date.now(), ...evt });
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify(monitor.snapshot()));
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'logcat:start' && typeof msg.serial === 'string') {
      const dev = monitor.devices.get(msg.serial);
      if (!dev) {
        ws.send(JSON.stringify({ type: 'logcat:status', serial: msg.serial, running: false }));
      } else {
        const backlog = logcat.subscribe(ws, msg.serial);
        ws.send(JSON.stringify({ type: 'logcat:status', serial: msg.serial, running: true }));
        if (backlog.length) ws.send(JSON.stringify({ type: 'logcat:backlog', serial: msg.serial, lines: backlog }));
      }
    } else if (msg.type === 'logcat:stop' && typeof msg.serial === 'string') {
      logcat.unsubscribe(ws, msg.serial);
    }
  });
  ws.on('close', () => logcat.unsubscribeAll(ws));
});

/** 清理上次异常退出残留的上传临时文件 */
function cleanStaleUploads() {
  const dir = os.tmpdir();
  fs.readdir(dir, (err, names) => {
    if (err) return;
    for (const name of names) {
      if (!name.startsWith('adbmon-')) continue;
      const full = path.join(dir, name);
      fs.stat(full, (e, st) => {
        if (e) return;
        if (Date.now() - st.mtimeMs > 24 * 3600 * 1000) fs.unlink(full, () => {});
      });
    }
  });
}

monitor.start();
cleanStaleUploads();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，请换个端口：PORT=8788 npm start`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  console.log(`ADB 设备控制台已启动: http://${HOST}:${PORT}`);
  console.log(`adb 路径: ${adb.ADB_PATH}`);
  if (AUTH_TOKEN) console.log('访问令牌: 已开启（ADBMON_TOKEN），HTTP 需 Bearer/cookie，WS 需 ?token=');
  if (READONLY) console.log('只读模式: 已开启（ADBMON_READONLY=1），所有写操作返回 403');
  const loopback = /^(127\.|localhost$|::1$)/.test(HOST);
  if (!loopback && !AUTH_TOKEN) {
    console.warn(`警告: 正在监听 ${HOST}，局域网内任何人都能访问且未设置令牌；建议用 ADBMON_TOKEN=你的密码 npm start`);
  }
  reconnectRemembered().catch(() => {});
});

function shutdown() {
  console.log('\n正在退出…');
  monitor.stop();
  for (const serial of [...logcat.streams.keys()]) logcat.close(serial);
  for (const client of wss.clients) {
    try {
      client.terminate();
    } catch {
      /* 忽略 */
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
