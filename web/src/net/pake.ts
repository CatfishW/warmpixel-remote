// Warmpixel Remote password handshake (CPace-style over ristretto255).
// Byte-for-byte compatible with internal/pake/pake.go — see that file for the spec.
import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';

const te = new TextEncoder();
const Point = ristretto255.Point;
const N = Point.Fn.ORDER;

function lp(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + b.length);
  out[0] = (b.length >> 8) & 0xff;
  out[1] = b.length & 0xff;
  out.set(b, 2);
  return out;
}

function cat(...parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const u8 = (s: string) => te.encode(s);

export function generator(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array) {
  const h = sha512(cat(u8('WPR-CPACE-v1'), lp(prs), lp(ci), lp(sid)));
  return ristretto255_hasher.deriveToCurve!(h);
}

function randomScalar(): bigint {
  const b = crypto.getRandomValues(new Uint8Array(64));
  let x = 0n;
  for (let i = 63; i >= 0; i--) x = (x << 8n) | BigInt(b[i]);
  const s = x % N;
  return s === 0n ? 1n : s;
}

export class Party {
  readonly share: Uint8Array;
  private s: bigint;
  private sid: Uint8Array;
  constructor(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array) {
    this.sid = sid;
    this.s = randomScalar();
    this.share = generator(prs, ci, sid).multiply(this.s).toBytes();
  }
  /** Session key; we are always the controller side here. */
  key(hostShare: Uint8Array): Uint8Array {
    const Y = Point.fromBytes(hostShare);
    const K = Y.multiply(this.s);
    if (K.is0()) throw new Error('pake: identity');
    const h = sha512(cat(u8('WPR-ISK-v1'), lp(this.sid), lp(K.toBytes()), lp(this.share), lp(hostShare)));
    return h.slice(0, 32);
  }
}

export const tag = (isk: Uint8Array, role: 'host' | 'ctl', yc: Uint8Array, yh: Uint8Array) =>
  hmac(sha256, isk, cat(u8(role), yc, yh));

export const bind = (isk: Uint8Array, role: 'host' | 'ctl', fingerprint: string) =>
  hmac(sha256, isk, u8('fp|' + role + '|' + fingerprint));

export function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
export const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const unhex = (s: string) => new Uint8Array(s.match(/../g)!.map((x) => parseInt(x, 16)));

/** First DTLS fingerprint in an SDP, normalised like the Go side. */
export function sdpFingerprint(sdp: string): string {
  for (const raw of sdp.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('a=fingerprint:')) return line.slice('a=fingerprint:'.length).trim().toLowerCase();
  }
  return '';
}
