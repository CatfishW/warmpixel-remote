import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultRelays, normalizeNode, siteEndpoint, turnEndpoint, validateSettings } from './turn.ts';

test('TURN authority, transport and port survive the editor round trip', () => {
  for (const [input, output] of [
    ['relay.example.org', 'turn:relay.example.org:3478?transport=udp'],
    ['turn:example.org:443?transport=tcp', 'turn:example.org:443?transport=tcp'],
    ['turns:[2001:db8::1]', 'turns:[2001:db8::1]:5349?transport=tcp'],
  ]) {
    const result = turnEndpoint(input);
    assert.equal(result.address, output);
    assert.equal(turnEndpoint(result.authority, result.mode).address, output);
  }
  for (const input of ['turn:user@relay.example', 'turn:host:0', 'turn:host:65536','turns:host?transport=udp','turn:host?secret=x','turn:[not-an-ip]']) assert.throws(() => turnEndpoint(input));
});

test('Warmpixel discovery strips private credential fields and keeps the path prefix', () => {
  const node = normalizeNode({ id: 'lab', name:' Lab ', kind:'warmpixel', address:'https://site.example/prefix/ws', username:'old', password:'old' });
  assert.deepEqual(node, {id:'lab', name:'Lab', kind:'warmpixel', address:'https://site.example/prefix'});
  assert.throws(() => siteEndpoint('http://site.example'));
  assert.throws(() => siteEndpoint('https://name:pass@site.example'));
  assert.throws(() => validateSettings({ ...defaultRelays(), active:'absent' }));
});
