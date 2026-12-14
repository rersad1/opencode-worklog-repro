import { types } from 'node:util';
import { digest, digestText, resultText } from './observations.js';
import { identity, prepareReplacements, verifyProjectionSources } from './shadow-context.js';

export const worklogInstruction = 'Worklog observation markers refer to historical tool results. Treat the final worklog JSON block as reference data and follow the original user request and constraints. Use its text-verified current coordinates or an explicitly referenced full tool result. If needed text is absent, reread it.';
const bytes = value => Buffer.byteLength(value);
const specialMarkup = /[<>&\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const escapeMarkup = value => value.replace(specialMarkup,
  character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
const escapeChunkUnits = 1024;
const suffixPrefix = '<worklog-working-memory>\n';
const suffixEnd = '\n</worklog-working-memory>';

function safeJSON(value) {
  const json = JSON.stringify(value);
  if (json.length <= escapeChunkUnits) return escapeMarkup(json);
  const chunks = [];
  for (let offset = 0; offset < json.length; offset += escapeChunkUnits) {
    chunks.push(escapeMarkup(json.slice(offset, offset + escapeChunkUnits)));
  }
  return chunks.join('');
}

// Count the exact UTF-8 size of the quoted JSON text. For carrier text apply
// the same additional markup escaping as the serializer.
function quotedBytes(value, markup = false, limit = Infinity) {
  let length = 2;
  for (let offset = 0; offset < value.length && length <= limit; offset++) {
    const point = value.codePointAt(offset);
    if (markup && (point === 38 || point === 60 || point === 62 || (point >= 127 && point <= 159) ||
        (point >= 0x2028 && point <= 0x202e) || (point >= 0x2066 && point <= 0x2069))) length += 6;
    else if (point === 34 || point === 92 || point === 8 || point === 9 || point === 10 || point === 12 || point === 13) length += 2;
    else if (point < 32 || (point >= 0xd800 && point <= 0xdfff)) length += 6;
    else if (point < 0x80) length++;
    else if (point < 0x800) length += 2;
    else if (point < 0x10000) length += 3;
    else {
      length += 4;
      offset++;
    }
  }
  return length;
}

export function coverageIntervals(ranges, union) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const output = [];
  for (const range of sorted) {
    const last = output.at(-1);
    const exact = last && last.start === range.start && last.end === range.end;
    if (exact || (union && last && range.start <= last.end)) {
      last.end = Math.max(last.end, range.end);
      last.sources.push(...range.sources);
    } else {
      output.push({ ...range, sources: [...range.sources] });
    }
  }
  return output;
}

export function occurrenceRange(start, end) {
  return end === start ? [1, 0] : [start + 1, end];
}

export function validPin(pin, owner, requested, snapshot) {
  if (!pin || !owner || !requested || !snapshot) return false;
  const { observation, fragment, revision } = owner;
  const range = requested.fragment;
  return pin.key === owner.key && pin.pinId === observation.id && pin.occurrenceId === owner.occurrenceId &&
    pin.callId === owner.callID && pin.pathKey === observation.key && pin.originalResultHash === observation.resultHash &&
    observation.whole && observation.start === 1 && observation.end === snapshot.lines.length &&
    fragment.status === 'current' && fragment.start === 0 && fragment.end === snapshot.lines.length &&
    pin.range[0] === 0 && pin.range[1] === snapshot.lines.length &&
    pin.completeness === (snapshot.lines.length ? 'whole' : 'empty') && pin.contentHash === revision.contentHash &&
    pin.verifiedVersion === snapshot.version && pin.verifiedVersion === observation.version &&
    pin.generation === snapshot.generation && pin.generation === observation.generation &&
    fragment.version === snapshot.version && fragment.generation === snapshot.generation &&
    pin.admissionProofId === identity('pin-admission', owner.occurrenceId, observation.resultHash,
      observation.version, observation.generation, pin.range, revision.contentHash) &&
    requested.observation.key === pin.pathKey && requested.observation.whole &&
    requested.observation.version === pin.verifiedVersion && requested.observation.generation === pin.generation &&
    range.status === 'current' && range.version === pin.verifiedVersion && range.generation === pin.generation &&
    range.start === pin.range[0] && range.end === pin.range[1];
}

function renderSuffix(plan, previousOrder, snapshots, config, reserve) {
  const { selected, aliases, selection } = plan;
  const slots = new Map();
  const add = (entry, data) => {
    const { path, key } = entry.observation;
    if (!slots.has(key)) slots.set(key, { path, ranges: [], notes: [] });
    const slot = slots.get(key);
    if (data.range) slot.ranges.push(data.range);
    else slot.notes.push(data);
  };
  for (const entry of selected) {
    const { fragment, observation } = entry;
    if (!selection.current.has(entry.key)) {
      add(entry, { observation: observation.id, status: fragment?.status === 'stale' ? 'stale' : 'unverified', action: 'reread' });
    } else if (aliases.has(entry.key)) {
      add(entry, { observation: observation.id, status: 'available_in_tool_result',
        toolCallId: aliases.get(entry.key).callId, lines: occurrenceRange(fragment.start, fragment.end) });
    } else {
      add(entry, { range: { start: fragment.start, end: fragment.end, sources: [{
        observation: observation.id, lines: occurrenceRange(fragment.start, fragment.end), provenance: 'tool_result',
      }] } });
    }
  }
  for (const { path, status } of selection.reread) {
    const slot = slots.get(path) ?? { path, ranges: [], notes: [] };
    if (!slots.has(path)) slots.set(path, slot);
    slot.notes.push({ status, action: 'reread' });
  }
  const earlier = new Set(previousOrder);
  const order = [...previousOrder.filter(key => slots.has(key)), ...[...slots.keys()].filter(key => !earlier.has(key))];
  let savedLines = 0;
  let savedBytes = 0;
  const textRanges = [];
  const renderedRanges = [];
  const files = order.map(key => {
    const { path, ranges, notes } = slots.get(key);
    const snapshot = snapshots.get(key);
    if (ranges.length && !snapshot) throw new Error('missing_verified_snapshot');
    const intervals = coverageIntervals(ranges, config.coverage === 'interval_union');
    // Every range here was validated against the same current snapshot and generation.
    const numLines = items => items.reduce((sum, { start, end }) => sum + end - start, 0);
    const boundaries = new Map(ranges.flatMap(({ start, end }) => [[start, 0], [end, 0]]));
    for (const { start, end } of coverageIntervals(ranges, true)) {
      let offset = 0;
      for (let i = start; i <= end; i++) {
        if (boundaries.has(i)) boundaries.set(i, offset);
        if (i < end) offset += bytes(snapshot.lines[i]) + 1;
      }
    }
    const numBytes = items => items.reduce((sum, { start, end }) => sum + boundaries.get(end) - boundaries.get(start), 0);
    savedLines += numLines(ranges) - numLines(intervals);
    savedBytes += numBytes(ranges) - numBytes(intervals);
    return { path, ...(intervals.length ? { version: snapshot.version, verification: 'text_verified', ranges:
      intervals.map(({ start, end, sources }) => {
        const range = { lines: occurrenceRange(start, end), text: [], sources };
        textRanges.push({ range, lines: snapshot.lines, start, end });
        renderedRanges.push({ pathKey: key, path, version: snapshot.version, generation: snapshot.generation, start, end, sources });
        return range;
      }) } : {}), ...(notes.length ? { notes } : {}) };
  });
  if (!files.length) return { order, savedLines, savedBytes, suffix: '', renderedRanges, notes: 0 };
  const limit = config.maxRequestBytes;
  let encodedBytes = bytes(suffixPrefix) + bytes(suffixEnd) + bytes(safeJSON({ files }));
  if (encodedBytes > limit) throw new Error('candidate_overflow');
  let rangeArrayBytes = 0;
  for (const { lines, start, end } of textRanges) {
    rangeArrayBytes += 32 + 8 * (end - start);
    encodedBytes += Math.max(0, end - start - 1);
    for (let index = start; index < end; index++) {
      encodedBytes += quotedBytes(lines[index], true, limit - encodedBytes);
      if (encodedBytes > limit) throw new Error('candidate_overflow');
    }
  }
  // Raw JSON, escaped chunks, the joined string and the candidate can coexist.
  // Each escape call is bounded, so its replacement intermediates are charged once.
  const scratch = 1024 + rangeArrayBytes + 8 * encodedBytes + Math.min(encodedBytes, escapeChunkUnits) * 64;
  if (textRanges.length && !reserve(scratch)) throw new Error('snapshot_capacity');
  for (const { range, lines, start, end } of textRanges) range.text = lines.slice(start, end);
  return { order, savedLines, savedBytes, suffix: suffixPrefix + safeJSON({ files }) + suffixEnd, renderedRanges,
    notes: files.reduce((count, item) => count + (item.notes?.length ?? 0), 0) };
}

function jsonBytes(value, limit = Infinity) {
  let extra = 0;
  const compact = JSON.stringify(value, (_key, item) => {
    if (typeof item !== 'string' || item.length <= 1024) return item;
    if (extra <= limit) extra += quotedBytes(item, false, limit - extra + 2) - 2;
    return '';
  });
  return bytes(compact ?? 'null') + extra;
}

// Size the stage-1 request proxy with one precisely defined serialization.
// Absent tools/options/system are represented as null. This is local JSON.
export function requestSize({ messages, system, tools, options }, limit = Infinity) {
  let size = 7 + jsonBytes(system ?? null, limit) + jsonBytes(tools ?? null, limit) + jsonBytes(options ?? null, limit);
  size += Math.max(0, messages.length - 1);
  for (const message of messages) {
    if (size > limit) return size;
    size += jsonBytes(message, limit - size);
  }
  return size;
}

function ownValue(object, field) {
  if (object == null) return undefined;
  const d = Object.getOwnPropertyDescriptor(object, field);
  if (d && !Object.hasOwn(d, 'value')) throw new Error('unwritable_request');
  return d?.value;
}

const stableInputs = ({ model, system, tools, options }) => digest(JSON.stringify([model, system, tools ?? null, options ?? null]));

function routeModel(model) {
  if (model == null) return model;
  if (types.isProxy(model)) throw new Error('unwritable_request');
  return Object.freeze({ providerID: ownValue(model, 'providerID'), id: ownValue(model, 'id'), variant: ownValue(model, 'variant') });
}

function checkedInputStamp(captured, limit) {
  if (types.isProxy(captured.options) || types.isProxy(captured.tools)) throw new Error('unwritable_request');
  if (requestSize({ ...captured, messages: [] }, limit) > limit) throw new Error('original_overflow');
  return stableInputs(captured);
}

export function captureProjectionInputs(captured, limit) {
  return { model: routeModel(captured.model), maxTokens: ownValue(captured.options, 'maxTokens'),
    stamp: checkedInputStamp(captured, limit), limit };
}

export function verifyProjectionInputs(event, captured) {
  for (const field of ['model', 'system', 'tools', 'options', 'agent']) {
    if (ownValue(event, field) !== captured[field]) throw new Error('candidate_validation_failed');
  }
  const inputs = captured.inputs;
  if (inputs && (!Object.is(ownValue(captured.options, 'maxTokens'), inputs.maxTokens) ||
      ['providerID', 'id', 'variant'].some(field => ownValue(captured.model, field) !== inputs.model?.[field]) ||
      checkedInputStamp(captured, inputs.limit) !== inputs.stamp)) throw new Error('candidate_validation_failed');
}

export function inspectRequest(event, capture = false) {
  if (!event || types.isProxy(event)) throw new Error('unwritable_request');
  const original = ownValue(event, 'messages');
  const system = ownValue(event, 'system');
  const options = ownValue(event, 'options');
  const tools = ownValue(event, 'tools');
  const model = ownValue(event, 'model');
  const agent = ownValue(event, 'agent');
  if (!Array.isArray(original) || types.isProxy(original) || (system != null && (!Array.isArray(system) || types.isProxy(system)))) {
    throw new Error('unwritable_request');
  }
  const slots = capture ? [] : null;
  for (let i = 0; i < original.length; i++) {
    const message = ownValue(original, i);
    if (!message || types.isProxy(message)) throw new Error('unwritable_request');
    const content = ownValue(message, 'content');
    if (content == null) {
      slots?.push({ message, content, parts: [], id: ownValue(message, 'id'), role: ownValue(message, 'role') });
      continue;
    }
    if (!Array.isArray(content) || types.isProxy(content)) throw new Error('unwritable_request');
    for (let j = 0; j < content.length; j++) {
      const part = ownValue(content, j);
      if (!part || types.isProxy(part)) throw new Error('unwritable_request');
    }
    slots?.push({ message, content, parts: [...content], id: ownValue(message, 'id'), role: ownValue(message, 'role') });
  }
  return { original, system, options, tools, model, agent, slots, systemSlots: capture && system ? [...system] : null };
}

function proofRange(entry) {
  const { observation: { key: pathKey, path }, fragment: { version, generation, start, end } } = entry;
  return { pathKey, path, version, generation, start, end, sources: [{ observation: entry.observation.id,
    lines: occurrenceRange(start, end), provenance: 'tool_result' }] };
}

function matchesSnapshot(range, snapshot) {
  return snapshot?.version === range.version && snapshot.generation === range.generation &&
    range.start >= 0 && range.end >= range.start && range.end <= snapshot.lines.length;
}

function nonCurrentCoverage(entries, plan, patches, tail) {
  const historicalNotes = [];
  const partialRanges = [];
  const unavailableRanges = [];
  const selected = new Set(plan.selected.map(entry => entry.key));
  for (const { path: pathKey, status, reason, range, version, generation } of plan.selection.reread) {
    const unresolved = { scope: 'task', pathKey, status, reason, range, version, generation,
      representation: tail ? 'suffix_note' : 'structured_only' };
    (status === 'partial' ? partialRanges : unavailableRanges).push(unresolved);
  }
  for (const key of plan.selection.unavailable) {
    const entry = entries.get(key);
    unavailableRanges.push({ scope: 'result_group', pathKey: entry?.observation.key ?? null, occurrenceId: key,
      status: 'unavailable', reason: 'reread_needed', range: null, version: null, generation: null });
  }
  for (const entry of entries.values()) {
    const { key, observation, fragment } = entry;
    if (plan.selection.current.has(key)) continue;
    const noted = tail ? selected.has(key) : patches.has(key);
    if (!noted && !plan.selection.unavailable.has(key)) continue;
    historicalNotes.push({ pathKey: observation.key, path: observation.path, observation: observation.id,
      range: [observation.start - 1, observation.end], version: observation.version, generation: observation.generation,
      status: fragment.status === 'stale' ? 'stale' : 'unverified', reason: 'reread_needed',
      representation: noted ? (tail ? 'suffix_note' : 'tool_notice') : 'structured_only' });
  }
  return { historicalNotes, partialRanges, unavailableRanges,
    unknown: plan.selection.unknown, completeness: plan.selection.completeness };
}

function contains(ranges, ref, union) {
  const compatible = ranges.filter(range => range.pathKey === ref.pathKey && range.version === ref.version &&
    range.generation === ref.generation && range.start <= ref.end && range.end >= ref.start);
  if (compatible.some(range => range.start <= ref.start && range.end >= ref.end)) return true;
  if (!union || ref.start === ref.end) return false;
  let cursor = ref.start;
  for (const item of compatible.sort((a, b) => a.start - b.start)) {
    if (item.start > cursor) return false;
    cursor = Math.max(cursor, item.end);
    if (cursor >= ref.end) return true;
  }
  return false;
}

const proofKey = ({ pathKey, version, generation }) => JSON.stringify([pathKey, version, generation]);

export function coverageIndex(ranges, union) {
  const groups = new Map();
  for (const range of ranges) {
    const key = proofKey(range);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ start: range.start, end: range.end });
  }
  for (const [key, intervals] of groups) {
    intervals.sort((a, b) => a.start - b.start || b.end - a.end);
    const indexed = [];
    for (const interval of intervals) {
      const last = indexed.at(-1);
      if (union && last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
      // Without merging, retain only ranges that extend the prefix maximum.
      // The greatest start <= the query still refers to a single real range.
      else if (!last || union || interval.end > last.end) indexed.push(interval);
    }
    groups.set(key, indexed);
  }
  return ref => {
    const intervals = groups.get(proofKey(ref));
    if (!intervals) return false;
    let low = 0;
    let high = intervals.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (intervals[mid].start <= ref.start) low = mid + 1;
      else high = mid;
    }
    return low > 0 && intervals[low - 1].end >= ref.end;
  };
}

