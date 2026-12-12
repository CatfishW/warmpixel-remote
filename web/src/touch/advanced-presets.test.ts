import assert from 'node:assert/strict';
import test from 'node:test';
import { cod23, macFull, macPro, officeNav, officePro, uuMacShot, winPro } from './advanced-presets.ts';
import { PRESETS } from './presets.ts';
import { HID } from '../input/keys.ts';
import { decodeShare, encodeShare } from './storage.ts';
import { MOUSE_CODES, wheelSliceIndex, type El } from './types.ts';

const viewportSizes = [[640, 320], [744, 312], [844, 390], [1024, 600]] as const;
const legacyPresets = [cod23, officePro, officeNav];
const uuStrictPresets = [macPro, macFull, winPro];

function bounds(el: El, width: number, height: number) {
  const left = Math.max(4, Math.min(width - el.w - 4, el.x * width - el.w / 2));
  const top = Math.max(4, Math.min(height - el.h - 4, el.y * height - el.h / 2));
  return { left, top, right: left + el.w, bottom: top + el.h };
}

test('advanced layouts keep touch targets separate in short landscape viewports', () => {
  for (const { els, name } of legacyPresets) {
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

test('UU-style office presets avoid overlaps and clear the right quick rail on landscape phones', () => {
  const phoneLandscapes = [[640, 320], [744, 312], [844, 390], [915, 412], [1024, 465], [1024, 600]] as const;
  for (const { els, name } of uuStrictPresets) {
    assert.equal(new Set(els.map((el) => el.id)).size, els.length);
    for (const [width, height] of phoneLandscapes) {
      for (const [index, el] of els.entries()) {
        const a = bounds(el, width, height);
        assert.ok(a.top >= 4 && a.bottom <= height - 4, `${name}: ${el.id} vertical bounds at ${width}×${height}`);
        // Right quick rail occupies ~60px on phone landscapes >= 744px wide
        if (width >= 744) {
          assert.ok(a.right <= width - 60, `${name}: ${el.id} intrudes into right rail (${a.right} > ${width - 60}) at ${width}×${height}`);
        }
        for (const other of els.slice(index + 1)) {
          const b = bounds(other, width, height);
          const overlaps = Math.max(a.left, b.left) < Math.min(a.right, b.right) && Math.max(a.top, b.top) < Math.min(a.bottom, b.bottom);
          assert.ok(!overlaps, `${name}: ${el.id}(${el.label || el.k}) overlaps ${other.id}(${other.label || other.k}) at ${width}×${height}`);
        }
      }
    }
  }
});

test('built-in screenshot preset preserves all key bindings, macros, mouse/scroll icons and clears the right rail', async () => {
  assert.equal(new Set(uuMacShot.els.map((el) => el.id)).size, uuMacShot.els.length);
  const labels = new Set(uuMacShot.els.map((e) => e.label).filter(Boolean));
  for (const mustHave of ['Esc', '所有桌面', '切览', 'Space', 'Shift', 'Tab', 'Cmd', 'Opt', 'Ctrl', '关窗', '录屏', '内存', 'Fn', 'Del', '截图4', '截图3', '12345', ';qw', 'Back', 'Enter', 'hp']) {
    assert.ok(labels.has(mustHave), `missing screenshot key ${mustHave}`);
  }
  assert.ok(uuMacShot.els.some((e) => e.codes?.[0] === 'Mouse0'));
  assert.ok(uuMacShot.els.some((e) => e.codes?.[0] === 'Mouse1'));
  assert.ok(uuMacShot.els.some((e) => e.codes?.[0] === 'Mouse2'));
  assert.ok(uuMacShot.els.some((e) => e.codes?.[0] === 'WheelUp'));
  assert.ok(uuMacShot.els.some((e) => e.codes?.[0] === 'WheelDown'));
  assert.ok(uuMacShot.els.some((e) => e.k === 'dpad'));
  assert.ok(uuMacShot.els.some((e) => e.k === 'action' && e.act === 'zoom'));
  assert.ok(uuMacShot.els.some((e) => e.k === 'action' && e.act === 'keyboard'));
  assert.ok(uuMacShot.els.some((e) => e.k === 'action' && e.act === 'peek'));

  // At 1024×465 (the screenshot aspect), nothing should collide with the 60px right quick rail
  for (const el of uuMacShot.els) {
    const a = bounds(el, 1024, 465);
    assert.ok(a.right <= 1024 - 62, `uuMacShot: ${el.id} overlaps right rail (${a.right})`);
  }
});

test('office includes all 26 literal letters and all presets use supported codes & round-trip WPK1 share codes', async () => {
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    assert.ok(officePro.els.some((el) => el.codes?.length === 1 && el.codes[0] === `Key${letter}`), letter);
  }
  const validCode = (c: string) => c in HID || MOUSE_CODES.includes(c);
  for (const preset of PRESETS) {
    for (const el of preset.els) {
      for (const code of el.codes ?? []) assert.ok(validCode(code), `${preset.id}: unsupported code ${code}`);
      for (const item of el.items ?? []) {
        for (const code of item.codes ?? []) assert.ok(validCode(code), `${preset.id}: unsupported folder code ${code}`);
      }
    }
    const share = await encodeShare(preset);
    assert.ok(share.startsWith('WPK1-'));
    const imported = await decodeShare(share);
    assert.equal(imported.els.length, preset.els.length, preset.id);
    assert.deepEqual(imported.els.map((e) => e.k), preset.els.map((e) => e.k), preset.id);
    assert.deepEqual(imported.els.map((e) => e.codes), preset.els.map((e) => e.codes), preset.id);
    assert.deepEqual(imported.els.map((e) => e.act), preset.els.map((e) => e.act), preset.id);
    assert.deepEqual(imported.els.map((e) => e.fstyle), preset.els.map((e) => e.fstyle), preset.id);
    assert.deepEqual(
      imported.els.map((e) => e.items?.map((i) => ({ label: i.label, codes: i.codes, steps: i.steps, act: i.act }))),
      preset.els.map((e) => e.items?.map((i) => ({ label: i.label, codes: i.codes, steps: i.steps, act: i.act }))),
      preset.id,
    );
  }
});

test('radial wheel slice geometry maps top/right/bottom/left vectors accurately', () => {
  assert.equal(wheelSliceIndex(0, 0, 6), -1);
  assert.equal(wheelSliceIndex(0, -50, 6), 0); // top
  assert.equal(wheelSliceIndex(50, -25, 6), 1); // top-right
  assert.equal(wheelSliceIndex(50, 25, 6), 2); // bottom-right
  assert.equal(wheelSliceIndex(0, 50, 6), 3); // bottom
  assert.equal(wheelSliceIndex(-50, 25, 6), 4); // bottom-left
  assert.equal(wheelSliceIndex(-50, -25, 6), 5); // top-left
});
