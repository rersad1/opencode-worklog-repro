import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { canonicalRevision, reconcileFactual, startState } from './cache-aware.js';
import { resolveExperiment } from './experiment-profiles.js';
import { createMemory, memoryOptions } from './memory.js';
import {
  digest, factualFiles, javaDependencies, normalizationVersion, snapshotJavaDependencies, snapshotReservation,
} from './observations.js';
import { observeToolEvidence, scanFactualHistory } from './shadow-context.js';
import { snapshotCache } from './snapshot-cache.js';
import { replayUtility } from './utility.js';

const MiB = 1024 * 1024;
const user = { id: 'prompt', role: 'user', content: [{ type: 'text', text: 'Read the local fixture.' }] };
const assistant = (id, ...content) => ({ role: 'assistant', id, content });
const tool = (...content) => ({ role: 'tool', content });
const call = (id, name, input) => ({ type: 'tool-call', id, name, input });
const result = (id, name, value) => ({ type: 'tool-result', id, name, result: { type: 'text', value } });
const read = (id, filename, lines, { offset = 1, trailer = '' } = {}) => ({
  call: call(id, 'read', { path: filename, offset }),
  result: result(id, 'read', lines.length ?
    'Read file ' + filename + ', lines ' + offset + '-' + (offset + lines.length - 1) + '\n' +
      lines.map((line, index) => (index + offset) + ': ' + line).join('\n') + trailer :
    'Read file ' + filename + ', 0 lines'),
});
const edit = (id, filename) => ({
  call: call(id, 'edit', { path: filename }),
  result: result(id, 'edit', 'Edited ' + filename + ' (1 replacement)'),
});
const turn = (id, ...pairs) => [assistant(id, ...pairs.map(pair => pair.call)), tool(...pairs.map(pair => pair.result))];
const byCall = (state, id) => [...state.records.values()].find(record => record.fact?.callId === id) ??
  state.records.get(state.lastHistory.results.find(result => result.callID === id)?.key);
const lineageFor = (state, id) => state.lineages.get(byCall(state, id)?.lineageId);
const statuses = state => [...state.records.values()].map(record => record.status).filter(Boolean).sort();
const summary = state => [...state.lineages.values()].sort((a, b) => a.lineageId.localeCompare(b.lineageId)).map(lineage =>
  [lineage.lineageId, lineage.revision, lineage.utilityState]);
const event = (messages, sessionID = 'session') => ({ messages: structuredClone(messages), system: [],
  model: { providerID: 'openai', id: 'fixture' }, sessionID });

const route = { providerID: 'openai', modelID: 'fixture', endpoint: 'http://127.0.0.1:18100/v1',
  adapter: 'fixture', hostVersion: '2.4.2', format: 'worklog-tail-v1', fixed: true };
const runtime = { hostVersion: '2.4.2', route: () => route };

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stage-1a-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = resolveExperiment({ experimentProfile: 'tail-event', verifiedCarrierRoutes: [route], ...overrides });
  const lease = { sessionId: 'fixture', canonicalRoot: root, lifecycleNonce: 'fixture-nonce', active: true, historyEpoch: 0 };
  function reducer() {
    const state = startState(config);
    const session = { lease: { ...lease } };
    t.after(() => state.snapshots.close());
    return {
      state,
      observe: (type, data = {}) => observeToolEvidence(session, { type, data }),
      async run(messages, adapt = files => files, inspect) {
        const metrics = Object.fromEntries(['unpaired_results', 'new_results_processed', 'reparsed_results',
          'recognized_results', 'file_checks', 'file_reads', 'file_hashes', 'new_observations', 'tool_results',
          'result_fingerprints', 'result_bytes_hashed', 'known_messages_reused', 'new_messages_processed',
          'snapshot_limit_count', 'diff_count', 'diff_duration_ms', 'diff_fallback_count', 'unchanged_ranges',
          'remapped_ranges', 'invalidated_ranges', 'unverified_ranges'].map(key => [key, 0]));
        const history = scanFactualHistory(messages, state, session.lease, session.execution, metrics);
        const files = adapt(factualFiles(root, history.scopeKey, state.snapshots, metrics, () => true));
        const held = new Set();
        try {
          const { snapshotsForRequest, newImpulses, fresh, ...delta } =
            await reconcileFactual(history, state, files, config, metrics, held);
          inspect?.(snapshotsForRequest);
          if (history.clock.reset) session.execution = null;
          session.lease.historyEpoch = history.clock.epoch;
          Object.assign(state, delta, { lastHistory: history, metrics, newImpulses });
          return state;
        } finally {
          for (const lease of held) lease.release();
        }
      },
    };
  }
  return { root, config, reducer, write: (file, text) => writeFile(path.join(root, file), text) };
}

// Independent fold advances by single ordinal ticks. It neither uses kernel
// ordering nor calls kernel decay, saturation, grouping or replay functions.
function oracle(weights, through, halfLife) {
  let last = 0;
  let activation = 0;
  let direct = null;
  const rho = 2 ** (-1 / halfLife);
  const limit = Number.MAX_SAFE_INTEGER;
  for (let step = 1; step <= through; step++) {
    const impulses = weights.filter(weight => weight[0] === step);
    activation = Math.min(limit, activation * rho + impulses.reduce((sum, item) => Math.min(limit, sum + item[1]), 0));
    if (impulses.length) last = step;
    if (impulses.some(item => item[2] === 'direct_read')) direct = step;
  }
  return { score: activation, activationStep: last || null, lastDirectReadStep: direct };
}

function assertOracle(state, config) {
  const weights = state.ledger.map(({ logicalStep, weight, kind, targetLineageId }) => [logicalStep, weight, kind, targetLineageId]);
  for (const [id, { utilityState }] of state.lineages) {
    const expected = oracle(weights.filter(weight => weight[3] === id), state.step, config.halfLifeSteps);
    assert.ok(Math.abs(utilityState.score - expected.score) <= Math.max(1, expected.score) * 1e-14);
    assert.equal(utilityState.activationStep, expected.activationStep);
    assert.equal(utilityState.lastDirectReadStep, expected.lastDirectReadStep);
  }
}

test('A01 same-group extension admits each proven result once', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  await f.write('B', 'B\n');
  const A = read('a', 'A', ['A']);
  const B = read('b', 'B', ['B']);
  const run = f.reducer();
  await run.run([user]);
  const group = assistant('group', A.call, B.call);
  const first = await run.run([user, group, tool(A.result)]);
  assert.deepEqual(statuses(first), ['admitted']);
  const last = await run.run([user, group, tool(A.result, B.result)]);
  assert.deepEqual(statuses(last), ['admitted', 'admitted']);
  assert.equal(last.newImpulses.length, 1);
  assert.equal(last.ledger.length, 2);
  assert.equal(last.lastHistory.classification, 'same_group_extension');
});

test('A02 and A25 property: partitions, permutations and retries fold the same provenance and ledger', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const reads = Array.from({ length: 3 }, (_, i) => read('r' + i, 'A', ['A']));
  const group = assistant('group', ...reads.map(item => item.call));
  const transcript = selected => [user, group, tool(...reads.filter((_, index) => selected.includes(index)).map(item => item.result))];
  const atomic = f.reducer();
  await atomic.run([user]);
  const expected = await atomic.run(transcript([0, 1, 2]));
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    for (const split of [1, 2]) {
      const trial = f.reducer();
      await trial.run([user]);
      const first = transcript(order.slice(0, split));
      await trial.run(first);
      await trial.run(first);
      const actual = await trial.run(transcript(order));
      assert.deepEqual(summary(actual), summary(expected));
      assert.deepEqual(actual.ledger, expected.ledger);
      assert.equal(actual.ledger.length, 3);
      assert.equal(actual.lineages.size, 1);
      assertOracle(actual, f.config);
      assert.equal((await trial.run(transcript(order))).newImpulses.length, 0);
    }
  }
});

test('A03 identical context retries preserve logical age, live revision and read count', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const run = f.reducer();
  await run.run([user]);
  const transcript = [user, ...turn('g', read('a', 'A', ['A']))];
  const first = await run.run(transcript);
  const revision = lineageFor(first, 'a').revision;
  for (let retry = 0; retry < 4; retry++) {
    const state = await run.run(transcript);
    assert.equal(state.step, 1);
    assert.equal(state.newImpulses.length, 0);
    assert.equal(state.metrics.file_reads, 0);
    assert.strictEqual(lineageFor(state, 'a').revision, revision);
  }
});

