import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PictureWatch } from './video-settings.ts';

test('picture watcher asks for a missing first frame and backs off', () => {
  const w=new PictureWatch(); w.reset(0);
  assert.equal(w.update(1000,0,false,false,true),false);
  assert.equal(w.update(2000,0,false,false,true),true);
  assert.equal(w.update(3000,0,false,false,true),false);
  assert.equal(w.update(4000,0,false,false,true),true);
  assert.equal(w.update(5000,1,true,true,true),false);
  assert.equal(w.state,'moving');
});
test('an unchanged desktop gets one liveness probe until it changes', () => {
  const w=new PictureWatch(); w.reset(0);w.update(1000,60,true,true,true);
  for(let t=2;t<=12;t++){assert.equal(w.update(t*1000,0,false,false,true),false);}
  assert.equal(w.state,'quiet');assert.equal(w.update(13000,0,false,false,true),true);
  w.update(14000,1,true,true,true);
  assert.equal(w.update(35000,0,false,false,true),false);
  w.activity(35900);assert.equal(w.update(36000,0,false,false,true),true);
  assert.equal(w.update(39000,0,false,false,false),false);
});
