import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { coverageIntervals } from './context-builder.js';
import { lineMapping, mapRange } from './file-diff.js';
import { createMemory, memoryOptions } from './memory.js';
import { inputCost, normalizeUsage, requestMetrics } from './replay-metrics.js';

const message = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] });
const prompt = message('prompt', 'Keep the public API.');
const system = [{ type: 'text', text: 'Keep the public API.' }];
const model = { providerID: 'openai', id: 'fixture' };
const route = { providerID: model.providerID, modelID: model.id, endpoint: 'http://127.0.0.1:18100/v1',
  adapter: 'fixture', hostVersion: '2.4.2', format: 'worklog-tail-v1', fixed: true };
const runtime = { hostVersion: '2.4.2', route: () => route };
const observations = (result, file) => result.decision.observations.filter(entry => entry.path === file);
const marker = '^\\[worklog: observation obs_[a-z0-9]+\\]$';

function turn(id, name, input, value, type = 'text') {
  return [
    { id: 'assistant-' + id, role: 'assistant', content: [{ type: 'tool-call', id, name, input }] },
    { role: 'tool', content: [{ type: 'tool-result', id, name, result: { type, value } }] },
  ];
}

function read(id, file, offset, lines) {
  const header = 'Read file ' + file + ', ';
  const page = lines.length ? header + 'lines ' + offset + '-' + (offset + lines.length - 1) + '\n' +
    lines.map((line, i) => (offset + i) + ': ' + line).join('\n') : header + '0 lines';
  return turn(id, 'read', { path: file, offset }, page);
}

function output(event, id) {
  return event.messages.flatMap(item => item.content).find(part => part.type === 'tool-result' && part.id === id)?.result.value;
}

function tail(event, filename) {
  const block = event.messages.at(-1)?.content[0]?.text;
  if (!block?.startsWith('<worklog-working-memory>\n')) return undefined;
  const { files } = JSON.parse(block.split('\n')[1]);
  return filename ? files.find(file => file.path === filename) : files;
}

async function setup(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'worklog-cache-aware-'));
  const memory = createMemory(root, memoryOptions({ policy: 'cache_aware', verifiedCarrierRoutes: [route], ...options }), runtime);
  const sessions = new Set();
  t.after(async () => {
    for (const id of sessions) memory.forget(id);
    await rm(root, { force: true, recursive: true });
  });
  const history = [prompt];
  const event = (messages = history, sessionID = 'main') => {
    sessions.add(sessionID);
    return { messages: structuredClone(messages), sessionID, system: structuredClone(system), model };
  };
  await memory.context(event()); // Authoritative boundary before the fixture executes its first calls.
  return {
    root, memory, history, event,
    write: (file, contents) => writeFile(path.join(root, file), Array.isArray(contents) ? contents.join('\n') + '\n' : contents),
    async request(messages, sessionID) {
      const request = event(messages, sessionID);
      const decision = await memory.context(request);
      assert.equal(decision.fallback_count, 0, decision.fallback_reason);
      return { event: request, decision };
    },
  };
}

test('profiles are deterministic, frozen, validated and default to legacy off', () => {
  assert.equal(memoryOptions().policy, 'off');
  const a = memoryOptions({ policy: 'cache_aware', pinnedCandidates: ['README.md'], maxDiffLines: 1000 });
  const b = memoryOptions({ experimentProfile: 'tail-event-full', maxDiffLines: 1000, pinnedCandidates: ['README.md'] });
  assert.deepEqual(a, b);
  assert.equal(a.coverage, 'interval_union');
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.pinnedCandidates));
  assert.equal(memoryOptions({ experimentProfile: 'event-unbounded' }).budgetBytes, null);
  assert.equal(memoryOptions({ experimentProfile: 'half-life-budgeted' }).budgetBytes, 2200);
  assert.throws(() => memoryOptions({ experimentProfile: 'tail-all', pinnedCandidates: ['README.md'] }), /does not support/);
  assert.throws(() => memoryOptions({ policy: 'cache_aware', budgetBytes: 10 }), /invalid profile override/);
  assert.throws(() => memoryOptions({ experimentProfile: 'dcp-external' }), /installed and verified/);
  assert.throws(() => memoryOptions({ policy: 'cache_aware', pinnedCandidates: ['../README.md'] }), /invalid pinned/);
});