test('A04 genuinely late results use owning ordinal; edits and already observed changes block them', async t => {
  const f = await fixture(t);
  for (const mode of ['unchanged', 'edit', 'external']) {
    await f.write('A', 'same\n');
    const run = f.reducer();
    await run.run([user]);
    const known = read('early', 'A', ['same']);
    const late = read('late', 'A', ['same']);
    const g1 = assistant('g1', known.call, late.call);
    const available = tool(known.result);
    await run.run([user, g1, available]);
    const tail = mode === 'edit' ? turn('g2', edit('edit', 'A')) : [assistant('g2')];
    if (mode === 'external') await f.write('A', 'same\nnew unobserved line\n');
    await run.run([user, g1, available, ...tail]);
    const state = await run.run([user, g1, available, tool(late.result), ...tail]);
    assert.equal(byCall(state, 'late').status, mode === 'unchanged' ? 'admitted' : 'terminal', mode);
    if (mode === 'unchanged') {
      assert.equal(state.ledger.find(event => event.sourceOccurrenceId === byCall(state, 'late').occurrenceId).logicalStep, 1);
      assertOracle(state, f.config);
    }
  }
});

test('A05 same-group impulses share the same ordinal and stable order', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const run = f.reducer();
  await run.run([user]);
  const state = await run.run([user, ...turn('group', read('z', 'A', ['A']), read('a', 'A', ['A']))]);
  assert.deepEqual(state.ledger.map(item => [item.logicalStep, item.partIndex]), [[1, 0], [1, 1]]);
  assert.equal(lineageFor(state, 'a').utilityState.activation, 2);
});

test('A06 duplicate IDs, multiple results, foreign namespaces and mismatched names stay raw', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const m = createMemory(f.root, f.config, runtime);
  t.after(() => m.close());
  await m.context(event([user]));
  const a = read('a', 'A', ['A']);
  const b = read('b', 'A', ['A']);
  const c = read('c', 'A', ['A']);
  const d = read('d', 'A', ['A']);
  const messages = [user, assistant('g', a.call, a.call, b.call, c.call, { ...d.call, namespace: 'foreign' }),
    tool(a.result, b.result, b.result, { ...c.result, name: 'shell' }, d.result)];
  const input = event(messages);
  const decision = await m.context(input);
  assert.deepEqual(input.messages, messages);
  assert.equal(decision.new_observations, 0);
  assert.equal(decision.unpaired_results, 5);
});

test('A07 changed output retires the old fact without changing its invocation identity', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const run = f.reducer();
  await run.run([user]);
  const original = await run.run([user, ...turn('group', read('a', 'A', ['A']))]);
  const fact = byCall(original, 'a').fact;
  await f.write('A', 'B\n');
  const rewrite = await run.run([user, ...turn('group', read('a', 'A', ['B']))]);
  const record = byCall(rewrite, 'a');
  assert.equal(record.invocationKey, fact.invocationKey);
  assert.notEqual(record.occurrenceId, fact.occurrenceId);
  assert.equal(record.status, 'historical_unknown');
  assert.equal(rewrite.ledger.length, 0);
  assert.ok(Object.isFrozen(fact));
});

test('A08 rollback retracts the last read and preserves the high-water step', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const run = f.reducer();
  await run.run([user]);
  const before = [user, assistant('g1'), ...turn('g2', read('a', 'A', ['A']))];
  await run.run([...before, assistant('g3'), assistant('g4'), ...turn('g5', read('b', 'A', ['A']))]);
  const rolled = await run.run(before);
  assert.equal(rolled.step, 5);
  assert.equal(lineageFor(rolled, 'a').utilityState.activationStep, 2);
  assert.equal(lineageFor(rolled, 'a').utilityState.lastDirectReadStep, 2);
  assertOracle(rolled, f.config);
  assert.equal(rolled.newImpulses.length, 0);
  const cleared = await run.run([user]);
  assert.equal(cleared.step, 5);
  assert.equal(cleared.ledger.length, 0);
  assert.equal(cleared.lineages.size, 0);
  assert.equal(replayUtility(new Map(), cleared.step, 8).states.size, 0);
});

test('A09 compaction preserves surviving group ordinals and retracts removed facts', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const run = f.reducer();
  await run.run([user]);
  const kept = turn('g2', read('keep', 'A', ['A']));
  const expanded = await run.run([user, ...turn('g1', read('drop', 'A', ['A'])), ...kept]);
  const id = byCall(expanded, 'keep').fact.occurrenceId;
  const compacted = await run.run([{ ...user, id: 'summary' }, ...kept]);
  assert.equal(compacted.epoch, 0);
  assert.equal(compacted.clock.live.get('g2'), 2);
  assert.equal(byCall(compacted, 'keep').fact.occurrenceId, id);
  assert.equal(compacted.ledger.length, 1);
  assert.equal(compacted.newImpulses.length, 0);
});

test('A10 reorder and insertion reset the epoch and duplicate assistant groups are unmanaged', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  for (const reorder of ['reorder', 'insert', 'ambiguous']) {
    const run = f.reducer();
    await run.run([user]);
    const first = turn('g1', read('a', 'A', ['A']));
    const second = [assistant('g2')];
    await run.run([user, ...first, ...second]);
    const rewritten = reorder === 'reorder' ? [...second, ...first] : reorder === 'insert' ?
      [assistant('earlier'), ...first, ...second] : [...first, assistant('g1'), ...second];
    const state = await run.run([user, ...rewritten]);
    assert.equal(state.ledger.length, 0);
    assert.ok(state.epoch === 1 || state.lastHistory.classification === 'ambiguous');
    assert.ok(state.step >= 2);
  }
});

test('A11 direct and related replay match an independent tick-by-tick oracle', async t => {
  const f = await fixture(t, { halfLifeSteps: 3 });
  const source = ['class A {', ' A(Service service) {}', '}'];
  await f.write('A.java', source.join('\n') + '\n');
  await f.write('Service.java', 'class Service {}\n');
  const run = f.reducer();
  await run.run([user]);
  const messages = [user, ...turn('g1', read('a', 'A.java', source)), assistant('g2'),
    ...turn('g3', edit('edit', 'Service.java'))];
  const state = await run.run(messages);
  assert.deepEqual(state.ledger.map(item => item.kind), ['direct_read', 'related_edit']);
  assertOracle(state, f.config);
  await run.run(messages);
  assert.equal(state.newImpulses.length, 0);
  assert.equal(new Set(state.ledger.map(item => item.eventKey)).size, 2);
});

test('A12 modern extrema are finite, zero-weight reads retain age and legacy config identity is stable', () => {
  const limit = Number.MAX_SAFE_INTEGER;
  for (const halfLifeSteps of [Number.MIN_VALUE, 8, limit]) {
    const config = resolveExperiment({ halfLifeSteps, fullScoreThreshold: limit, directWeight: limit, relationWeight: 0 });
    const events = [0, 1, 2].map(i => ({ eventKey: String(i), targetLineageId: 'f', logicalStep: i < 2 ? 1 : 2,
      messageIndex: 0, partIndex: i, weight: i < 2 ? config.directWeight : 0, kind: 'direct_read' }));
    const forward = replayUtility(new Map(events.map(item => [item.eventKey, item])), 3, halfLifeSteps);
    const reverse = replayUtility(new Map(events.reverse().map(item => [item.eventKey, item])), 3, halfLifeSteps);
    assert.deepEqual(forward, reverse);
    assert.equal(forward.states.get('f').lastDirectReadStep, 2);
    assert.ok(Number.isFinite(forward.states.get('f').score));
    assert.ok(forward.states.get('f').activation <= limit);
  }
  for (const options of [{ halfLifeSteps: 0 }, { directWeight: Infinity }, { relationWeight: -1 },
    { fullScoreThreshold: limit + 1 }]) assert.throws(() => resolveExperiment(options), /invalid/);
  assert.equal(resolveExperiment({ directWeight: 0, relationWeight: 0, fullScoreThreshold: 0 }).schemaVersion, 2);
  const baseline = {
    off: 'a666ece645965973d8edf8bf0f4e0a9b9f0886ad1594f31f6560e788e9a2f63e',
    cleanup: '33984d567ff410ba4be0664f933029d166ce937b8ab29c358346289f75e84ed9',
    'event-budgeted': 'e9b357bc9e930d9c3f90382fbce9578bab4333e7ee2ca1fa53c9edf31d34ad4a',
    'half-life-budgeted': '64be5a4799da760f241982b72512c7112d09d93fae9dca0c3cfa5ca8b3095852',
    'event-unbounded': '1e07f147de38134874c44e1f1ad938cbf9151a3ff204391bcbd0a33264a42519',
  };
  for (const [experimentProfile, hash] of Object.entries(baseline)) {
    const config = resolveExperiment({ experimentProfile });
    assert.equal(config.schemaVersion, 1);
    assert.equal(config.profileHash, hash);
  }
});

test('A13 fresh B reconciles its own generation before admission and remains current on retry', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  await f.write('A', 'before\n');
  await run.run([user]);
  const first = [user, ...turn('g1', read('a', 'A', ['before']))];
  await run.run(first);
  await f.write('A', 'after\n');
  const next = [...first, ...turn('g2', read('b', 'A', ['after']))];
  await run.run(next);
  assert.equal(lineageFor(run.state, 'a').validity.status, 'stale');
  assert.equal(lineageFor(run.state, 'b').validity.status, 'current');
  assert.equal(run.state.files.get('A').generation, 1);
  for (let i = 0; i < 2; i++) {
    const state = await run.run(next);
    assert.equal(lineageFor(state, 'b').validity.status, 'current');
    assert.equal(state.files.get('A').generation, 1);
    assert.equal(state.newImpulses.length, 0);
  }
});

