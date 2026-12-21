'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adbmon-remember-'));
process.env.ADBMON_DATA_DIR = dir;
const remember = require('../server/remember');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('只记忆带端口的无线地址', () => {
  remember.add('10.10.10.107:5555');
  remember.add('10.10.10.108');
  remember.add('');
  assert.deepStrictEqual(remember.list(), ['10.10.10.107:5555']);
});

test('去重并写盘', () => {
  remember.add('10.10.10.107:5555');
  remember.add('10.10.10.109:5555');
  assert.deepStrictEqual(remember.list().sort(), ['10.10.10.107:5555', '10.10.10.109:5555']);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'wireless.json'), 'utf8'));
  assert.deepStrictEqual(onDisk.sort(), ['10.10.10.107:5555', '10.10.10.109:5555']);
});

test('remove 只删指定项', () => {
  remember.remove('10.10.10.107:5555');
  assert.deepStrictEqual(remember.list(), ['10.10.10.109:5555']);
});
