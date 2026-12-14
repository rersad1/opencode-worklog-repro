import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMemory, memoryOptions } from './memory.js';

const prompt = { id: 'prompt', role: 'user', content: [{ type: 'text', text: 'Fix the rate.' }] };
const system = [{ type: 'text', text: 'Keep the public API.' }];

function turn(id, name, input, value, type = 'text') {
  return [
    { id: 'assistant-' + id, role: 'assistant', content: [{ type: 'tool-call', id, name, input }] },
    { role: 'tool', content: [{ type: 'tool-result', id, name, result: { type, value } }] },
  ];
}

function page(file, from, lines) {
  return 'Read file ' + file + ', lines ' + from + '-' + (from + lines.length - 1) + '\n' +
    lines.map((line, i) => (from + i) + ': ' + line).join('\n');
}

function read(id, file, offset, lines, content = false) {
  const output = page(file, offset, lines);
  return content
    ? turn(id, 'read', { path: file, offset }, [{ type: 'text', text: output }], 'content')
    : turn(id, 'read', { path: file, offset }, output);
}

function output(messages, id) {
  const item = messages.flatMap(message => message.content).find(part => part.type === 'tool-result' && part.id === id);
  return item.result.type === 'content' ? item.result.value[0].text : item.result.value;
}

async function harness(t, options) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'worklog-memory-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const memory = createMemory(directory, memoryOptions(options));
  const history = [prompt];
  return {
    memory, history,
    write: (file, contents) => writeFile(path.join(directory, file), contents),
    remove: file => rm(path.join(directory, file)),
    async request(sessionID = 'main') {
      const messages = history.slice();
      const event = { sessionID, messages, system };
      const decision = await memory.context(event);
      assert.deepEqual(event.system, system);
      assert.equal(messages[0], prompt);
      return { messages, decision };
    },
  };
}

test('cleanup keeps all unique current reads over 2200 bytes, including an older unpinned ISSUE.md', async t => {
  const { history, request, write } = await harness(t, { policy: 'cleanup', budgetBytes: 2200 });
  const files = [['ISSUE.md', 'Preserve the public API.'], ['A.txt', 'a'.repeat(1300)], ['B.txt', 'b'.repeat(1300)]];
  for (const [file, line] of files) {
    await write(file, line + '\n');
    history.push(...read(file, file, 1, [line]));
    await request();
  }
  for (let step = 0; step < 12; step += 1) {
    history.push(...turn('grep-' + step, 'grep', { pattern: 'test' }, 'No matches found'));
    await request();
  }
  const { messages, decision } = await request();
  assert.equal(decision.budget_bytes, null);
  assert.ok(decision.before_bytes > 2200);
  assert.equal(decision.after_bytes, decision.before_bytes);
  for (const [file, line] of files) assert.equal(output(messages, file), page(file, 1, [line]));
});

test('cleanup keeps the first exact copy and replaces only later copies when the pointer saves bytes', async t => {
  const { history, request, write } = await harness(t, { policy: 'cleanup' });
  const contents = 'source line '.repeat(20);
  await write('A.txt', contents);
  await write('B', 'x');
  history.push(...read('first', 'A.txt', 1, [contents], true));
  const early = (await request()).messages.at(-1);
  history.push(...turn('same-version-write', 'write', { path: 'A.txt' }, 'Wrote file successfully: A.txt'));
  history.push(...read('duplicate', 'A.txt', 1, [contents], true));
  history.push(...turn('tiny-first', 'shell', { command: 'cat B' }, 'x'));
  history.push(...turn('tiny-repeat', 'shell', { command: 'cat B' }, 'x'));
  const { messages, decision } = await request();
  assert.equal(messages[2], early);
  assert.equal(output(messages, 'first'), page('A.txt', 1, [contents]));
  assert.equal(output(messages, 'duplicate'), '[worklog: duplicate] A.txt:1-1 (earlier result)');
  assert.equal(output(history, 'duplicate'), page('A.txt', 1, [contents]));
  assert.equal(output(messages, 'tiny-repeat'), 'x');
  assert.equal(decision.cleanup.exact_duplicate_results, 2);
  assert.deepEqual(decision.duplicate_calls, ['duplicate']);
});

