import test from 'node:test';
import assert from 'node:assert/strict';
import { originMatches } from './csrf.ts';

test('same-origin comparison requires exact scheme, host and port', () => {
  assert.equal(originMatches('https://pos.example.com', 'https://pos.example.com'), true);
  assert.equal(originMatches('http://pos.example.com', 'https://pos.example.com'), false);
  assert.equal(originMatches('https://evil.example.com', 'https://pos.example.com'), false);
  assert.equal(originMatches('https://pos.example.com:444', 'https://pos.example.com'), false);
});

test('rejects missing, opaque, malformed and path-bearing origins', () => {
  assert.equal(originMatches(undefined, 'https://pos.example.com'), false);
  assert.equal(originMatches('null', 'https://pos.example.com'), false);
  assert.equal(originMatches('not-a-url', 'https://pos.example.com'), false);
  assert.equal(originMatches('https://pos.example.com/path', 'https://pos.example.com'), false);
});
