'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const HOME = process.env.HOME || process.env.USERPROFILE || '';
const EXE = process.platform === 'win32' ? 'adb.exe' : 'adb';

// 依次探测常见 adb 位置，最后回退到 PATH 中的 adb
const CANDIDATES = [
  process.env.ADB_PATH,
  path.join(HOME, 'Library/Android/sdk/platform-tools', EXE),
  path.join(HOME, 'Android/Sdk/platform-tools', EXE),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android/Sdk/platform-tools', EXE),
  path.join('/', 'usr/local/platform-tools', EXE),
  '/usr/local/bin/adb',
  '/opt/homebrew/bin/adb',
].filter(Boolean);

function resolveAdbPath() {
  for (const p of CANDIDATES) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* 继续尝试下一个 */
    }
  }
  return 'adb';
}

const ADB_PATH = resolveAdbPath();

function run(args, opts = {}) {
  const { timeout = 15000, encoding = 'utf8', maxBuffer = 64 * 1024 * 1024 } = opts;
  return new Promise((resolve, reject) => {
    execFile(ADB_PATH, args, { timeout, encoding, maxBuffer }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve(stdout);
    });
  });
}

/** 执行 adb 并返回字符串输出 */
const text = (args, opts) => run(args, opts);

/** 执行 adb 并返回 Buffer（截图等二进制输出用） */
const buffer = (args, opts = {}) => run(args, { ...opts, encoding: 'buffer' });

/** 从错误对象里取第一行可读信息 */
function firstLine(err) {
  const raw = String((err && (err.stderr || err.message)) || err || '');
  const line = raw.split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
  return line.replace(/^error:\s*/i, '') || '未知错误';
}

module.exports = { ADB_PATH, run, text, buffer, resolveAdbPath, firstLine };