test('cleanup keeps unavailable versions and marks older results only after a verified change', async t => {
  const { history, request, write, remove } = await harness(t, { policy: 'cleanup' });
  await write('A.txt', 'old\n');
  history.push(...read('old', 'A.txt', 1, ['old']));
  await request();
  await remove('A.txt');
  history.push(...read('unknown', 'B.txt', 1, ['unverified but useful']));
  let result = await request();
  assert.equal(result.decision.cleanup.stale_results, 0);
  assert.equal(output(result.messages, 'old'), page('A.txt', 1, ['old']));
  assert.equal(output(result.messages, 'unknown'), page('B.txt', 1, ['unverified but useful']));

  await write('A.txt', 'new\n');
  history.push(...turn('edit', 'edit', { path: 'A.txt' }, 'Edited A.txt (1 replacement)'));
  history.push(...read('new', 'A.txt', 1, ['new']));
  result = await request();
  assert.equal(output(result.messages, 'old'), '[worklog: stale] A.txt:1-1');
  assert.equal(output(history, 'old'), page('A.txt', 1, ['old']));
  assert.equal(output(result.messages, 'new'), page('A.txt', 1, ['new']));
  assert.deepEqual(result.decision.cleanup.stale_calls, ['old']);
});

test('cleanup retains overlapping ranges and distinct text representations of the same version', async t => {
  const { history, request, write } = await harness(t, { policy: 'cleanup' });
  const lines = ['a'.repeat(80), 'b'.repeat(80), 'c'.repeat(80)];
  const raw = lines.join('\r\n') + '\r\n';
  const normalized = lines.join('\n') + '\n';
  await write('A.txt', raw);
  history.push(...read('first', 'A.txt', 1, lines.slice(0, 2)));
  history.push(...read('overlap', 'A.txt', 2, lines.slice(1)));
  history.push(...turn('raw', 'shell', { command: 'cat A.txt' }, raw));
  history.push(...turn('normalized', 'shell', { command: 'cat A.txt' }, normalized));
  const { messages, decision } = await request();
  assert.equal(output(messages, 'first'), page('A.txt', 1, lines.slice(0, 2)));
  assert.equal(output(messages, 'overlap'), page('A.txt', 2, lines.slice(1)));
  assert.equal(output(messages, 'raw'), raw);
  assert.equal(output(messages, 'normalized'), normalized);
  assert.equal(decision.cleanup.exact_duplicate_results, 0);
  assert.equal(decision.after_bytes, decision.before_bytes);
});

test('deduplicates a read and cat of the same version and range, while preserving other ranges and shell output', async t => {
  const { history, request, write } = await harness(t, { policy: 'half_life', budgetBytes: 1000 });
  const lines = ['first α', 'second β', 'third γ'];
  const file = 'Example.java';
  const raw = lines.join('\n') + '\n';
  await write(file, raw);
  history.push(...read('page', file, 2, [lines[1]], true));
  await request();
  history.push(...read('full', file, 1, lines, true));
  await request();
  history.push(...turn('cat', 'shell', { command: 'cat -- Example.java' }, raw));
  let result = await request();
  assert.equal(output(result.messages, 'full'), '[worklog: duplicate]');
  assert.equal(output(history, 'full'), page(file, 1, lines));
  assert.equal(output(result.messages, 'cat'), raw);
  assert.equal(output(result.messages, 'page'), page(file, 2, [lines[1]]));
  assert.deepEqual(result.decision.observations.map(({ start, end }) => [start, end]), [[2, 2], [1, 3]]);
  assert.equal(result.decision.after_bytes, Buffer.byteLength(
    output(result.messages, 'page') + output(result.messages, 'full') + raw));
  history.push(...turn('compound', 'shell', { command: 'cat Example.java && pwd' }, raw));
  result = await request();
  assert.equal(output(result.messages, 'compound'), raw);
  assert.equal(result.decision.observations.length, 2);
});

