import assert from 'node:assert/strict';
import test from 'node:test';
import { cod23, officeNav, officePro } from './advanced-presets.ts';
import { HID } from '../input/keys.ts';
import { decodeShare, encodeShare } from './storage.ts';
import type { El } from './types.ts';

const viewportSizes = [[640, 320], [744, 312], [844, 390], [1024, 600]] as const;
const presets = [cod23, officePro, officeNav];

function bounds(el: El, width: number, height: number) {
  const left = Math.max(4, Math.min(width - el.w - 4, el.x * width - el.w / 2));
  const top = Math.max(4, Math.min(height - el.h - 4, el.y * height - el.h / 2));
  return { left, top, right: left + el.w, bottom: top + el.h };
}

test('advanced layouts keep touch targets separate in short landscape viewports', () => {
  for (const { els, name } of presets) {
    assert.equal(new Set(els.map((el) => el.id)).size, els.length);
    for (const [width, height] of viewportSizes) {
      for (const [index, el] of els.entries()) {
        const a = bounds(el, width, height);
        assert.ok(a.top >= 64 && a.bottom < height, `${name}: ${el.label} needs more vertical room`);
        for (const other of els.slice(index + 1)) {
          const b = bounds(other, width, height);
          const overlaps = Math.max(a.left, b.left) < Math.min(a.right, b.right) && Math.max(a.top, b.top) < Math.min(a.bottom, b.bottom);
          assert.ok(!overlaps, `${name}: ${el.label} overlaps ${other.label} at ${width}×${height}`);
        }
      }
    }
  }
});

test('office includes all 26 literal letters and all presets use supported codes', async () => {
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    assert.ok(officePro.els.some((el) => el.codes?.length === 1 && el.codes[0] === `Key${letter}`), letter);
  }
  for (const preset of presets) {
    const els = preset.els.filter((el) => el.k !== 'switch');
    for (const { codes } of els) {
      for (const code of codes ?? []) assert.ok(code in HID || /^Mouse[01]$/.test(code), code);
    }
    const imported = await decodeShare(await encodeShare({ ...preset, els }));
    assert.deepEqual(imported.els.map((el) => el.codes), els.map((el) => el.codes));
  }
});
