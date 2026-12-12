import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickIce, selectRegion } from './signal.ts';

test('a verified near region supplies TURN, distant STUN and failure fallback survive', () => {
  const ice=['far','near'].map(relay=>({relay,urls:[`stun:${relay}.example`,`turn:${relay}.example`],username:'test',credential:'test'}));
  assert.deepEqual(pickIce(ice,[{relay:'near',ms:35}]).map(s=>s.urls),[ice[1].urls,[ice[0].urls[0]]]);
  assert.deepEqual(pickIce(ice,[]).map(s=>s.urls),ice.map(s=>s.urls));
});

test('direct-first keeps Chengdu UDP and permits a single registered TURN region', () => {
  const ice = ['us-east', 'cn-cd'].map(relay => ({
    relay, urls: [`stun:${relay}.example`, `turn:${relay}.example?transport=udp`, `turn:${relay}.example?transport=tcp`],
    username: relay, credential: 'test'
  }));
  const auto = pickIce(ice, [{ relay: 'us-east', ms: 15 }], true);
  assert.deepEqual(auto[1].urls, ice[1].urls.slice(0, 2));
  assert.equal(auto[1].credential, 'test');
  const region = selectRegion(ice, 'cn-cd');
  assert.equal(region[0].username, 'cn-cd');
  assert.deepEqual(region[1].urls, [ice[0].urls[0]]);
  assert.deepEqual(selectRegion(ice, 'unknown'), ice);
});

test('choosing a system relay is one-shot and cannot inject a URL', async () => {
  const { routeFor } = await import('./relay-route.ts');
  const { defaultRelays } = await import('./turn.ts');
  const cfg = defaultRelays(), signal = new AbortController().signal;
  const ice = ['us-east','cn-cd'].map(relay => ({relay, urls:[`turn:${relay}.example`], username:'test', credential:'test'}));
  const route = await routeFor(cfg, ice, signal, 'cn-cd');
  assert.equal(route.force, true);
  assert.deepEqual(route.servers.map(s => s.urls), [['turn:cn-cd.example:3478']]);
  assert.equal((await routeFor(cfg, ice, signal)).force, false);
  await assert.rejects(routeFor(cfg, ice, signal, 'turn:other.example'));
});