test('a retry and redelivered history do not boost an observation twice', async t => {
  const { history, memory, request, write } = await harness(t, { policy: 'event', directWeight: 2, relationWeight: 0.75 });
  const controller = ['class Controller {', '    Controller(Service service) {}', '}'];
  await write('Controller.java', controller.join('\n') + '\n');
  await write('Service.java', 'class Service { int tariff = 1; }\n');
  assert.equal((await request()).decision.step, 1);
  history.push(...read('first', 'Controller.java', 1, controller));
  assert.equal((await request()).decision.observations[0].score, 2);

  const edit = { path: 'Service.java', oldString: 'tariff = 1', newString: 'tariff = 2' };
  history.push(...turn('fail', 'edit', edit, { error: 'permission' }, 'error'));
  let { decision } = await request();
  assert.deepEqual(decision.impulses, []);
  await write('Service.java', 'class Service { int tariff = 2; }\n');
  history.push(...turn('edit', 'edit', edit, 'Edited Service.java (1 replacement)'));
  ({ decision } = await request());
  const score = 2 * 2 ** (-2 / 8) + 0.75;
  assert.ok(Math.abs(decision.observations[0].score - score) < 1e-10);
  assert.deepEqual(decision.impulses.map(({ kind, weight }) => [kind, weight]), [['related_edit', 0.75]]);
  let retry = (await request()).decision;
  assert.equal(retry.step, decision.step);
  assert.equal(retry.retry, 1);
  assert.deepEqual(retry.observations, decision.observations);
  assert.deepEqual(retry.impulses, decision.impulses);
  memory.retry({ sessionID: 'main', decision: { retry: true } });
  history.push({ id: 'partial', role: 'assistant', content: [{ type: 'text', text: 'Partial stream.' }] });
  retry = (await request()).decision;
  assert.equal(retry.step, decision.step);
  assert.equal(retry.retry, 2);
  assert.deepEqual(retry.observations, decision.observations);
  assert.equal(retry.impulses.length, 1);

  history.push(...read('repeat', 'Controller.java', 1, controller));
  const repeat = await request();
  const expected = score * 2 ** (-1 / 8) + 2;
  assert.ok(Math.abs(repeat.decision.observations[0].score - expected) < 1e-10);
  assert.equal(repeat.decision.impulses.length, 1);
  assert.equal(output(repeat.messages, 'first'), '[worklog: duplicate]');
  assert.match(output(repeat.messages, 'repeat'), /Controller\(Service service\)/);
  const other = (await request('other-session')).decision;
  assert.equal(other.retry, 0);
  assert.notEqual(other.step, repeat.decision.step);
});

test('a write outside a known range invalidates that observation and a reread gets a new ID', async t => {
  const { history, request, write } = await harness(t, { policy: 'event' });
  const name = 'Service.java';
  await write(name, 'keep\nold\n');
  history.push(...read('old', name, 1, ['keep']));
  const before = (await request()).decision.observations[0];
  await write(name, 'keep\nnew\n');
  history.push(...turn('shell-edit', 'shell', { command: 'some edit' }, 'updated'));
  const invalidated = await request();
  assert.equal(output(invalidated.messages, 'old'), '[worklog: stale]');
  assert.deepEqual(invalidated.decision.stale, [before.id]);
  history.push(...read('new', name, 1, ['keep']));
  const after = await request();
  assert.equal(output(after.messages, 'old'), '[worklog: stale]');
  assert.equal(output(after.messages, 'new'), page(name, 1, ['keep']));
  assert.notEqual(after.decision.observations[1].version, before.version);
  assert.notEqual(after.decision.observations[1].id, before.id);

  await write(name, 'keep\nold\n');
  history.push(...read('recreated', name, 1, ['keep']));
  const recreated = await request();
  assert.equal(output(recreated.messages, 'old'), '[worklog: stale]');
  assert.equal(output(recreated.messages, 'recreated'), page(name, 1, ['keep']));
  assert.equal(recreated.decision.observations[2].version, before.version);
  assert.notEqual(recreated.decision.observations[2].id, before.id);
});