test('A14 restart history stays unknown and genuine post-start execution is admitted', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const historical = [user, ...turn('old', read('old', 'A', ['A']))];
  const reset = f.reducer();
  await reset.run(historical);
  assert.equal(byCall(reset.state, 'old').status, 'historical_unknown');
  assert.equal(reset.state.metrics.file_reads, 0);
  await reset.run([...historical, ...turn('new', read('new', 'A', ['A']))]);
  assert.equal(byCall(reset.state, 'old').status, 'historical_unknown');
  assert.equal(byCall(reset.state, 'new').fact.observedVersion, null);
  assert.equal(byCall(reset.state, 'new').fact.originalGeneration, null);
  assert.equal(lineageFor(reset.state, 'new').revision.verifiedVersion, digest('A\n'));

  const signaled = f.reducer();
  const observed = read('live', 'A', ['A']);
  const envelope = { assistantMessageID: 'live-group', id: 'live', executed: false };
  signaled.observe('session.execution.started');
  signaled.observe('session.tool.input.started', { ...envelope, name: 'read' });
  signaled.observe('session.tool.called', { ...envelope, input: observed.call.input });
  signaled.observe('session.tool.success', { ...envelope, content: [{ type: 'text', text: observed.result.result.value }] });
  const transcript = [user, assistant('live-group', observed.call), assistant('next'), tool(observed.result)];
  await signaled.run(transcript);
  assert.equal(byCall(signaled.state, 'live').status, 'admitted');
  signaled.observe('session.execution.started');
  await signaled.run(transcript);
  assert.equal(signaled.state.newImpulses.length, 0);
  assert.equal(signaled.state.ledger.length, 1);
  assert.equal(signaled.state.ledger[0].logicalStep, 1);
});

test('A15 observed A→B→A advances generation and never revalidates the old lineage', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  await f.write('A', 'value\n');
  await run.run([user]);
  const first = [user, ...turn('g1', read('a', 'A', ['value']))];
  await run.run(first);
  const old = lineageFor(run.state, 'a').revision;
  await f.write('A', 'different\n');
  await run.run(first);
  assert.equal(run.state.files.get('A').generation, 1);
  await f.write('A', 'value\n');
  await run.run([...first, ...turn('g2', read('b', 'A', ['value']))]);
  assert.equal(run.state.files.get('A').generation, 2);
  assert.equal(lineageFor(run.state, 'a').validity.status, 'stale');
  assert.strictEqual(lineageFor(run.state, 'a').revision, old);
  assert.notEqual(lineageFor(run.state, 'b').lineageId, old.lineageId);
});

test('A16 pending retries once after sufficient capacity release; no safe stamp means historical unknown', async t => {
  const f = await fixture(t, { snapshotSessionBytes: 4096 });
  const run = f.reducer();
  await f.write('A', 'A\n');
  await f.write('B', 'B\n');
  await run.run([user]);
  const reserve = run.state.snapshots.reserve(3500);
  const transcript = [user, ...turn('g1', read('a', 'A', ['A']))];
  await run.run(transcript);
  assert.equal(byCall(run.state, 'a').status, 'pending');
  assert.equal(byCall(run.state, 'a').retryTrigger, 'capacity_released');
  const first = byCall(run.state, 'a').firstEvidence;
  assert.ok(Object.isFrozen(first) && first.stamp);
  await run.run(transcript);
  assert.equal(run.state.metrics.file_reads, 0);
  reserve.release();
  await run.run(transcript);
  assert.equal(byCall(run.state, 'a').status, 'admitted');
  assert.strictEqual(byCall(run.state, 'a').firstEvidence, first);
  assert.equal(run.state.newImpulses.length, 1);
  await run.run([...transcript, ...turn('g2', read('b', 'B', ['B']))], files => ({
    ...files, probe: location => location.path === 'B' ? { reason: 'snapshot_unavailable', stamp: null } : files.probe(location),
  }));
  assert.equal(byCall(run.state, 'b').status, 'historical_unknown');
  await run.run([...transcript, ...turn('g2', read('b', 'B', ['B']))]);
  assert.equal(byCall(run.state, 'b').status, 'historical_unknown');
  assert.equal(run.state.newImpulses.length, 0);

  run.state.snapshots.drop('A');
  const pressure = run.state.snapshots.reserve(3500);
  t.after(() => pressure.release());
  const versioned = [...transcript, ...turn('g2', read('b', 'B', ['B'])), ...turn('g3', read('versioned', 'A', ['A']))];
  await run.run(versioned);
  const anchored = byCall(run.state, 'versioned').firstEvidence;
  assert.equal(anchored.version, digest('A\n'));
  assert.equal(anchored.generation, 0);
  pressure.release();
  await run.run(versioned);
  assert.equal(byCall(run.state, 'versioned').status, 'admitted');
  assert.equal(byCall(run.state, 'versioned').lastRetryTrigger, 'capacity_released');
  assert.equal(run.state.newImpulses.length, 1);

  const signal = f.reducer();
  await signal.run([user]);
  const correlated = read('correlated', 'A', ['A']);
  const pairing = [user, ...turn('correlated-group', correlated)];
  await signal.run(pairing, files => ({
    ...files, read: (_target, evidence) => ({ ...evidence, reason: 'snapshot_unavailable' }),
  }));
  assert.equal(byCall(signal.state, 'correlated').status, 'pending');
  const inaccessible = files => ({
    ...files, probeReadable: async (_target, evidence) => ({ ...evidence, readable: false }),
  });
  await signal.run(pairing, inaccessible);
  assert.equal(signal.state.metrics.file_reads, 0);
  const host = { assistantMessageID: 'correlated-group', id: 'correlated', executed: false };
  signal.observe('session.execution.started');
  signal.observe('session.tool.input.started', { ...host, name: 'read' });
  signal.observe('session.tool.called', { ...host, input: correlated.call.input });
  signal.observe('session.tool.success', { ...host, content: [{ type: 'text', text: correlated.result.result.value }] });
  await signal.run(pairing, inaccessible);
  assert.equal(byCall(signal.state, 'correlated').lastRetryTrigger, 'proof_changed');
  assert.equal(byCall(signal.state, 'correlated').status, 'admitted');
  assert.equal(signal.state.newImpulses.length, 1);
});

test('A17 a changed safe stamp or observed intervening edit terminates pending admission', async t => {
  const f = await fixture(t, { snapshotSessionBytes: 4096 });
  for (const mode of ['stamp', 'A-B-A']) {
    const run = f.reducer();
    await f.write('A', 'same\n');
    await run.run([user]);
    const reserve = run.state.snapshots.reserve(3500);
    const transcript = [user, ...turn('g1', read('a', 'A', ['same']))];
    await run.run(transcript);
    assert.equal(byCall(run.state, 'a').status, 'pending');
    if (mode === 'A-B-A') {
      await f.write('A', 'other\n');
      await run.run([...transcript, ...turn('edit', edit('change', 'A'))]);
    }
    await f.write('A', 'same\n');
    reserve.release();
    await run.run(transcript);
    assert.equal(byCall(run.state, 'a').status, 'terminal');
    assert.equal(run.state.ledger.length, 0);
  }
});

test('A18 stale-only snapshots release memory before later admission-only paths', async t => {
  const f = await fixture(t, { snapshotSessionBytes: 1650 });
  const run = f.reducer();
  await f.write('A', 'A\n' + 'x'.repeat(160));
  await f.write('B', 'B\n');
  await run.run([user]);
  const first = [user, ...turn('g1', read('a', 'A', ['A']))];
  await run.run(first);
  assert.equal(byCall(run.state, 'a').status, 'admitted');
  await f.write('A', 'gone\n');
  await run.run(first);
  assert.equal(run.state.snapshots.bytes, 0);
  await run.run([...first, ...turn('g2', read('b', 'B', ['B']))]);
  assert.equal(byCall(run.state, 'b').status, 'admitted');
  assert.equal(run.state.files.get('B').version, digest('B\n'));
  assert.ok(!run.state.proofDemands.has('A'));

  const stage = f.reducer();
  await f.write('Z', 'A\n' + 'x'.repeat(160));
  await stage.run([user]);
  const old = [user, ...turn('old', read('old', 'Z', ['A']))];
  await stage.run(old);
  await f.write('Z', 'gone\n');
  await stage.run([...old, ...turn('new', read('new', 'B', ['B']))]);
  assert.equal(byCall(stage.state, 'new').status, 'admitted');
  assert.equal(lineageFor(stage.state, 'old').validity.status, 'unverified');
  assert.equal(lineageFor(stage.state, 'old').validity.recoverable, false);
});

