import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStartNavigation } from '../src/startNavigation.ts';

function setup() {
  let now = 0;
  let hash = 'calendar', changed;
  const opened = [];
  const gate = createStartNavigation({ now: () => now, current: () => hash, listen: (f) => { changed = f; return () => {}; }, open: (id) => opened.push(id) });
  return { gate, opened, advance: (ms) => { now += ms; }, move: (h) => { hash = h; changed(); } };
}
test('missing navigate notification is completed from the start response, once', async () => {
  const { gate, opened } = setup();
  let resolve, calls = 0;
  const start = () => { calls++; return new Promise((r) => resolve = r); };
  const first = gate.run(start), second = gate.run(start);
  await Promise.resolve();
  resolve({ id: 'recording' });
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.deepEqual(opened, ['recording']);
});
test('leaving and returning does not pull the user back; delayed notifications are ignored while pending', async () => {
  const { gate, opened, move } = setup();
  let resolve;
  const task = gate.run(() => new Promise((r) => resolve = r));
  await Promise.resolve();
  move('home'); move('calendar');
  assert.equal(gate.acceptsNotification(), false);
  resolve({ id: 'recording' }); await task;
  assert.deepEqual(opened, []);
});
test('immediate navigate notification suppresses the response fallback', async () => {
  const { gate, opened, move } = setup();
  await gate.run(async () => { assert.equal(gate.acceptsNotification(), true); move('meeting'); return { id: 'recording' }; });
  assert.deepEqual(opened, []);
});
test('a failed start releases the guard', async () => {
  const { gate, opened } = setup();
  await assert.rejects(gate.run(async () => { throw Error('failed'); }));
  await gate.run(async () => ({ id: 'retry' }));
  assert.deepEqual(opened, ['retry']);
});

test('cancelled consent is a successful no-op and releases the guard', async () => {
  const { gate, opened } = setup();
  assert.equal(await gate.run(async () => null), null);
  assert.deepEqual(opened, []);
  await gate.run(async () => ({ id: 'retry' }));
  assert.deepEqual(opened, ['retry']);
});
test('start navigation arriving after completion cannot pull the user back', async () => {
  const { gate, move } = setup();
  let resolve;
  const task = gate.run(() => new Promise((r) => resolve = r));
  await Promise.resolve();
  move('settings');
  resolve({ id: 'recording' });
  await task;
  assert.equal(gate.acceptsNotification("recording"), false);
});

test('a different meeting started from the top-right notification can navigate after completion', async () => {
  const { gate, opened, move } = setup();
  await gate.run(async () => ({ id: 'first' }));
  move('settings');
  assert.equal(gate.acceptsNotification('second'), true);
  // App opens the destination when the fromStart notification is accepted.
  if (gate.acceptsNotification('second')) opened.push('second');
  assert.deepEqual(opened, ['first', 'second']);
});
test('delayed same-ID notifications expire and explicit starts reset suppression', async () => {
  const { gate, advance } = setup();
  await gate.run(async () => ({ id: 'recording' }));
  assert.equal(gate.acceptsNotification('recording'), false);
  assert.equal(gate.acceptsNotification(), true);
  advance(3000);
  assert.equal(gate.acceptsNotification('recording'), true);
  await gate.run(async () => ({ id: 'recording' }));
  await gate.run(async () => {
    assert.equal(gate.acceptsNotification('recording'), true);
    return null;
  });
  assert.equal(gate.acceptsNotification('recording'), true);
});

test('run notifications protect one stale fetch, then accept confirmed state without idle polling', async () => {
  const { readFileSync } = await import('node:fs');
  const { createRequire } = await import('node:module');
  const { runInNewContext } = await import('node:vm');
  const require = createRequire(import.meta.url);
  const ts = require('typescript');
  const handlers = new Map(), timers = new Map();
  let effect, rendered, calls = 0, timerId = 0;
  let state = 'starting', status = 'active';
  const detail = () => ({ meeting: { id: 'meeting', status }, runs: [{ id: 'run', state }] });
  const react = {
    useState: () => [null, (value) => { if (value?.runs) rendered = value; }],
    useCallback: (f) => f,
    useEffect: (f) => { effect ??= f; }, // 最初の effect が会議の読み込み
    useLayoutEffect: (f) => f(),
  };
  const api = {
    webLiveMeeting: async () => 'meeting',
    getMeeting: async () => { calls++; return detail(); },
  };
  const exports = {};
  const source = readFileSync(new URL('../src/screens/MeetingScreen.tsx', import.meta.url), 'utf8');
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    exports,
    require: (name) => name === 'react' ? react : name === '../api' ? {
      api, errorMessage: String, on: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name); },
    } : { jsx: () => null, jsxs: () => null },
    setTimeout: (fn) => { timers.set(++timerId, fn); return timerId; },
    clearTimeout: (id) => timers.delete(id), Date,
  });
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  exports.MeetingScreen({ id: 'meeting' });
  const cleanup = effect();
  await flush();
  handlers.get('run_state')({ meetingId: 'meeting', run: { id: 'run', state: 'running' } });
  await flush();
  assert.equal(rendered.runs[0].state, 'running');
  state = 'degraded';
  const next = [...timers.values()][0];
  assert.ok(next, 'notification schedules a confirming fetch');
  timers.clear(); next(); await flush();
  assert.equal(rendered.runs[0].state, 'degraded');
  assert.equal(timers.size, 0, 'normal running state does not keep polling');
  status = 'ended';
  handlers.get('meeting_changed')({ meetingId: 'meeting' });
  await flush();
  assert.equal(timers.size, 0, 'ended meetings do not keep polling');
  assert.equal(calls, 4);
  cleanup();
  assert.equal(handlers.size, 0);
});