test('pinned stays in place, duplicate is an alias, changed pinned becomes a permanent marker', async t => {
  const { history, write, request, memory } = await setup(t, { pinnedCandidates: ['README.md'] });
  await write('README.md', ['Original fixture']);
  history.push(...read('one', 'README.md', 1, ['Original fixture']));
  const first = await request();
  assert.match(output(first.event, 'one'), /Original/);
  assert.equal(tail(first.event), undefined);
  memory.retry({ sessionID: 'main', decision: { retry: true } });
  const retry = await request();
  assert.deepEqual(retry.event, first.event);
  assert.equal(retry.decision.retry, 1);
  assert.equal(retry.decision.impulses.length, 0);
  assert.equal(retry.decision.file_reads, 0);
  assert.equal(retry.decision.file_hashes, 0);

  history.push(...read('two', 'README.md', 1, ['Original fixture']));
  const duplicate = await request();
  assert.equal(output(duplicate.event, 'one'), output(first.event, 'one'));
  assert.match(output(duplicate.event, 'two'), new RegExp(marker));
  assert.equal(tail(duplicate.event, 'README.md').notes[0].toolCallId, 'one');
  assert.equal(tail(duplicate.event, 'README.md').ranges, undefined);
  assert.notEqual(observations(duplicate, 'README.md')[0].id, observations(duplicate, 'README.md')[1].id);
  assert.equal(observations(duplicate, 'README.md')[0].fragment_id, observations(duplicate, 'README.md')[1].fragment_id);

  await write('README.md', ['Revised fixture']);
  const changed = await request();
  assert.match(output(changed.event, 'one'), new RegExp(marker));
  assert.equal(output(changed.event, 'two'), output(duplicate.event, 'two'));
  assert.equal(changed.decision.prefix_change_reason, 'pinned_invalidated');
  assert.equal(changed.decision.earliest_changed_message, 2);
  assert.equal(tail(changed.event, 'README.md').notes[0].action, 'reread');
  assert.match(output({ messages: history }, 'one'), /Original/);
  await write('README.md', ['Original fixture']);
  const rollback = await request();
  assert.equal(output(rollback.event, 'one'), output(changed.event, 'one'));
  assert.ok(observations(rollback, 'README.md').every(observation => observation.status !== 'current'));
});

test('line mapping remaps independent ranges, preserves occurrence identity and never fills gaps', async t => {
  const { history, write, request } = await setup(t, { fullScoreThreshold: 0, maxDiffMs: 1000 });
  const lines = Array.from({ length: 250 }, (_, i) => 'line ' + (i + 1));
  await write('A.java', lines);
  history.push(...read('one', 'A.java', 10, lines.slice(9, 80)), ...read('two', 'A.java', 120, lines.slice(119, 150)));
  const original = await request();
  const imports = ['import A;', 'import B;', 'import C;'];
  const updated = [...imports, ...lines];
  await write('A.java', updated);
  const inserted = await request();
  assert.equal(inserted.decision.diff_count, 1);
  assert.equal(inserted.decision.remapped_ranges, 2);
  assert.equal(observations(inserted, 'A.java')[0].id, observations(original, 'A.java')[0].id);
  assert.equal(observations(inserted, 'A.java')[0].score, observations(original, 'A.java')[0].score);
  assert.equal(output(inserted.event, 'one'), output(original.event, 'one'));
  assert.deepEqual(tail(inserted.event, 'A.java').ranges.map(range => range.lines), [[13, 83], [123, 153]]);
  history.push(...read('three', 'A.java', 70, updated.slice(69, 125)));
  const merged = await request();
  assert.deepEqual(tail(merged.event, 'A.java').ranges[0].lines, [13, 153]);
  assert.equal(tail(merged.event, 'A.java').ranges[0].sources.length, 3);
  assert.deepEqual(tail(merged.event, 'A.java').ranges[0].text, updated.slice(12, 153));
  assert.equal(merged.decision.union_saved_lines, 17);

  updated.splice(85, 0, 'between');
  await write('A.java', updated);
  const between = await request();
  assert.deepEqual(observations(between, 'A.java').map(observation => observation.current_range), [[13, 83], [124, 154], null]);
  updated.splice(0, 3);
  updated[31] = 'replacement';
  await write('A.java', updated);
  const replaced = await request();
  assert.deepEqual(observations(replaced, 'A.java').map(observation => observation.current_range), [null, [121, 151], null]);
});