function verifiedRewrite(range, entry, snapshot, patch, messages) {
  const { observation, fragment } = entry;
  const shown = resultText(messages[entry.index]?.content[entry.partIndex]);
  if (!patch) {
    return shown === entry.output && observation.version === fragment.version &&
      observation.generation === fragment.generation && observation.start === range.start + 1 && observation.end === range.end;
  }
  if (patch.kind !== 'current_range' || patch.revision !== entry.revision || typeof shown !== 'string') return false;
  const prefix = '[worklog: current verified range] ' + range.path + '\n';
  if (!shown.startsWith(prefix)) return false;
  let cursor = prefix.length;
  for (let index = range.start; index < range.end; index++) {
    const numbered = (index + 1) + ': ';
    if (!shown.startsWith(numbered, cursor)) return false;
    cursor += numbered.length;
    const line = snapshot.lines[index];
    if (!shown.startsWith(line, cursor)) return false;
    cursor += line.length;
    if (index < range.end - 1 && shown[cursor++] !== '\n') return false;
  }
  return cursor === shown.length;
}

function sameWithReplacement(original, actual, changedField) {
  const keys = Object.keys(original);
  return keys.length === Object.keys(actual).length &&
    keys.every(key => Object.hasOwn(actual, key) && (key === changedField || original[key] === actual[key]));
}

