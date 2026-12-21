'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeInstall, installFailureCode } = require('../server/apps');

test('adb 输出 Success 视为安装成功', () => {
  assert.equal(describeInstall('Performing Streamed Install\nSuccess', true), 'APK 安装成功');
  assert.equal(describeInstall('Success', true), 'APK 安装成功');
});

test('常见失败码翻译成可读中文', () => {
  assert.match(describeInstall('Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]', false), /签名不一致/);
  assert.match(describeInstall('Failure [INSTALL_FAILED_VERSION_DOWNGRADE]', false), /降级/);
  assert.match(describeInstall('Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]', false), /存储空间不足/);
  assert.match(describeInstall('Failure [INSTALL_PARSE_FAILED_NOT_APK]', false), /不是有效的 APK/);
  assert.match(describeInstall('Failure [INSTALL_FAILED_USER_RESTRICTED]', false), /允许安装未知来源/);
  assert.match(describeInstall('Failure [INSTALL_FAILED_NO_MATCHING_ABIS]', false), /CPU 架构/);
});

test('未知失败码保留原文与错误行', () => {
  const out = 'adb: failed to install app.apk: Failure [INSTALL_FAILED_SOMETHING_NEW]';
  const msg = describeInstall(out, false);
  assert.match(msg, /INSTALL_FAILED_SOMETHING_NEW/);
  assert.equal(installFailureCode(out), 'INSTALL_FAILED_SOMETHING_NEW');
});

test('成功时没有失败码', () => {
  assert.equal(installFailureCode('Performing Streamed Install\nSuccess'), '');
});

test('只拿到空输出时给出兜底文案', () => {
  assert.equal(describeInstall('', false), '安装失败');
});