test('boundary and ambiguous line mappings follow half-open coordinates and cap work', () => {
  const options = { maxDiffLines: 100, maxDiffEdits: 30, maxDiffMs: 1000 };
  assert.deepEqual(mapRange(lineMapping(['A', 'B'], ['x', 'A', 'B', 'y'], options), 0, 2), { start: 1, end: 3 });
  assert.deepEqual(mapRange(lineMapping(['A', 'B'], ['A', 'x', 'B'], options), 0, 2), { reason: 'range_changed' });
  assert.deepEqual(mapRange(lineMapping(['A', 'B', 'C'], ['A', 'C'], options), 1, 2), { reason: 'range_changed' });
  assert.deepEqual(mapRange(lineMapping(['A', 'A'], ['x', 'A', 'A'], options), 0, 1), { reason: 'ambiguous_mapping' });
  assert.deepEqual(mapRange(lineMapping([], [], options), 0, 0), { start: 0, end: 0 });
  assert.equal(lineMapping(['A', 'B'], ['C', 'D'], { ...options, maxDiffLines: 3 }), null);
  assert.equal(lineMapping(['A', 'B'], ['C', 'D'], { ...options, maxDiffEdits: 1 }), null);
  const a = { start: 0, end: 180, sources: ['A'] };
  const b = { start: 149, end: 245, sources: ['B'] };
  const c = { start: 180, end: 245, sources: ['C'] };
  const d = { start: 229, end: 245, sources: ['D'] };
  assert.equal(coverageIntervals([a, d], true).length, 2);
  assert.deepEqual(coverageIntervals([a, b, c], true), [{ start: 0, end: 245, sources: ['A', 'B', 'C'] }]);
  assert.equal(coverageIntervals([a, b, c], false).length, 3);
});

test('normalizes CRLF/BOM, handles empty files and rejects long clipped lines and unknown results', async t => {
  const { history, write, request } = await setup(t, { fullScoreThreshold: 0 });
  const long = 'x'.repeat(2100);
  await write('B.txt', '\uFEFFfirst\r\nsecond\r\n');
  await write('E.txt', '');
  await write('X.txt', [long]);
  history.push(...read('b', 'B.txt', 1, ['first', 'second']), ...read('empty', 'E.txt', 1, []),
    ...read('clip', 'X.txt', 1, [long.slice(0, 2000) + '... (line truncated to 2000 chars)']),
    ...turn('media', 'read', { path: 'B.txt' }, [{ type: 'image' }], 'content'),
    ...turn('complex', 'shell', { command: 'cat B.txt | head' }, 'first'),
    ...turn('execute', 'execute', {}, 'first'));
  const result = await request();
  assert.deepEqual(tail(result.event, 'B.txt').ranges[0].text, ['first', 'second']);
  assert.deepEqual(tail(result.event, 'E.txt').ranges[0].lines, [1, 0]);
  assert.deepEqual(tail(result.event, 'E.txt').ranges[0].text, []);
  for (const id of ['clip', 'media', 'complex', 'execute']) assert.deepEqual(output(result.event, id), output({ messages: history }, id));
});

