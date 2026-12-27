'use strict';

const fs = require('node:fs');
const path = require('node:path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/** 记住上次连过的无线设备，adb 重启 / 服务重启后自动重连 */
function filePath() {
  const dir = process.env.ADBMON_DATA_DIR || path.join(__dirname, '..', 'data');
  return path.join(dir, 'wireless.json');
}

let cache = null;

function load() {
  if (cache) return cache;
  try {
    const arr = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    cache = new Set(Array.isArray(arr) ? arr.filter((s) => typeof s === 'string' && s.includes(':')) : []);
  } catch {
    cache = new Set();
  }
  return cache;
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(filePath()), { recursive: true });
    fs.writeFileSync(filePath(), JSON.stringify([...load()], null, 2));
  } catch {
    /* 持久化失败不影响功能 */
  }
}

function list() {
  return [...load()];
}

function add(serial) {
  const s = String(serial || '').trim();
  if (!s.includes(':')) return;
  load().add(s);
  persist();
}

function remove(serial) {
  if (load().delete(String(serial || '').trim())) persist();
}

/**
 * 重连记住的无线设备（服务启动 / adb 重启后用）。
 * 部分设备的第一次 connect 会报 No route to host，所以分两轮、间隔 1.5 秒重试；
 * 每个地址超时 4 秒，保证一次重连的总耗时（最坏 2×4+1.5≈9.5 秒）不会明显拖慢启动。
 * 返回重连失败的地址列表。
 */
async function reconnect(adb, { attempts = [0, 1500] } = {}) {
  const pending = new Set(list());
  if (!pending.size) return [];
  for (const wait of attempts) {
    if (wait) await sleep(wait);
    await Promise.all(
      [...pending].map(async (target) => {
        try {
          const out = await adb.text(['connect', target], { timeout: 4000 });
          if (/connected/i.test(out)) pending.delete(target);
        } catch {
          /* 留到下一次尝试 */
        }
      }),
    );
    if (!pending.size) break;
  }
  return [...pending];
}

module.exports = { list, add, remove, filePath, reconnect };
