import { test } from 'node:test';
import assert from 'node:assert';
import { generator, hex } from './pake.ts';

const te = new TextEncoder();
test('generator matches Go vector', () => {
  const g = generator(te.encode('AB3K9Q'), te.encode('wpr1|123456789'), te.encode('0123456789abcdef'));
  assert.strictEqual(hex(g.toBytes()), '6670e38fd939d35e415a977c9b9bf644b7ba3ce1aa3feb273f40732422826c6d');
});