function sameStagedMessage(expected, actual, original) {
  if (!sameWithReplacement(expected, actual, 'content') || expected.content.length !== actual.content.length) return false;
  return expected.content.every((part, index) => {
    const changed = actual.content[index];
    if (changed === part) return true;
    if (original.content[index] === part) return false;
    if (!changed || !sameWithReplacement(part, changed, 'result') ||
        !part.result || !changed.result || !sameWithReplacement(part.result, changed.result, 'value')) return false;
    if (part.result.type === 'text') return part.result.value === changed.result.value;
    const a = part.result.value;
    const b = changed.result.value;
    return part.result.type === 'content' && a.length === 1 && b?.length === 1 &&
      sameWithReplacement(a[0], b[0], 'text') && a[0].text === b[0].text;
  });
}

// Validate the renderer's actual text and aliases against source-slot proofs.
export function validateProjection(candidate, original, system, entries, plan, snapshots, config) {
  const byId = new Map([...entries.values()].map(entry => [entry.observation.id, entry]));
  const proofs = [];
  const affected = new Set(candidate.patches.keys());
  const { messages, instructions, coverage } = candidate;
  if (messages.length !== original.length + Number(Boolean(candidate.suffix)) ||
      (candidate.suffix && (messages.at(-1).role !== 'user' || messages.at(-1).content.length !== 1 ||
        messages.at(-1).content[0].type !== 'text' || messages.at(-1).content[0].text !== candidate.suffix)) ||
      (!candidate.suffix && instructions !== system) ||
      (candidate.suffix && (instructions.length !== (system?.length ?? 0) + 1 ||
        instructions.at(-1).text !== worklogInstruction || (system ?? []).some((part, index) => instructions[index] !== part)))) {
    throw new Error('candidate_validation_failed');
  }
  const staged = prepareReplacements(original, entries, candidate.patches, true);
  for (let index = 0; index < original.length; index++) {
    if (!staged.has(index)) {
      if (messages[index] !== original[index]) throw new Error('candidate_validation_failed');
    } else if (!sameStagedMessage(staged.get(index), messages[index], original[index])) {
      throw new Error('candidate_validation_failed');
    }
  }

  const actual = new Map();
  const actualAliases = new Set();
  const actualNotes = [];
  if (candidate.suffix) {
    if (!candidate.suffix.startsWith(suffixPrefix) || !candidate.suffix.endsWith(suffixEnd)) {
      throw new Error('candidate_validation_failed');
    }
    const files = JSON.parse(candidate.suffix.slice(suffixPrefix.length, -suffixEnd.length)).files;
    for (const file of files) {
      if (actual.has(file.path)) throw new Error('candidate_validation_failed');
      actual.set(file.path, { version: file.version, ranges: file.ranges ?? [], position: 0 });
      for (const note of file.notes ?? []) {
        if (note.status === 'available_in_tool_result') {
          const key = JSON.stringify([file.path, note.observation, note.toolCallId, note.lines]);
          if (actualAliases.has(key)) throw new Error('candidate_validation_failed');
          actualAliases.add(key);
        } else {
          actualNotes.push(JSON.stringify([file.path, note.observation ?? null, note.status, note.action]));
        }
      }
    }
  }
  const gaps = nonCurrentCoverage(entries, plan, candidate.patches, config.layout !== 'rewrite');
  for (const field of ['historicalNotes', 'partialRanges', 'unavailableRanges', 'unknown', 'completeness']) {
    if (JSON.stringify(coverage[field]) !== JSON.stringify(gaps[field])) throw new Error('candidate_validation_failed');
  }
  const expectedNotes = [...gaps.historicalNotes, ...gaps.partialRanges, ...gaps.unavailableRanges]
    .filter(note => note.representation === 'suffix_note')
    .map(note => JSON.stringify([note.path ?? note.pathKey, note.observation ?? null, note.status, 'reread']));
  if (JSON.stringify(actualNotes.sort()) !== JSON.stringify(expectedNotes.sort())) throw new Error('candidate_validation_failed');
  for (const range of coverage.currentRanges) {
    const snapshot = snapshots.get(range.pathKey);
    if (!matchesSnapshot(range, snapshot)) throw new Error('missing_verified_snapshot');
    const sources = range.sources.map(source => {
      const entry = byId.get(source.observation);
      if (!entry || !plan.selection.current.has(entry.key)) throw new Error('candidate_validation_failed');
      const ref = proofRange(entry);
      if (ref.pathKey !== range.pathKey || ref.version !== range.version || ref.generation !== range.generation ||
          source.provenance !== 'tool_result' || source.lines.join(',') !== occurrenceRange(ref.start, ref.end).join(',')) {
        throw new Error('candidate_validation_failed');
      }
      affected.add(entry.key);
      return ref;
    });
    if (!contains(sources, range, config.coverage === 'interval_union')) throw new Error('candidate_validation_failed');
    if (candidate.suffix) {
      const slot = actual.get(range.path);
      const value = slot?.ranges[slot.position++];
      if (!value || slot.version !== range.version || value.lines.join(',') !== occurrenceRange(range.start, range.end).join(',') ||
          value.text.length !== range.end - range.start ||
          !value.text.every((line, index) => line === snapshot.lines[range.start + index]) ||
          JSON.stringify(value.sources) !== JSON.stringify(range.sources)) throw new Error('candidate_validation_failed');
    } else {
      const entry = byId.get(range.sources[0]?.observation);
      if (range.sources.length !== 1 || !verifiedRewrite(range, entry, snapshot, plan.patches.get(entry.key), messages)) {
        throw new Error('candidate_validation_failed');
      }
    }
    proofs.push(range);
  }
  if ([...actual.values()].some(slot => slot.position !== slot.ranges.length)) throw new Error('candidate_validation_failed');
  const confirmedPins = new Map();
  for (const pin of coverage.pins) {
    const owner = entries.get(pin.key);
    if (confirmedPins.has(pin.pinId) || !validPin(pin, owner, owner, snapshots.get(pin.pathKey)) ||
        candidate.patches.has(pin.key) || messages[owner.index]?.content?.[owner.partIndex] !== owner.part ||
        messages[owner.callIndex]?.content?.[owner.callPartIndex] !== owner.callPart || resultText(owner.part) !== owner.output) {
      throw new Error('candidate_validation_failed');
    }
    confirmedPins.set(pin.pinId, pin);
    affected.add(pin.key);
    proofs.push(proofRange(owner));
  }
  for (const [key, pin] of coverage.aliases) {
    const entry = entries.get(key);
    if (confirmedPins.get(pin.pinId) !== pin || !validPin(pin, entries.get(pin.key), entry, snapshots.get(pin.pathKey)) ||
        !actualAliases.delete(JSON.stringify([entry.observation.path, entry.observation.id, pin.callId,
          occurrenceRange(entry.fragment.start, entry.fragment.end)]))) throw new Error('candidate_validation_failed');
    affected.add(key);
  }
  if (actualAliases.size) throw new Error('candidate_validation_failed');
  const covers = coverageIndex(proofs, config.coverage === 'interval_union');
  for (const key of plan.selection.required) {
    if (!plan.selection.desired.has(key)) throw new Error('candidate_validation_failed');
  }
  for (const key of plan.selection.desired) if (!covers(proofRange(entries.get(key)))) throw new Error('candidate_validation_failed');
  verifyProjectionSources(original, entries, affected);
  return affected;
}