test('a confirmed reread after A → B → A → B gets a fresh observation', async t => {
  const configurations = [
    { policy: 'cleanup' },
    { policy: 'event', budgetBytes: null },
    { policy: 'event' },
    { policy: 'half_life' },
  ];
  for (const options of configurations) {
    for (const recognizedWrite of [true, false]) {
      await t.test(JSON.stringify({ ...options, recognizedWrite }), async t => {
        const { history, request, write } = await harness(t, options);
        const file = 'Source.txt';
        const versions = ['A', 'B', 'A', 'B'].map(line => ('code ' + line + ' ').repeat(20).trimEnd());
        const observations = [];
        for (const [index, line] of versions.entries()) {
          await write(file, line + '\n');
          if (index > 0 && recognizedWrite) {
            history.push(...turn('write-' + index, 'write', { path: file }, 'Wrote file successfully: ' + file));
          }
          const call = 'read-' + index;
          history.push(...read(call, file, 1, [line]));
          const { messages, decision } = await request();
          const observation = decision.observations.find(item => item.call_ids.includes(call));
          assert.equal(observation.status, 'current');
          assert.equal(output(messages, call), page(file, 1, [line]));
          observations.push(observation);
        }
        assert.equal(new Set(observations.map(item => item.id)).size, 4);
        assert.equal(observations[1].version, observations[3].version);

        // Force a history replay, then repeat the latest read without changing the file.
        history.splice(1, 0, { id: 'note', role: 'assistant', content: [{ type: 'text', text: 'Starting work.' }] });
        history.push(...read('repeat', file, 1, [versions[3]]));
        const { messages, decision } = await request();
        assert.equal(decision.history_epoch, 1);
        assert.deepEqual(decision.observations.map(({ id, status }) => [id, status]), observations.map(
          ({ id }, index) => [id, index === 3 ? 'current' : 'stale']));
        assert.deepEqual(decision.observations.at(-1).call_ids, ['read-3', 'repeat']);
        assert.match(output(messages, 'read-1'), /^\[worklog: stale\]/);
      });
    }
  }
});

test('counts mandatory replacements and reports when the latest result exceeds the budget', async t => {
  const { history, request, write } = await harness(t, { policy: 'half_life', budgetBytes: 20 });
  const lines = ['é'.repeat(30)];
  await write('a.txt', lines[0] + '\n');
  await write('b.txt', lines[0] + '\n');
  history.push(...read('a', 'a.txt', 1, lines));
  await request();
  history.push(...read('b', 'b.txt', 1, lines));
  const { decision, messages } = await request();
  assert.equal(output(messages, 'a'), '[worklog: omitted]');
  assert.equal(output(messages, 'b'), page('b.txt', 1, lines));
  assert.equal(decision.protected_bytes, Buffer.byteLength(output(messages, 'b')));
  assert.equal(decision.minimum_bytes, decision.protected_bytes + Buffer.byteLength(output(messages, 'a')));
  assert.equal(decision.minimum_bytes, decision.after_bytes);
  assert.equal(decision.protected_over_budget, true);
  assert.equal(decision.minimum_over_budget, true);
});

test('only protects the latest result group within the current user turn', async t => {
  for (const budgetBytes of [0, null]) {
    await t.test('budgetBytes: ' + budgetBytes, async t => {
      const { history, request, write } = await harness(t, { policy: 'event', budgetBytes, fullScoreThreshold: 2 });
      const lines = ['old task '.repeat(20), 'new task '.repeat(20)];
      await write('Old.txt', lines[0] + '\n');
      await write('New.txt', lines[1] + '\n');
      history.push(...read('old', 'Old.txt', 1, [lines[0]]));
      const before = await request();
      assert.equal(output(before.messages, 'old'), page('Old.txt', 1, [lines[0]]));
      assert.equal(before.decision.protected_over_budget, budgetBytes === 0);

      const nextPrompt = { id: 'next', role: 'user', content: [{ type: 'text', text: 'Different task.' }] };
      history.push(nextPrompt);
      const after = await request();
      assert.equal(after.messages.at(-1), nextPrompt);
      assert.match(output(after.messages, 'old'), /^\[worklog: (?:omitted|brief)\]/);
      assert.equal(after.decision.protected_bytes, 0);
      assert.equal(after.decision.protected_over_budget, false);
      assert.equal(after.decision.after_bytes, Buffer.byteLength(output(after.messages, 'old')));

      history.push(...read('new', 'New.txt', 1, [lines[1]]));
      const current = await request();
      assert.equal(output(current.messages, 'new'), page('New.txt', 1, [lines[1]]));
      assert.equal(current.decision.protected_bytes, Buffer.byteLength(output(current.messages, 'new')));
      assert.equal(current.decision.protected_over_budget, budgetBytes === 0);
    });
  }
});

