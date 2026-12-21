'use strict';

const { spawn } = require('node:child_process');

const FLUSH_MS = 250;
const BUFFER_MAX = 800;
const PENDING_MAX = 4000;

/**
 * 每台设备最多一个 logcat 子进程，只在该设备有订阅者时存活。
 */
class Logcat {
  constructor(adbPath) {
    this.adbPath = adbPath;
    this.streams = new Map();
  }

  ensure(serial) {
    let s = this.streams.get(serial);
    if (s) return s;

    const child = spawn(this.adbPath, ['-s', serial, 'logcat', '-v', 'time'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    s = { serial, child, subs: new Set(), buffer: [], pending: [], flushTimer: null };
    s.flushTimer = setInterval(() => this.flush(s), FLUSH_MS);

    const onChunk = (chunk) => {
      for (const raw of chunk.toString('utf8').split('\n')) {
        const line = raw.replace(/\r$/, '');
        if (!line || line.startsWith('--------- beginning')) continue;
        s.buffer.push(line);
        if (s.buffer.length > BUFFER_MAX) s.buffer.shift();
        s.pending.push(line);
        if (s.pending.length > PENDING_MAX) s.pending.splice(0, s.pending.length - PENDING_MAX);
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', (chunk) => {
      const msg = String(chunk).trim();
      if (msg) s.pending.push(`[adb] ${msg}`);
    });
    child.on('close', () => {
      clearInterval(s.flushTimer);
      this.flush(s);
      this.streams.delete(serial);
      const payload = JSON.stringify({ type: 'logcat:status', serial, running: false });
      for (const ws of s.subs) if (ws.readyState === 1) ws.send(payload);
    });

    this.streams.set(serial, s);
    return s;
  }

  flush(s) {
    if (!s.pending.length) return;
    const lines = s.pending.splice(0, s.pending.length).slice(-400);
    const payload = JSON.stringify({ type: 'logcat:lines', serial: s.serial, lines });
    for (const ws of s.subs) if (ws.readyState === 1) ws.send(payload);
  }

  /** 订阅设备日志，返回最近的回溯行 */
  subscribe(ws, serial) {
    const s = this.ensure(serial);
    s.subs.add(ws);
    return s.buffer.slice(-300);
  }

  unsubscribe(ws, serial) {
    const s = this.streams.get(serial);
    if (!s) return;
    s.subs.delete(ws);
    if (!s.subs.size) this.close(serial);
  }

  unsubscribeAll(ws) {
    for (const [serial, s] of this.streams) {
      if (s.subs.delete(ws) && !s.subs.size) this.close(serial);
    }
  }

  close(serial) {
    const s = this.streams.get(serial);
    if (!s) return;
    this.streams.delete(serial);
    clearInterval(s.flushTimer);
    try {
      s.child.kill('SIGTERM');
    } catch {
      /* 忽略 */
    }
  }

  /** 设备从列表消失时清理它的日志进程 */
  prune(serials) {
    for (const serial of [...this.streams.keys()]) {
      if (!serials.has(serial)) this.close(serial);
    }
  }
}

module.exports = Logcat;