export function buildProjection(event, original, system, entries, plan, previous, snapshots, config, cache, hold, limit) {
  const started = performance.now();
  const tail = config.layout !== 'rewrite';
  const patches = new Map();
  for (const [key, patch] of plan.patches) {
    if (typeof patch === 'string') {
      patches.set(key, patch);
      continue;
    }
    const entry = entries.get(key);
    const range = proofRange(entry);
    const snapshot = snapshots.get(range.pathKey);
    if (!matchesSnapshot(range, snapshot)) throw new Error('missing_verified_snapshot');
    let units = 0;
    for (let i = range.start; i < range.end; i++) units += snapshot.lines[i].length + 32;
    if (!hold(256 + units * 6)) throw new Error('snapshot_capacity');
    const lines = [];
    for (let i = range.start; i < range.end; i++) lines.push((i + 1) + ': ' + snapshot.lines[i]);
    patches.set(key, '[worklog: current verified range] ' + range.path + '\n' + lines.join('\n'));
  }
  const history = original.slice();
  for (const [index, message] of prepareReplacements(original, entries, patches, true)) history[index] = message;
  const rendered = tail ? renderSuffix(plan, previous.order, snapshots, config, hold) :
    { suffix: '', order: [], savedLines: 0, savedBytes: 0, renderedRanges: plan.selected.map(proofRange), notes: plan.staleCalls.length };
  const { suffix, order, savedLines, savedBytes, renderedRanges, notes } = rendered;
  const messages = suffix ? [...history, { role: 'user', content: [{ type: 'text', text: suffix }] }] : history;
  const instructions = suffix ? [...(system ?? []), { type: 'text', text: worklogInstruction }] : system;
  const size = requestSize({ messages, system: instructions, tools: event.tools, options: event.options }, limit);
  if (size > limit) throw new Error('candidate_overflow');

  const snapshotSources = new Set();
  for (const entry of entries.values()) if (snapshots.has(entry.observation.key)) snapshotSources.add(entry.part);
  const h = history.map(message => {
    let toolTextBytes = 0;
    for (const part of message.content ?? []) if (snapshotSources.has(part)) toolTextBytes += quotedBytes(resultText(part));
    const scratch = toolTextBytes ? cache.reserve(384 + toolTextBytes * 2 + Math.min(8192, toolTextBytes * 4)) : null;
    if (toolTextBytes && !scratch) throw new Error('snapshot_capacity');
    try {
      const text = JSON.stringify(message);
      return { hash: digestText(text), bytes: bytes(text) };
    } finally {
      scratch?.release();
    }
  });
  const hBytes = h.reduce((sum, entry) => sum + entry.bytes, 0);
  const stable = stableInputs({ model: event.model, system, tools: event.tools, options: event.options });
  const old = previous.history;
  let common = 0;
  let commonBytes = 0;
  if (stable === previous.stable) {
    while (common < Math.min(h.length, old.length) && h[common].hash === old[common].hash) {
      commonBytes += h[common].bytes;
      common++;
    }
  }
  const selectedKeys = new Set(plan.selected.map(entry => entry.key));
  const aliases = [...plan.aliases].filter(([key]) => selectedKeys.has(key));
  const prepared = { messages, instructions, history: h, stable, order, suffix, patches, size,
    hash: identity('candidate', stable, h, suffix ? digestText(suffix) : null), coverage: {
      currentRanges: renderedRanges, pins: [...plan.pins.values()], aliases, notes,
      ...nonCurrentCoverage(entries, plan, patches, tail),
      extras: plan.selected.filter(entry => plan.selection.current.has(entry.key) && !plan.selection.desired.has(entry.key)).length,
      serializedBytes: size,
    }, metrics: {
      history_bytes: hBytes, suffix_bytes: bytes(suffix), union_saved_lines: savedLines, union_saved_bytes: savedBytes,
      stable_prefix_bytes: commonBytes, previous_history_bytes: previous.historyBytes,
      earliest_changed_message: common < old.length ? common : null,
      prefix_change_reason: old.length && stable !== previous.stable ? 'base_input_changed' : null,
      build_duration_ms: performance.now() - started,
    } };
  prepared.affected = validateProjection(prepared, original, system, entries, plan, snapshots, config);
  return prepared;
}

export function commitProjection(event, original, system, candidate, entries, captured) {
  verifyProjectionSources(original, entries, candidate.affected);
  const live = inspectRequest(event);
  if (captured) verifyProjectionInputs(event, captured);
  if (captured?.inputs && candidate.stable !== captured.inputs.stamp) throw new Error('candidate_validation_failed');
  if (captured && (original.length !== captured.slots.length || captured.slots.some(({ message, content, parts, id, role }, index) =>
        original[index] !== message || message.content !== content || message.id !== id || message.role !== role ||
        (content?.length ?? 0) !== parts.length || parts.some((part, i) => content[i] !== part)) ||
      (captured.systemSlots && (system.length !== captured.systemSlots.length ||
        captured.systemSlots.some((part, index) => system[index] !== part))))) throw new Error('candidate_validation_failed');
  const fields = candidate.instructions === system ? ['messages'] : ['messages', 'system'];
  if (live.original !== original || live.system !== system ||
      fields.some(field => !Object.getOwnPropertyDescriptor(event, field)?.writable)) throw new Error('unwritable_request');
  // All checks precede both writes. The properties are direct writable data.
  event.messages = candidate.messages;
  if (fields.length === 2) event.system = candidate.instructions;
}