test('scores evict and reactivate only the range related to an edit, preserving the marker', async t => {
  const { history, write, request } = await setup(t, { halfLifeSteps: 2, fullScoreThreshold: 0.8 });
  const classLines = ['class A {', ' A(Service service) {}', '}'];
  await write('A.java', classLines);
  await write('Service.java', ['class Service {}']);
  history.push(...read('one', 'A.java', 1, classLines));
  const first = await request();
  history.push(...turn('shell', 'shell', { command: 'git status' }, 'good'));
  const faded = await request();
  assert.equal(tail(faded.event), undefined);
  await write('Service.java', ['class Service { int value; }']);
  history.push(...turn('edit', 'edit', { path: 'Service.java' }, 'Edited Service.java (1 replacement)'));
  const restored = await request();
  assert.equal(restored.decision.reactivation_count, 1);
  assert.equal(restored.decision.impulses[0].kind, 'related_edit');
  assert.equal(output(restored.event, 'one'), output(first.event, 'one'));
  assert.deepEqual(tail(restored.event, 'A.java').ranges[0].text, classLines);
});

test('mandatory task data survives follow-up and task switches without rewriting the marker', async t => {
  const { history, write, request, memory } = await setup(t, {
    fullScoreThreshold: 20, protectedTaskFiles: ['ISSUE.md', 'NEXT.md'],
  });
  await write('ISSUE.md', ['Old task']);
  await write('NEXT.md', ['New task']);
  memory.prompt({ sessionID: 'main', messageID: prompt.id, prompt: { text: 'Read ISSUE.md' } });
  history.push(...read('issue', 'ISSUE.md', 1, ['Old task']), ...read('next', 'NEXT.md', 1, ['New task']));
  const first = await request();
  history.push(message('follow', 'Continue'));
  const follow = await request();
  assert.ok(tail(follow.event, 'ISSUE.md'));
  assert.equal(tail(follow.event, 'NEXT.md'), undefined);
  memory.prompt({ sessionID: 'main', messageID: 'switch', prompt: { text: 'Read NEXT.md' } });
  history.push(message('switch', 'Read NEXT.md'));
  const switched = await request();
  assert.equal(tail(switched.event, 'ISSUE.md'), undefined);
  assert.ok(tail(switched.event, 'NEXT.md'));
  assert.equal(output(switched.event, 'issue'), output(first.event, 'issue'));
});

test('rollbacks and rewritten history cannot revive old fragments under the same hash', async t => {
  const { history, write, request } = await setup(t, { fullScoreThreshold: 0 });
  await write('A.txt', ['A']);
  history.push(...read('one', 'A.txt', 1, ['A']));
  await request();
  await write('A.txt', ['B']);
  await request();
  await write('A.txt', ['A']);
  const rolled = await request();
  assert.equal(observations(rolled, 'A.txt')[0].status, 'stale');
  history.push(...read('two', 'A.txt', 1, ['A']));
  const reread = await request();
  assert.notEqual(observations(reread, 'A.txt')[0].generation, observations(reread, 'A.txt')[1].generation);
  assert.equal(observations(reread, 'A.txt')[1].status, 'current');
  const compacted = await request([message('compacted', 'Summary')]);
  assert.equal(tail(compacted.event), undefined);
  assert.deepEqual(compacted.decision.observations, []);
  const reverted = await request();
  assert.deepEqual(reverted.decision.observations, []);
  assert.match(output(reverted.event, 'one'), /Read file/);
});

test('fail-open preserves the whole request while pin invalidation remains factual', async t => {
  const { history, write, event, request, memory } = await setup(t, { pinnedCandidates: ['README.md'] });
  await write('README.md', ['old snapshot']);
  history.push(...read('one', 'README.md', 1, ['old snapshot']));
  await request();
  await write('README.md', ['new snapshot']);
  const failed = event();
  Object.freeze(failed);
  const unchanged = structuredClone(failed);
  const result = await memory.context(failed);
  assert.equal(result.fallback_reason, 'unwritable_request');
  assert.deepEqual(failed, unchanged);
  const recovered = await request();
  assert.equal(recovered.decision.prefix_change_reason, 'after_fail_open');
  assert.match(output(recovered.event, 'one'), new RegExp(marker));
  const unsupported = event();
  unsupported.model = { providerID: 'unknown' };
  const original = structuredClone(unsupported);
  assert.equal((await memory.context(unsupported)).fallback_reason, 'unsupported_carrier_provider');
  assert.deepEqual(unsupported, original);
});

