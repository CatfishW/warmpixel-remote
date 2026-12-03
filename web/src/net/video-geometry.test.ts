import test from 'node:test';
import assert from 'node:assert/strict';
import { pictureRect } from './video-geometry.ts';

test('ultrawide source keeps its aspect ratio and cropped pointer coordinates', () => {
  const frame = { left: 10, top: 20, width: 1200, height: 900 };
  assert.deepEqual(pictureRect(frame, 2400, 900, 'fit'), { x: 10, y: 245, w: 1200, h: 450 });
  const crop = pictureRect(frame, 2400, 900, 'cover');
  assert.deepEqual(crop, { x: -590, y: 20, w: 2400, h: 900 });
  assert.equal((frame.left - crop.x) / crop.w, 0.25);
  assert.deepEqual(pictureRect(frame, 2400, 900, 'stretch'), { x: 10, y: 20, w: 1200, h: 900 });
});
