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

test('text preset requests source pixels and respects a lower manual frame limit', async () => {
  const {videoRequest} = await import('./video-settings.ts');
  const prefs = {quality:'text',fps:120,maxKbps:3000,cursor:'local'} as import('../store.ts').ViewPrefs;
  assert.deepEqual(videoRequest(prefs,144,800,450,2,false,true),{w:0,h:0,fps:30,detail:true,maxKbps:3000,cursor:'embed'});
  assert.equal(videoRequest({...prefs,fps:15},144,800,450,2,false,false).fps,15);
});

test('touch auto quality bounds mobile resolution to avoid 3K IDR bursts on 4G', async () => {
  const {videoRequest} = await import('./video-settings.ts');
  const auto = {quality:'auto',fps:60,maxKbps:0,cursor:'local'} as import('../store.ts').ViewPrefs;
  const req = videoRequest(auto, 60, 430, 932, 3, true, false);
  assert.ok(req.w <= 2048 && req.h <= 2048, `expected <=2048, got ${req.w}x${req.h}`);
  const uhd = videoRequest({...auto, quality:'uhd'}, 60, 430, 932, 3, true, false);
  assert.equal(uhd.w, 3840);
});
