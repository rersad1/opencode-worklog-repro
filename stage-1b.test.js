import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { planPlacement, reconcileFactual, selectCoverage, startState } from './cache-aware.js';
import { buildProjection, commitProjection, coverageIndex, requestSize, validPin, validateProjection } from './context-builder.js';
import { resolveExperiment } from './experiment-profiles.js';
import { lineMapping, mapRange, stageFileDiff } from './file-diff.js';
import plugin from './index.js';
import { createMemory } from './memory.js';
import { factualFiles } from './observations.js';
import { scanFactualHistory } from './shadow-context.js';

const user = (id = 'prompt', text = 'Continue.') => ({ id, role: 'user', content: [{ type: 'text', text }] });
const prompt = user();
const assistant = (id, ...content) => ({ id, role: 'assistant', content });
const tool = (...content) => ({ role: 'tool', content });
const call = (id, name, input) => ({ type: 'tool-call', id, name, input });
const result = (id, name, value, type = 'text') => ({ type: 'tool-result', id, name, result: { type, value } });
const model = { providerID: 'openai', id: 'fixture' };
const endpoint = 'http://127.0.0.1:18104/v1';
const fixed = endpoint => ({ providerID: model.providerID, modelID: model.id, endpoint, adapter: 'fixture',
  hostVersion: '2.4.2', format: 'worklog-tail-v1', fixed: true });
const fixtureRoute = fixed(endpoint);
const defaultRuntime = { hostVersion: '2.4.2', route: () => fixtureRoute };
const event = (messages, options = {}) => ({ sessionID: 'session', model, system: [], options: {}, tools: {},
  messages: structuredClone(messages), ...options });
const config = options => resolveExperiment({ experimentProfile: 'tail-event', verifiedCarrierRoutes: [fixtureRoute], ...options });

function read(id, file, lines, start = 1) {
  const value = 'Read file ' + file + ', ' + (lines.length ? 'lines ' + start + '-' + (start + lines.length - 1) +
    '\n' + lines.map((text, i) => (start + i) + ': ' + text).join('\n') : '0 lines');
  return { call: call(id, 'read', { path: file, offset: start }), result: result(id, 'read', value) };
}
const edit = (id, file) => ({ call: call(id, 'edit', { path: file }), result: result(id, 'edit', 'Edited ' + file + ' (1 replacement)') });
const turn = (id, ...pairs) => [assistant(id, ...pairs.map(item => item.call)), tool(...pairs.map(item => item.result))];
const output = (request, id) => request.messages.flatMap(message => message.content).find(part =>
  part.type === 'tool-result' && part.id === id)?.result.value;
function suffix(request) {
  const text = request.messages.at(-1)?.content[0]?.text;
  return text?.startsWith('<worklog-working-memory>\n') ? JSON.parse(text.split('\n')[1]).files : [];
}
const ranges = (request, file) => suffix(request).find(item => item.path === file)?.ranges ?? [];

async function setup(t, options, runtime = defaultRuntime) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stage-1b-'));
  const resolved = config(options);
  const memory = createMemory(root, resolved, runtime);
  t.after(async () => {
    memory.close();
    await rm(root, { recursive: true, force: true });
  });
  async function run(messages, options) {
    const request = event(messages, options);
    const decision = await memory.context(request);
    return { request, decision };
  }
  const write = (file, text) => writeFile(path.join(root, file), Array.isArray(text) ? text.join('\n') + '\n' : text);
  return { root, memory, run, write, config: resolved };
}

const limits = { maxDiffLines: 1000, maxDiffEdits: 100, maxDiffMs: 1000, maxDiffComponents: 100, maxDiffWork: 100_000 };
const before = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff'];
const chunks = [{ range: [1, 3] }, { range: [4, 6] }];
const mapped = (next, list = chunks, opts = limits) => {
  const staged = stageFileDiff(before, next, list, opts);
  return staged && list.map(item => staged.get(item));
};

test('B01 insertion before two ranges preserves lineage, utility and exact read provenance', async t => {
  const f = await setup(t, { experimentProfile: 'tail-event-diff', fullScoreThreshold: 0, maxDiffMs: limits.maxDiffMs });
  await f.write('A', before);
  await f.run([prompt]);
  const inputs = [prompt, ...turn('reads', read('a', 'A', before.slice(1, 3), 2), read('b', 'A', before.slice(4), 5))];
  const first = await f.run(inputs);
  await f.write('A', ['prefix', ...before]);
  const next = await f.run(inputs);
  assert.equal(next.decision.remapped_ranges, 2, `diff fallbacks: ${next.decision.diff_fallback_count}`);
  assert.deepEqual(ranges(next.request, 'A').map(r => r.lines), [[3, 4], [6, 7]]);
  for (let i = 0; i < 2; i++) {
    assert.equal(next.decision.observations[i].id, first.decision.observations[i].id);
    assert.equal(next.decision.observations[i].fragment_id, first.decision.observations[i].fragment_id);
    assert.equal(next.decision.observations[i].score, first.decision.observations[i].score);
  }
  assert.deepEqual(next.decision.impulses, []);
});

test('B02 an intervening insertion moves the second range only', () => {
  assert.deepEqual(mapped([...before.slice(0, 3), 'gap', ...before.slice(3)]),
    [{ start: 1, end: 3 }, { start: 5, end: 7 }]);
});

test('B03 deletion before both ranges applies a negative offset', () => {
  assert.deepEqual(mapped(before.slice(1)), [{ start: 0, end: 2 }, { start: 3, end: 5 }]);
});

test('B04 insertion, deletion and replacement inside a range leave its neighbor current', () => {
  for (const next of [
    ['aa', 'bb', 'extra', 'cc', 'dd', 'ee', 'ff'],
    ['aa', 'bb', 'dd', 'ee', 'ff'],
    ['aa', 'bb', 'changed', 'dd', 'ee', 'ff'],
  ]) {
    const outcome = mapped(next);
    assert.deepEqual(outcome[0], { reason: 'range_changed' });
    assert.deepEqual(outcome[1], { start: next.length - 2, end: next.length });
  }
});

test('B05 repeated and displaced exact lines invalidate the ambiguous range only', () => {
  assert.deepEqual(mapped(['aa', 'bb', 'cc', 'dd', 'bb', 'cc', 'ee', 'ff']),
    [{ reason: 'ambiguous_mapping' }, { start: 6, end: 8 }]);
  assert.deepEqual(mapped(['aa', 'dd', 'ee', 'ff', 'bb', 'cc']),
    [{ reason: 'ambiguous_mapping' }, { start: 2, end: 4 }]);
});

test('B06 equivalent range permutations stage equal coordinates', () => {
  const next = ['extra', ...before];
  assert.deepEqual(mapped(next), mapped(next, [...chunks].reverse()).reverse());
});

test('B07 shared work and deadline exhaustion discard staged successes and limit classes stay distinct', async t => {
  const next = ['extra', ...before];
  const tight = { ...limits, maxDiffWork: 22 };
  const direct = lineMapping(before, next, tight);
  assert.deepEqual(mapRange(direct, ...chunks[0].range), { start: 2, end: 4 });
  assert.deepEqual(mapRange(direct, ...chunks[1].range), { reason: 'diff_limit' });
  assert.equal(stageFileDiff(before, next, chunks, tight), null);
  let checks = 0;
  assert.equal(stageFileDiff(before, next, chunks, { ...limits, maxDiffMs: 20 },
    () => ++checks < 27 ? 0 : 21), null);
  assert.equal(mapped(next, chunks, { ...limits, maxDiffComponents: 1 }), null);
  assert.equal(mapped(['one', 'two', ...before], chunks, { ...limits, maxDiffEdits: 1 }), null);
  const f = await setup(t, { experimentProfile: 'tail-event-diff', maxDiffWork: 22, maxDiffMs: limits.maxDiffMs });
  await f.write('A', before);
  await f.run([prompt]);
  const original = [prompt, ...turn('reads', read('a', 'A', before.slice(1, 3), 2), read('b', 'A', before.slice(4), 5))];
  assert.equal((await f.run(original)).decision.observations.every(item => item.status === 'current'), true);
  await f.write('A', next);
  const transition = await f.run(original);
  assert.equal(transition.decision.diff_fallback_count, 1);
  assert.equal(transition.decision.remapped_ranges, 0);
  assert.deepEqual(transition.decision.observations.map(item => [item.status, item.reason, item.current_range]),
    Array(2).fill(['unverified', 'diff_limit', null]));
  assert.deepEqual(ranges(transition.request, 'A'), []);
});

test('B08 two separated insertions fit an edit-line limit of two', () => {
  assert.deepEqual(mapped(['before', ...before.slice(0, 3), 'between', ...before.slice(3)], chunks,
    { ...limits, maxDiffEdits: 2, maxDiffComponents: 4 }), [{ start: 2, end: 4 }, { start: 6, end: 8 }]);
});

test('B09 file_hash invalidates each current revision of the path', async t => {
  const f = await setup(t, { fullScoreThreshold: 0 });
  await f.write('A', before);
  await f.run([prompt]);
  const inputs = [prompt, ...turn('reads', read('a', 'A', before.slice(1, 3), 2), read('b', 'A', before.slice(4), 5))];
  await f.run(inputs);
  await f.write('A', ['prefix', ...before]);
  const { decision, request } = await f.run(inputs);
  assert.deepEqual(decision.observations.map(item => [item.status, item.reason]),
    [['stale', 'file_changed'], ['stale', 'file_changed']]);
  assert.deepEqual(ranges(request, 'A'), []);
});

test('B10 a historical whole read remaps without claiming new task lines', async t => {
  const f = await setup(t, { experimentProfile: 'tail-event-diff', protectedTaskFiles: ['Task.md'], maxDiffMs: limits.maxDiffMs });
  const request = user('task', 'Read Task.md.');
  f.memory.prompt({ sessionID: 'session', messageID: 'task', prompt: { text: 'Read Task.md' } });
  await f.write('Task.md', ['original']);
  await f.run([request]);
  const original = [request, ...turn('read', read('source', 'Task.md', ['original'])), assistant('newer')];
  const first = await f.run(original);
  assert.equal(first.decision.protected_task.length, 1);
  await f.write('Task.md', ['added prefix', 'original']);
  const next = await f.run(original);
  assert.equal(next.decision.protected_task.length, 0);
  assert.equal(next.decision.required_coverage_status, 'partial');
  assert.deepEqual(ranges(next.request, 'Task.md').map(r => r.lines), [[2, 2]]);
  assert.ok(suffix(next.request).some(slot => slot.notes?.some(note => note.action === 'reread')));
});

test('B11 partial and unavailable explicit task paths both carry reread-needed evidence', async t => {
  const f = await setup(t, { protectedTaskFiles: ['Task.md'] });
  f.memory.prompt({ sessionID: 'session', messageID: prompt.id, prompt: { text: 'Read Task.md' } });
  await f.write('Task.md', ['line', 'more']);
  const unknown = await f.run([prompt]);
  assert.equal(unknown.decision.required_coverage_status, 'unavailable');
  assert.deepEqual(suffix(unknown.request)[0].notes, [{ status: 'unavailable', action: 'reread' }]);
  const partial = await f.run([prompt, ...turn('g', read('r', 'Task.md', ['line']))]);
  assert.equal(partial.decision.required_coverage_status, 'partial');
  assert.deepEqual(suffix(partial.request)[0].notes, [{ status: 'partial', action: 'reread' }]);
});

