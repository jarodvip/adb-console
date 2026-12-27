'use strict';

/**
 * 可选访问令牌（ADBMON_TOKEN）与只读模式（ADBMON_READONLY）。
 * 未设置 token 时 hasValidToken 恒为真，行为与旧版本完全一致；
 * 令牌比较用 timingSafeEqual，避免逐字节比较的时序侧信道。
 */

const crypto = require('node:crypto');

const COOKIE_NAME = 'adbmon_token';
const COOKIE_MAX_AGE = 31536000; // 1 年

function tokenOf(env = process.env) {
  return String(env.ADBMON_TOKEN || '').trim();
}

function isReadonly(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.ADBMON_READONLY || '').trim());
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a == null ? '' : a));
  const bb = Buffer.from(String(b == null ? '' : b));
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/** 从 Cookie 头取 adbmon_token（URL 编码存储） */
function cookieToken(req) {
  const raw = String((req && req.headers && req.headers.cookie) || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== COOKIE_NAME) continue;
    const value = part.slice(i + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return '';
}

/**
 * 取请求里的令牌，优先级：Authorization: Bearer → ?token= → cookie。
 * WS 握手时没有 Express 的 req.query，改为从 req.url 解析。
 */
function requestToken(req) {
  if (!req) return '';
  const h = String((req.headers && req.headers.authorization) || '');
  if (/^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  let q = req.query && typeof req.query.token === 'string' ? req.query.token : '';
  if (!q && typeof req.url === 'string') {
    const i = req.url.indexOf('?');
    if (i >= 0) q = new URLSearchParams(req.url.slice(i + 1)).get('token') || '';
  }
  if (q) return String(q);
  return cookieToken(req);
}

/** 未配置 token 时一律放行（兼容旧行为） */
function hasValidToken(req, token) {
  if (!token) return true;
  return safeEqual(requestToken(req), token);
}

/** ?token= 认证通过后下发 cookie，后续 <img>/下载直链不用再拼 token */
function cookieHeader(token) {
  // HttpOnly：令牌不被页面脚本读取，降低 XSS 时被直接窃走的风险
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax`;
}

function clearCookieHeader() {
  return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
}

function isReadOnlyMethod(method) {
  const m = String(method || 'GET').toUpperCase();
  return m === 'GET' || m === 'HEAD' || m === 'OPTIONS';
}

module.exports = {
  COOKIE_NAME,
  tokenOf,
  isReadonly,
  safeEqual,
  requestToken,
  hasValidToken,
  cookieHeader,
  clearCookieHeader,
  isReadOnlyMethod,
};