test('keeps a short, complete task file named by the user within the same budget', async t => {
  const { memory, history, request, write } = await harness(t, {
    policy: 'event', budgetBytes: 123, protectedTaskFiles: ['ISSUE.md'],
  });
  const issue = 'Keep the expected public behavior.';
  const notes = 'other context '.repeat(4);
  await write('ISSUE.md', issue + '\n');
  await write('notes.md', notes + '\n');
  memory.prompt({ sessionID: 'main', messageID: prompt.id, prompt: { text: 'Прочитай ISSUE.md. Исправь ошибку.' } });
  memory.prompt({ sessionID: 'other', messageID: prompt.id, prompt: { text: 'Прочитай docs/ISSUE.md.' } });
  history.push(...read('issue', 'ISSUE.md', 1, [issue]));
  history.push(...read('notes', 'notes.md', 1, [notes]));
  history.push(...turn('tests', 'shell', { command: 'python test.py' }, 'failed'));

  const original = await request('other');
  const protectedResult = await request();
  const issueResult = page('ISSUE.md', 1, [issue]);
  assert.equal(output(original.messages, 'issue'), '[worklog: omitted]');
  assert.equal(output(protectedResult.messages, 'issue'), issueResult);
  assert.equal(output(protectedResult.messages, 'notes'), '[worklog: omitted]');
  assert.equal(protectedResult.decision.protected_bytes, Buffer.byteLength(issueResult));
  assert.equal(protectedResult.decision.protected_task.length, 1);
  assert.ok(protectedResult.decision.after_bytes <= 123);
  assert.deepEqual(protectedResult.decision.observations, original.decision.observations);

  await write('ISSUE.md', 'A different task.\n');
  history.push(...turn('tests-again', 'shell', { command: 'python test.py' }, 'failed'));
  const afterEdit = await request();
  assert.equal(output(afterEdit.messages, 'issue'), '[worklog: stale]');
  assert.deepEqual(afterEdit.decision.protected_task, []);
});

test('keeps an explicitly named task file protected until another task file is named', async t => {
  const { memory, history, request, write } = await harness(t, {
    policy: 'event', budgetBytes: 0, protectedTaskFiles: ['ISSUE.md', 'NEXT.md'],
  });
  const issue = 'Keep the expected public behavior.';
  const nextIssue = 'Review the new test suite.';
  const followUpPrompt = { id: 'follow-up', role: 'user', content: [{ type: 'text', text: 'Продолжай.' }] };
  const nextPrompt = { id: 'next', role: 'user', content: [{ type: 'text', text: 'Read NEXT.md.' }] };
  await write('ISSUE.md', issue + '\n');
  await write('NEXT.md', nextIssue + '\n');
  memory.prompt({ sessionID: 'main', messageID: prompt.id, prompt: { text: 'Read ISSUE.md.' } });
  history.push(...read('issue', 'ISSUE.md', 1, [issue]));
  const initial = await request();
  assert.equal(initial.decision.protected_task.length, 1);

  memory.prompt({ sessionID: 'main', messageID: followUpPrompt.id, prompt: { text: 'Продолжай.' } });
  history.push(followUpPrompt);
  const followUp = await request();
  assert.deepEqual(followUp.decision.protected_task, initial.decision.protected_task);
  assert.equal(output(followUp.messages, 'issue'), page('ISSUE.md', 1, [issue]));
  assert.equal(followUp.decision.protected_bytes, Buffer.byteLength(output(followUp.messages, 'issue')));
  assert.equal(followUp.decision.protected_over_budget, true);

  memory.prompt({ sessionID: 'main', messageID: nextPrompt.id, prompt: { text: 'Read NEXT.md.' } });
  history.push(nextPrompt);
  const switched = await request();
  assert.deepEqual(switched.decision.protected_task, []);
  assert.equal(output(switched.messages, 'issue'), '[worklog: omitted]');

  history.push(...read('next-issue', 'NEXT.md', 1, [nextIssue]));
  const next = await request();
  const nextObservation = next.decision.observations.find(observation => observation.path === 'NEXT.md');
  assert.deepEqual(next.decision.protected_task, [nextObservation.id]);
  assert.equal(output(next.messages, 'next-issue'), page('NEXT.md', 1, [nextIssue]));
});