test('snapshot, diff and request limits fail safely, and root changes and sessions remain separate', async t => {
  const { root, history, write, request, event, memory } = await setup(t, { fullScoreThreshold: 0, maxDiffLines: 2 });
  await write('A.txt', ['A', 'B']);
  history.push(...read('one', 'A.txt', 1, ['A', 'B']));
  const before = await request();
  assert.ok(before.decision.snapshot_bytes > 0);
  await write('A.txt', ['x', 'A', 'B']);
  const changed = await request();
  assert.equal(changed.decision.diff_fallback_count, 1);
  // S2-04: the diff limit leaves proof irrecoverably unverified.
  assert.equal(observations(changed, 'A.txt')[0].status, 'unverified');
  assert.equal(observations(changed, 'A.txt')[0].reason, 'diff_limit');
  await rm(path.join(root, 'A.txt'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'worklog-outside-'));
  t.after(() => rm(outside, { force: true, recursive: true }));
  const externalFile = path.join(outside, 'A.txt');
  await writeFile(externalFile, 'A\nB\n');
  try {
    await symlink(externalFile, path.join(root, 'A.txt'), 'file');
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('Symlink creation requires additional Windows privileges');
  }
  const other = await request(history, 'other');
  assert.equal(other.decision.new_observations, 0);
  const switched = event();
  switched.location = { directory: path.dirname(root) };
  assert.equal((await memory.context(switched)).fallback_reason, 'project_location_changed');
  const capped = await setup(t, { snapshotSessionBytes: 10 });
  await capped.write('B.txt', ['text']);
  capped.history.push(...read('b', 'B.txt', 1, ['text']));
  const denied = await capped.request();
  assert.equal(denied.decision.snapshot_limit_count, 1);
  assert.equal(denied.decision.new_observations, 0);
  const window = await setup(t, { contextWindowTokens: 20 });
  await window.write('B.txt', ['text']);
  window.history.push(...read('b', 'B.txt', 1, ['text']));
  const pending = window.event();
  assert.equal((await window.memory.context(pending)).fallback_reason, 'original_overflow');
  assert.match(output(pending, 'b'), /Read file/);
});

test('fixed rewrite and tail choose the same ranges, and batched rewrites preserve mandatory results', async t => {
  const rewrite = await setup(t, { experimentProfile: 'masking-fixed', fixedWindow: 1 });
  const tailRun = await setup(t, { experimentProfile: 'tail-fixed', fixedWindow: 1 });
  const batch = await setup(t, { experimentProfile: 'rewrite-batched', batchSteps: 2, fullScoreThreshold: 2 });
  const large = 'fixture '.repeat(50);
  for (const fixture of [rewrite, tailRun, batch]) {
    await fixture.write('A.txt', [large]);
    await fixture.write('B.txt', [large]);
    fixture.history.push(...read('a', 'A.txt', 1, [large]));
    await fixture.request();
    fixture.history.push(...read('b', 'B.txt', 1, [large]));
  }
  const old = await rewrite.request();
  const stable = await tailRun.request();
  assert.deepEqual(old.decision.kept, stable.decision.kept);
  assert.match(output(old.event, 'a'), /^\[worklog: brief\]/);
  assert.equal(tail(stable.event, 'A.txt'), undefined);
  const waiting = await batch.request();
  assert.match(output(waiting.event, 'a'), /Read file/);
  batch.history.push(...turn('shell', 'shell', { command: 'git status' }, 'ok'));
  const due = await batch.request();
  assert.match(output(due.event, 'a'), /^\[worklog: brief\]/);
  assert.match(output(due.event, 'b'), /^\[worklog: brief\]/);
  await batch.write('B.txt', ['changed']);
  const invalid = await batch.request();
  assert.match(output(invalid.event, 'b'), /^\[worklog: stale\]/);
});