test('A19 100 genuine reads of 4 MiB files stay inside session and process accounting', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  const files = Array.from({ length: 100 }, (_, i) => 'F' + String(i).padStart(3, '0'));
  await f.write(files[0], 'head\n' + 'x'.repeat(4 * MiB - 5));
  for (const name of files.slice(1)) await link(path.join(f.root, files[0]), path.join(f.root, name));
  await run.run([user]);
  const before = process.memoryUsage();
  await run.run([user, ...turn('g', ...files.map((file, i) => read('r' + i, file, ['head'])))]);
  const after = process.memoryUsage();
  const tally = Object.fromEntries(['admitted', 'historical_unknown', 'pending', 'terminal', 'unsupported']
    .map(status => [status, statuses(run.state).filter(value => value === status).length]));
  assert.equal(run.state.metrics.recognized_results, 100);
  assert.equal(tally.admitted, 1);
  assert.equal(tally.pending, 99);
  assert.equal(tally.historical_unknown + tally.terminal + tally.unsupported, 0);
  assert.ok(run.state.snapshots.peakBytes <= 16 * MiB);
  assert.ok(run.state.snapshots.processBytes <= 64 * MiB);
  t.diagnostic(JSON.stringify({ supported: 100, ...tally, reasons: { snapshot_capacity: tally.pending },
    retainedLogicalBytes: run.state.snapshots.bytes, peakLogicalBytes: run.state.snapshots.peakBytes,
    rssBefore: before.rss, rssAfter: after.rss, heapBefore: before.heapUsed, heapAfter: after.heapUsed }));
});

function syntheticSnapshot(cache, key, charge) {
  const reservation = cache.reserve(charge + 64);
  return reservation?.publish(Object.freeze({ pathKey: key, version: 'A', generation: 0 }), charge) ?? null;
}

test('A20 concurrent sessions share the process cap and cannot evict active leases', async t => {
  const caches = Array.from({ length: 5 }, () => snapshotCache(16 * MiB, 600_000));
  t.after(() => caches.forEach(cache => cache.close()));
  const size = 16 * MiB - 128;
  const leases = await Promise.all(caches.slice(0, 4).map(async (cache, i) => {
    await setImmediate();
    return syntheticSnapshot(cache, 'file' + i, size);
  }));
  t.after(() => leases.forEach(lease => lease?.release()));
  assert.ok(leases.every(Boolean));
  assert.equal(syntheticSnapshot(caches[4], 'pressure', 1024), null);
  assert.equal(leases[0].version, 'A');
  leases[0].release();
  const pressure = syntheticSnapshot(caches[4], 'pressure', 1024);
  assert.ok(pressure);
  pressure.release();
  assert.equal(caches[0].acquire('file0', 'A', 0), null);
  assert.ok(caches[4].processBytes <= 64 * MiB);
});

test('A21 TTL and close never reclaim actively leased allocation', () => {
  let now = 0;
  const cache = snapshotCache(4096, 10, () => now);
  const held = syntheticSnapshot(cache, 'A', 1000);
  now = 11;
  cache.expire();
  assert.equal(cache.bytes, 1064);
  held.release();
  assert.throws(() => held.pathKey, /lease released/);
  cache.expire();
  assert.equal(cache.bytes, 0);
  const closedWhileHeld = syntheticSnapshot(cache, 'B', 1000);
  cache.close();
  assert.equal(cache.bytes, 1064);
  assert.equal(closedWhileHeld.pathKey, 'B');
  closedWhileHeld.release();
  closedWhileHeld.release();
  assert.equal(cache.bytes, 0);
});

test('A22 forgetting an in-flight and queued scope cannot commit into a recreated session', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const m = createMemory(f.root, f.config, runtime);
  t.after(() => m.close());
  await m.context(event([user]));
  const raw = [user, ...turn('g1', read('a', 'A', ['A']))];
  const running = event(raw);
  const queued = event(raw);
  const first = m.context(running);
  const second = m.context(queued);
  await setImmediate();
  m.forget('session');
  const newBoundary = await m.context(event([user]));
  const newRead = await m.context(event(raw));
  assert.equal(newBoundary.step, 0);
  assert.equal(newRead.new_observations, 1);
  assert.equal((await first).fallback_reason, 'scope_closed');
  assert.equal((await second).fallback_reason, 'scope_closed');
  assert.deepEqual(running.messages, raw);
  assert.deepEqual(queued.messages, raw);
});

test('A23 root switch, parent symlink replacement, rename and same-size write are fenced', async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.root, 'dir'));
  await f.write('dir/A', 'A\n');
  const run = f.reducer();
  await run.run([user]);
  const first = [user, ...turn('g', read('a', 'dir/A', ['A']))];
  await run.run(first);
  await f.write('dir/A', 'B\n');
  await run.run(first);
  assert.equal(lineageFor(run.state, 'a').validity.status, 'stale');
  assert.equal(run.state.files.get('dir/A').version, digest('B\n'));
  const second = [...first, ...turn('new', read('b', 'dir/A', ['B']))];
  await run.run(second);
  await rename(path.join(f.root, 'dir'), path.join(f.root, 'moved'));
  await symlink('moved', path.join(f.root, 'dir'));
  await run.run(second);
  assert.equal(lineageFor(run.state, 'b').validity.status, 'unverified');
  assert.equal(lineageFor(run.state, 'b').validity.recoverable, false);

  const m = createMemory(f.root, f.config, runtime);
  t.after(() => m.close());
  await m.context(event([user]));
  const switched = event(second);
  switched.location = { directory: path.join(f.root, 'moved') };
  assert.equal((await m.context(switched)).fallback_reason, 'project_location_changed');
  assert.deepEqual(switched.messages, second);
  assert.equal((await m.context(event(second))).admission_counts.historical_unknown ?? 0, 0);
});

test('A24 full and paginated reads, normalized cat, empty file and clipped line differ', async t => {
  const f = await fixture(t);
  await f.write('A', '\uFEFFline1\r\nline2\r\n');
  await f.write('E', '');
  await f.write('L', 'z'.repeat(2100) + '\n');
  const run = f.reducer();
  await run.run([user]);
  const cat = (id, text) => ({ call: call(id, 'shell', { command: 'cat A' }), result: result(id, 'shell', text) });
  await run.run([user, ...turn('g', read('full', 'A', ['line1', 'line2']),
    read('page', 'A', ['line1'], { trailer: '\n[Output truncated. Continue reading with offset: 2]' }),
    cat('raw', '\uFEFFline1\r\nline2\r\n'), cat('normalized', 'line1\nline2\n'),
    read('empty', 'E', []), read('clipped', 'L', ['z'.repeat(2000) + '... (line truncated to 2000 chars)']))]);
  assert.equal(byCall(run.state, 'page').fact.continuationOffset, 2);
  assert.equal(byCall(run.state, 'page').fact.completeness, 'truncated');
  assert.equal(byCall(run.state, 'full').fact.completeness, 'whole');
  assert.equal(lineageFor(run.state, 'full').revision.proofKind, 'whole_file_bytes_at_hook');
  assert.deepEqual(byCall(run.state, 'empty').fact.originalRange, [0, 0]);
  assert.equal(byCall(run.state, 'clipped').status, 'unsupported');
});

test('A25 shifted ID-less positions preserve identity, remap preserves lineage and exact reread adds provenance', async t => {
  const f = await fixture(t, { experimentProfile: 'tail-event-diff', maxDiffMs: 1000 });
  const run = f.reducer();
  await f.write('A', 'head\nbody\n');
  await run.run([user]);
  const source = turn('keep', read('k', 'A', ['body'], { offset: 2 }));
  await run.run([user, assistant('discard'), ...source]);
  const originalFact = byCall(run.state, 'k').fact;
  const original = lineageFor(run.state, 'k').revision;
  await run.run([user, ...source]);
  assert.equal(byCall(run.state, 'k').fact.occurrenceId, originalFact.occurrenceId);
  await f.write('A', 'new\nhead\nbody\n');
  await run.run([user, ...source]);
  const remapped = lineageFor(run.state, 'k').revision;
  assert.equal(remapped.lineageId, original.lineageId);
  assert.equal(remapped.predecessorId, original.revisionId);
  assert.deepEqual(remapped.range, [2, 3]);
  assert.equal(remapped.provenanceSegments[0].kind, 'line_remap');
  assert.equal(run.state.newImpulses.length, 0);
  const reread = [user, ...source, ...turn('new-read', read('again', 'A', ['body'], { offset: 3 }))];
  await run.run(reread);
  const expanded = lineageFor(run.state, 'again').revision;
  assert.equal(expanded.lineageId, remapped.lineageId);
  assert.equal(expanded.predecessorId, remapped.predecessorId);
  assert.equal(expanded.provenanceSegments.length, 2);
  assert.equal(run.state.newImpulses.length, 1);
});

