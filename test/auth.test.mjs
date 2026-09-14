import test from 'node:test';
import assert from 'node:assert/strict';
import { createPkcePair, parseLoginResult } from '../auth.mjs';

test('PKCE pairs use URL-safe SHA-256 challenges', () => {
  const pair = createPkcePair();
  assert.match(pair.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pair.challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(pair.verifier, pair.challenge);
});

test('manual login accepts callback URLs and bare codes', () => {
  assert.equal(parseLoginResult('jacq://callback?code=abc_DEF-123'), 'abc_DEF-123');
  assert.equal(parseLoginResult('abc_DEF-123'), 'abc_DEF-123');
});

test('manual login accepts encoded, embedded, and JSON results', () => {
  assert.equal(
    parseLoginResult('jacq%3A%2F%2Fcallback%3Fcode%3Dencoded-123'),
    'encoded-123'
  );
  assert.equal(
    parseLoginResult('Browser could not open jacq://callback?code=embedded-123. Copy this URL.'),
    'embedded-123'
  );
  assert.equal(parseLoginResult('{"code":"json-12345"}'), 'json-12345');
});

test('manual login explains that the approval page is not the result', () => {
  assert.throws(
    () => parseLoginResult(
      'https://app.relace.ai/auth/device?callback=jacq://callback&challenge=challenge&deviceId=device'
    ),
    /approval-page URL, not its authorization result/
  );
});

test('manual login surfaces callback denial', () => {
  assert.throws(() => parseLoginResult('jacq://callback?error=access_denied'), /Login was denied/);
});
