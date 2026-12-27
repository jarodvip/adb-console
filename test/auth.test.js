'use strict';

const test = require('node:test');
const assert = require('node:assert');

const auth = require('../server/auth');

test('tokenOf / isReadonly 解析环境变量', () => {
  assert.equal(auth.tokenOf({}), '');
  assert.equal(auth.tokenOf({ ADBMON_TOKEN: '  s3cret  ' }), 's3cret');
  for (const v of ['1', 'true', 'YES', 'on']) assert.equal(auth.isReadonly({ ADBMON_READONLY: v }), true, v);
  for (const v of ['', '0', 'false', 'off']) assert.equal(auth.isReadonly({ ADBMON_READONLY: v }), false, v);
});

test('safeEqual：相等才通过，长度不同 / 空值不通过', () => {
  assert.equal(auth.safeEqual('abc123', 'abc123'), true);
  assert.equal(auth.safeEqual('abc124', 'abc123'), false);
  assert.equal(auth.safeEqual('abc', 'abc123'), false);
  assert.equal(auth.safeEqual('', ''), false);
  assert.equal(auth.safeEqual(null, 'x'), false);
});

test('requestToken 优先级：Bearer → ?token= → cookie', () => {
  const both = {
    headers: { authorization: 'Bearer from-header', cookie: 'a=1; adbmon_token=from-cookie' },
    query: { token: 'from-query' },
  };
  assert.equal(auth.requestToken(both), 'from-header');

  const queryFirst = { headers: { cookie: 'adbmon_token=from-cookie' }, query: { token: 'from-query' } };
  assert.equal(auth.requestToken(queryFirst), 'from-query');

  assert.equal(auth.requestToken({ headers: { cookie: 'a=1; adbmon_token=%E4%B8%AD' } }), '中');
  assert.equal(auth.requestToken({ headers: {} }), '');
});

test('WS 握手：没有 query 对象时从 req.url 解析 token', () => {
  assert.equal(auth.requestToken({ url: '/ws?token=abc', headers: {} }), 'abc');
  assert.equal(auth.requestToken({ url: '/ws', headers: { cookie: 'adbmon_token=cookie-token' } }), 'cookie-token');
});

test('hasValidToken：未配置 token 一律放行；配置后严格比对', () => {
  const plain = { headers: {}, url: '/x' };
  assert.equal(auth.hasValidToken(plain, ''), true);
  assert.equal(auth.hasValidToken(plain, 's3cret'), false);
  assert.equal(auth.hasValidToken({ headers: { authorization: 'Bearer s3cret' }, url: '/x' }, 's3cret'), true);
  assert.equal(auth.hasValidToken({ headers: { authorization: 'Bearer wrong' }, url: '/x' }, 's3cret'), false);
});

test('cookie 头与只读方法判定', () => {
  assert.match(auth.cookieHeader('a b'), /^adbmon_token=a%20b; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
  assert.match(auth.clearCookieHeader(), /Max-Age=0/);
  assert.equal(auth.isReadOnlyMethod('GET'), true);
  assert.equal(auth.isReadOnlyMethod('HEAD'), true);
  assert.equal(auth.isReadOnlyMethod('OPTIONS'), true);
  assert.equal(auth.isReadOnlyMethod('POST'), false);
  assert.equal(auth.isReadOnlyMethod('PUT'), false);
  assert.equal(auth.isReadOnlyMethod('delete'), false);
});
