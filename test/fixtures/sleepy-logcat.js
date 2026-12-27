#!/usr/bin/env node

'use strict';

/**
 * 模拟一个“迟迟不退出”的 adb logcat 子进程：
 * 收到 SIGTERM 不理会，只响应 SIGKILL，用来复现 stop → start 之间的竞态。
 */

process.on('SIGTERM', () => {});

setInterval(() => {
  process.stdout.write('06-01 12:00:00.000  1234  1234 I SleepyTag: tick\n');
}, 50);
