'use strict';

/**
 * Logcat 生命周期回归：stop → start 之间旧子进程的 'close' 是异步到达的，
 * 早期实现会无条件 delete，把刚落位的新流从 Map 里删掉，留下孤儿进程与常驻定时器。
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const Logcat = require('../server/logcat');

const FIXTURE = path.join(__dirname, 'fixtures', 'sleepy-logcat.js');

function fakeWs() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(payload) {
      this.sent.push(JSON.parse(payload));
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('logcat 订阅生命周期', () => {
  it('stop → start 竞态：旧进程的 close 不会删掉新流', async () => {
    const lc = new Logcat(FIXTURE);
    const ws = fakeWs();

    lc.subscribe(ws, 'S');
    const first = lc.streams.get('S');
    assert.ok(first, '第一次订阅应创建流');

    // 订阅者离开：流从 Map 移除并收到 SIGTERM（fixture 故意无视它）
    lc.unsubscribe(ws, 'S');
    assert.equal(lc.streams.get('S'), undefined);

    // 立刻重新订阅：新流落位
    lc.subscribe(ws, 'S');
    const second = lc.streams.get('S');
    assert.ok(second);
    assert.notEqual(second, first);

    // 旧进程这时才真正退出，它的 close 不能动新流
    await sleep(400);
    assert.equal(lc.streams.get('S'), second, '新流不能被旧进程的 close 清掉');

    // 新流的数据仍能送达订阅者
    await sleep(400);
    assert.ok(
      ws.sent.some((m) => m.type === 'logcat:lines' && m.serial === 'S'),
      '新流应继续推送日志行',
    );

    // 收尾：SIGKILL 才能真正结束两个进程，定时器已在 close() 中清理
    lc.close('S');
    first.child.kill('SIGKILL');
    second.child.kill('SIGKILL');
    await sleep(150);
  });

  it('spawn 失败时通知订阅者并清理 Map（不会挂空定时器）', async () => {
    const lc = new Logcat('/nonexistent/adb-path-for-test');
    const ws = fakeWs();
    lc.subscribe(ws, 'S');

    const started = Date.now();
    while (!ws.sent.some((m) => m.type === 'logcat:status') && Date.now() - started < 5000) await sleep(20);

    const status = ws.sent.find((m) => m.type === 'logcat:status');
    assert.ok(status, '应收到 logcat:status');
    assert.equal(status.running, false);
    assert.ok(status.error, '应带上错误信息');
    assert.equal(lc.streams.has('S'), false);
  });
});