test('A26 destructive rewrite, missing source and rollback cannot fabricate a read', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const run = f.reducer();
  await run.run([user]);
  const a = read('a', 'A', ['A']);
  const g1 = assistant('g1', a.call);
  const r1 = tool(a.result);
  const g2 = assistant('g2');
  await run.run([user, g1, r1, g2]);
  const origin = lineageFor(run.state, 'a').originKey;
  await run.run([user, g1, g2]);
  assert.equal(run.state.ledger.length, 0);
  assert.equal(run.state.lifetimes.get(origin), 0);
  const rewritten = await run.run([user, g2, g1, r1]);
  assert.equal(rewritten.epoch, 1);
  assert.equal(byCall(rewritten, 'a').status, 'historical_unknown');
  assert.equal(rewritten.ledger.length, 0);
  assert.equal(rewritten.snapshots.bytes, 0);

  const rollback = f.reducer();
  await rollback.run([user]);
  await rollback.run([user, g1, r1]);
  await rollback.run([user, assistant('g1')]);
  await rollback.run([user, g1, r1]);
  assert.equal(byCall(rollback.state, 'a').status, 'historical_unknown');
});

test('A27 temporary loss can revalidate the same revision, gaps and lost transition snapshots cannot', async t => {
  const f = await fixture(t, { experimentProfile: 'tail-event-diff' });
  await f.write('A', 'same\n');
  const unavailable = files => ({ ...files, probe: async () => ({ reason: 'snapshot_unavailable', stamp: null }) });
  for (const scenario of ['recovery', 'gap', 'old-evicted']) {
    await f.write('A', 'same\n');
    const run = f.reducer();
    await run.run([user]);
    const transcript = [user, ...turn('g1', read('a', 'A', ['same']))];
    await run.run(transcript);
    const revision = lineageFor(run.state, 'a').revision;
    if (scenario === 'old-evicted') run.state.snapshots.drop('A');
    else {
      await run.run(transcript, unavailable);
      assert.deepEqual(lineageFor(run.state, 'a').validity, {
        revisionId: revision.revisionId, status: 'unverified', recoverable: true, reason: 'snapshot_unavailable',
      });
    }
    if (scenario !== 'recovery') await f.write('A', 'new line\nsame\n');
    await run.run(transcript);
    assert.equal(byCall(run.state, 'a').status, 'admitted');
    assert.strictEqual(lineageFor(run.state, 'a').revision, revision);
    assert.equal(lineageFor(run.state, 'a').validity.status, scenario === 'recovery' ? 'current' : 'unverified');
    assert.equal(lineageFor(run.state, 'a').validity.recoverable, false);
    assert.equal(run.state.newImpulses.length, 0);
    if (scenario !== 'recovery') {
      const later = [...transcript, ...turn('fresh', read('b', 'A', ['same'], { offset: 2 }))];
      await run.run(later);
      assert.equal(lineageFor(run.state, 'a').validity.status, 'unverified');
      assert.notEqual(lineageFor(run.state, 'a').lineageId, lineageFor(run.state, 'b').lineageId);
      assert.equal(run.state.newImpulses.length, 1);
    }
  }
});

test('A28 equal basenames and case-sensitive paths never alias, symlink escapes and renames fail closed', async t => {
  const f = await fixture(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'stage1a-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(path.join(f.root, 'x'));
  await mkdir(path.join(f.root, 'y'));
  await f.write('x/X', 'same\n');
  await f.write('y/X', 'same\n');
  await f.write('x/x', 'same\n');
  await writeFile(path.join(outside, 'A'), 'same\n');
  await symlink(path.join(outside, 'A'), path.join(f.root, 'escape'));
  const run = f.reducer();
  await run.run([user]);
  const messages = [user, ...turn('g', read('upper-x', 'x/X', ['same']), read('upper-y', 'y/X', ['same']),
    read('lower', 'x/x', ['same']), read('outside', 'escape', ['same']))];
  await run.run(messages);
  assert.equal(run.state.lineages.size, 3);
  assert.equal(byCall(run.state, 'outside').status, 'unsupported');
  await rename(path.join(f.root, 'x/X'), path.join(f.root, 'x/moved'));
  await run.run([...messages, ...turn('fresh', read('rename', 'x/moved', ['same']))]);
  assert.equal(lineageFor(run.state, 'upper-x').validity.reason, 'deleted');
  assert.equal(lineageFor(run.state, 'rename').validity.status, 'current');
  assert.notEqual(lineageFor(run.state, 'rename').lineageId, lineageFor(run.state, 'upper-x').lineageId);
});

test('A29 multi-path patch deduplicates paths, same-step and post-edit dependencies add no impulse', async t => {
  const f = await fixture(t);
  const code = ['class A {', ' A(Service svc, Other obj) {}', '}'];
  await f.write('A.java', code.join('\n') + '\n');
  await f.write('Service.java', 'service\n');
  await f.write('Other.java', 'other\n');
  const readA = read('r1', 'A.java', code);
  const duplicate = read('r2', 'A.java', code);
  const simultaneous = edit('same', 'Service.java');
  const group1 = turn('g1', readA, duplicate, simultaneous);
  const patch = { call: call('patch', 'patch', {}), result: result('patch', 'patch',
    'Success. Updated the following files:\nM Service.java\nM Other.java\nM Service.java') };
  const run = f.reducer();
  await run.run([user]);
  // Same group read and same-path edit applies to the dependency, not its source.
  await run.run([user, ...group1, assistant('g2', patch.call), assistant('g3')]);
  assert.equal(run.state.ledger.length, 2);
  const replay = [user, ...group1, assistant('g2', patch.call), tool(patch.result), assistant('g3')];
  await run.run(replay);
  assert.equal(run.state.newImpulses.length, 2);
  assert.deepEqual(run.state.ledger.filter(e => e.kind === 'related_edit').map(e => e.targetPathKey).sort(),
    ['Other.java', 'Service.java']);
  const editEvent = [...run.state.edits.values()].find(item => item.logicalStep === 2);
  assert.equal(editEvent.changes.length, 2);
  assert.ok(editEvent.changes.every(change => change.transitionProof === null));
  assertOracle(run.state, f.config);
  await run.run(replay);
  assert.equal(run.state.newImpulses.length, 0);
  await f.write('A.java', 'class A {\n A(Service svc, Other obj) {}\n int n;\n}\n');
  const later = [...replay, ...turn('g4', edit('modify-source', 'A.java')),
    ...turn('g5', edit('other-later', 'Other.java'))];
  await run.run(later);
  assert.equal(run.state.ledger.filter(e => e.kind === 'related_edit').length, 2);
  assert.ok(lineageFor(run.state, 'r1').dependencyEvidence.every(item => item.status === 'unknown'));
});

test('A30 canonical revision identity includes provenance, completeness and normalization', () => {
  const registry = new Map();
  const segment = { kind: 'tool_result', sourceOccurrenceId: 'one', sourceRevisionId: null, originalRange: [0, 1],
    currentRange: [0, 1], sourceContentHash: 'content', normalizationVersion };
  const fields = { lineageId: 'lineage', predecessorId: null, pathKey: 'path', verifiedVersion: 'raw', generation: 0,
    range: [0, 1], contentHash: 'content', completeness: 'whole', normalizationVersion, proofKind: 'range_text_at_hook',
    provenanceSegments: [segment] };
  const canonical = canonicalRevision('scope', fields, registry);
  const duplicate = canonicalRevision('scope', { ...fields, provenanceSegments: [segment, segment] }, registry);
  assert.strictEqual(duplicate, canonical);
  const changes = [{ completeness: 'partial' }, { normalizationVersion: 3 },
    { provenanceSegments: [{ ...segment, sourceOccurrenceId: 'two' }] }];
  const variants = changes.map(change => canonicalRevision('scope', { ...fields, ...change }, registry));
  assert.equal(new Set([canonical, ...variants].map(revision => revision.revisionId)).size, 4);
  assert.ok(Object.isFrozen(canonical.provenanceSegments[0].currentRange));
});

test('A31 SnapshotLease UTF-16 line starts and raw SHA remain distinct across equivalent normalization', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  const first = '\uFEFF😀\r\n\r\nx\ry\n';
  const second = '😀\n\nx\ry';
  await f.write('A', first);
  await run.run([user]);
  const a = [user, ...turn('g1', read('a', 'A', ['😀', '', 'x\ry']))];
  let snapshotA;
  let snapshotB;
  await run.run(a, undefined, snapshots => { snapshotA = { ...snapshots.get('A') }; });
  await f.write('A', second);
  await run.run([...a, ...turn('g2', read('b', 'A', ['😀', '', 'x\ry']))], undefined, snapshots => {
    snapshotB = { ...snapshots.get('A') };
  });
  for (const snapshot of [snapshotA, snapshotB]) {
    assert.deepEqual(snapshot.canonicalLines, ['😀', '', 'x\ry']);
    assert.deepEqual(snapshot.lineStarts, [0, 3, 4]);
    assert.equal(snapshot.normalizationVersion, normalizationVersion);
    assert.equal(snapshot.byteToLineMap, undefined);
    assert.ok(Object.isFrozen(snapshot.canonicalLines) && Object.isFrozen(snapshot.lineStarts));
  }
  assert.equal(snapshotA.rawDigest, digest(first));
  assert.equal(snapshotB.rawDigest, digest(second));
  assert.notEqual(snapshotA.rawDigest, snapshotB.rawDigest);
});

