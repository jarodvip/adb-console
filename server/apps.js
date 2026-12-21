'use strict';

const adb = require('./adb');
const P = require('./parse');

const PKG_RE = /^[A-Za-z][A-Za-z0-9._]*$/;
const SYSTEM_PATH_RE = /^\/(system|system_ext|product|vendor|oem|odm|apex|my_product)/;

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function assertPkg(pkg) {
  if (!PKG_RE.test(String(pkg || ''))) {
    const err = new Error('包名不合法');
    err.status = 400;
    throw err;
  }
  return String(pkg);
}

/** 已安装应用列表（带 APK 路径与系统应用标记） */
async function list(serial) {
  const out = await adb.text(['-s', serial, 'shell', 'pm list packages -f 2>/dev/null'], { timeout: 30000 });
  return P.parsePmPackages(out).map((p) => ({ ...p, system: SYSTEM_PATH_RE.test(p.apk) }));
}

/** 应用详情：版本、安装时间、数据目录、APK 大小 */
async function detail(serial, rawPkg) {
  const pkg = assertPkg(rawPkg);
  const [dump, pathOut] = await Promise.all([
    adb.text(['-s', serial, 'shell', `dumpsys package ${quote(pkg)} 2>/dev/null | head -600`], { timeout: 20000 }),
    adb.text(['-s', serial, 'shell', `pm path ${quote(pkg)} 2>/dev/null`], { timeout: 15000 }),
  ]);
  const apk = P.parsePmPath(pathOut);
  let apkSize = null;
  if (apk) {
    try {
      const sizeOut = await adb.text(['-s', serial, 'shell', `stat -c %s ${quote(apk)} 2>/dev/null`], { timeout: 10000 });
      const n = Number(sizeOut.trim());
      if (Number.isFinite(n)) apkSize = n;
    } catch {
      /* 无 stat 时忽略 */
    }
  }
  return { pkg, apk, apkSize, ...P.parsePackageDump(dump) };
}

const ACTIONS = {
  async start(serial, pkg) {
    const out = await adb.text(['-s', serial, 'shell', `monkey -p ${quote(pkg)} -c android.intent.category.LAUNCHER 1 2>&1`], { timeout: 20000 });
    const failed = /No activities found|monkey aborted|No packages found|Error/i.test(out);
    return { ok: !failed, message: out.split('\n').filter(Boolean).pop() || (failed ? '启动失败（无可用入口）' : '已发送启动指令') };
  },
  async stop(serial, pkg) {
    const out = await adb.text(['-s', serial, 'shell', `am force-stop ${quote(pkg)} 2>&1`], { timeout: 15000 });
    return { ok: !/Exception|Error/i.test(out), message: out.trim() || '已停止进程' };
  },
  async clear(serial, pkg) {
    const out = await adb.text(['-s', serial, 'shell', `pm clear ${quote(pkg)} 2>&1`], { timeout: 20000 });
    return { ok: /Success/i.test(out), message: out.trim() };
  },
  async uninstall(serial, pkg) {
    let out = await adb.text(['-s', serial, 'shell', `pm uninstall --user 0 ${quote(pkg)} 2>&1`], { timeout: 30000 });
    if (!/Success/i.test(out)) {
      out += '\n' + (await adb.text(['-s', serial, 'shell', `pm uninstall ${quote(pkg)} 2>&1`], { timeout: 30000 }));
    }
    return { ok: /Success/i.test(out), message: out.trim() };
  },
};

async function runAction(serial, action, rawPkg) {
  const pkg = assertPkg(rawPkg);
  const fn = ACTIONS[action];
  if (!fn) {
    const err = new Error(`不支持的操作: ${action}`);
    err.status = 400;
    throw err;
  }
  return fn(serial, pkg);
}

/** 导出 APK：返回设备上 APK 的绝对路径 */
async function apkPath(serial, rawPkg) {
  const pkg = assertPkg(rawPkg);
  const out = await adb.text(['-s', serial, 'shell', `pm path ${quote(pkg)} 2>/dev/null`], { timeout: 15000 });
  const apk = P.parsePmPath(out);
  if (!apk) {
    const err = new Error('找不到 APK 路径');
    err.status = 404;
    throw err;
  }
  return apk;
}

module.exports = { list, detail, runAction, apkPath, assertPkg };
