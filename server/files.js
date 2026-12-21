'use strict';

const { spawn } = require('node:child_process');
const posix = require('node:path').posix;
const adb = require('./adb');
const P = require('./parse');

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** 规整为绝对路径并消解 . / .. */
function normalizePath(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) s = '/sdcard';
  if (!s.startsWith('/')) s = '/' + s;
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}

function assertWritable(rawPath) {
  const p = normalizePath(rawPath);
  if (p === '/') {
    const err = new Error('不允许操作根目录');
    err.status = 400;
    throw err;
  }
  return p;
}

/** 列出目录内容 */
async function list(serial, rawPath) {
  const dir = normalizePath(rawPath);
  // 末尾加 /，否则 /sdcard 这类符号链接只会列出链接本身
  const target = dir === '/' ? '/' : `${dir}/`;
  const out = await adb.text(['-s', serial, 'shell', `ls -la ${quote(target)} 2>&1`], { timeout: 20000 });
  const entries = P.parseLs(String(out).split('\n'));
  if (!entries.length) {
    const failLine = String(out)
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && /No such file|Permission denied|Not a directory|cannot access/i.test(l));
    if (failLine) {
      const err = new Error(failLine);
      err.status = 404;
      throw err;
    }
  }
  return { path: dir, parent: dir === '/' ? null : posix.dirname(dir), entries };
}

/** 把设备文件流式写到 res（下载 / 导出 APK） */
function streamTo(serial, devicePath, res, downloadName) {
  return new Promise((resolve, reject) => {
    // exec-out 会自己拼装/转义参数，这里把整条命令作为单个参数传入（否则路径被二次引号包住）
    const child = spawn(adb.ADB_PATH, ['-s', serial, 'exec-out', `cat ${quote(devicePath)}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    let started = false;
    let stderr = '';
    child.stdout.once('data', () => {
      started = true;
    });
    child.stdout.pipe(res);
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', (err) => {
      if (!res.headersSent) res.status(500).json({ ok: false, message: adb.firstLine(err) });
      else res.end();
      resolve();
    });
    child.on('close', (code) => {
      if (!started) {
        const message = stderr.trim() || `读取失败 (exit ${code})`;
        if (!res.headersSent) res.status(500).json({ ok: false, message });
        else res.end();
      }
      resolve();
    });
    res.on('close', () => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* 忽略 */
      }
      resolve();
    });
    if (downloadName) {
      const name = posix.basename(downloadName);
      res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    }
    res.set('Content-Type', 'application/octet-stream');
  });
}

async function mkdir(serial, rawPath) {
  const dir = assertWritable(rawPath);
  const out = await adb.text(['-s', serial, 'shell', `mkdir -p ${quote(dir)} 2>&1`], { timeout: 15000 });
  const clean = out.trim();
  return { ok: !clean, message: clean || '已创建目录' };
}

async function remove(serial, rawPaths) {
  const paths = (Array.isArray(rawPaths) ? rawPaths : [rawPaths]).map(assertWritable);
  if (!paths.length) {
    const err = new Error('未选择文件');
    err.status = 400;
    throw err;
  }
  const out = await adb.text(['-s', serial, 'shell', `rm -rf ${paths.map(quote).join(' ')} 2>&1`], { timeout: 30000 });
  const clean = out.trim();
  return { ok: !clean, message: clean || `已删除 ${paths.length} 项` };
}

async function rename(serial, fromRaw, toRaw) {
  const from = assertWritable(fromRaw);
  const to = assertWritable(toRaw);
  const out = await adb.text(['-s', serial, 'shell', `mv ${quote(from)} ${quote(to)} 2>&1`], { timeout: 20000 });
  const clean = out.trim();
  return { ok: !clean, message: clean || '已重命名' };
}

/** 把本地临时文件推到设备 */
async function upload(serial, dirRaw, fileName, localTemp) {
  const dir = normalizePath(dirRaw);
  const name = posix.basename(String(fileName || 'upload.bin').replace(/\\/g, '/'));
  if (!name || name === '.' || name === '..') {
    const err = new Error('文件名不合法');
    err.status = 400;
    throw err;
  }
  const dest = posix.join(dir, name);
  const out = await adb.text(['push', localTemp, dest], { timeout: 300000 });
  return { ok: true, message: out.trim().split('\n').pop() || '上传完成', dest };
}

module.exports = { normalizePath, list, streamTo, mkdir, remove, rename, upload };