test('usage respects separate OpenCode counters and OpenRouter inclusive input', () => {
  const rates = { uncached: 2, read: 0.5, write: 3 };
  const openCode = normalizeUsage({ input: 50, cache: { read: 40, write: 10 } }, 'opencode');
  assert.equal(openCode.input, 100);
  assert.equal(inputCost(openCode, rates), 150);
  const openRouter = normalizeUsage({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 } }, 'openrouter');
  assert.equal(openRouter.uncached, 50);
  assert.equal(inputCost(openRouter, rates), 150);
  assert.equal(normalizeUsage({ prompt_tokens: 100 }, 'openrouter').write, null);
  assert.equal(normalizeUsage(null, 'openrouter'), null);
  const replay = requestMetrics([{ model: 'a', tools: [], messages: ['one'] }, { model: 'a', tools: [], messages: ['one', 'two'] }]);
  assert.ok(replay[1].adjacent_prefix_bytes > 0);
  assert.ok(replay[1].conditional_byte_costs[0].relative_byte_cost < replay[1].bytes);
});

test('late parallel results are indexed once and uncertain read/edit order invalidates the range', async t => {
  const { history, write, request } = await setup(t, { fullScoreThreshold: 0 });
  const readA = read('a', 'A.txt', 1, ['first']);
  const readB = read('b', 'B.txt', 1, ['second']);
  const editA = turn('edit', 'edit', { path: 'A.txt' }, 'Edited A.txt (1 replacement)');
  await write('A.txt', ['first']);
  await write('B.txt', ['second']);
  readA[0].content.push(readB[0].content[0], editA[0].content[0]);
  history.push(...readA);
  const initial = await request();
  history.push(...readB.slice(1));
  const late = await request();
  assert.equal(late.decision.new_results_processed, 1);
  assert.equal(late.decision.impulses.length, 1);
  assert.equal(output(late.event, 'a'), output(initial.event, 'a'));
  await write('A.txt', ['changed']);
  history.push(...editA.slice(1));
  const edited = await request();
  assert.equal(observations(edited, 'A.txt')[0].status, 'unverified');
  assert.equal(observations(edited, 'B.txt')[0].status, 'current');
  const retry = await request();
  assert.deepEqual(retry.event, edited.event);
  assert.equal(retry.decision.impulses.length, 0);
  const ambiguous = read('a', 'B.txt', 1, ['second']);
  ambiguous[0].id = 'another-assistant';
  history.push(...ambiguous);
  const rejected = await request();
  assert.equal(observations(rejected, 'A.txt').length, 0);
  assert.match(output(rejected.event, 'a'), /^Read file/);
});

test('a changed result under the same ID opens a new occurrence and invalidates prefix accounting', async t => {
  const { history, write, request } = await setup(t);
  await write('A.txt', ['before']);
  history.push(...read('a', 'A.txt', 1, ['before']));
  const initial = await request();
  await write('A.txt', ['after']);
  history.splice(-2, 2, ...read('a', 'A.txt', 1, ['after']));
  const changed = await request();
  assert.equal(changed.decision.reparsed_results, 1);
  assert.equal(changed.decision.prefix_change_reason, 'history_changed');
  assert.notEqual(output(changed.event, 'a'), output(initial.event, 'a'));
  // A07 and S2-03: the rewritten result has no independent execution anchor.
  assert.equal(tail(changed.event, 'A.txt'), undefined);
  assert.equal(changed.decision.admission_counts.historical_unknown, 1);
  assert.equal(output(changed.event, 'a'), output({ messages: history }, 'a'));
});

