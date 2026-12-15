// node --test scripts/music-player.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';

const { outputFiles } = await build({ entryPoints: ['src/scripts/jukebox.ts'], bundle: true,
  write: false, format: 'iife', globalName: 'player', platform: 'browser', target: 'es2022' });
const flush = () => new Promise(resolve => setImmediate(resolve));
const song = (id = '65528', expectedDuration = 285) => ({ songId: id, urlId: id, lyricId: id,
  source: 'netease', title: 'song', artist: 'artist', expectedDuration });
const relay = 'https://api.injahow.cn/test';
const official = 'https://m1.music.126.net/test.mp3';
const links = via => via === 'official' ? { url: official } : { url: relay, via: 'relay' };

class AudioStub extends EventTarget {
  paused = true;
  src = '';
  currentTime = 0;
  emit(event) { this.dispatchEvent(new Event(event)); }
  getAttribute(name) { return this[name]; }
  setAttribute(name, value) { this.load(); this[name] = value; }
  removeAttribute(name) { this[name] = ''; }
  load() {
    this.error = null;
    this.ended = false;
    this.duration = NaN;
    this.currentTime = this.readyState = 0;
  }
  async play() { this.paused = false; this.emit('play'); }
  pause() { this.paused = true; this.emit('pause'); }
  fail() { this.error = { code: 2 }; this.emit('error'); }
  ready(seconds) {
    this.duration = seconds;
    this.readyState = 1;
    this.emit('durationchange');
    this.emit('loadedmetadata');
    this.readyState = 4;
    this.emit('canplay');
  }
  end(seconds) {
    this.currentTime = seconds;
    this.ended = true;
    this.pause();
    this.emit('ended');
  }
}

function setup(respond = links) {
  const calls = [];
  const timers = new Set();
  const p = runInNewContext(outputFiles[0].text + '\nplayer', {
    window: { addEventListener() {} }, document: { querySelector() {} },
    requestAnimationFrame: () => 1, location: { origin: 'https://example.test' }, URL,
    AbortController, AbortSignal,
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    async fetch(url) {
      if (!url.pathname.endsWith('/url')) return Response.json({});
      const via = url.searchParams.get('via');
      calls.push(via);
      return Response.json(respond(via));
    },
  });
  const a = new AudioStub();
  p.init(a);
  const expire = () => { for (const fn of [...timers]) { timers.delete(fn); fn(); } };
  return { p, a, calls, expire };
}

test('use the local recording for its exact original ID only', () => {
  const { p } = setup();
  assert.equal(p.add(song('28403111')), 0);
  assert.notEqual(p.add(song('30039341')), 0);
  assert.notEqual(p.add(song('1820314965')), 0);
});

test('direct first, relay after errors, resume without reusing expired links', async () => {
  const { a, p, calls } = setup();
  p.load(p.add(song()), true);
  assert.equal(a.src, 'https://music.163.com/song/media/outer/url?id=65528');
  assert.equal(calls.length, 0);
  for (const [position, target] of [[73, relay], [94, official]]) {
    a.ready(285);
    a.currentTime = position;
    a.fail();
    await flush();
    assert.equal(a.src, target);
    a.ready(285);
    assert.equal(a.currentTime, position);
    assert.equal(a.paused, false);
  }
  p.load(0, true);
  p.load(1, true);
  assert.match(a.src, /outer/);
});

test('30 and 45 second clips trigger a search for a full recording even on repeat one', async () => {
  const { a, p } = setup();
  p.cycleMode();
  p.load(p.add(song()), true);
  assert.equal(a.loop, false);
  a.ready(30);
  await flush();
  assert.equal(a.src, relay);
  a.ready(45);
  await flush();
  assert.equal(a.src, official);
  a.ready(285);
  assert.equal(p.playbackIssue(), null);
  assert.equal(p.dur(), 285);
  a.end(285);
  assert.equal(p.at(), 1);
  assert.equal(a.paused, false);
});

test('a genuine 30-second song and a provisional duration are not previews', async () => {
  const { a, p, calls } = setup();
  p.load(p.add(song('7', 30)), true);
  a.ready(30);
  assert.equal(p.playbackIssue(), null);
  a.end(30);
  assert.equal(p.at(), 0);
  p.load(p.add(song()), true);
  a.duration = 30;
  a.emit('durationchange');
  a.ready(285);
  await flush();
  assert.equal(calls.length, 0);
});

test('a preview is clearly flagged when the last provider cannot play', async () => {
  const { a, p, calls } = setup(via => via ? {} : links(via));
  p.load(p.add(song()), true);
  a.fail();
  await flush();
  a.ready(30);
  await flush();
  assert.equal(a.src, relay);
  a.ready(30);
  assert.equal(p.playbackIssue(), 'partial');
  assert.equal(calls.length, 2);
  a.end(30);
  assert.equal(p.at(), 0);
  assert.equal(p.playbackIssue(), null);
});

test('an early ended event resumes instead of advancing to the next track', async () => {
  const { a, p } = setup();
  p.load(p.add(song()), true);
  a.ready(285);
  a.end(52);
  await flush();
  assert.equal(a.src, relay);
  a.ready(284.9);
  assert.equal(a.currentTime, 52);
  assert.equal(a.paused, false);
});

test('pause and track changes take precedence over in-flight recovery', async () => {
  const { a, p } = setup();
  p.load(p.add(song()), true);
  a.fail();
  p.toggle();
  await flush();
  assert.equal(a.paused, true);
  p.toggle();
  a.fail();
  p.load(0, true);
  await flush();
  assert.equal(a.src, '/audio/te-bie-de-ren.mp3');
});

test('no-progress timeout is bounded, failure can be retried manually', async () => {
  const { a, p, expire } = setup(() => ({}));
  p.load(p.add(song()), true);
  a.ready(285);
  a.currentTime = 80;
  a.emit('waiting');
  expire();
  await flush();
  assert.equal(p.playbackIssue(), 'unavailable');
  p.toggle();
  a.ready(285);
  assert.equal(a.currentTime, 80);
  assert.equal(p.playbackIssue(), null);
});

test('a provisional preview label clears when more accurate MP3 timing arrives', async () => {
  const { a, p } = setup(via => via ? {} : links(via));
  p.load(p.add(song()), true);
  a.fail();
  await flush();
  a.ready(30);
  await flush();
  assert.equal(p.playbackIssue(), 'partial');
  a.duration = 285;
  a.emit('durationchange');
  assert.equal(p.playbackIssue(), null);
});

test('a provider-declared preview stays flagged without a catalog duration', async () => {
  const { a, p } = setup(() => ({ url: official, preview: true }));
  p.load(p.add(song('8', 0)), true);
  a.fail();
  await flush();
  a.ready(45);
  assert.equal(p.playbackIssue(), 'partial');
});