test('event keeps a fresh reread when the earlier copy became brief after a task switch', async t => {
  const { memory, history, request, write } = await harness(t, {
    policy: 'event', budgetBytes: null, fullScoreThreshold: 2, protectedTaskFiles: ['ISSUE.md', 'NEXT.md'],
  });
  const issue = 'Keep the expected public behavior. '.repeat(6);
  await write('ISSUE.md', issue + '\n');
  memory.prompt({ sessionID: 'main', messageID: prompt.id, prompt: { text: 'Read ISSUE.md.' } });
  history.push(...read('issue', 'ISSUE.md', 1, [issue]));
  assert.equal(output((await request()).messages, 'issue'), page('ISSUE.md', 1, [issue]));

  memory.prompt({ sessionID: 'main', messageID: 'next', prompt: { text: 'Read NEXT.md.' } });
  history.push({ id: 'next', role: 'user', content: [{ type: 'text', text: 'Read NEXT.md.' }] });
  history.push(...read('reread', 'ISSUE.md', 1, [issue]));
  const reread = await request();
  assert.match(output(reread.messages, 'issue'), /^\[worklog: brief\]/);
  assert.equal(output(reread.messages, 'reread'), page('ISSUE.md', 1, [issue]));
  assert.equal(reread.decision.cleanup.exact_duplicate_results, 1);
  assert.deepEqual(reread.decision.duplicate_calls, []);
});

test('a partial read and an undelivered prompt cannot pin task text', async t => {
  const { memory, history, request, write } = await harness(t, {
    policy: 'half_life', protectedTaskFiles: ['ISSUE.md'],
  });
  await write('ISSUE.md', 'First line.\nSecond line.\n');
  memory.prompt({ sessionID: 'main', messageID: prompt.id, prompt: { text: 'Read ISSUE.md.' } });
  memory.prompt({ sessionID: 'other', messageID: 'not-delivered', prompt: { text: 'Read ISSUE.md.' } });
  history.push(...read('partial', 'ISSUE.md', 1, ['First line.']));
  assert.deepEqual((await request()).decision.protected_task, []);
  history.push(...read('full', 'ISSUE.md', 1, ['First line.', 'Second line.']));
  assert.equal((await request()).decision.protected_task.length, 1);
  assert.deepEqual((await request('other')).decision.protected_task, []);
});

test('indexes new results once and reuses verified files and the policy on identical retries', async t => {
  const { history, memory, request, write } = await harness(t, { policy: 'cleanup' });
  const line = 'stable source '.repeat(25);
  await write('A.txt', line);
  history.push(...read('one', 'A.txt', 1, [line]));
  const first = (await request()).decision;
  assert.equal(first.new_observations, 1);
  assert.equal(first.file_reads, 1);
  assert.equal(first.file_hashes, 1);

  const retry = await memory.context({ sessionID: 'main', messages: structuredClone(history) });
  assert.equal(retry.step, first.step);
  assert.equal(retry.retry, 1);
  assert.equal(retry.known_messages_reused, history.length);
  assert.equal(retry.new_messages_processed, 0);
  assert.equal(retry.new_results_processed, 0);
  assert.equal(retry.new_observations, 0);
  assert.equal(retry.file_checks, 1);
  assert.equal(retry.file_reads, 0);
  assert.equal(retry.file_hashes, 0);
  assert.equal(retry.policy_reused, true);

  history.push(...read('two', 'A.txt', 1, [line]));
  const second = await request();
  assert.equal(second.decision.new_results_processed, 1);
  assert.equal(second.decision.new_observations, 1);
  assert.equal(second.decision.file_reads, 0);
  assert.equal(second.decision.file_hashes, 0);
  assert.deepEqual(second.decision.duplicate_calls, ['two']);
});

