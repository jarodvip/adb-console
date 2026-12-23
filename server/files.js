'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const posix = require('node:path').posix;
const adb = require('./adb');
const P = require('./parse');

const WRITE_MAX = 256 * 1024;
const ZIP_MAX = 200 * 1024 ** 2;
const ZIP_MAX_FILES = 200;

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
  const out = await adb.text(['-s', serial, 'push', localTemp, dest], { timeout: 300000 });
  return { ok: true, message: out.trim().split('\n').pop() || '上传完成', dest };
}

/* ---------------- 在线编辑（≤256KB 文本） ---------------- */

async function fileSize(serial, p) {
  // 不存在的文件会让 stat 以非 0 退出，catch 后按“不存在”处理
  try {
    const out = String(await adb.text(['-s', serial, 'shell', `stat -c %s ${quote(p)} 2>/dev/null`], { timeout: 10000 })).trim();
    return /^\d+$/.test(out) ? Number(out) : null;
  } catch {
    return null;
  }
}

async function fileExists(serial, p) {
  return (await fileSize(serial, p)) != null;
}

/** 在线写文件：先备份原文件为 .bak（若存在），再经临时文件 push 回去 */
async function write(serial, rawPath, content, encoding) {
  const p = assertWritable(rawPath);
  const isB64 = encoding === 'base64';
  const buf = isB64 ? Buffer.from(String(content || ''), 'base64') : Buffer.from(String(content || ''), 'utf8');
  if (buf.length > WRITE_MAX) {
    const err = new Error(`文件 ${Math.round(buf.length / 1024)}KB 超过 256KB 上限，不支持在线编辑`);
    err.status = 413;
    throw err;
  }
  let backedUp = false;
  if (await fileExists(serial, p)) {
    const out = await adb.text(['-s', serial, 'shell', `cp ${quote(p)} ${quote(`${p}.bak`)} 2>&1`], { timeout: 15000 });
    if (out.trim()) {
      const err = new Error(`备份原文件失败：${out.trim().split('\n').pop()}`);
      err.status = 500;
      throw err;
    }
    backedUp = true;
  }
  const tmp = path.join(os.tmpdir(), `adbmon-write-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await fs.promises.writeFile(tmp, buf);
  try {
    const out = await adb.text(['-s', serial, 'push', tmp, p], { timeout: 60000 });
    if (out.toLowerCase().includes('failure')) {
      const err = new Error(out.trim().split('\n').pop());
      err.status = 500;
      throw err;
    }
  } finally {
    await fs.promises.unlink(tmp).catch(() => {});
  }
  return {
    ok: true,
    size: buf.length,
    backup: backedUp ? `${p}.bak` : null,
    message: backedUp ? `已保存，原文件已备份为 ${posix.basename(p)}.bak` : '已保存',
  };
}

/* ---------------- 批量打包 zip（≤200MB） ---------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const dosStamp = (d = new Date) => {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() / 2) & 0x1f);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f);
  return { time, date };
};

/** 批量把设备文件打进一个 zip 流式回传（deflateRaw，UTF-8 文件名） */
async function zipAll(serial, rawPaths, res) {
  const paths = (Array.isArray(rawPaths) ? rawPaths : [rawPaths]).map(assertWritable);
  if (!paths.length) {
    const err = new Error('未选择文件');
    err.status = 400;
    throw err;
  }
  if (paths.length > ZIP_MAX_FILES) {
    const err = new Error(`一次最多打包 ${ZIP_MAX_FILES} 个文件`);
    err.status = 400;
    throw err;
  }

  // 先统计大小：文件缺失或合计超限时，在读取任何数据前就报错
  let total = 0;
  for (const p of paths) {
    const size = await fileSize(serial, p);
    if (size == null) {
      const err = new Error(`读取失败：${posix.basename(p)}（文件不存在或无法访问）`);
      err.status = 400;
      throw err;
    }
    total += size;
    if (total > ZIP_MAX) {
      const err = new Error(`所选文件合计超过 200MB 上限，无法打包`);
      err.status = 413;
      throw err;
    }
  }

  // 逐个拉取，每读完一个文件立即压缩并丢弃原始内容，降低峰值内存
  const entries = [];
  for (const p of paths) {
    let buf;
    try {
      buf = await adb.buffer(['-s', serial, 'exec-out', `cat ${quote(p)}`], { timeout: 300000, maxBuffer: ZIP_MAX + 1024 * 1024 });
    } catch (err) {
      const e = new Error(`读取失败：${posix.basename(p)}（${adb.firstLine(err)}）`);
      e.status = 400;
      throw e;
    }
    entries.push({
      name: p.replace(/^\//, ''),
      data: zlib.deflateRawSync(buf, { level: 6 }),
      usize: buf.length,
      crc: crc32(buf),
    });
  }

  const { time, date } = dosStamp();
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const { data, crc } = e;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); // version needed
    lh.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(e.usize, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    const section = Buffer.concat([lh, name, data]);
    localParts.push(section);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(e.usize, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30); // extra len
    cd.writeUInt16LE(0, 32); // comment len
    cd.writeUInt16LE(0, 34); // disk num
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(0, 38); // external attrs
    cd.writeUInt32LE(offset, 42);
    cdParts.push(Buffer.concat([cd, name]));
    offset += section.length;
  }

  const cdStart = offset;
  const cdBuffer = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(cdStart, 16);
  eocd.writeUInt16LE(0, 20);

  res.set('Content-Type', 'application/zip');
  res.set(
    'Content-Disposition',
    `attachment; filename*=UTF-8''${encodeURIComponent(`files_${Date.now()}.zip`)}`,
  );
  res.set('X-Zip-Total', String(total));
  res.set('X-Zip-Files', String(entries.length));
  res.end(Buffer.concat([...localParts, cdBuffer, eocd]));
}

module.exports = { normalizePath, list, streamTo, mkdir, remove, rename, upload, write, zipAll };