test('an exhausted pin limit still provides fresh data and a rejected carrier retries with the original input', async t => {
  const { history, write, request, event, memory } = await setup(t, {
    pinnedCandidates: ['A.md', 'B.md', 'AGENTS.md'], maxPinnedBytes: 65, fullScoreThreshold: 0,
  });
  function dispatch() {
    const observed = { sessionID: 'main', model, kind: 'primary', baseURL: route.endpoint,
      request: new Request(route.endpoint + '/chat/completions') };
    memory.modelRequest(observed);
    memory.httpRequest(observed);
    return observed;
  }
  dispatch();
  await write('A.md', ['A requirement ' + 'x'.repeat(15)]);
  await write('B.md', ['B requirement ' + 'x'.repeat(15)]);
  await write('AGENTS.md', ['Instructions']);
  history.push(...read('a', 'A.md', 1, ['A requirement ' + 'x'.repeat(15)]));
  const initial = await request();
  assert.match(output(initial.event, 'a'), /^Read file/);
  dispatch();
  history.push(...read('b', 'B.md', 1, ['B requirement ' + 'x'.repeat(15)]), ...read('agent', 'AGENTS.md', 1, ['Instructions']));
  const mandatory = await request();
  assert.match(output(mandatory.event, 'b'), new RegExp(marker));
  assert.match(output(mandatory.event, 'agent'), /^Read file/);
  assert.equal(tail(mandatory.event, 'AGENTS.md'), undefined);
  assert.ok(tail(mandatory.event, 'B.md'));
  assert.equal(memory.httpResponse({ ...dispatch(), response: new Response(null, { status: 400 }) }).outcome, 'rejected');
  memory.retry({ sessionID: 'main', model, decision: { retry: true }, error: { message: 'Unsupported message role' } });
  const raw = event();
  const original = structuredClone(raw);
  assert.equal((await memory.context(raw)).fallback_reason, 'provider_rejected_carrier');
  assert.deepEqual(raw, original);
});

test('pending savings are cancelled by mandatory reactivation and stale results are replaced immediately', async t => {
  const { history, write, request, memory } = await setup(t, {
    experimentProfile: 'rewrite-savings', savingsBytes: 9_000, fullScoreThreshold: 2, protectedTaskFiles: ['A.md'],
  });
  const text = 'filler '.repeat(80);
  await write('A.md', [text]);
  history.push(...read('a', 'A.md', 1, [text]));
  await request();
  history.push(...turn('shell', 'shell', { command: 'git status' }, 'ok'));
  assert.match(output((await request()).event, 'a'), /^Read file/);
  memory.prompt({ sessionID: 'main', messageID: 'required', prompt: { text: 'Read A.md' } });
  history.push(message('required', 'Read A.md'));
  assert.match(output((await request()).event, 'a'), /^Read file/);
  await write('A.md', ['changed']);
  const stale = await request();
  assert.match(output(stale.event, 'a'), /^\[worklog: stale\]/);
});

test('half-life controls select the same observed code in rewrite and tail', async t => {
  const rewrite = await setup(t, { experimentProfile: 'half-life-unbounded', halfLifeSteps: 2, fullScoreThreshold: 0.8 });
  const stable = await setup(t, { experimentProfile: 'tail-half-life', halfLifeSteps: 2, fullScoreThreshold: 0.8 });
  const line = 'unchanged fixture '.repeat(25);
  for (const fixture of [rewrite, stable]) {
    for (const file of ['A.txt', 'B.txt']) {
      await fixture.write(file, [line]);
      fixture.history.push(...read(file[0], file, 1, [line]));
      await fixture.request();
    }
  }
  const originalOrder = await rewrite.request();
  const tailOrder = await stable.request();
  assert.deepEqual(originalOrder.decision.kept, tailOrder.decision.kept);
  assert.match(output(originalOrder.event, 'A'), /^\[worklog: brief\]/);
  assert.match(output(originalOrder.event, 'B'), /^Read file/);
  assert.deepEqual(tail(tailOrder.event).map(file => file.path), ['B.txt']);
});