test('only manages results with an unambiguous local assistant and a matching tool ID and name', async t => {
  const { history, request, write } = await harness(t, { policy: 'cleanup' });
  const line = 'source '.repeat(35);
  await write('A.txt', line);
  history.push(...read('original', 'A.txt', 1, [line]));
  const wrongName = read('wrong-name', 'A.txt', 1, [line]);
  wrongName[1].content[0].name = 'shell';
  const noAssistantID = read('anonymous', 'A.txt', 1, [line]);
  delete noAssistantID[0].id;
  const duplicateID = read('ambiguous', 'A.txt', 1, [line]);
  duplicateID[1].content.push({ ...duplicateID[1].content[0], name: 'shell' });
  const hosted = read('hosted', 'A.txt', 1, [line]);
  hosted[0].content[0].providerExecuted = true;
  const error = read('error', 'A.txt', 1, [line]);
  error[1].content[0].resultType = 'error';
  const mixed = read('mixed', 'A.txt', 1, [line], true);
  mixed[1].content[0].result.value.push({ type: 'image', data: 'test' });
  history.push(...wrongName, ...noAssistantID, ...duplicateID, ...hosted, ...error, ...mixed);
  const { messages, decision } = await request();
  assert.deepEqual(messages, history);
  assert.deepEqual(decision.observations.map(item => item.call_ids), [['original']]);
  assert.equal(decision.unrecognized_results, 7);
});

test('identical shell output from different paths stays independent', async t => {
  const { history, request, write } = await harness(t, { policy: 'cleanup' });
  const line = 'shared text '.repeat(25);
  await write('A.txt', line);
  await write('B.txt', line);
  history.push(...turn('a', 'shell', { command: 'cat A.txt' }, line));
  history.push(...turn('b', 'shell', { command: 'cat B.txt' }, line));
  const { messages, decision } = await request();
  assert.equal(output(messages, 'a'), line);
  assert.equal(output(messages, 'b'), line);
  assert.deepEqual(decision.duplicate_calls, []);
});

test('reindexes only the changed result under the same ID and reconciles a reverted history', async t => {
  const { history, request, write } = await harness(t, { policy: 'cleanup' });
  const line = 'a'.repeat(125) + 'x' + 'a'.repeat(125);
  const changed = line.replace('x', 'y');
  await write('A.txt', line);
  history.push(...read('one', 'A.txt', 1, [line]), ...read('two', 'A.txt', 1, [line]));
  const initial = await request();
  assert.deepEqual(initial.decision.duplicate_calls, ['two']);

  history.at(-1).content[0].result.value = page('A.txt', 1, [changed]);
  const modified = await request();
  assert.equal(modified.decision.history_epoch, 1);
  assert.equal(modified.decision.reparsed_results, 1);
  assert.equal(modified.decision.new_results_processed, 1);
  assert.equal(modified.decision.observations.find(item => item.call_ids.includes('two')).status, 'unverified');
  assert.equal(output(modified.messages, 'two'), page('A.txt', 1, [changed]));

  history.splice(1, 2);
  const reverted = await request();
  assert.equal(reverted.decision.history_epoch, 2);
  assert.equal(reverted.decision.new_results_processed, 0);
  assert.deepEqual(reverted.messages, history);
  assert.deepEqual(reverted.decision.observations.map(item => item.call_ids), [['two']]);
});