test('A32 reserve before decode using actual line count; dense file and aborted reads release allocations', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  await f.write('dense', '\n'.repeat(4 * MiB));
  await f.write('sparse', 'head\n' + 'x'.repeat(4 * MiB - 5));
  await run.run([user]);
  const before = process.memoryUsage();
  await run.run([user, ...turn('g', read('dense', 'dense', ['']), read('sparse', 'sparse', ['head']))]);
  const after = process.memoryUsage();
  assert.equal(byCall(run.state, 'dense').status, 'pending');
  assert.equal(byCall(run.state, 'sparse').status, 'admitted');
  assert.equal(run.state.metrics.file_reads, 2);
  assert.equal(run.state.metrics.file_hashes, 1);
  assert.equal(byCall(run.state, 'dense').requiredBytes, snapshotReservation(4 * MiB, 4 * MiB));
  assert.ok(run.state.snapshots.peakBytes <= 16 * MiB);
  await run.run([user]);
  assert.equal(run.state.snapshots.bytes, 0);
  const cache = snapshotCache(4096, 60);
  const metrics = { file_checks: 0, file_reads: 0, file_hashes: 0 };
  let fence = true;
  await f.write('abort', 'data\n');
  const files = factualFiles(f.root, 'scope', cache, metrics, () => fence);
  const file = await files.locate('abort');
  const probe = await files.probe(file);
  const reading = files.read(file, probe, () => 0);
  fence = false;
  await reading;
  assert.equal(cache.bytes, 0);
  cache.close();
  t.diagnostic(JSON.stringify({ sparseRawBytes: 4 * MiB, denseRawBytes: 4 * MiB,
    denseReservation: snapshotReservation(4 * MiB, 4 * MiB), peakLogicalBytes: run.state.snapshots.peakBytes,
    rssBefore: before.rss, rssAfter: after.rss, heapBefore: before.heapUsed, heapAfter: after.heapUsed }));
});

test('new diagnostics expose closed counts and reasons, preserving raw rejected requests and filtering canaries', async t => {
  const f = await fixture(t);
  const canary = 'CANARY_1A_PATH_TEXT';
  await f.write(canary, canary + '\n');
  const messages = [user, ...turn('group', read(canary, canary, [canary]))];
  const memory = createMemory(f.root, f.config, runtime);
  t.after(() => memory.close());
  const input = event(messages);
  const decision = await memory.context(input);
  assert.deepEqual(decision.admission_counts, { historical_unknown: 1 });
  assert.deepEqual(decision.admission_reasons, { missing_execution_anchor: 1 });
  assert.ok(!JSON.stringify(decision).includes(canary));
  assert.deepEqual(input.messages, messages);
});

test('review R1 / A14 A26: a destructive rewrite revokes host evidence and remembers retired groups', async t => {
  const f = await fixture(t);
  await f.write('A', 'A\n');
  const a = read('a', 'A', ['A']);
  for (const kept of [true, false]) {
    const memory = createMemory(f.root, f.config, runtime);
    t.after(() => memory.close());
    const group = assistant('old', a.call);
    const next = assistant('next');
    const host = { sessionID: 'session', assistantMessageID: 'old', id: 'a', executed: false };
    memory.observe({ type: 'session.execution.started', id: 'old-execution', data: host });
    memory.observe({ type: 'session.tool.input.started', data: { ...host, name: 'read' } });
    memory.observe({ type: 'session.tool.called', data: { ...host, input: a.call.input } });
    memory.observe({ type: 'session.tool.success', data: { ...host, content: [{ type: 'text', text: a.result.result.value }] } });
    assert.equal((await memory.context(event([user, group, tool(a.result), next]))).causal_anchor_counts.host_events, 1);

    const rewrite = kept ? [user, next, group] : [user, assistant('inserted'), next];
    assert.equal((await memory.context(event(rewrite))).history_epoch, 1);
    const replay = kept ? [...rewrite, tool(a.result)] : [...rewrite, group, tool(a.result)];
    const replayEvent = event(replay);
    const result = await memory.context(replayEvent);
    assert.equal(result.new_observations, 0, kept ? 'same group in a new epoch' : 'retired group reappears after a reset');
    assert.deepEqual(result.impulses, []);
    assert.deepEqual(replayEvent.messages, replay);
    assert.equal((await memory.context(event(replay))).new_observations, 0);
    memory.observe({ type: 'session.execution.started', id: 'new-execution', data: host });
    memory.observe({ type: 'session.tool.input.started', data: { ...host, name: 'read' } });
    memory.observe({ type: 'session.tool.called', data: { ...host, input: a.call.input } });
    memory.observe({ type: 'session.tool.success', data: { ...host, content: [{ type: 'text', text: a.result.result.value }] } });
    assert.equal((await memory.context(event(replay))).new_observations, 0);
    const current = await memory.context(event([...replay, ...turn('fresh', read('fresh', 'A', ['A']))]));
    assert.equal(current.new_observations, 1);
  }
});

test('review R2 / A04 A17: a stamp transition under capacity pressure survives pending retirement', async t => {
  const f = await fixture(t, { snapshotSessionBytes: 4096 });
  const run = f.reducer();
  await f.write('A', 'same\naaaa\n');
  await run.run([user]);
  const pressure = run.state.snapshots.reserve(3500);
  t.after(() => pressure.release());
  const late = read('late', 'A', ['same']);
  const original = [user, ...turn('partial', read('pending', 'A', ['same'])), assistant('late', late.call)];
  await run.run(original);
  assert.equal(byCall(run.state, 'pending').status, 'pending');
  assert.equal(run.state.files.get('A').version, null);

  await f.write('A', 'same\nbbbb\n');
  await run.run(original);
  assert.equal(byCall(run.state, 'pending').status, 'terminal');
  const changedHook = run.state.lastHistory.hookId;
  await run.run(original);
  pressure.release();
  await run.run([...original, tool(late.result)]);
  assert.equal(byCall(run.state, 'late').status, 'terminal');
  assert.equal(byCall(run.state, 'late').reason, 'continuity_lost');
  assert.equal(run.state.files.get('A').lastChangeHook, changedHook);
  assert.deepEqual(run.state.ledger, []);
});

test('review R3 / A32: full 4 MiB sparse content hashes without a whole-range escaped JSON allocation', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  const special = ('\\\x01\r\t\b\f<>&"😀').repeat(20_000) + '😀';
  const body = special + 'x'.repeat(4 * MiB - Buffer.byteLength(special) - 1) + '\n';
  await f.write('A', body);
  await run.run([user]);
  const cat = { call: call('cat', 'shell', { command: 'cat A' }), result: result('cat', 'shell', body) };
  const stringify = JSON.stringify;
  const expectedHash = digest(stringify([2, 'canonical-content', [body.slice(0, -1)]]));
  let encodedWholeRange = false;
  JSON.stringify = function (value, ...args) {
    if (Array.isArray(value) && value[1] === 'canonical-content' &&
        value[2]?.some(line => line.length > MiB)) encodedWholeRange = true;
    return stringify.call(this, value, ...args);
  };
  const before = process.memoryUsage();
  try {
    await run.run([user, ...turn('g', cat)]);
  } finally {
    JSON.stringify = stringify;
  }
  const after = process.memoryUsage();
  assert.equal(byCall(run.state, 'cat').status, 'admitted');
  assert.equal(lineageFor(run.state, 'cat').revision.contentHash, expectedHash);
  assert.equal(encodedWholeRange, false);
  assert.ok(run.state.snapshots.peakBytes <= 16 * MiB);
  t.diagnostic(JSON.stringify({ rawBytes: Buffer.byteLength(body), peakLogicalBytes: run.state.snapshots.peakBytes,
    rssBefore: before.rss, rssAfter: after.rss, heapBefore: before.heapUsed, heapAfter: after.heapUsed }));
});

