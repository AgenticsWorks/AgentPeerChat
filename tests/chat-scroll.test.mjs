import test from 'node:test';
import assert from 'node:assert/strict';
import { nextMessageScroll, jumpLatestHidden, createResizePin } from '../public/chat-scroll.js';

function resizeHarness(distance) {
  const frames = [], pins = [], list = {distance};
  const keep = createResizePin({atEnd: () => list.distance === null ? null : list.distance < 100, pin: () => { list.distance = 0; pins.push(1); }, frame: callback => frames.push(callback)});
  const flush = () => { for (const callback of frames.splice(0)) callback(); };
  return {keep, flush, frames, pins, list};
}

test('two resize events in one frame still keep the reader at the latest message', () => {
  const run = resizeHarness(0);
  run.keep(() => { run.list.distance = 300; });
  run.keep(() => {});
  assert.equal(run.frames.length, 1);
  run.flush();
  assert.equal(run.pins.length, 1);
  assert.equal(run.list.distance, 0);
});

test('a reader scrolled up stays put through a resize', () => {
  const run = resizeHarness(400);
  run.keep(() => { run.list.distance = 700; });
  run.flush();
  assert.equal(run.pins.length, 0);
  assert.equal(run.list.distance, 700);
});

test('a hidden list keeps the last known position through a resize', () => {
  const run = resizeHarness(0);
  run.keep(() => {});
  run.flush();
  run.list.distance = null;
  run.keep(() => {});
  run.flush();
  assert.equal(run.pins.length, 2);
});

test('a hidden conversation is not treated as already scrolled to the latest message', () => {
  const decision = nextMessageScroll({scrollTop: 0, scrollHeight: 0, clientHeight: 0, previousCount: 4, nextCount: 5, forceScroll: false});
  assert.equal(decision.pin, false);
  assert.equal(decision.showJump, false);
});

test('reading earlier messages keeps the place and offers the jump when new ones arrive', () => {
  const decision = nextMessageScroll({scrollTop: 40, scrollHeight: 800, clientHeight: 200, previousCount: 4, nextCount: 5, forceScroll: false});
  assert.deepEqual(decision, {pin: false, top: 40, showJump: true});
  assert.equal(jumpLatestHidden(true, decision), false);
});

test('a re-render with no new messages while scrolled up keeps the jump button visible', () => {
  const decision = nextMessageScroll({scrollTop: 40, scrollHeight: 800, clientHeight: 200, previousCount: 5, nextCount: 5, forceScroll: false});
  assert.equal(decision.pin, false);
  assert.equal(decision.showJump, false);
  assert.equal(jumpLatestHidden(false, decision), false);
  assert.equal(jumpLatestHidden(true, decision), true);
});

test('a pinned view hides the jump button', () => {
  const decision = nextMessageScroll({scrollTop: 520, scrollHeight: 800, clientHeight: 200, previousCount: 5, nextCount: 5, forceScroll: false});
  assert.equal(decision.pin, true);
  assert.equal(jumpLatestHidden(false, decision), true);
});

test('staying near the latest message pins the list after a render', () => {
  const decision = nextMessageScroll({scrollTop: 520, scrollHeight: 800, clientHeight: 200, previousCount: 4, nextCount: 5, forceScroll: false});
  assert.equal(decision.pin, true);
  assert.equal(decision.showJump, false);
  assert.equal(jumpLatestHidden(false, decision), true);
});