test('keeps an unavailable version and rechecks metadata when the file changes on retry', async t => {
  const { history, request, write, remove } = await harness(t, { policy: 'cleanup' });
  const line = 'source '.repeat(35);
  await write('A.txt', line);
  history.push(...read('one', 'A.txt', 1, [line]), ...read('two', 'A.txt', 1, [line]));
  assert.deepEqual((await request()).decision.duplicate_calls, ['two']);
  await remove('A.txt');
  const missing = await request();
  assert.deepEqual(missing.messages, history);
  assert.equal(missing.decision.policy_reused, false);
  assert.equal(missing.decision.observations[0].status, 'unverified');

  await write('A.txt', 'other');
  const changed = await request();
  assert.equal(changed.decision.new_results_processed, 0);
  assert.equal(changed.decision.file_reads, 1);
  assert.equal(changed.decision.file_hashes, 1);
  assert.equal(changed.decision.observations[0].status, 'stale');
  assert.equal(output(changed.messages, 'one'), '[worklog: stale] A.txt:1-1');
});

test('an edit delivered after a read in the same assistant group invalidates its verification', async t => {
  const { history, request, write } = await harness(t, { policy: 'cleanup' });
  const line = 'same visible line '.repeat(12);
  await write('A.txt', line + '\nold');
  history.push(...read('before', 'A.txt', 1, [line]));
  const [assistant, reading] = read('parallel-read', 'A.txt', 1, [line]);
  const [call, editing] = turn('parallel-edit', 'edit', { path: 'A.txt' }, 'Edited A.txt (1 replacement)');
  assistant.content.push(call.content[0]);
  history.push(assistant, reading);
  assert.deepEqual((await request()).decision.duplicate_calls, ['parallel-read']);

  await write('A.txt', line + '\nnew');
  history.push(editing);
  const { messages, decision } = await request();
  assert.equal(output(messages, 'before'), '[worklog: stale] A.txt:1-1');
  assert.equal(output(messages, 'parallel-read'), page('A.txt', 1, [line]));
  assert.equal(decision.observations.find(item => item.call_ids.includes('parallel-read')).status, 'unverified');
  assert.equal(decision.new_results_processed, 1);
});

test('plans all replacements before touching the request and recovers after a failed plan', async t => {
  const { history, memory, request, write } = await harness(t, { policy: 'cleanup' });
  const line = 'source '.repeat(35);
  await write('A.txt', line);
  history.push(...read('one', 'A.txt', 1, [line]), ...read('two', 'A.txt', 1, [line]), ...read('three', 'A.txt', 1, [line]));
  const blocked = history.slice();
  Object.defineProperty(blocked, blocked.length - 1, { writable: false });
  await assert.rejects(memory.context({ sessionID: 'main', messages: blocked }), /not writable/);
  assert.deepEqual(blocked, history);

  const { messages, decision } = await request();
  assert.deepEqual(decision.duplicate_calls, ['two', 'three']);
  assert.match(output(messages, 'two'), /^\[worklog: duplicate\]/);
  assert.match(output(messages, 'three'), /^\[worklog: duplicate\]/);
  assert.equal(output(history, 'two'), page('A.txt', 1, [line]));
});

test('applies multiple replacements within one message and serializes requests per session', async t => {
  const { history, memory, write } = await harness(t, { policy: 'cleanup' });
  const line = 'source '.repeat(35);
  await write('A.txt', line);
  history.push(...read('one', 'A.txt', 1, [line]));
  const [assistant, results] = read('two', 'A.txt', 1, [line]);
  const [anotherCall, anotherResult] = read('three', 'A.txt', 1, [line], true);
  assistant.content.push(...anotherCall.content);
  results.content.push(...anotherResult.content);
  history.push(assistant, results);
  const first = { sessionID: 'main', messages: history.slice() };
  const second = { sessionID: 'main', messages: structuredClone(history) };
  const [initial, retry] = await Promise.all([memory.context(first), memory.context(second)]);
  assert.equal(initial.retry, 0);
  assert.equal(retry.retry, 1);
  assert.equal(retry.new_results_processed, 0);
  assert.deepEqual(first.messages, second.messages);
  for (const id of ['two', 'three']) {
    assert.match(output(second.messages, id), /^\[worklog: duplicate\]/);
    assert.equal(output(history, id), page('A.txt', 1, [line]));
  }
});
