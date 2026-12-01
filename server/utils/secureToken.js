'use strict';

const crypto = require('crypto');

/**
 * Shared secure-token primitives.
 * Opaque 32-byte base64url token; only the SHA-256 hash is persisted.
 */
const TOKEN_BYTE_LENGTH = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function createRawToken() {
  return crypto.randomBytes(TOKEN_BYTE_LENGTH).toString('base64url');
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken), 'utf8').digest('hex');
}

function isValidTokenFormat(rawToken) {
  return typeof rawToken === 'string' && TOKEN_PATTERN.test(rawToken);
}

module.exports = {
  TOKEN_BYTE_LENGTH,
  TOKEN_PATTERN,
  createRawToken,
  hashToken,
  isValidTokenFormat
};
