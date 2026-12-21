'use strict';

const fs = require('node:fs');
const path = require('node:path');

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

module.exports = { list, add, remove, filePath };
