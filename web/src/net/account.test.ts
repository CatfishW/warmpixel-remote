import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNT_USER_RE, apiBases } from './account.ts';

test('account username regex matches server rules', () => {
  assert.equal(ACCOUNT_USER_RE.test('abc'), true);
  assert.equal(ACCOUNT_USER_RE.test('user_1@warmpix.com'), true);
  assert.equal(ACCOUNT_USER_RE.test('ab'), false);
  assert.equal(ACCOUNT_USER_RE.test('bad name'), false);
});

test('apiBases falls back across public regions but isolates private servers', () => {
  const pub = apiBases('https://8.137.174.59:26421/wpr');
  assert.equal(pub[0], 'https://8.137.174.59:26421/wpr');
  assert.ok(pub.includes('https://remote.warmpix.com'));

  const priv = apiBases('https://selfhosted.example.com/wpr');
  assert.deepEqual(priv, ['https://selfhosted.example.com/wpr']);
});