test('B12 rewrite and tail use the same required and desired logical coverage', async t => {
  const rewrite = await setup(t, { experimentProfile: 'masking-fixed', fixedWindow: 1 });
  const tail = await setup(t, { experimentProfile: 'tail-fixed', fixedWindow: 1 });
  for (const f of [rewrite, tail]) {
    await f.write('A', ['old contents should no longer occur in projection']);
    await f.write('B', ['required contents']);
    await f.run([prompt]);
  }
  const messages = [prompt, ...turn('g1', read('a', 'A', ['old contents should no longer occur in projection'])),
    ...turn('g2', read('b', 'B', ['required contents']))];
  const a = await rewrite.run(messages);
  const b = await tail.run(messages);
  for (const key of ['required_current_count', 'desired_current_count', 'required_coverage_status']) {
    assert.equal(a.decision[key], b.decision[key]);
  }
  assert.equal(a.decision.required_current_count, 1);
  assert.match(output(a.request, 'a'), /brief/);
  assert.deepEqual(ranges(b.request, 'A'), []);
  assert.deepEqual(ranges(b.request, 'B').flatMap(range => range.text), ['required contents']);
});

function proofFixture() {
  const revision = { revisionId: 'revision', contentHash: 'range-hash' };
  const observation = { id: 'obs_one', path: 'A', key: 'A', whole: true, start: 1, end: 3,
    version: 'bytes-version', generation: 7, resultHash: 'tool-result' };
  const fragment = { id: 'fragment', status: 'current', start: 0, end: 3, version: observation.version, generation: 7 };
  const owner = { observation, fragment, revision, key: 'occurrence', occurrenceId: 'occurrence', callID: 'call', size: 64,
    score: 1, position: 1 };
  const snapshot = { pathKey: 'A', version: observation.version, generation: 7, lines: ['first', 'second', 'third'] };
  const snapshots = new Map([['A', snapshot]]);
  const options = config({ experimentProfile: 'tail-event-pinned', pinnedCandidates: ['A'] });
  const selection = selectCoverage([owner], 1, new Set(), snapshots, options);
  const previous = { placements: new Map(), visible: new Set(), batchStep: 0, order: [], patches: new Map(), pins: new Map() };
  const stage = planPlacement([owner], selection, new Set(), previous,
    { step: 1, invalidatedPins: new Set() }, snapshots, true, options);
  return { owner, pin: stage.pins.get(observation.id), snapshot, snapshots, options, selection, previous };
}

test('B13 wrong alias version, generation, range, result and call identity are rejected', () => {
  const { owner, pin, snapshot } = proofFixture();
  assert.ok(validPin(pin, owner, owner, snapshot));
  for (const delta of [{ verifiedVersion: 'different' }, { generation: 8 }, { range: [0, 2] },
    { callId: 'different' }, { originalResultHash: 'other' }, { admissionProofId: 'other' }]) {
    assert.equal(validPin({ ...pin, ...delta }, owner, owner, snapshot), false);
  }
  assert.equal(validPin(pin, null, owner, snapshot), false);
  assert.equal(validPin(pin, owner, owner, null), false);
  const outside = { ...owner, fragment: { ...owner.fragment, end: 4 } };
  assert.equal(validPin(pin, owner, outside, snapshot), false);
  const historical = { ...owner, fragment: { ...owner.fragment, status: 'stale' } };
  assert.equal(validPin(pin, owner, historical, snapshot), false);
});

test('B14 a verified whole pin omits its full range while a required partial read renders exactly', async t => {
  const f = await setup(t, { experimentProfile: 'tail-event-pinned', pinnedCandidates: ['A'] });
  await f.write('A', before);
  await f.run([prompt]);
  const whole = [prompt, ...turn('full', read('full', 'A', before))];
  const initial = await f.run(whole);
  assert.equal(initial.decision.pinned_count, 1);
  const current = await f.run([...whole, ...turn('partial', read('p', 'A', before.slice(1, 3), 2))]);
  assert.equal(current.decision.required_current_count, 1);
  assert.equal(current.decision.rendered_alias_count, 0);
  assert.equal(current.decision.pinned_count, 1);
  assert.deepEqual(ranges(current.request, 'A').map(range => [range.lines, range.text]), [[[2, 3], ['bb', 'cc']]]);
  assert.equal(output(current.request, 'full'), output(initial.request, 'full'));
});

test('B15 exact and union layouts serialize their respective ranges and all provenance', async t => {
  for (const [profile, expected] of [['tail-event', [[1, 2], [2, 3], [4, 4]]], ['tail-event-union', [[1, 4]]]]) {
    const f = await setup(t, { experimentProfile: profile });
    await f.write('A', before);
    await f.run([prompt]);
    const messages = [prompt, ...turn('g', read('one', 'A', before.slice(0, 2)),
      read('two', 'A', before.slice(1, 3), 2), read('three', 'A', before.slice(3, 4), 4),
      read('duplicate', 'A', before.slice(0, 2)))];
    const { request, decision } = await f.run(messages);
    const actual = ranges(request, 'A');
    assert.equal(decision.fallback_count, 0);
    assert.deepEqual(actual.map(range => range.lines), expected);
    assert.equal(actual.flatMap(range => range.sources).length, 4);
  }
});

test('B16 interval union keeps the gap between disjoint source proofs out of the wire', async t => {
  const f = await setup(t, { experimentProfile: 'tail-event-union' });
  const lines = Array.from({ length: 30 }, (_, i) => 'line ' + i);
  await f.write('A', lines);
  await f.run([prompt]);
  const { request, decision } = await f.run([prompt, ...turn('g', read('a', 'A', lines.slice(0, 10)),
    read('b', 'A', lines.slice(20), 21))]);
  assert.equal(decision.fallback_count, 0);
  assert.deepEqual(ranges(request, 'A').map(range => range.lines), [[1, 10], [21, 30]]);
  assert.deepEqual(ranges(request, 'A').flatMap(range => range.text), [...lines.slice(0, 10), ...lines.slice(20)]);
});

test('B17 stale and historical results in the latest group do not assert current coverage', async t => {
  const f = await setup(t, {});
  await f.write('A', ['one']);
  const old = [prompt, ...turn('old', read('historical', 'A', ['one']))];
  const unmanaged = await f.run(old);
  assert.equal(unmanaged.decision.required_coverage_status, 'unavailable');
  assert.equal(output(unmanaged.request, 'historical'), output(event(old), 'historical'));
  const history = [...old, ...turn('fresh', read('verified', 'A', ['one']))];
  await f.run(history);
  await f.write('A', ['two']);
  const stale = await f.run(history);
  assert.equal(stale.decision.required_coverage_status, 'unavailable');
  assert.deepEqual(ranges(stale.request, 'A'), []);
  assert.ok(suffix(stale.request)[0].notes.some(note => note.action === 'reread'));
});

test('B18 user boundary debt survives a frozen prepare and forces the same-turn retry', async t => {
  const f = await setup(t, { experimentProfile: 'rewrite-batched', batchSteps: 100, fullScoreThreshold: 2 });
  const empty = startState(f.config);
  const selection = selectCoverage([], null, new Set(), new Map(), f.config);
  const atZero = { ...empty.projection, prepared: { preparedId: 'initial', logicalStep: 0 }, batchStep: 0 };
  for (const step of [0, 1]) {
    const pending = planPlacement([], selection, new Set(), atZero, { step }, new Map(), false, f.config);
    assert.equal(pending.batchStep, step);
  }
  const atOne = { ...atZero, prepared: { preparedId: 'first', logicalStep: 1 }, batchStep: 1 };
  assert.equal(planPlacement([], selection, new Set(), atOne, { step: 2 }, new Map(), false, f.config).batchStep, 1);
  const text = 'large optional read '.repeat(30);
  await f.write('A', [text]);
  await f.run([prompt]);
  const history = [prompt, ...turn('g', read('a', 'A', [text]))];
  await f.run(history);
  const waiting = await f.run([...history, assistant('later')]);
  assert.match(output(waiting.request, 'a'), /^Read file/);
  const followup = [...history, assistant('later'), user('next')];
  const frozen = Object.freeze(event(followup));
  const failed = await f.memory.context(frozen);
  assert.equal(failed.fallback_reason, 'unwritable_request');
  assert.equal(failed.boundary_debt, true);
  assert.deepEqual(frozen.messages, followup);
  const retried = await f.run(followup);
  assert.equal(retried.decision.prepared, true);
  assert.equal(retried.decision.boundary_debt, false);
  assert.match(output(retried.request, 'a'), /brief/);
});

test('B19 technical overflow forces one batched cleanup while retaining required unique data', async t => {
  const text = 'optional content '.repeat(30);
  const a = [prompt, ...turn('a', read('a', 'A', [text]))];
  const b = [...a, ...turn('b', read('b', 'B', []))];
  const c = [...b, ...turn('c', read('c', 'C', ['mandatory']))];
  const limit = requestSize(event(c)) + 1;
  const f = await setup(t, { experimentProfile: 'rewrite-batched', batchSteps: 100, fullScoreThreshold: 2, maxRequestBytes: limit });
  await f.write('A', [text]);
  await f.write('B', '');
  await f.write('C', ['mandatory']);
  await f.run([prompt]);
  await f.run(a);
  await f.run(b);
  const beforeEdit = await f.run(c);
  assert.match(output(beforeEdit.request, 'a'), /^Read file/);
  await f.write('B', ['edited elsewhere']);
  const next = await f.run(c);
  assert.equal(next.decision.forced_cleanup, true);
  assert.equal(next.decision.fallback_count, 0, next.decision.fallback_reason);
  assert.equal(next.decision.required_current_count, 1);
  assert.match(output(next.request, 'c'), /mandatory/);
  assert.match(output(next.request, 'b'), /historical; reread/);
  assert.match(output(next.request, 'a'), /brief/);
  assert.ok(requestSize(next.request) <= limit);
});

test('B20 irreducible candidate overflow preserves the original request and factual admission', async t => {
  const messages = [prompt, ...turn('g', read('r', 'A', ['required']))];
  const f = await setup(t, { maxRequestBytes: requestSize(event(messages)) + 8 });
  await f.write('A', ['required']);
  await f.run([prompt]);
  const { request, decision } = await f.run(messages);
  assert.equal(decision.fallback_reason, 'candidate_overflow');
  assert.equal(decision.forced_cleanup, true);
  assert.equal(decision.new_observations, 1);
  assert.equal(decision.required_current_count, 1);
  assert.equal(decision.prepared, false);
  assert.deepEqual(request.messages, messages);
  assert.deepEqual(request.system, []);
});

test('B21 original overflow accounts exactly for local JSON fields including tools and options', async t => {
  const words = ['"\\<>😀', 'ß'.repeat(1500)];
  const request = event([user('big', words.join('\n'))], { tools: { read: { description: 'read' } }, options: { example: 'ok' } });
  assert.equal(requestSize(request), Buffer.byteLength(JSON.stringify([request.system, request.messages, request.tools, request.options])));
  const f = await setup(t, { maxRequestBytes: 250 });
  const before = structuredClone(request);
  const decision = await f.memory.context(request);
  assert.equal(decision.fallback_reason, 'original_overflow');
  assert.deepEqual(request, before);
});

test('B22 configured estimate ignores maxOutputTokens and uses typed maxTokens only on the verified host', async t => {
  const f = await setup(t, { contextWindowTokens: 500, outputReserveTokens: 100 });
  const base = await f.run([prompt], { options: { maxOutputTokens: 50_000 } });
  assert.equal(base.decision.window_check, 'configured_estimate');
  assert.equal(base.decision.fallback_count, 0);
  const bounded = await f.run([prompt], { options: { maxTokens: 499 } });
  assert.equal(bounded.decision.fallback_reason, 'original_overflow');
  const unknown = await setup(t, {}, { hostVersion: '2.4.2', route: () => fixtureRoute });
  assert.equal((await unknown.run([prompt])).decision.window_check, 'unknown');
});

