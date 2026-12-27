'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const deflateRaw = promisify(zlib.deflateRaw);
const posix = require('node:path').posix;
const adb = require('./adb');
const P = require('./parse');

const WRITE_MAX = 256 * 1024;
const ZIP_MAX = 200 * 1024 ** 2;
const ZIP_MAX_FILES = 200;

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * 规整为绝对路径并消解 . / ..
 * 空路径直接报错——以前这里默认成 /sdcard，导致 delete {"paths":[""]} 会 rm -rf /sdcard。
 * 需要默认值的调用方（list / upload）自己传兜底路径。
 */
function normalizePath(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) {
    const err = new Error('路径不能为空');
    err.status = 400;
    throw err;
  }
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

/** 写操作的文件数上限：与 zip 一致，避免超长 shell 命令（argument list too long）与部分完成 */
const FILE_OP_MAX = 200;

/** 列出目录内容 */
async function list(serial, rawPath) {
  const dir = normalizePath(rawPath || '/sdcard');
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
  return new Promise((resolve) => {
    // exec-out 会自己拼装/转义参数，这里把整条命令作为单个参数传入（否则路径被二次引号包住）
    const child = spawn(adb.ADB_PATH, ['-s', serial, 'exec-out', `cat ${quote(devicePath)}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let bytes = 0;
    let done = false;
    let idleTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(idleTimer);
      resolve();
    };
    /**
     * 失败再也不能伪装成“200 + 空文件”：
     * 未发响应头 → 回 JSON 错误；已发头（中途断开）→ 直接销毁连接，让客户端感知截断。
     */
    const fail = (message) => {
      if (done) return;
      if (!res.headersSent) {
        // 清掉已经暂存的文件响应头，否则 json 会带着 octet-stream/attachment 发出去
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Disposition');
        res.status(500).json({ ok: false, message });
      } else {
        res.destroy();
      }
      finish();
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* 忽略 */
        }
        fail('读取超时（30 秒没有数据）');
      }, 30000);
    };
    if (downloadName) {
      const name = posix.basename(downloadName);
      res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    }
    res.set('Content-Type', 'application/octet-stream');
    child.stdout.on('data', (d) => {
      bytes += d.length;
      armIdle();
    });
    // 不交给 pipe 结束响应：是否成功要等子进程退出码，否则 cat 失败也会先发出 200 空头
    child.stdout.pipe(res, { end: false });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', (err) => fail(adb.firstLine(err)));
    child.on('close', (code) => {
      if (done) return;
      if (code !== 0) return fail(stderr.trim() || `读取失败 (exit ${code})`);
      res.end();
      finish();
    });
    res.on('close', () => {
      if (done) return;
      try {
        child.kill('SIGTERM');
      } catch {
        /* 忽略 */
      }
      finish();
    });
    armIdle();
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
  if (paths.length > FILE_OP_MAX) {
    const err = new Error(`一次最多操作 ${FILE_OP_MAX} 个文件`);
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
  const dir = normalizePath(dirRaw || '/sdcard');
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

  // 逐条“拉取 → 异步压缩 → 立即写响应”：
  // 不再整包攒在内存里 concat 两次，也不再用同步 deflateRawSync 阻塞事件循环。
  const { time, date } = dosStamp();
  res.set('Content-Type', 'application/zip');
  res.set(
    'Content-Disposition',
    `attachment; filename*=UTF-8''${encodeURIComponent(`files_${Date.now()}.zip`)}`,
  );
  res.set('X-Zip-Total', String(total));
  res.set('X-Zip-Files', String(paths.length));

  let closed = false;
  res.on('close', () => {
    closed = true;
  });
  const writeChunk = (buf) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(Object.assign(new Error('客户端已断开'), { status: 499 }));
      if (res.write(buf)) return resolve();
      const cleanup = () => {
        res.off('drain', onDrain);
        res.off('close', onClose);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(Object.assign(new Error('客户端已断开'), { status: 499 }));
      };
      res.once('drain', onDrain);
      res.once('close', onClose);
    });

  const cdParts = [];
  let offset = 0;
  for (const p of paths) {
    if (closed) break;
    let buf;
    try {
      buf = await adb.buffer(['-s', serial, 'exec-out', `cat ${quote(p)}`], { timeout: 300000, maxBuffer: ZIP_MAX + 1024 * 1024 });
    } catch (err) {
      const e = new Error(`读取失败：${posix.basename(p)}（${adb.firstLine(err)}）`);
      e.status = 400;
      throw e;
    }
    const data = await deflateRaw(buf, { level: 6 });
    const crc = crc32(buf);
    const name = Buffer.from(p.replace(/^\//, ''), 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); // version needed
    lh.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(buf.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);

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
    cd.writeUInt32LE(buf.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30); // extra len
    cd.writeUInt16LE(0, 32); // comment len
    cd.writeUInt16LE(0, 34); // disk num
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(0, 38); // external attrs
    cd.writeUInt32LE(offset, 42);
    cdParts.push(Buffer.concat([cd, name]));

    await writeChunk(Buffer.concat([lh, name, data]));
    offset += 30 + name.length + data.length;
  }
  if (closed) {
    // 客户端中途断开：抛给路由层统一收尾，避免继续读设备文件
    throw Object.assign(new Error('客户端已断开'), { status: 499 });
  }

  const cdStart = offset;
  const cdBuffer = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(paths.length, 8);
  eocd.writeUInt16LE(paths.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(cdStart, 16);
  eocd.writeUInt16LE(0, 20);
  await writeChunk(Buffer.concat([cdBuffer, eocd]));
  res.end();
}

module.exports = { normalizePath, list, streamTo, mkdir, remove, rename, upload, write, zipAll };
