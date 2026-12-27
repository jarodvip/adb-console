'use strict';

/**
 * files 模块的纯函数 / 入参校验（不启动 adb）：
 * 空路径、根目录写保护、批量操作数量上限都应该在读设备之前就被拒绝。
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const F = require('../server/files');

describe('files 路径校验', () => {
  it('normalizePath 规范化绝对路径', () => {
    assert.equal(F.normalizePath('/sdcard'), '/sdcard');
    assert.equal(F.normalizePath('/sdcard/DCIM/'), '/sdcard/DCIM');
    assert.equal(F.normalizePath('  /sdcard/a/./b/../c  '), '/sdcard/a/c');
    assert.equal(F.normalizePath('sdcard'), '/sdcard');
  });

  it('normalizePath 拒绝空路径（400）', () => {
    for (const bad of ['', '   ', null]) {
      assert.throws(
        () => F.normalizePath(bad),
        (err) => err.status === 400 && /路径不能为空/.test(err.message),
        `应当拒绝 ${JSON.stringify(bad)}`,
      );
    }
  });

  it('写操作拒绝根目录与越界到根目录的路径', async () => {
    for (const bad of ['/', '/sdcard/..', '/../']) {
      await assert.rejects(
        F.remove('FAKE', [bad]),
        (err) => err.status === 400 && /不允许操作根目录/.test(err.message),
        `应当拒绝 ${bad}`,
      );
    }
  });

  it('批量删除超过 200 个路径时直接拒绝，不产生部分删除', async () => {
    const paths = Array.from({ length: 201 }, (_, i) => `/sdcard/f${i}.txt`);
    await assert.rejects(F.remove('FAKE', paths), /一次最多操作 200 个文件/);
  });

  it('zip 选择为空时报 400', async () => {
    await assert.rejects(F.zipAll('FAKE', [], {}), (err) => err.status === 400 && /未选择文件/.test(err.message));
  });
});