async function strictWire(t, rejectCarrier = false) {
  const requests = [];
  const server = createServer(async (request, response) => {
    try {
      let text = '';
      for await (const chunk of request) text += chunk;
      const body = JSON.parse(text);
      const calls = new Map();
      for (const message of body.messages) {
        for (const part of message.content) {
          if (part.type === 'tool-call') {
            assert.equal(message.role, 'assistant');
            calls.set(part.id, part.name);
          }
          if (part.type === 'tool-result') {
            assert.equal(message.role, 'tool');
            assert.equal(calls.get(part.id), part.name);
          }
        }
      }
      const carrier = body.messages.some(message => message.content.some(part => part.text?.startsWith('<worklog-working-memory>\n')));
      if (carrier) {
        assert.equal(body.messages.at(-1).role, 'user');
        assert.equal(body.system.at(-1).type, 'text');
      }
      requests.push({ route: request.url, carrier, body });
      response.writeHead(rejectCarrier && carrier ? 400 : 200);
      response.end();
    } catch {
      response.writeHead(422);
      response.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  return { requests, routeA: fixed(base + '/a'), routeB: fixed(base + '/b'), routeC: fixed(base + '/c') };
}

async function dispatch(memory, draft, route) {
  const observed = httpEvent(draft, route);
  memory.modelRequest(observed);
  const witness = memory.httpRequest(observed);
  const response = await fetch(observed.request.clone());
  const outcome = memory.httpResponse({ ...observed, response });
  await response.text();
  return { status: response.status, witness, outcome };
}

function httpEvent(draft, route) {
  const request = new Request(route.endpoint + '/chat/completions', {
    method: 'POST', body: JSON.stringify({ system: draft.system, messages: draft.messages }),
  });
  return { sessionID: draft.sessionID, kind: 'primary', model: draft.model, agent: draft.agent, baseURL: route.endpoint, request };
}

async function wireScenario(t, rejectCarrier) {
  const wire = await strictWire(t, rejectCarrier);
  let route = wire.routeA;
  const f = await setup(t, { verifiedCarrierRoutes: [wire.routeB, wire.routeC] }, { hostVersion: '2.4.2', route: () => route });
  await f.write('A', ['visible']);
  const initial = await f.run([prompt]);
  const initialDispatch = await dispatch(f.memory, initial.request, wire.routeA);
  wire.requests.length = 0;
  const source = [prompt, ...turn('g', read('r', 'A', ['visible']))];
  return { ...f, ...wire, source, initialDispatch, use: next => { route = next; } };
}

test('B23 same-provider endpoints have independent exact capability on strict loopback', async t => {
  const f = await wireScenario(t, false);
  const a = await f.run(f.source);
  assert.equal(a.decision.carrier_capability, 'unknown');
  assert.deepEqual(a.request.messages, f.source);
  assert.equal((await dispatch(f.memory, a.request, f.routeA)).status, 200);
  f.use(f.routeB);
  const b = await f.run(f.source);
  assert.equal(b.decision.carrier_capability, 'supported');
  assert.equal(b.decision.transport_dispatch, 'unknown');
  const sent = await dispatch(f.memory, b.request, f.routeB);
  assert.equal(sent.status, 200);
  assert.equal(sent.witness.attempt.dispatchStatus, 'observed');
  assert.deepEqual(f.requests.map(item => item.carrier), [false, true]);
});

test('B24 carrier 400 records rejection while the host produces no retry', async t => {
  const f = await wireScenario(t, true);
  f.use(f.routeB);
  const built = await f.run(f.source);
  assert.equal(built.decision.prepared, true);
  const sent = await dispatch(f.memory, built.request, f.routeB);
  assert.equal(sent.status, 400);
  assert.equal(sent.outcome.outcome, 'rejected');
  assert.equal(sent.outcome.preparedId, sent.witness.attempt.preparedId);
  assert.equal(f.requests.length, 1);
  assert.equal(built.decision.transport_outcome, 'unknown');
  assert.ok(!Object.hasOwn(built.decision, 'automatic_retry'));
});

test('B25 a host retry obtains raw fallback and rejection is scoped to the exact route', async t => {
  const f = await wireScenario(t, true);
  f.use(f.routeB);
  const built = await f.run(f.source);
  const { outcome } = await dispatch(f.memory, built.request, f.routeB);
  assert.equal(outcome.outcome, 'rejected');
  assert.equal(outcome.evidenceSource, 'http_response_400');
  const observed = f.memory.retry({ sessionID: 'session', model, decision: { retry: true }, error: { message: 'unsupported message role' } });
  assert.equal(observed, null);
  assert.equal(f.requests.length, 1);
  const next = await f.run(f.source);
  assert.equal(next.decision.fallback_reason, 'provider_rejected_carrier');
  assert.deepEqual(next.request.messages, f.source);
  assert.equal((await dispatch(f.memory, next.request, f.routeB)).status, 200);
  f.use(f.routeA);
  assert.equal((await f.run(f.source)).decision.carrier_capability, 'unknown');
});

test('B26 proxies, frozen requests and unwritable system fail before the first write', async t => {
  const f = await setup(t, {});
  await f.write('A', ['verified']);
  await f.run([prompt]);
  const source = [prompt, ...turn('g', read('r', 'A', ['verified']))];
  const frozen = Object.freeze(event(source));
  const proxy = new Proxy(event(source), {});
  const proxiedArray = event(source);
  proxiedArray.messages = new Proxy(proxiedArray.messages, {});
  const unwritable = event(source);
  Object.defineProperty(unwritable, 'system', { writable: false });
  for (const request of [frozen, proxy, proxiedArray, unwritable]) {
    const before = request.messages;
    assert.equal((await f.memory.context(request)).fallback_reason, 'unwritable_request');
    assert.strictEqual(request.messages, before);
    assert.deepEqual(request.messages, source);
    assert.deepEqual(request.system, []);
  }
  let release;
  let entered;
  const routing = new Promise(resolve => { entered = resolve; });
  const pause = new Promise(resolve => { release = resolve; });
  const concurrent = await setup(t, {}, { hostVersion: '2.4.2', route: async () => {
    entered();
    return pause;
  } });
  const request = event([prompt, assistant('a', { type: 'text', text: 'old' })]);
  const pending = concurrent.memory.context(request);
  await routing;
  const original = request.messages;
  original[1] = assistant('a', { type: 'text', text: 'new' });
  release(fixtureRoute);
  assert.equal((await pending).fallback_reason, 'candidate_validation_failed');
  assert.strictEqual(request.messages, original);
  assert.equal(request.messages[1].content[0].text, 'new');
});

test('B27 failed preparation preserves committed pins and factual invalidation persists', async t => {
  const f = await setup(t, { experimentProfile: 'tail-event-pinned', pinnedCandidates: ['A'] });
  await f.write('A', ['old']);
  await f.run([prompt]);
  const source = [prompt, ...turn('g', read('r', 'A', ['old']))];
  assert.equal((await f.run(source)).decision.pinned_count, 1);
  await f.write('A', ['new']);
  const frozen = Object.freeze(event(source));
  const failed = await f.memory.context(frozen);
  assert.equal(failed.fallback_reason, 'unwritable_request');
  assert.deepEqual(frozen.messages, source);
  assert.equal(failed.invalidated_ranges, 1);
  const next = await f.run(source);
  assert.equal(next.decision.invalidated_ranges, 0);
  assert.equal(next.decision.pinned_count, 0);
  assert.equal(next.decision.invalidated_pins.length, 1);
  assert.equal(next.decision.invalidated_pins[0].oldGeneration, 0);
  assert.equal(next.decision.observations[0].status, 'stale');

  const rewrite = await setup(t, { experimentProfile: 'masking-fixed' });
  await rewrite.write('A', ['original']);
  const reducer = reducerFixture(t, rewrite);
  await reducer.run([prompt]);
  await reducer.run(source.map(message => message.role !== 'tool' ? message : tool(read('r', 'A', ['original']).result)),
    { inspect: ({ original, entries, snapshots, fresh, history }) => {
      const { state } = reducer;
      const request = { messages: original, system: [], model, options: {}, tools: {} };
      const selection = selectCoverage([...entries.values()], history.protectedResultGroup, new Set(), snapshots, rewrite.config);
      const plan = planPlacement([...entries.values()], selection, fresh, state.projection, state, snapshots, false, rewrite.config);
      const [key] = selection.desired;
      assert.ok(key);
      plan.patches.set(key, 'different text with an otherwise valid current-range proof');
      assert.throws(() => buildProjection(request, request.messages, request.system, entries, plan, state.projection, snapshots,
        rewrite.config, state.snapshots, () => { throw new Error('unexpected allocation'); }, rewrite.config.maxRequestBytes),
      /candidate_validation_failed/);
      assert.strictEqual(request.messages, original);
    } });
});

test('B28 a failing plugin journal leaves successfully committed request preparation intact', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stage-1b-journal-'));
  const storage = path.join(root, 'file-instead-of-directory');
  await writeFile(storage, 'fixture');
  await writeFile(path.join(root, 'A'), 'long optional content here for the journal test\n');
  const hooks = new Map();
  const cleanup = await plugin.setup({
    location: { directory: root }, app: { version: '2.4.2' },
    options: { storageDir: storage, memory: { experimentProfile: 'rewrite-batched', batchSteps: 100, fullScoreThreshold: 2 } },
    session: { hook: async (name, handler) => { hooks.set(name, handler); return { dispose() {} }; } },
    event: { async *subscribe() {} },
  });
  t.after(async () => {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  });
  const errors = [];
  const originalError = console.error;
  console.error = (...values) => errors.push(values);
  try {
    await hooks.get('context')(event([prompt]));
    const source = [prompt, ...turn('g', read('r', 'A', ['long optional content here for the journal test']))];
    await hooks.get('context')(event(source));
    const request = event([...source, user('follow')]);
    await hooks.get('context')(request);
    assert.match(output(request, 'r'), /^\[worklog: brief\]/);
    assert.ok(errors.some(values => String(values[0]).includes('record memory decision')));
    assert.ok(errors.every(values => !String(values[0]).includes('prepare memory decision')));
  } finally {
    console.error = originalError;
  }
});

test('B29 unsupported reasoning, media and tool structure remain byte-equivalent alongside a patch', async t => {
  const f = await setup(t, {});
  await f.write('A', ['verified']);
  await f.run([prompt]);
  const valid = read('r', 'A', ['verified']);
  const media = result('media', 'read', [{ type: 'text', text: 'opaque' }, { type: 'image', data: 'abc' }], 'content');
  const reasoning = { type: 'reasoning', text: 'opaque reasoning', metadata: { signature: 'sig' } };
  const original = [prompt, assistant('g', reasoning, call('media', 'read', { path: 'A' }), valid.call), tool(media, valid.result)];
  const input = await f.run(original);
  assert.equal(input.decision.fallback_count, 0);
  assert.deepEqual(input.request.messages[0], original[0]);
  assert.deepEqual(input.request.messages[1], original[1]);
  assert.deepEqual(input.request.messages[2].content[0], media);
  assert.match(output(input.request, 'r'), /^\[worklog: observation/);
  assert.equal(input.request.messages[2].content[1].id, 'r');
  assert.equal(input.request.messages[2].content[1].name, 'read');
});

test('B30 an empty suffix has no synthetic user or added instruction', async t => {
  const f = await setup(t, {});
  const system = [{ type: 'text', text: 'existing instruction' }];
  const { request, decision } = await f.run([prompt], { system });
  assert.equal(decision.prepared, true);
  assert.equal(decision.suffix_bytes, 0);
  assert.deepEqual(request.messages, [prompt]);
  assert.strictEqual(request.system, system);
});

function reducerFixture(t, f) {
  const state = startState(f.config);
  const lease = { sessionId: 'factual', canonicalRoot: f.root, lifecycleNonce: 'fixture', historyEpoch: 0, active: true };
  t.after(() => state.snapshots.close());
  async function run(messages, options = {}) {
    const metrics = Object.fromEntries(['unpaired_results', 'new_results_processed', 'reparsed_results',
      'recognized_results', 'file_checks', 'file_reads', 'file_hashes', 'new_observations', 'tool_results',
      'result_fingerprints', 'result_bytes_hashed', 'known_messages_reused', 'new_messages_processed',
      'snapshot_limit_count', 'diff_count', 'diff_duration_ms', 'diff_fallback_count', 'unchanged_ranges',
      'remapped_ranges', 'invalidated_ranges', 'unverified_ranges'].map(key => [key, 0]));
    const original = structuredClone(messages);
    const history = scanFactualHistory(original, state, lease, null, metrics);
    const files = factualFiles(f.root, history.scopeKey, state.snapshots, metrics, () => true);
    if (options.unavailable) files.probe = async () => ({ reason: 'snapshot_unavailable', stamp: null });
    const held = new Set();
    const { snapshotsForRequest: snapshots, fresh, newImpulses, ...delta } =
      await reconcileFactual(history, state, files, f.config, metrics, held);
    try {
      Object.assign(state, delta);
      lease.historyEpoch = state.clock.epoch;
      const entries = new Map();
      for (const result of history.results) {
        const record = state.records.get(result.key);
        if (record.status !== 'admitted') continue;
        const lineage = state.lineages.get(record.lineageId);
        const [start, end] = lineage.range;
        const { fact } = record;
        entries.set(result.key, { ...result, observation: {
          id: 'obs_' + result.key, path: lineage.file.path, key: fact.pathKey, whole: record.whole,
          version: record.verifiedVersion, generation: record.verifiedGeneration, start: fact.originalRange[0] + 1,
          end: fact.originalRange[1], resultHash: fact.originalResultHash,
        }, fragment: { id: lineage.displayId, version: lineage.version, generation: lineage.generation, start, end,
          status: lineage.validity.status, reason: lineage.validity.reason }, revision: lineage.revision,
        score: lineage.utilityState.score, size: record.size });
      }
      await options.inspect?.({ original, entries, snapshots, fresh, history });
    } finally {
      for (const reservation of held) reservation.release();
    }
  }
  return { state, run };
}

test('B31 temporary proof loss permanently revokes the old pin through failed preparation', async t => {
  const f = await setup(t, { experimentProfile: 'tail-event-pinned', pinnedCandidates: ['A'] });
  await f.write('A', ['unchanged']);
  const reducer = reducerFixture(t, f);
  const { state } = reducer;
  const original = [prompt, ...turn('first', read('read-1', 'A', ['unchanged']))];
  await reducer.run([prompt]);
  function prepare({ original, entries, snapshots, fresh, history }, frozen) {
    const request = { messages: original, system: [], model };
    const selection = selectCoverage([...entries.values()], history.protectedResultGroup, new Set(), snapshots, f.config);
    const plan = planPlacement([...entries.values()], selection, fresh, state.projection, state, snapshots, false, f.config);
    const reservations = [];
    try {
      const candidate = buildProjection(request, original, request.system, entries, plan, state.projection, snapshots, f.config,
        state.snapshots, size => {
          const reservation = state.snapshots.reserve(size);
          if (reservation) reservations.push(reservation);
          return reservation;
        }, f.config.maxRequestBytes);
      if (frozen) {
        assert.throws(() => commitProjection(Object.freeze(request), original, request.system, candidate, entries), /unwritable_request/);
        assert.equal(request.messages, original);
      } else {
        commitProjection(request, original, request.system, candidate, entries);
        state.projection = { ...state.projection, pins: plan.pins, placements: plan.placements };
      }
      return plan;
    } finally {
      for (const reservation of reservations) reservation.release();
    }
  }
  await reducer.run(original, { inspect: data => assert.equal(prepare(data).pins.size, 1) });
  const [[oldId, oldPin]] = state.projection.pins;
  await reducer.run(original, { unavailable: true, inspect: data => {
    const prior = state.projection;
    assert.equal(prepare(data, true).invalidatedPins[0].id, oldId);
    assert.strictEqual(state.projection, prior);
    assert.ok(state.invalidatedPins.has(oldPin.occurrenceId));
  } });
  await reducer.run(original, { inspect: data => {
    assert.equal([...data.entries.values()][0].fragment.status, 'current');
    assert.equal([...data.entries.values()][0].fragment.generation, oldPin.generation);
    assert.equal(prepare(data).pins.size, 0);
  } });
  await reducer.run([...original, ...turn('second', read('read-2', 'A', ['unchanged']))], { inspect: data => {
    const pins = prepare(data).pins;
    assert.equal(pins.size, 1);
    assert.equal([...pins.values()][0].callId, 'read-2');
    assert.ok(!pins.has(oldId));
  } });
});

test('B32 retiring and rereading a suffix path between failed prepares creates a new rank', async t => {
  const f = await setup(t, { fullScoreThreshold: 0 });
  await f.write('A', ['text']);
  await f.write('B', ['text']);
  await f.run([prompt]);
  const a = turn('a', read('a', 'A', ['text']));
  const b = turn('b', read('b', 'B', ['text']));
  const first = await f.run([prompt, ...a, ...b]);
  assert.deepEqual(suffix(first.request).map(file => file.path), ['A', 'B']);
  const retired = Object.freeze(event([prompt, ...b]));
  assert.equal((await f.memory.context(retired)).prepared, false);
  const reread = [prompt, ...b, ...turn('new-a', read('fresh', 'A', ['text']))];
  const again = Object.freeze(event(reread));
  assert.equal((await f.memory.context(again)).prepared, false);
  const next = await f.run(reread);
  assert.equal(next.decision.prepared, true);
  assert.deepEqual(suffix(next.request).map(file => file.path), ['B', 'A']);
});

test('B33 reserved preparation, observed raw fallback and correlated host retry have separate identities', async t => {
  const f = await wireScenario(t, false);
  f.use(f.routeB);
  const prepared = await f.run(f.source);
  assert.equal(prepared.decision.prepared, true);
  assert.equal(prepared.decision.transport_dispatch, 'unknown');
  f.use(f.routeA);
  const fallback = await f.run(f.source);
  assert.equal(fallback.decision.prepared, false);
  const raw = await dispatch(f.memory, fallback.request, f.routeA);
  assert.equal(raw.witness.attempt.preparedId, null);
  assert.strictEqual(raw.witness.previousDispatch, f.initialDispatch.witness.dispatch);
  assert.equal(raw.witness.dispatch.inputDescriptor, null);
  const retry = f.memory.retry({ sessionID: 'session', model, decision: { retry: true }, error: { message: 'fixture retry' } });
  assert.equal(retry, null);
  f.use(f.routeC);
  const retried = await f.run(f.source);
  const next = await dispatch(f.memory, retried.request, f.routeC);
  assert.notEqual(next.witness.attempt.attemptId, raw.witness.attempt.attemptId);
  assert.ok(next.witness.attempt.preparedId);
  assert.strictEqual(next.witness.previousDispatch, raw.witness.dispatch);
  assert.equal(next.outcome.outcome, 'unknown');
  assert.equal(f.requests.length, 2);
  const delayed = await dispatch(f.memory, prepared.request, f.routeB);
  assert.ok(delayed.witness.attempt.preparedId);
  assert.notEqual(delayed.witness.attempt.preparedId, next.witness.attempt.preparedId);

  const overlap = await wireScenario(t, true);
  overlap.use(overlap.routeB);
  const first = await overlap.run(overlap.source);
  assert.equal(first.decision.prepared, true);
  const second = await overlap.run(overlap.source);
  assert.equal(second.decision.prepared, true);
  const unbound = await dispatch(overlap.memory, first.request, overlap.routeB);
  assert.equal(unbound.status, 400);
  assert.equal(unbound.witness.attempt.preparedId, null);
  assert.equal(unbound.outcome.preparedId, null);
  assert.equal((await overlap.run(overlap.source)).decision.carrier_capability, 'supported');
});

test('B34 proxy sizing invents no input namespace or per-edit transition proof', async t => {
  const f = await setup(t, { experimentProfile: 'tail-event-diff' });
  await f.write('A', ['a']);
  const reducer = reducerFixture(t, f);
  await reducer.run([prompt]);
  const base = [prompt, ...turn('read', read('r', 'A', ['a']))];
  await reducer.run(base);
  await f.write('A', ['changed twice']);
  const transcript = [...base, ...turn('edits', edit('one', 'A'), edit('two', 'A'))];
  await reducer.run(transcript);
  assert.equal(reducer.state.edits.size, 2);
  assert.equal(reducer.state.transitions.get('A').ordered, false);
  for (const change of [...reducer.state.edits.values()].flatMap(item => item.changes)) {
    assert.equal(change.transitionProof, null);
  }
  await f.run([prompt]);
  const actual = await f.run(transcript);
  assert.equal(actual.decision.input_evidence, 'unknown');
  assert.equal(actual.decision.window_scope, 'local_json_proxy');
  assert.ok(actual.decision.prepared_bytes > 0);
  assert.ok(!Object.hasOwn(actual.decision, 'cache_hit'));
});

test('P1-01 retry without request identity cannot reject a sequentially or concurrently observed route', async t => {
  const routeA = fixed('http://127.0.0.1:18105/a');
  const routeB = fixed('http://127.0.0.1:18105/b');
  for (const overlap of [false, true]) await t.test(overlap ? 'overlap' : 'late retry after sequential dispatches', async t => {
    let route = routeA;
    const f = await setup(t, { verifiedCarrierRoutes: [routeA, routeB] }, { hostVersion: '2.4.2', route: () => route });
    const send = draft => {
      const observed = httpEvent(draft, route);
      f.memory.modelRequest(observed);
      assert.ok(f.memory.httpRequest(observed).attempt.preparedId);
      return observed;
    };
    await f.write('A', ['A']);
    const draft = await f.run([prompt]);
    f.memory.httpResponse({ ...send(draft.request), response: new Response(null, { status: 200 }) });
    const source = [prompt, ...turn('g', read('a', 'A', ['A']))];
    const a = send((await f.run(source)).request);
    if (!overlap) f.memory.httpResponse({ ...a, response: new Response(null, { status: 503 }) });
    route = routeB;
    const b = send((await f.run(source)).request);
    if (!overlap) f.memory.httpResponse({ ...b, response: new Response(null, { status: 200 }) });
    assert.equal(f.memory.retry({ sessionID: 'session', model, attempt: 1, decision: { retry: true },
      error: { message: 'unsupported message role' } }), null);
    const followed = await f.run([...source, user('next')]);
    assert.equal(followed.decision.carrier_capability, 'supported');
    assert.equal(followed.decision.retry, 0);
    if (overlap) f.memory.httpResponse({ ...a, response: new Response(null, { status: 400 }) });
    route = routeA;
    assert.equal((await f.run([...source, user('next')])).decision.carrier_capability, overlap ? 'rejected' : 'supported');
  });
});

test('P1-02 asynchronously changed request parameters fail before committing the projection', async t => {
  const mutations = {
    'in place maxTokens': draft => { draft.options.maxTokens = 4_000; },
    'in place model identity': draft => { draft.model.id = 'other'; },
    'in place variant': draft => { draft.model.variant = 'different'; },
    'nested options': draft => { draft.options.providerOptions.nested = 'other'; },
    'nested tool schema': draft => { draft.tools.example.input.type = 'number'; },
    'in place system text': draft => { draft.system[0].text = 'other'; },
    'replaced model': draft => { draft.model = { ...draft.model }; },
    'replaced options': draft => { draft.options = { ...draft.options }; },
    'replaced tool schema options': draft => { draft.tools = { ...draft.tools }; },
  };
  for (const [name, mutate] of Object.entries(mutations)) await t.test(name, async t => {
    let release;
    let entered;
    let routedModel;
    const routing = new Promise(resolve => { entered = resolve; });
    const pause = new Promise(resolve => { release = resolve; });
    const f = await setup(t, { contextWindowTokens: 3_000 }, { hostVersion: '2.4.2', route: async ref => {
      routedModel = ref;
      entered();
      await pause;
      return fixtureRoute;
    } });
    const fragment = { type: 'text', text: 'system' };
    const draft = event([prompt], { model: { ...model }, options: { maxTokens: 2_048, providerOptions: { nested: 'original' } },
      tools: { example: { input: { type: 'string' } } }, system: [fragment] });
    const original = draft.messages;
    const system = draft.system;
    const pending = f.memory.context(draft);
    await routing;
    mutate(draft);
    release();
    const decision = await pending;
    assert.equal(decision.prepared, false);
    assert.equal(decision.fallback_reason, 'candidate_validation_failed');
    assert.deepEqual(routedModel, { ...model, variant: undefined });
    assert.strictEqual(draft.messages, original);
    assert.strictEqual(draft.system, system);
  });
});

test('P2-01 alias requires the pin in rendered coverage and its original full tool slot', async t => {
  const f = await setup(t, { experimentProfile: 'tail-event-pinned', pinnedCandidates: ['A'], fullScoreThreshold: 2 });
  await f.write('A', ['full']);
  const reducer = reducerFixture(t, f);
  await reducer.run([prompt]);
  const source = [prompt, ...turn('pin', read('owner', 'A', ['full'])),
    ...turn('alias', read('copy', 'A', ['full'])), user('next')];
  await reducer.run(source, { inspect: ({ original, entries, snapshots, fresh, history }) => {
    const { state } = reducer;
    const draft = { messages: original, model, system: [], tools: {}, options: {} };
    const selection = selectCoverage([...entries.values()], history.protectedResultGroup, new Set(), snapshots, f.config);
    assert.equal(selection.desired.size, 0);
    const plan = planPlacement([...entries.values()], selection, fresh, state.projection, state, snapshots, true, f.config);
    const candidate = buildProjection(draft, original, draft.system, entries, plan, state.projection,
      snapshots, f.config, state.snapshots, () => true, f.config.maxRequestBytes);
    assert.equal(candidate.coverage.aliases.length, 1);
    assert.equal(candidate.coverage.pins.length, 1);
    const [pin] = candidate.coverage.pins;
    const owner = entries.get(pin.key);
    const validate = changed => validateProjection(changed, original, draft.system, entries, plan, snapshots, f.config);
    const withoutPin = { ...candidate, coverage: { ...candidate.coverage, pins: [] } };
    const patches = new Map(withoutPin.patches);
    patches.set(pin.key, '[worklog: brief] A:1-1');
    const messages = [...candidate.messages];
    const content = [...messages[owner.index].content];
    content[owner.partIndex] = { ...owner.part, result: { ...owner.part.result, value: patches.get(pin.key) } };
    messages[owner.index] = { ...messages[owner.index], content };
    const changedTarget = { ...withoutPin, patches, messages };
    for (const changed of [withoutPin, changedTarget]) {
      assert.throws(() => validate(changed), /candidate_validation_failed/);
    }
    assert.equal(output(draft, 'owner'), output({ messages: original }, 'owner'));
  } });
});

test('P2-02 unbound primary HTTP observations advance the dispatch chain through early fail-open', async t => {
  const f = await setup(t, {});
  await f.write('A', ['verified']);
  const activate = await f.run([prompt]);
  const firstEvent = httpEvent(activate.request, fixtureRoute);
  f.memory.modelRequest(firstEvent);
  const first = f.memory.httpRequest(firstEvent);
  assert.ok(first.attempt.preparedId);
  const malformed = Object.freeze({ ...event([prompt]), messages: new Proxy([prompt], {}) });
  assert.equal((await f.memory.context(malformed)).fallback_reason, 'unwritable_request');
  const early = httpEvent(event([prompt]), fixtureRoute);
  f.memory.modelRequest(early);
  const unbound = f.memory.httpRequest(early);
  assert.ok(unbound);
  assert.equal(unbound.attempt.preparedId, null);
  assert.equal(unbound.attempt.carrier, null);
  assert.equal(unbound.attempt.outcome, 'unknown');
  assert.equal(unbound.dispatch.inputDescriptor, null);
  assert.strictEqual(unbound.previousDispatch, first.dispatch);
  const noHandoff = httpEvent(event([prompt]), fixtureRoute);
  const second = f.memory.httpRequest(noHandoff);
  assert.equal(second.attempt.preparedId, null);
  assert.strictEqual(second.previousDispatch, unbound.dispatch);
  assert.equal(f.memory.httpRequest(noHandoff), undefined);
  const reads = turn('g', read('r', 'A', ['verified']));
  const built = await f.run([prompt, ...reads]);
  const observed = httpEvent(built.request, fixtureRoute);
  f.memory.modelRequest(observed);
  const associated = f.memory.httpRequest(observed);
  assert.ok(associated.attempt.preparedId);
  assert.strictEqual(associated.previousDispatch, second.dispatch);
  assert.equal(f.memory.httpResponse({ ...early, response: new Response(null, { status: 400 }) }).preparedId, null);
  assert.equal((await f.run([prompt, assistant('inserted'), ...reads])).decision.history_epoch, 1);
  assert.equal(f.memory.httpResponse({ ...observed, response: new Response(null, { status: 400 }) }), undefined);
  assert.equal(f.memory.httpRequest(noHandoff), undefined);
  const reset = httpEvent(event([prompt]), fixtureRoute);
  f.memory.modelRequest({ ...reset, baseURL: undefined });
  const fromReset = f.memory.httpRequest(reset);
  assert.equal(fromReset.attempt.preparedId, null);
  assert.equal(fromReset.previousDispatch, null);
  f.memory.forget('session');
  assert.equal(f.memory.httpRequest(httpEvent(event([prompt]), fixtureRoute)), undefined);
  await f.run([prompt]);
  assert.equal(f.memory.httpResponse({ ...reset, response: new Response(null, { status: 400 }) }), undefined);
  assert.equal(f.memory.httpRequest(reset), undefined);
});

test('P2-02 a nested endpoint cannot borrow a pending carrier handoff', async t => {
  const f = await setup(t, {});
  await f.write('A', ['verified']);
  await f.run([prompt]);
  const initial = httpEvent(event([prompt]), fixtureRoute);
  f.memory.modelRequest(initial);
  f.memory.httpRequest(initial);
  const source = [prompt, ...turn('g', read('r', 'A', ['verified']))];
  const built = await f.run(source);
  const intended = httpEvent(built.request, fixtureRoute);
  const other = httpEvent(event(source), fixed(fixtureRoute.endpoint + '/nested'));
  f.memory.modelRequest(intended);
  const witness = f.memory.httpRequest(other);
  assert.equal(witness.attempt.preparedId, null);
  assert.equal(witness.attempt.carrier, null);
  assert.equal(f.memory.httpResponse({ ...other, response: new Response(null, { status: 400 }) }).outcome, 'rejected');
  const actual = f.memory.httpRequest(intended);
  assert.ok(actual.attempt.preparedId);
  assert.strictEqual(actual.previousDispatch, witness.dispatch);
  assert.equal((await f.run(source)).decision.carrier_capability, 'supported');
});

test('P1-03 early fail-open remains a possible origin of a late dispatch in either order', async t => {
  for (const rawFirst of [true, false]) await t.test(rawFirst ? 'A then B' : 'B then A', async t => {
    const f = await setup(t, {});
    await f.write('A', ['visible']);
    const submit = draft => {
      const hook = httpEvent(draft, fixtureRoute);
      f.memory.modelRequest(hook);
      return { hook, seen: f.memory.httpRequest(hook) };
    };
    submit((await f.run([prompt])).request);
    const raw = event([prompt]);
    const invalid = { ...raw, messages: new Proxy(raw.messages, {}) };
    assert.equal((await f.memory.context(invalid)).fallback_reason, 'unwritable_request');
    const source = [prompt, ...turn('read', read('r', 'A', ['visible']))];
    const prepared = await f.run(source);
    assert.equal(prepared.decision.prepared, true);
    assert.ok(suffix(prepared.request).length);
    const snapshot = structuredClone(prepared.request);
    const ordered = rawFirst ? [raw, prepared.request] : [prepared.request, raw];
    const first = submit(ordered[0]);
    const reject = observed => f.memory.httpResponse({ ...observed.hook, response: new Response(null, { status: 400 }) });
    const earlyResponse = rawFirst ? reject(first) : null;
    const second = submit(ordered[1]);
    const sentRaw = rawFirst ? first : second;
    const sentPrepared = rawFirst ? second : first;
    const rejected = earlyResponse ?? reject(sentRaw);
    f.memory.httpResponse({ ...sentPrepared.hook, response: new Response(null, { status: 200 }) });
    assert.deepEqual(prepared.request, snapshot);
    const next = await f.run(source);
    assert.ok(sentRaw.seen);
    assert.deepEqual([sentRaw.seen.attempt.preparedId, sentRaw.seen.attempt.carrier, next.decision.carrier_capability],
      [null, null, 'supported']);
    assert.equal(sentRaw.seen.attempt.dispatchStatus, 'observed');
    assert.equal(sentRaw.seen.dispatch.inputDescriptor, null);
    assert.equal(sentPrepared.seen.attempt.preparedId, null);
    assert.equal(sentPrepared.seen.attempt.carrier, null);
    assert.strictEqual(second.seen.previousDispatch, first.seen.dispatch);
    assert.equal(rejected.outcome, 'rejected');
    assert.equal(rejected.preparedId, null);
    assert.equal(next.decision.stable_prefix_bytes, prepared.decision.history_bytes);
  });
});

test('P1-03 an isolated early fail-open followed by its own dispatch permits later correlation', async t => {
  const f = await setup(t, {});
  const raw = event([prompt]);
  assert.equal((await f.memory.context({ ...raw, messages: new Proxy(raw.messages, {}) })).fallback_reason, 'unwritable_request');
  const a = httpEvent(raw, fixtureRoute);
  f.memory.modelRequest(a);
  const first = f.memory.httpRequest(a);
  assert.equal(first.attempt.preparedId, null);
  await f.write('A', ['visible']);
  await f.run([prompt]).then(({ request }) => {
    const initial = httpEvent(request, fixtureRoute);
    f.memory.modelRequest(initial);
    assert.ok(f.memory.httpRequest(initial).attempt.preparedId);
  });
  const source = [prompt, ...turn('read', read('r', 'A', ['visible']))];
  const prepared = await f.run(source);
  const b = httpEvent(prepared.request, fixtureRoute);
  f.memory.modelRequest(b);
  const second = f.memory.httpRequest(b);
  assert.ok(second.attempt.preparedId);
  assert.equal(second.attempt.carrier, true);
  assert.equal(f.memory.httpResponse({ ...a, response: new Response(null, { status: 400 }) }).preparedId, null);
  const rejection = f.memory.httpResponse({ ...b, response: new Response(null, { status: 400 }) });
  assert.equal(rejection.preparedId, second.attempt.preparedId);
  assert.equal((await f.run(source)).decision.carrier_capability, 'rejected');
});

test('P1-03 discarded offers cannot become certain after queue overflow, epoch reset or lease renewal', async t => {
  for (const boundary of ['overflow and epoch', 'epoch', 'lease']) await t.test(boundary, async t => {
    const f = await setup(t, { protectedTaskFiles: ['Task.md'] });
    const task = user('task', 'Read Task.md.');
    const source = [task, assistant('existing')];
    const arm = () => f.memory.prompt({ sessionID: 'session', messageID: task.id, prompt: { text: 'Read Task.md.' } });
    const observe = draft => {
      const hook = httpEvent(draft, fixtureRoute);
      f.memory.modelRequest(hook);
      return { hook, seen: f.memory.httpRequest(hook) };
    };
    arm();
    observe((await f.run(source)).request);
    const raw = event(source);
    assert.equal((await f.memory.context({ ...raw, messages: new Proxy(raw.messages, {}) })).fallback_reason, 'unwritable_request');
    if (boundary === 'overflow and epoch') {
      for (let i = 0; i < 5; i++) assert.equal((await f.run(source)).decision.prepared, true);
      assert.equal(observe(raw).seen.attempt.preparedId, null);
    } else if (boundary === 'lease') {
      f.memory.forget('session');
      arm();
    }
    const restarted = [task, assistant('inserted'), assistant('existing')];
    const b = await f.run(restarted);
    assert.equal(b.decision.history_epoch, boundary === 'lease' ? 0 : 1);
    assert.ok(suffix(b.request).length);
    const a = observe(raw);
    assert.equal(a.seen.attempt.preparedId, null);
    assert.equal(a.seen.attempt.carrier, null);
    f.memory.httpResponse({ ...a.hook, response: new Response(null, { status: 400 }) });
    assert.equal((await f.run(restarted)).decision.carrier_capability, 'supported');
  });
});

test('P1-03 forgetting an in-flight context retains uncertainty only for its session ID', async t => {
  let entered;
  let release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const pause = new Promise(resolve => { release = resolve; });
  let first = true;
  const f = await setup(t, {}, { hostVersion: '2.4.2', route: async () => {
    if (first) {
      first = false;
      entered();
      await pause;
    }
    return fixtureRoute;
  } });
  const raw = event([prompt]);
  const abandoned = f.memory.context(raw);
  await waiting;
  f.memory.forget('session');
  release();
  assert.equal((await abandoned).fallback_reason, 'scope_closed');

  const renewed = await f.run([prompt]);
  assert.equal(renewed.decision.prepared, true);
  const a = httpEvent(raw, fixtureRoute);
  f.memory.modelRequest(a);
  assert.equal(f.memory.httpRequest(a).attempt.preparedId, null);
  const other = await f.run([prompt], { sessionID: 'unrelated' });
  const b = httpEvent(other.request, fixtureRoute);
  f.memory.modelRequest(b);
  assert.ok(f.memory.httpRequest(b).attempt.preparedId);
});

test('P2-04 controlled time distinguishes a deadline failure from an unchanged valid mapping', () => {
  const next = ['prefix', ...before];
  const production = config({ experimentProfile: 'tail-event-diff' });
  assert.equal(production.maxDiffMs, 30);
  const clockAfterPause = () => {
    let first = true;
    return () => {
      if (!first) return 31;
      first = false;
      return 0;
    };
  };
  assert.equal(stageFileDiff(before, next, chunks, production, clockAfterPause()), null);
  const staged = stageFileDiff(before, next, chunks, { ...production, maxDiffMs: limits.maxDiffMs }, clockAfterPause());
  assert.deepEqual(chunks.map(item => staged.get(item)), [{ start: 2, end: 4 }, { start: 5, end: 7 }]);
});

test('P2-03 both layouts describe missing, partial and historical required coverage', async t => {
  async function states(profile) {
    const f = await setup(t, { experimentProfile: profile });
    await f.write('Task.md', ['first', 'second']);
    const reducer = reducerFixture(t, f);
    const state = reducer.state;
    const outcomes = [];
    const taskPaths = new Set(['Task.md']);
    function prepare({ original, entries, snapshots, fresh, history }) {
      const draft = { messages: original, model, system: [], tools: {}, options: {} };
      const selection = selectCoverage([...entries.values()], history.protectedResultGroup, taskPaths, snapshots, f.config);
      const plan = planPlacement([...entries.values()], selection, fresh, state.projection, state, snapshots, true, f.config);
      const candidate = buildProjection(draft, original, draft.system, entries, plan, state.projection,
        snapshots, f.config, state.snapshots, () => true, f.config.maxRequestBytes);
      outcomes.push({ logical: [selection.completeness, selection.required.size, selection.desired.size],
        coverage: candidate.coverage, suffix: candidate.suffix });
    }
    await reducer.run([prompt], { inspect: prepare });
    const source = [prompt, ...turn('g', read('short', 'Task.md', ['first']))];
    await reducer.run(source, { inspect: prepare });
    await f.write('Task.md', ['changed', 'second']);
    await reducer.run(source, { inspect: prepare });
    return outcomes;
  }
  const rewrite = await states('masking-fixed');
  const tail = await states('tail-fixed');
  assert.deepEqual(rewrite.map(item => item.logical), tail.map(item => item.logical));
  for (const outcomes of [rewrite, tail]) {
    const [missing, partial, stale] = outcomes.map(item => item.coverage);
    assert.equal(missing.unavailableRanges[0].reason, 'reread_needed');
    assert.equal(missing.unavailableRanges[0].pathKey, 'Task.md');
    assert.equal(missing.currentRanges.length, 0);
    assert.equal(partial.partialRanges[0].reason, 'reread_needed');
    assert.deepEqual(partial.partialRanges[0].range, [0, 2]);
    assert.deepEqual(partial.currentRanges.map(({ start, end }) => [start, end]), [[0, 1]]);
    assert.equal(stale.historicalNotes[0].status, 'stale');
    assert.equal(stale.unavailableRanges.find(item => item.scope === 'result_group').reason, 'reread_needed');
    assert.equal(stale.currentRanges.length, 0);
  }
  assert.ok(rewrite.every(item => !item.suffix));
  assert.ok(tail.every(item => item.suffix));
});

test('P3-01 indexed coverage matches an independent finite-interval oracle for both modes', () => {
  let seed = 17;
  const random = size => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return (seed >>> 16) % size;
  };
  const proof = (start, end, pathKey = 'A', version = 'v1', generation = 1) => ({ pathKey, version, generation, start, end });
  function oracle(ranges, ref, union) {
    const matching = ranges.filter(item => item.pathKey === ref.pathKey &&
      item.version === ref.version && item.generation === ref.generation);
    if (!union || ref.start === ref.end) return matching.some(item => item.start <= ref.start && item.end >= ref.end);
    for (let line = ref.start; line < ref.end; line++) {
      if (!matching.some(item => item.start <= line && item.end >= line + 1)) return false;
    }
    return true;
  }
  for (let round = 0; round < 60; round++) {
    const proofs = [proof(0, 1), proof(1, 2), proof(3, 3), proof(5, 7)];
    for (let i = 0; i < round % 15; i++) {
      const start = random(8);
      proofs.push(proof(start, start + random(4), random(2) ? 'A' : 'B', random(2) ? 'v1' : 'v2', random(2)));
    }
    for (const union of [false, true]) {
      const covers = coverageIndex(proofs, union);
      const reversed = coverageIndex([...proofs].reverse(), union);
      for (const path of ['A', 'B']) for (const version of ['v1', 'v2']) for (const generation of [0, 1]) {
        for (let start = 0; start <= 8; start++) for (let end = start; end <= 9; end++) {
          const query = proof(start, end, path, version, generation);
          const expected = oracle(proofs, query, union);
          assert.equal(covers(query), expected);
          assert.equal(reversed(query), expected);
        }
      }
    }
  }
});

test('B35 failed commit reveals no new path, source or route descriptor fields', async t => {
  const canary = 'STAGE1B_private_canary';
  const privateRoute = fixed('http://127.0.0.1:14449/' + canary);
  const f = await setup(t, { verifiedCarrierRoutes: [privateRoute] }, { hostVersion: '2.4.2', route: () => privateRoute });
  await f.write(canary, [canary]);
  await f.run([prompt]);
  const payload = [prompt, ...turn('g', read('r', canary, [canary]))];
  const original = Object.freeze(event(payload, { options: { privateOption: canary } }));
  const result = await f.memory.context(original);
  assert.equal(result.fallback_reason, 'unwritable_request');
  assert.equal(result.prepared, false);
  assert.ok(!JSON.stringify(result).includes(canary));
  assert.deepEqual(original.messages, payload);
  assert.deepEqual(original.options, { privateOption: canary });
});

const good = read('a', 'A', ['PC02_SENTINEL']);
const bad = read('b', 'B', ['UNKNOWN_RAW']);
const duplicate = [assistant('g2', bad.call), tool(bad.result, bad.result)];
const mixed = [prompt, assistant('g', good.call, bad.call), tool(good.result, bad.result, bad.result)];

async function coverageFixture(t, experimentProfile = 'tail-event') {
  const f = await setup(t, { experimentProfile, fullScoreThreshold: 5 });
  await f.write('A', ['PC02_SENTINEL']);
  await f.write('B', ['UNKNOWN_RAW']);
  await f.run([prompt]);
  return f;
}

test('PC02-1 rejected G2 preserves low-score G1 and both raw slots', async t => {
  const f = await coverageFixture(t);
  const history = [prompt, ...turn('g1', good), ...duplicate];
  const { request, decision: d } = await f.run(history);
  assert.equal(d.required_current_count, 1);
  assert.equal(d.required_coverage_status, 'partial');
  assert.equal(d.required_coverage_reason, 'ambiguous_result_pairing');
  assert.equal(d.unpaired_results, 2);
  assert.deepEqual(d.impulses.map(i => i.call_id), ['a']);
  assert.deepEqual(request.messages[4], history[4]);
  assert.deepEqual(ranges(request, 'A')[0].text, ['PC02_SENTINEL']);
  assert.deepEqual(ranges(request, 'B'), []);
});

test('PC02-2 duplicate alone has no proof, event or synthetic recovery', async t => {
  const f = await coverageFixture(t);
  for (let i = 0; i < 2; i++) {
    const { decision: d } = await f.run([prompt, ...duplicate]);
    assert.equal(d.required_current_count, 0);
    assert.equal(d.required_coverage_status, 'unavailable');
    assert.equal(d.required_unknown_count, 1);
    assert.equal(d.rendered_unknown_count, 1);
    assert.equal(d.step, 1);
    assert.deepEqual([d.observations, d.impulses, d.restored], [[], [], []]);
  }
});

test('PC02-3 mixed group keeps only the confirmed range', async t => {
  const f = await coverageFixture(t);
  const { decision: d, request } = await f.run(mixed);
  assert.equal(d.required_current_count, 1);
  assert.equal(d.required_coverage_status, 'partial');
  assert.deepEqual(d.observations.map(o => o.path), ['A']);
  assert.deepEqual(ranges(request, 'A')[0].text, ['PC02_SENTINEL']);
});

test('PC02-4 duplicate call, orphan and wrong name have stable slot counts', async t => {
  const f = await coverageFixture(t);
  const history = [prompt, assistant('g', good.call, good.call, bad.call),
    tool(good.result, result('orphan', 'read', 'raw'), result('b', 'other', 'raw'))];
  for (let i = 0; i < 2; i++) {
    const { decision: d, request } = await f.run(history);
    assert.equal(d.unpaired_results, 3);
    assert.equal(d.required_unknown_count, 3);
    assert.deepEqual([d.impulses, d.observations], [[], []]);
    assert.deepEqual(request.messages, history);
  }
});

test('PC02-5 host-proven late result belongs to the old user turn', async t => {
  const f = await coverageFixture(t);
  const fields = { sessionID: 'session', assistantMessageID: 'g', id: 'a', executed: false };
  for (const [type, data] of [['execution.started', {}], ['tool.input.started', { name: 'read' }],
    ['tool.called', { input: good.call.input }], ['tool.success', { content: [{ type: 'text', text: good.result.result.value }] }]]) {
    f.memory.observe({ type: 'session.' + type, id: type, data: { ...fields, ...data } });
  }
  const history = [prompt, assistant('g', good.call), user('next'), tool(good.result)];
  const { decision: d } = await f.run(history);
  assert.equal(d.observations.length, 1);
  assert.equal(d.required_current_count, 0);
  assert.equal(d.required_coverage_status, 'complete');
  f.memory.eventStreamLost();
  assert.deepEqual((await f.run(history)).decision.impulses, []);
});

test('PC02-6 confirmed non-read supersedes an earlier group', async t => {
  const f = await coverageFixture(t);
  const { decision: d } = await f.run([prompt, ...turn('g1', good), ...duplicate,
    assistant('g3', call('c', 'shell', { command: 'pwd' })), tool(result('c', 'shell', '/'), result('x', 'other', '?'))]);
  assert.equal(d.required_current_count, 0);
  assert.equal(d.required_coverage_status, 'complete');
});

test('PC02-7 layout parity and atomic precommit failure', async t => {
  for (const profile of ['rewrite-batched', 'tail-event']) {
    const f = await coverageFixture(t, profile);
    const frozen = Object.freeze(event(mixed));
    const failed = await f.memory.context(frozen);
    assert.equal(failed.fallback_reason, 'unwritable_request');
    assert.deepEqual(frozen, event(mixed));
    const { decision, request } = await f.run(mixed);
    for (const d of [failed, decision]) {
      assert.deepEqual([d.required_current_count, d.desired_current_count, d.required_coverage_status], [1, 1, 'partial']);
    }
    assert.equal(decision.prepared, true);
    assert.deepEqual(decision.impulses, []);
    assert.deepEqual(request.messages[2].content.slice(1), [bad.result, bad.result]);
    if (profile === 'tail-event') assert.deepEqual(ranges(request, 'A')[0].text, ['PC02_SENTINEL']);
    else assert.match(output(request, 'a'), /PC02_SENTINEL/);
  }
});

const named = user('named', 'Fix Task.md');
const notifyPrompt = (f, message) => f.memory.prompt({ sessionID: 'session', messageID: message.id,
  prompt: { text: message.content[0].text } });

test('PC02 scope distinguishes empty, compaction, rollback, cold restart and fork', async t => {
  const options = { protectedTaskFiles: ['Task.md'] };
  const f = await setup(t, options);
  notifyPrompt(f, prompt);
  assert.equal((await f.run([prompt])).decision.required_coverage_status, 'complete');
  notifyPrompt(f, named);
  assert.equal((await f.run([prompt, named])).decision.required_coverage_reason, 'reread_needed');
  const next = user('next');
  notifyPrompt(f, next);
  for (const history of [[next], [prompt], [prompt]]) {
    const { decision: d } = await f.run(history);
    assert.equal(d.required_coverage_reason, 'lost_task_scope');
    assert.equal(d.required_coverage_status, 'unavailable');
  }
  const cold = await setup(t, options);
  for (const sessionID of ['session', 'fork']) {
    const { decision: d } = await cold.run([named, next], { sessionID });
    assert.equal(d.required_coverage_status, 'unavailable');
    assert.equal(d.required_coverage_reason, 'lost_task_scope');
  }
});

test('PC02 scope gap, interruption and delayed callback cannot prove empty', async t => {
  const f = await setup(t, { protectedTaskFiles: ['Task.md'] });
  notifyPrompt(f, prompt);
  await f.run([prompt]);
  f.memory.eventStreamLost();
  f.memory.observe({ type: 'session.execution.interrupted', data: { sessionID: 'session' } });
  notifyPrompt(f, prompt);
  assert.equal((await f.run([prompt])).decision.required_coverage_reason, 'lost_task_scope');
  notifyPrompt(f, named);
  assert.equal((await f.run([prompt, named])).decision.required_coverage_reason, 'reread_needed');
});

test('PC02 absent named hook target before first context and compacted cold scope stay unknown', async t => {
  for (const cold of [true, false]) {
    const f = await setup(t, { protectedTaskFiles: ['Task.md'] });
    if (cold) await f.run([named]);
    else notifyPrompt(f, named);
    notifyPrompt(f, prompt);
    assert.equal((await f.run([prompt])).decision.required_coverage_reason, 'lost_task_scope');
  }
});

test('PC02 feed gap during route lookup preserves mandatory physical text and both uncertainties', async t => {
  let gap = false;
  const f = await setup(t, { protectedTaskFiles: ['Task.md'] }, { ...defaultRuntime, route() {
    if (gap) f.memory.eventStreamLost();
    return fixtureRoute;
  } });
  notifyPrompt(f, prompt);
  await f.write('A', ['PC02_SENTINEL']);
  await f.run([prompt]);
  gap = true;
  const { decision: d, request } = await f.run(mixed);
  assert.equal(d.required_coverage_status, 'partial');
  assert.deepEqual(d.required_unknown, { ambiguous_result_pairing: 1, lost_task_scope: 1 });
  assert.equal(d.rendered_unknown_count, 2);
  assert.deepEqual(ranges(request, 'A')[0].text, ['PC02_SENTINEL']);
});

test('PC02 validator rejects erased uncertainty and forged completeness', async t => {
  const f = await setup(t, {});
  const reducer = reducerFixture(t, f);
  await reducer.run([prompt]);
  await reducer.run(mixed, { inspect({ original, entries, snapshots, fresh, history }) {
    const { state } = reducer;
    const draft = event(original);
    const selection = selectCoverage([...entries.values()], history.protectedResultGroup, new Set(), snapshots,
      f.config, [], { ambiguousReads: history.ambiguousReads });
    const plan = planPlacement([...entries.values()], selection, fresh, state.projection, state, snapshots, true, f.config);
    const candidate = buildProjection(draft, original, draft.system, entries, plan, state.projection,
      snapshots, f.config, state.snapshots, () => true, f.config.maxRequestBytes);
    for (const patch of [{ unknown: {} }, { completeness: 'complete' }]) {
      const altered = { ...candidate, coverage: { ...candidate.coverage, ...patch } };
      assert.throws(() => validateProjection(altered, original, draft.system, entries, plan, snapshots, f.config),
        /candidate_validation_failed/);
    }
  } });
});

test('PC02 unsupported read stays raw beside a real repeat invocation', async t => {
  const f = await coverageFixture(t);
  const repeat = read('again', 'A', ['PC02_SENTINEL']);
  const opaque = result('b', 'read', 'unrecognized body');
  const history = [prompt, ...turn('one', good), assistant('two', repeat.call, bad.call), tool(repeat.result, opaque)];
  const { request, decision: d } = await f.run(history);
  assert.deepEqual(d.impulses.map(i => i.call_id), ['a', 'again']);
  assert.deepEqual(request.messages[4].content[1], opaque);
  assert.equal(d.required_coverage_status, 'partial');
  assert.equal(d.required_unavailable_count, 1);
  assert.equal(d.required_unknown_count, 0);
  assert.equal(d.rendered_unavailable_count, 1);
  const retry = await f.run(history);
  assert.deepEqual(retry.decision.impulses, []);
  assert.deepEqual(retry.decision.observations, d.observations);
});

for (const experimentProfile of ['tail-event', 'rewrite-batched']) {
  const options = { experimentProfile, protectedTaskFiles: ['a.md', 'b.md'], fullScoreThreshold: 10 };
  const taskA = user('a-task', 'Fix a.md');
  const taskB = user('b-task', 'Fix b.md');
  const line = 'MANDATORY_REVIEW_SENTINEL ' + 'x'.repeat(100);
  const reading = turn('read-a', read('read-file', 'a.md', [line]));
  const pwd = [assistant('pwd', call('cmd', 'shell', { command: 'pwd' })), tool(result('cmd', 'shell', '/'))];

  async function twice(f, history, check) {
    for (let i = 0; i < 2; i++) {
      const { decision, request } = await f.run(history);
      assert.equal(decision.prepared, true);
      if (i) {
        assert.deepEqual(decision.impulses, []);
        assert.equal(decision.new_results_processed, 0);
      }
      check(decision, request);
    }
  }

  for (const [number, name] of [[8, 'shell'], [9, 'read']]) {
    test('PC02-' + number + ' unproved cross-turn ' + name + ' owner / ' + experimentProfile, async t => {
      const f = await coverageFixture(t, experimentProfile);
      const old = name === 'shell' ? call('a', 'shell', { command: 'pwd' }) : good.call;
      const history = [prompt, assistant('old', old), user('next'), tool(good.result)];
      await twice(f, history, (d, request) => {
        assert.equal(d.unpaired_results, 1);
        assert.equal(d.required_unknown_count, 1);
        assert.equal(d.required_coverage_status, 'unavailable');
        assert.equal(d.required_coverage_reason, 'ambiguous_result_pairing');
        assert.deepEqual([d.observations, d.impulses], [[], []]);
        assert.deepEqual(request.messages, history);
      });
    });
  }

  for (const number of [10, 11]) {
    test('PC02-' + number + ' consecutive gaps and compaction / ' + experimentProfile, async t => {
      const f = await setup(t, options);
      await f.write('a.md', [line]);
      await twice(f, [prompt], d => assert.equal(d.required_coverage_status, 'unavailable'));
      notifyPrompt(f, taskA);
      const known = [prompt, taskA, ...reading];
      await twice(f, [...known, taskB], d => {
        assert.equal(d.required_coverage_status, 'partial');
        assert.equal(d.required_unknown.lost_task_scope, 1);
      });
      await twice(f, number === 10 ? known : known.slice(1), d => {
        assert.equal(d.required_coverage_status, 'partial');
        assert.equal(d.required_unknown.lost_task_scope, 1);
        assert.equal(d.required_current_count, 1);
      });
      const fresh = user('fresh', 'Fix a.md');
      notifyPrompt(f, fresh);
      await twice(f, [...known, fresh], d => assert.equal(d.required_coverage_status, 'complete'));
    });
  }

  test('PC02-12 late callback before rollback / ' + experimentProfile, async t => {
    const f = await setup(t, options);
    await f.write('a.md', [line]);
    await f.run([taskA]);
    notifyPrompt(f, taskB);
    await f.run([taskA, ...reading, taskB]);
    notifyPrompt(f, taskA);
    await twice(f, [taskA, ...reading], d => {
      assert.equal(d.required_unknown.lost_task_scope, 1);
      assert.equal(d.required_coverage_status, 'partial');
    });
  });

  for (const number of [13, 14]) {
    test('PC02-' + number + ' same ID with changed text / ' + experimentProfile, async t => {
      const f = await setup(t, options);
      await f.write('a.md', [line]);
      notifyPrompt(f, prompt);
      await f.run([prompt]);
      await f.run([prompt, ...reading, ...pwd]);
      const changed = user(prompt.id, number === 13 ? 'Different instructions' : 'Fix a.md');
      await twice(f, [changed, ...reading, ...pwd], (d, request) => {
        if (number === 14) {
          if (experimentProfile === 'tail-event') assert.deepEqual(ranges(request, 'a.md')[0]?.text, [line]);
          else assert.ok(output(request, 'read-file').includes(line));
          assert.equal(d.required_current_count, 1);
        }
        assert.equal(d.required_coverage_reason, 'lost_task_scope');
        assert.equal(d.required_coverage_status, number === 13 ? 'unavailable' : 'partial');
        assert.deepEqual(d.impulses, []);
      });
    });
  }

  for (const number of [15, 16]) {
    test('PC02-' + number + ' visible paths without a bound prompt / ' + experimentProfile, async t => {
      const f = await setup(t, options);
      await f.write('a.md', [line]);
      const visible = user('task', 'Fix a.md');
      if (number === 15) {
        notifyPrompt(f, user(visible.id, 'Continue.'));
        visible.content.push({ type: 'text', text: 'Now.' });
      }
      const initial = await f.run([visible]);
      assert.equal(initial.decision.required_unknown.lost_task_scope, 1);
      assert.equal(initial.decision.required_unavailable_count, 1);
      assert.equal(initial.decision.required_coverage_status, 'unavailable');
      assert.deepEqual(initial.decision.observations, []);
      assert.deepEqual(initial.decision.impulses, []);
      const first = await f.run([visible, ...reading]);
      assert.deepEqual(first.decision.impulses.map(i => i.call_id), ['read-file']);
      await twice(f, [visible, ...reading, ...pwd], (d, request) => {
        assert.equal(d.required_coverage_status, 'partial');
        assert.equal(d.required_unknown.lost_task_scope, 1);
        assert.equal(d.required_current_count, 1);
        assert.equal(d.desired_current_count, 1);
        assert.equal(d.protected_task.length, 1);
        assert.deepEqual(d.impulses, []);
        assert.equal(d.observations.length, 1);
        if (experimentProfile === 'tail-event') assert.deepEqual(ranges(request, 'a.md')[0]?.text, [line]);
        else assert.ok(output(request, 'read-file').includes(line));
      });
    });
  }

  test('PC02-17 callback order does not make a superseded prompt mandatory / ' + experimentProfile, async t => {
    const f = await setup(t, options);
    await f.write('b.md', [line]);
    notifyPrompt(f, taskB);
    notifyPrompt(f, taskA);
    const readB = turn('read-b', read('read-b-file', 'b.md', [line]));
    await f.run([taskA, taskB]);
    await f.run([taskA, taskB, ...readB]);
    for (const history of [[taskA, taskB, ...readB, ...pwd], [taskB, ...readB, ...pwd]]) {
      await twice(f, history, (d, request) => {
        assert.equal(d.required_unknown.lost_task_scope, 0);
        assert.equal(d.required_coverage_status, 'complete');
        assert.equal(d.required_current_count, 1);
        if (experimentProfile === 'tail-event') assert.deepEqual(ranges(request, 'b.md')[0]?.text, [line]);
        else assert.ok(output(request, 'read-b-file').includes(line));
      });
    }
    await twice(f, [taskA], d => assert.equal(d.required_unknown.lost_task_scope, 1));
  });

  test('PC02-18 an unseen named callback survives another pending callback / ' + experimentProfile, async t => {
    const f = await setup(t, options);
    notifyPrompt(f, taskB);
    notifyPrompt(f, taskA);
    await twice(f, [taskA], d => assert.equal(d.required_unknown.lost_task_scope, 1));
    const fresh = user('fresh', 'Fix a.md');
    notifyPrompt(f, fresh);
    await twice(f, [fresh], d => assert.equal(d.required_unknown.lost_task_scope, 0));
  });

  test('PC02-19 orphan shell output with an unresolved cat in the same group / ' + experimentProfile, async t => {
    for (const id of ['other', undefined]) {
      const f = await coverageFixture(t, experimentProfile);
      const shell = call('cat-a', 'shell', { command: 'cat A' });
      const history = [prompt, assistant('shell', shell), tool(result(id, 'shell', 'PC02_SENTINEL\n'))];
      await twice(f, history, (d, request) => {
        assert.equal(d.unpaired_results, 1);
        assert.equal(d.required_unknown.ambiguous_result_pairing, 1);
        assert.equal(d.required_coverage_status, 'unavailable');
        assert.deepEqual([d.observations, d.impulses], [[], []]);
        assert.deepEqual(request.messages, history);
      });
    }
  });

  test('PC02-20 unrelated shell orphans do not imply a missing read / ' + experimentProfile, async t => {
    const f = await coverageFixture(t, experimentProfile);
    const cat = call('cat-a', 'shell', { command: 'cat A' });
    const orphan = result('other', 'shell', '/');
    const history = [prompt, assistant('shell', cat), tool(result('cat-a', 'shell', 'PC02_SENTINEL\n'), orphan)];
    await twice(f, history, d => {
      assert.equal(d.unpaired_results, 1);
      assert.equal(d.required_unknown_count, 0);
      assert.equal(d.required_coverage_status, 'complete');
    });
    const noRead = [prompt, assistant('pwd', call('cmd', 'shell', { command: 'pwd' })), tool(orphan)];
    const reused = [prompt, assistant('pwd', cat), user('again'), ...noRead.slice(1)];
    for (const history of [noRead, reused]) {
      await twice(f, history, d => {
        assert.equal(d.unpaired_results, 1);
        assert.equal(d.required_unknown_count, 0);
        assert.equal(d.required_coverage_status, 'complete');
      });
    }
  });

  test('PC02-21 conflicting callback survives compaction without inventing a read / ' + experimentProfile, async t => {
    const f = await setup(t, options);
    const original = user('z', 'Continue.');
    const conflict = user('z', 'Fix a.md');
    const next = user('next', 'Continue now.');
    notifyPrompt(f, original);
    await f.run([original]);
    notifyPrompt(f, original);
    assert.equal((await f.run([original])).decision.required_coverage_status, 'complete');
    notifyPrompt(f, conflict);
    notifyPrompt(f, next);
    await twice(f, [next], (d, request) => {
      assert.equal(d.required_coverage_status, 'unavailable');
      assert.deepEqual(d.required_coverage_reasons, ['lost_task_scope']);
      assert.equal(d.required_unknown.lost_task_scope, 1);
      assert.equal(d.required_current_count, 0);
      assert.equal(d.required_unavailable_count, 0);
      assert.deepEqual([d.observations, d.impulses, d.protected_task], [[], [], []]);
      assert.deepEqual(request.messages, [next]);
    });
    await f.write('a.md', [line]);
    notifyPrompt(f, taskA);
    await f.run([next, taskA]);
    await f.run([next, taskA, ...reading]);
    notifyPrompt(f, conflict);
    await twice(f, [next, taskA, ...reading, ...pwd], d => {
      assert.equal(d.required_unknown.lost_task_scope, 0);
      assert.equal(d.required_coverage_status, 'complete');
      assert.equal(d.required_current_count, 1);
      assert.deepEqual(d.impulses, []);
    });
  });

  test('PC02-22 a shell ID collision cannot answer another cat / ' + experimentProfile, async t => {
    const cat = call('cat', 'shell', { command: 'cat A' });
    const output = result('cmd', 'shell', 'PC02_SENTINEL\n');
    const old = assistant('old', call('cmd', 'shell', { command: 'pwd' }));
    for (const [prefix, calls, slots, rejected] of [
      [[], [pwd[0].content[0], cat], [pwd[1].content[0], output], 2],
      [[old, user('next')], [cat], [output], 1],
      [[...pwd, user('next')], [call('cmd', 'shell', cat.input)], [result('other', 'shell', 'PC02_SENTINEL\n')], 2],
    ]) {
      const f = await coverageFixture(t, experimentProfile);
      const history = [prompt, ...prefix, assistant('shell', ...calls), tool(...slots)];
      await twice(f, history, (d, request) => {
        assert.equal(d.unpaired_results, rejected);
        assert.equal(d.required_unknown.ambiguous_result_pairing, 1);
        assert.equal(d.required_coverage_status, 'unavailable');
        assert.deepEqual([d.observations, d.impulses], [[], []]);
        assert.deepEqual(request.messages, history);
      });
    }
  });

  test('PC02-23 a new callback during route lookup belongs to the next snapshot / ' + experimentProfile, async t => {
    let queue = false;
    const f = await setup(t, options, { ...defaultRuntime, async route() {
      if (queue) {
        queue = false;
        notifyPrompt(f, taskB);
      }
      return fixtureRoute;
    } });
    await f.write('a.md', [line]);
    await f.write('b.md', [line]);
    notifyPrompt(f, taskA);
    await f.run([taskA]);
    const old = [taskA, ...reading];
    await f.run(old);
    queue = true;
    const pending = await f.run(old);
    assert.equal(pending.decision.required_unknown.lost_task_scope, 1);
    assert.equal(pending.decision.required_current_count, 1);
    const next = [...old, taskB];
    const readB = turn('read-b', read('read-b-file', 'b.md', [line]));
    await f.run(next);
    await f.run([...next, ...readB]);
    await twice(f, [...next, ...readB, ...pwd], (d, request) => {
      assert.equal(d.required_unknown.lost_task_scope, 0);
      assert.equal(d.required_coverage_status, 'complete');
      assert.equal(d.required_current_count, 1);
      assert.deepEqual(d.impulses, []);
      if (experimentProfile === 'tail-event') assert.deepEqual(ranges(request, 'b.md')[0]?.text, [line]);
      else assert.ok(output(request, 'read-b-file').includes(line));
    });
    await twice(f, old, d => assert.equal(d.required_unknown.lost_task_scope, 1));
  });

  test('PC02-24 compaction gap cannot retire a newer callback, a feed gap can / ' + experimentProfile, async t => {
    for (const interrupt of [false, true]) {
      let queue = false;
      const f = await setup(t, options, { ...defaultRuntime, async route() {
        if (queue) {
          queue = false;
          notifyPrompt(f, taskA);
          if (interrupt) f.memory.eventStreamLost();
        }
        return fixtureRoute;
      } });
      await f.write('a.md', [line]);
      notifyPrompt(f, prompt);
      await f.run([prompt]);
      notifyPrompt(f, user(prompt.id, 'Fix a.md'));
      queue = true;
      assert.equal((await f.run([prompt])).decision.required_unknown.lost_task_scope, 1);
      await f.run([taskA]);
      await twice(f, [taskA, ...reading], d => {
        assert.equal(d.required_unknown.lost_task_scope, Number(interrupt));
        assert.equal(d.required_current_count, 1);
        assert.equal(d.required_coverage_status, interrupt ? 'partial' : 'complete');
      });
    }
  });

  test('PC02-25 a rejected late copy does not hide a possible current cat / ' + experimentProfile, async t => {
    const f = await coverageFixture(t, experimentProfile);
    await f.run([prompt, ...pwd]);
    const history = [prompt, ...pwd, user('next'), assistant('shell', call('cat', 'shell', { command: 'cat A' })),
      tool(result('cmd', 'shell', '/'))];
    await twice(f, history, (d, request) => {
      assert.equal(d.unpaired_results, 2);
      assert.equal(d.required_unknown.ambiguous_result_pairing, 1);
      assert.equal(d.required_coverage_status, 'unavailable');
      assert.deepEqual([d.observations, d.impulses], [[], []]);
      assert.deepEqual(request.messages, history);
    });
  });
}