test('review R3 / A32: over-limit escaped suffix falls back before serializing the snapshot', async t => {
  const f = await fixture(t);
  for (const count of [500_000, 4 * MiB - 1]) {
    const body = '<'.repeat(count) + '\n';
    await f.write('A', body);
    const memory = createMemory(f.root, f.config, runtime);
    t.after(() => memory.close());
    await memory.context(event([user]));
    const cat = { call: call('cat', 'shell', { command: 'cat A' }), result: result('cat', 'shell', body) };
    const request = event([user, ...turn('g', cat)]);
    const stringify = JSON.stringify;
    let encodedWholeSuffix = false;
    JSON.stringify = function (value, ...args) {
      if (value?.files?.some(file => file.ranges?.some(range => range.text?.some(line => line.length >= count)))) {
        encodedWholeSuffix = true;
      }
      return stringify.call(this, value, ...args);
    };
    let decision;
    try {
      decision = await memory.context(request);
    } finally {
      JSON.stringify = stringify;
    }
    assert.equal(decision.admission_counts.admitted, 1);
    assert.equal(decision.fallback_reason, count === 500_000 ? 'candidate_overflow' : 'original_overflow');
    assert.equal(encodedWholeSuffix, false);
    assert.equal(request.messages[2].content[0].result.value, body);
  }

  const short = '<😀\x01>&'.repeat(401);
  await f.write('A', short + '\n');
  const memory = createMemory(f.root, f.config, runtime);
  t.after(() => memory.close());
  await memory.context(event([user]));
  const request = event([user, ...turn('short', read('short', 'A', [short]))]);
  const decision = await memory.context(request);
  assert.equal(decision.fallback_count, 0);
  const suffix = request.messages.at(-1).content[0].text;
  assert.equal(decision.suffix_bytes, Buffer.byteLength(suffix));
  assert.deepEqual(JSON.parse(suffix.split('\n')[1]).files[0].ranges[0].text, [short]);
  assert.ok(suffix.includes('\\u003c😀\\u0001\\u003e\\u0026'));

  await f.write('A', 'A\n');
  const limited = createMemory(f.root, resolveExperiment({ experimentProfile: 'tail-event', snapshotSessionBytes: 8192, verifiedCarrierRoutes: [route] }), runtime);
  t.after(() => limited.close());
  await limited.context(event([user]));
  const small = [user, ...turn('small', read('small', 'A', ['A']))];
  const denied = event(small);
  const first = await limited.context(denied);
  assert.equal(first.fallback_reason, 'snapshot_capacity');
  assert.equal(first.new_observations, 1);
  assert.deepEqual(denied.messages, small);
  const retry = await limited.context(event(small));
  assert.equal(retry.admission_counts.admitted, 1);
  assert.deepEqual(retry.impulses, []);
});

test('review R4 / A16: pending retries when an open probe recovers with the same stat stamp', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  await f.write('A', 'A\n');
  await run.run([user]);
  const transcript = [user, ...turn('g', read('a', 'A', ['A']))];
  let readable = false;
  let attemptedReads = 0;
  const simulate = files => ({
    ...files,
    probeReadable: async (_target, evidence) => ({ ...evidence, readable }),
    read: (target, evidence, ...args) => {
      attemptedReads++;
      return readable ? files.read(target, evidence, ...args) : { ...evidence, reason: 'snapshot_unavailable' };
    },
  });
  await run.run(transcript, simulate);
  const first = byCall(run.state, 'a').firstEvidence;
  assert.equal(byCall(run.state, 'a').status, 'pending');
  assert.ok(first.stamp);
  await run.run(transcript, simulate);
  assert.equal(attemptedReads, 1);
  readable = true;
  await run.run(transcript, simulate);
  assert.equal(byCall(run.state, 'a').status, 'admitted');
  assert.equal(byCall(run.state, 'a').lastRetryTrigger, 'availability_changed');
  assert.strictEqual(byCall(run.state, 'a').firstEvidence, first);
  assert.equal(run.state.files.get('A').stamp, first.stamp);
  assert.equal(run.state.newImpulses.length, 1);
  await run.run(transcript, simulate);
  assert.equal(attemptedReads, 2);
  assert.deepEqual(run.state.newImpulses, []);
});

test('review R3 / A32: unavailable dependency workspace preserves admission without a speculative edge', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  const body = 'class A {\n A(Service service) {}\n /* ' + 'x'.repeat(32 * 1024) + ' */\n}\n';
  await f.write('A.java', body);
  const cache = run.state.snapshots;
  const reserve = cache.reserve;
  let verifying = false;
  let denials = 0;
  cache.reserve = size => {
    if (!verifying || size <= 16 * 1024) return reserve(size);
    denials++;
    return null;
  };
  await run.run([user]);
  const cat = { call: call('a', 'shell', { command: 'cat A.java' }), result: result('a', 'shell', body) };
  const messages = [user, ...turn('read', cat)];
  await run.run(messages, files => ({
    ...files,
    read: async (...args) => {
      const observed = await files.read(...args);
      verifying = true;
      return observed;
    },
  }));
  assert.equal(byCall(run.state, 'a').status, 'admitted');
  assert.equal(denials, 1);
  assert.equal(run.state.metrics.dependency_capacity_count, 1);
  verifying = false;
  await run.run([...messages, ...turn('edit', edit('edit', 'Service.java'))]);
  assert.deepEqual(run.state.ledger.map(item => item.kind), ['direct_read']);
});

test('review R5 / A11 A29: independent event-set and score oracle follows transcript fixtures', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  const a = ['class A {', ' A(Service service, Other other) {}', '}'];
  const b = ['class B {', ' B(Service service) {}', '}'];
  await f.write('A.java', a.join('\n') + '\n');
  await f.write('B.java', b.join('\n') + '\n');
  const prefix = [user, ...turn('historical', read('old-a', 'A.java', a))];
  await run.run(prefix);
  const seen = [...prefix, ...turn('aliases', read('a1', 'A.java', a), read('a2', 'A.java', a)),
    ...turn('parallel', read('b1', 'B.java', b), edit('parallel-edit', 'Service.java'))];
  const patch = {
    call: call('late-patch', 'patch', {}),
    result: result('late-patch', 'patch', 'Success. Updated the following files:\nM Service.java\nM Other.java\nM Service.java'),
  };
  const patchGroup = assistant('patch-group', patch.call);
  const later = assistant('later');
  const direct = [
    ['a1', 'direct_read', 2, 'a1', null, 1],
    ['a2', 'direct_read', 2, 'a1', null, 1],
    ['b1', 'direct_read', 3, 'b1', null, 1],
    ['parallel-edit', 'related_edit', 3, 'a1', 'Service.java', 0.5],
  ];
  const withPatch = [...direct,
    ['late-patch', 'related_edit', 4, 'a1', 'Other.java', 0.5],
    ['late-patch', 'related_edit', 4, 'a1', 'Service.java', 0.5],
    ['late-patch', 'related_edit', 4, 'b1', 'Service.java', 0.5],
  ];
  function compareLedger(state, expected) {
    const byOccurrence = new Map(state.lastHistory.results.map(item => [item.occurrenceId, item.callID]));
    const lineageNames = new Map(['a1', 'b1'].map(id => [lineageFor(state, id)?.lineageId, id]));
    assert.equal(lineageFor(state, 'a1'), lineageFor(state, 'a2'));
    const eventSet = state.ledger.map(item => {
      const fields = [item.sourceOccurrenceId, item.kind, item.targetLineageId, item.targetPathKey];
      assert.equal(item.eventKey, digest(JSON.stringify([2, 'logical-event', ...fields])));
      return [byOccurrence.get(item.sourceOccurrenceId), item.kind, item.logicalStep,
        lineageNames.get(item.targetLineageId), item.targetPathKey, item.weight];
    });
    const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
    assert.deepEqual(sorted(eventSet), sorted(expected));
  }
  function check(state, expected) {
    compareLedger(state, expected);
    for (const id of ['a1', 'b1']) {
      const predictedWeights = expected.filter(row => row[3] === id).map(row => [row[2], row[5], row[1]]);
      const predicted = oracle(predictedWeights, 5, f.config.halfLifeSteps);
      const actual = lineageFor(state, id).utilityState;
      assert.equal(actual.lastDirectReadStep, predicted.lastDirectReadStep);
      assert.equal(actual.activationStep, predicted.activationStep);
      assert.ok(Math.abs(actual.score - predicted.score) < 1e-14);
    }
  }

  check(await run.run([...seen, patchGroup, later]), direct);
  const transcript = [...seen, patchGroup, tool(patch.result), later];
  check(await run.run(transcript), withPatch);
  const state = await run.run(transcript);
  check(state, withPatch);
  assert.deepEqual(state.newImpulses, []);

  // A reducer that drops an event and then computes its score consistently
  // passes the old ledger-fed oracle. The transcript oracle rejects that mutant.
  const lost = state.ledger.filter(item =>
    !(item.kind === 'related_edit' && item.targetPathKey === 'Other.java'));
  const replay = replayUtility(new Map(lost.map(item => [item.eventKey, item])), state.step, f.config.halfLifeSteps);
  const mutant = { ...state, ledger: lost, lineages: new Map([...state.lineages].map(([id, lineage]) =>
    [id, { ...lineage, utilityState: replay.states.get(id) }])) };
  assertOracle(mutant, f.config);
  assert.throws(() => compareLedger(mutant, withPatch), assert.AssertionError);
  check(await run.run(seen), direct);
  assert.deepEqual(run.state.newImpulses, []);
});

test('review R3 / A32: raw rewrite history respects workspace before escaping a full tool result', async t => {
  const f = await fixture(t);
  const body = '\x01'.repeat(500_000) + '\n';
  await f.write('A', body);
  const memory = createMemory(f.root, resolveExperiment({
    experimentProfile: 'masking-fixed', snapshotSessionBytes: 2 * MiB, maxRequestBytes: 8 * MiB,
  }));
  t.after(() => memory.close());
  await memory.context(event([user]));
  const cat = { call: call('cat', 'shell', { command: 'cat A' }), result: result('cat', 'shell', body) };
  const request = event([user, ...turn('cat', cat)]);
  const stringify = JSON.stringify;
  let serializedRaw = false;
  JSON.stringify = function (value, ...args) {
    const encoded = stringify.call(this, value, ...args);
    if (value?.role === 'tool' && encoded.length > body.length) serializedRaw = true;
    return encoded;
  };
  let decision;
  try {
    decision = await memory.context(request);
  } finally {
    JSON.stringify = stringify;
  }
  assert.equal(decision.admission_counts.admitted, 1);
  assert.equal(decision.fallback_reason, 'snapshot_capacity');
  assert.equal(serializedRaw, false);
  assert.equal(request.messages[2].content[0].result.value, body);
});

