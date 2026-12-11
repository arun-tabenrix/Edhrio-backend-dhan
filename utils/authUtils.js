'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const ACCESS_TOKEN_EXPIRES_IN = process.env.JWT_ACCESS_EXPIRES_IN || '30m';
const REFRESH_TOKEN_EXPIRES_IN = process.env.JWT_REFRESH_EXPIRES_IN || '30m';
const REFRESH_COOKIE_NAME = 'refreshToken';

function parseDurationToMs(value, fallbackMs = 30 * 60 * 1000) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value * 1000;
  }
  const str = String(value || '').trim();
  if (!str) return fallbackMs;
  if (/^\d+$/.test(str)) {
    return Number(str) * 1000;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)$/i.exec(str);
  if (!match) return fallbackMs;

  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    w: 7 * 24 * 60 * 60 * 1000,
  };
  return Math.round(amount * (multipliers[unit] || 1000));
}

let warnedMissingRefreshSecret = false;

function getAccessSecret() {
  const secret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_ACCESS_SECRET (or JWT_SECRET) is not configured.');
  }
  return secret;
}

function getRefreshSecret() {
  if (process.env.JWT_REFRESH_SECRET) {
    return process.env.JWT_REFRESH_SECRET;
  }
  const baseSecret = process.env.JWT_SECRET;
  if (!baseSecret) {
    throw new Error('JWT_REFRESH_SECRET (or JWT_SECRET) is not configured.');
  }
  if (!warnedMissingRefreshSecret) {
    warnedMissingRefreshSecret = true;
    console.warn('[Auth] JWT_REFRESH_SECRET is not set; using derived secret from JWT_SECRET. Set JWT_REFRESH_SECRET explicitly in production.');
  }
  return `${baseSecret}:refresh`;
}

/**
 * Validates password strength:
 * - Must be more than 8 characters (minimum 9 characters)
 * - Must include at least one alphabet letter
 * - Must include at least one uppercase letter
 * - Must include at least one number
 * - Must include at least one special character
 */
function validatePasswordStrength(password) {
  if (typeof password !== 'string' || password.length === 0) {
    return { valid: false, message: 'Password is required.', errors: ['Password is required.'] };
  }

  const errors = [];
  if (password.length <= 8) {
    errors.push('Password must be more than 8 characters (at least 9 characters).');
  }
  if (!/[A-Za-z]/.test(password)) {
    errors.push('Password must include at least one alphabet letter.');
  }
  if (!/[A-Z]/.test(password)) {
    errors.push('Password must include at least one uppercase letter.');
  }
  if (!/[0-9]/.test(password)) {
    errors.push('Password must include at least one number.');
  }
  if (!/[^A-Za-z0-9\s]/.test(password)) {
    errors.push('Password must include at least one special character.');
  }

  if (errors.length > 0) {
    return {
      valid: false,
      message: errors[0],
      errors,
    };
  }

  return { valid: true, message: null, errors: [] };
}

function signAccessToken(user) {
  const userId = String(user.id);
  return jwt.sign(
    { id: userId, sub: userId, type: 'access' },
    getAccessSecret(),
    { expiresIn: ACCESS_TOKEN_EXPIRES_IN }
  );
}

function signRefreshToken(user) {
  const userId = String(user.id);
  return jwt.sign(
    { id: userId, sub: userId, type: 'refresh', jti: crypto.randomUUID() },
    getRefreshSecret(),
    { expiresIn: REFRESH_TOKEN_EXPIRES_IN }
  );
}

function verifyAccessToken(token) {
  const decoded = jwt.verify(token, getAccessSecret());
  if (decoded.type && decoded.type !== 'access') {
    const err = new Error('Invalid token type.');
    err.name = 'JsonWebTokenError';
    throw err;
  }
  const userId = decoded.id || decoded.sub;
  if (!userId) {
    const err = new Error('Token subject is missing.');
    err.name = 'JsonWebTokenError';
    throw err;
  }
  return { ...decoded, id: String(userId) };
}

function verifyRefreshToken(token) {
  const decoded = jwt.verify(token, getRefreshSecret());
  if (decoded.type !== 'refresh') {
    const err = new Error('Invalid refresh token type.');
    err.name = 'JsonWebTokenError';
    throw err;
  }
  const userId = decoded.id || decoded.sub;
  if (!userId) {
    const err = new Error('Refresh token subject is missing.');
    err.name = 'JsonWebTokenError';
    throw err;
  }
  return { ...decoded, id: String(userId) };
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function safeEqualHash(hashA, hashB) {
  if (!hashA || !hashB) return false;
  const bufA = Buffer.from(String(hashA), 'utf8');
  const bufB = Buffer.from(String(hashB), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;

  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(val);
    } catch (_) {
      cookies[key] = val;
    }
  }
  return cookies;
}

function getRefreshCookieOptions() {
  const isProd = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: process.env.COOKIE_SAME_SITE || (isProd ? 'none' : 'lax'),
    path: '/auth',
    maxAge: parseDurationToMs(REFRESH_TOKEN_EXPIRES_IN, 30 * 60 * 1000),
  };
}

function setRefreshCookie(res, refreshToken) {
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, getRefreshCookieOptions());
}

function clearRefreshCookie(res) {
  const opts = getRefreshCookieOptions();
  delete opts.maxAge;
  res.clearCookie(REFRESH_COOKIE_NAME, opts);
}

function extractRefreshToken(req) {
  const cookies = parseCookies(req.headers?.cookie);
  return req.body?.refreshToken || cookies[REFRESH_COOKIE_NAME] || req.headers?.['x-refresh-token'] || null;
}

module.exports = {
  ACCESS_TOKEN_EXPIRES_IN,
  REFRESH_TOKEN_EXPIRES_IN,
  REFRESH_COOKIE_NAME,
  validatePasswordStrength,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  hashToken,
  safeEqualHash,
  setRefreshCookie,
  clearRefreshCookie,
  extractRefreshToken,
};
