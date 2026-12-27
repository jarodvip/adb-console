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
  // 只认 ACTIONS 自身的键，避免 'toString' / '__proto__' 之类命中原型链
  const fn = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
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

/* ---------------- APK 安装 ---------------- */

const INSTALL_TIMEOUT = Number(process.env.INSTALL_TIMEOUT || 180000);

/** adb install 失败码 → 用户能看懂的说明 */
const INSTALL_FAILURES = [
  [/INSTALL_FAILED_ALREADY_EXISTS/, '系统已存在该应用'],
  [/INSTALL_FAILED_INSUFFICIENT_STORAGE/, '设备存储空间不足'],
  [/INSTALL_FAILED_UPDATE_INCOMPATIBLE/, '与设备上已装版本的签名不一致，需要先卸载旧版本'],
  [/INSTALL_FAILED_VERSION_DOWNGRADE/, '版本低于已安装版本，勾选“允许降级”后可覆盖'],
  [/INSTALL_FAILED_NOT_DOWNGRADE/, '不能安装这个版本'],
  [/INSTALL_FAILED_OLDER_SDK|INSTALL_FAILED_DEPRECATED_SDK_VERSION/, 'APK 要求更低的 Android 版本，与设备不匹配'],
  [/INSTALL_FAILED_NEWER_SDK|INSTALL_FAILED_SDK_VERSION/, 'APK 要求更高的 Android 版本，与设备不匹配'],
  [/INSTALL_FAILED_NO_MATCHING_ABIS/, 'APK 不含该设备 CPU 架构（如只打包了 ARM64）'],
  [/INSTALL_PARSE_FAILED_(NO_CERTIFICATES|INCONSISTENT_CERTIFICATES|NO_CERTIFICATE)/, 'APK 未签名或签名不完整'],
  [/INSTALL_PARSE_FAILED_NOT_APK|INSTALL_FAILED_INVALID_APK/, '这不是有效的 APK 文件，或文件已损坏'],
  [/INSTALL_FAILED_(USER_RESTRICTED|VERIFICATION_FAILURE)/, '设备策略禁止安装：请在电视上开启“允许安装未知来源应用”，或关闭“应用验证”'],
  [/INSTALL_FAILED_TEST_ONLY/, '这是测试版 APK，勾选“允许 testOnly”后可安装'],
  [/INSTALL_FAILED_MISSING_SHARED_LIBRARY/, 'APK 依赖该设备上没有的系统库'],
  [/INSTALL_FAILED_DUPLICATE_PERMISSION/, 'APK 声明的权限与其它应用冲突，需要先卸载冲突应用'],
  [/INSTALL_FAILED_CONFLICTING_PROVIDER/, 'APK 的 ContentProvider 与已装应用冲突'],
  [/INSTALL_FAILED_NO_SUCH_USER|INSTALL_FAILED_INVALID_URI/, 'APK 路径无效'],
  [/INSTALL_FAILED_INTERNAL_ERROR/, '设备端安装内部异常，可重试或重启设备后再试'],
  [/INSTALL_FAILED_INVALID_INSTALL_LOCATION/, '设备不允许安装到该位置，请改用自动或内部存储'],
];

/** 从 adb install 输出中挑一条可读的结果说明 */
function describeInstall(raw, ok) {
  const text = String(raw || '');
  if (ok) return 'APK 安装成功';
  const code = /(INSTALL_[A-Z_]+|Failure \[[^\]]+\])/.exec(text);
  const hint = INSTALL_FAILURES.find(([re]) => re.test(text));
  if (hint) return hint[1];
  const line = text.split('\n').map((s) => s.trim()).filter(Boolean)[0] || '安装失败';
  return code && !line.includes(code[1]) ? `${line}（${code[1]}）` : line;
}

/** 从输出里取失败码原文（前端可展示给开发者） */
function installFailureCode(text) {
  const m = /Failure \[([^\]]+)\]|(INSTALL_[A-Z_]+)/.exec(String(text || ''));
  return m ? m[1] || m[2] : '';
}

/**
 * 用 `adb install` 安装本地 APK。adb 会自动把文件推到设备再执行安装。
 * 返回 { ok, message, code, detail }。
 */
async function install(serial, filePath, { replace = true, downgrade = false, testOnly = false, name = '' } = {}) {
  const args = ['-s', serial, 'install'];
  if (replace) args.push('-r');
  if (downgrade) args.push('-d');
  if (testOnly) args.push('-t');
  args.push(filePath);

  let out = '';
  let err = null;
  try {
    out = await adb.text(args, { timeout: INSTALL_TIMEOUT });
  } catch (e) {
    err = e;
    out = `${e.stdout || ''}\n${e.stderr || ''}`.trim() || firstLineSafe(e);
  }
  // 成功标准：输出 Success 且不含 Failure
  const ok = /Success/i.test(out) && !/Failure|error:/i.test(out);
  const detail = out.trim();
  const result = { ok, message: describeInstall(out, ok), detail, code: ok ? '' : installFailureCode(out) };
  if (name) result.file = name;
  // execFile 超时后会杀掉子进程：此时 err.killed / err.signal 才是可靠信号，message 里没有 'timed out'
  if (err && (err.killed || err.signal === 'SIGTERM')) {
    result.ok = false;
    result.message = '安装超时（设备端可能仍在处理，稍后刷新应用列表确认）';
  }
  // 部分 adb 版本会回显 "Success: <包名>"，有就带上
  const pkg = /pkg:\s*([\w.]+)|Success:\s*([\w.]+)/.exec(detail || '');
  if (pkg) result.pkg = pkg[1] || pkg[2];
  return result;
}

function firstLineSafe(err) {
  return String((err && (err.stderr || err.message)) || '').split('\n').map((s) => s.trim()).filter(Boolean)[0] || '安装失败';
}

module.exports = { list, detail, runAction, apkPath, install, describeInstall, installFailureCode, assertPkg };