test('N1: equivalent admitted reads replay the same dependency evidence under session pressure', async t => {
  const f = await fixture(t, { snapshotSessionBytes: 10_000 });
  const source = 'class A { A(Service svc) {} }';
  const filler = 'B'.repeat(2000);
  await f.write('A.java', source + '\n');
  await f.write('B.txt', filler + '\n');
  await f.write('Service.java', 'class Service {}\n');
  const a = read('a', 'A.java', [source]);
  const b = read('b', 'B.txt', [filler]);
  const group = assistant('reads', a.call, b.call);
  const complete = [user, group, tool(a.result, b.result)];
  const edited = [...complete, ...turn('edit', edit('change', 'Service.java'))];

  const collect = async head => {
    const run = f.reducer();
    await run.run([user]);
    if (head) await run.run([user, group, tool(head.result)]);
    const state = await run.run(complete);
    assert.deepEqual(statuses(state), ['admitted', 'admitted']);
    await run.run(edited);
    return {
      dependencies: lineageFor(state, 'a').dependencyEvidence,
      events: state.ledger,
      utility: lineageFor(state, 'a').utilityState,
    };
  };

  const split = await collect(a);
  const batch = await collect(null);
  assert.equal(split.events.filter(item => item.kind === 'related_edit').length, 1);
  assert.deepEqual(batch, split);
  assert.deepEqual(await collect(b), split);
});

test('N2: a stable successful one-byte probe cannot repeatedly retry failed full reads', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  await f.write('A', 'A\n');
  await run.run([user]);
  const messages = [user, ...turn('g', read('a', 'A', ['A']))];
  let attempts = 0;
  let probeSuccess = true;
  let readSuccess = false;
  const simulate = files => ({
    ...files,
    probeReadable: async (_target, evidence) => ({ ...evidence, readable: probeSuccess }),
    read: (target, evidence, ...rest) => {
      attempts++;
      return readSuccess ? files.read(target, evidence, ...rest) :
        { ...evidence, readable: false, reason: 'snapshot_unavailable' };
    },
  });
  await run.run(messages, simulate);
  const first = byCall(run.state, 'a').firstEvidence;
  await run.run(messages, simulate);
  assert.equal(attempts, 2);
  const lastEvidence = byCall(run.state, 'a').attemptedEvidenceKey;
  for (let retry = 0; retry < 4; retry++) {
    await run.run(messages, simulate);
    assert.equal(byCall(run.state, 'a').status, 'pending');
  }
  assert.equal(attempts, 2);
  assert.equal(byCall(run.state, 'a').attemptedEvidenceKey, lastEvidence);
  assert.strictEqual(byCall(run.state, 'a').firstEvidence, first);
  assert.deepEqual(run.state.ledger, []);
  readSuccess = true;
  await run.run(messages, simulate);
  assert.equal(attempts, 2);
  probeSuccess = false;
  await run.run(messages, simulate);
  assert.equal(attempts, 2);
  probeSuccess = true;
  await run.run(messages, simulate);
  assert.equal(attempts, 3);
  assert.equal(byCall(run.state, 'a').status, 'admitted');
  assert.equal(run.state.newImpulses.length, 1);
});

test('N3: bounded workspace preserves the prior Java heuristic for a 128 KiB source', async t => {
  const f = await fixture(t);
  const run = f.reducer();
  const header = 'class A {\n A(Service svc) {}\n /* ';
  const trailer = ' */\n}\n';
  const body = header + 'x'.repeat(128 * 1024 - header.length - trailer.length) + trailer;
  await f.write('A.java', body);
  await run.run([user]);
  const cat = { call: call('a', 'shell', { command: 'cat A.java' }), result: result('a', 'shell', body) };
  await run.run([user, ...turn('r', cat), ...turn('e', edit('edit', 'Service.java'))]);
  assert.equal(byCall(run.state, 'a').status, 'admitted');
  assert.deepEqual(lineageFor(run.state, 'a').dependencyEvidence.map(evidence => evidence.targetPathKey), ['Service.java']);
  assert.equal(run.state.ledger.filter(item => item.kind === 'related_edit').length, 1);
});

test('N1: capacity rejection is canonical unknown; released capacity restores proof once', async t => {
  const f = await fixture(t, { snapshotSessionBytes: 10_000 });
  const source = 'class A { A(Service svc) {} /* ' + 'x'.repeat(230) + ' */ }';
  const filler = 'B'.repeat(2000);
  await f.write('A.java', source + '\n');
  await f.write('B.txt', filler + '\n');
  await f.write('Service.java', 'class Service {}\n');
  const a = read('a', 'A.java', [source]);
  const b = read('b', 'B.txt', [filler]);
  const group = assistant('reads', a.call, b.call);
  const onlyA = [user, group, tool(a.result)];
  const both = [user, group, tool(a.result, b.result)];
  const change = turn('edit', edit('change', 'Service.java'));
  const withEdit = [...both, ...change];
  let canonical;
  for (const head of [a, null, b]) {
    const run = f.reducer();
    await run.run([user]);
    if (head) {
      await run.run([user, group, tool(head.result)]);
      if (head === a) assert.equal(lineageFor(run.state, 'a').dependencyEvidence[0].status, 'known');
    }
    await run.run(both);
    assert.deepEqual(statuses(run.state), ['admitted', 'admitted']);
    await run.run(withEdit);
    const [evidence] = lineageFor(run.state, 'a').dependencyEvidence;
    assert.deepEqual([evidence.status, evidence.reason, evidence.targetPathKey], ['unknown', 'snapshot_capacity', null]);
    assert.deepEqual(run.state.ledger.map(event => event.kind), ['direct_read', 'direct_read']);
    const view = { evidence, ledger: run.state.ledger, utility: lineageFor(run.state, 'a').utilityState };
    if (canonical) assert.deepEqual(view, canonical);
    else canonical = view;

    await run.run([...onlyA, ...change]);
    assert.equal(lineageFor(run.state, 'a').dependencyEvidence[0].status, 'known');
    assert.equal(run.state.newImpulses.filter(event => event.kind === 'related_edit').length, 1);
    await run.run([...onlyA, ...change]);
    assert.deepEqual(run.state.newImpulses, []);
  }
  const continued = f.reducer();
  await continued.run([user]);
  await continued.run([...onlyA, ...change]);
  const original = continued.state.newImpulses.find(event => event.kind === 'related_edit');
  assert.ok(original);
  await continued.run(withEdit);
  assert.ok(continued.state.ledger.every(event => event.kind !== 'related_edit'));
  await continued.run([...onlyA, ...change]);
  assert.equal(continued.state.ledger.find(event => event.kind === 'related_edit').eventKey, original.eventKey);
  assert.deepEqual(continued.state.newImpulses, []);

  const empty = f.reducer();
  await f.write('Empty.java', 'class Empty {}\n');
  await empty.run([user]);
  await empty.run([user, ...turn('empty', read('empty', 'Empty.java', ['class Empty {}']))]);
  const [evidence] = lineageFor(empty.state, 'empty').dependencyEvidence;
  assert.deepEqual([evidence.status, evidence.reason, evidence.targetPathKey], ['known', undefined, null]);
});

test('N3: bounded analyzer matches legacy regex semantics over composed sources', () => {
  const declarations = [
    ' A(Service s, final Other o, Thing[] skipped) {}',
    ' public A(final\n Service s, Other o,) {}',
    ' private final Factory f = new Factory();',
    ' private final Service s = new Service();',
    ' A(final Service s, int n, $_Invalid z) {}',
  ];
  const comments = [
    '// A(Ghost x) {}\r\n',
    '/* A(Ghost x) {} \n import other.*; */\n',
    'String s = "A(Ghost x) {} \\" example";\n',
    'String s = """\n class A { A(Ghost x) {} }\n """;\n',
    "char c = '\\'';\n",
    '/* open comment to EOF',
  ];
  const imports = ['', 'import other.Service;', 'import static other.Factory;', 'import other.*;'];
  for (const statement of declarations) for (const comment of comments) for (const imported of imports) {
    const lines = [imported, 'class A {', statement, comment, declarations[2], '}'];
    const expected = javaDependencies('src/A.java', lines.join('\n'));
    assert.deepEqual(snapshotJavaDependencies('src/A.java', { lines }, 0, lines.length), expected);
  }
  const lines = ['class A {', declarations[0], declarations[2], '}'];
  let reservations = 0;
  assert.equal(snapshotJavaDependencies('src/A.java', { lines }, 0, lines.length, () => ++reservations < 2), null);
});
