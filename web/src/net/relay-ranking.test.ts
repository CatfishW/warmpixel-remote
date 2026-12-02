import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickIce } from './signal.ts';

test('a verified near region supplies TURN, distant STUN and failure fallback survive', () => {
  const ice=['far','near'].map(relay=>({relay,urls:[`stun:${relay}.example`,`turn:${relay}.example`],username:'test',credential:'test'}));
  assert.deepEqual(pickIce(ice,[{relay:'near',ms:35}]).map(s=>s.urls),[ice[1].urls,[ice[0].urls[0]]]);
  assert.deepEqual(pickIce(ice,[]).map(s=>s.urls),ice.map(s=>s.urls));
});
