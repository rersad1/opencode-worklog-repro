import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { types } from 'node:util';
import { canonicalJSON } from './experiment-profiles.js';
import { digest, digestText, fileChanges, isReadCall, resultText, withText } from './observations.js';

const observationTools = new Set(['read', 'shell']);
const changeTools = new Set(['edit', 'write', 'patch']);
const stableID = value => typeof value === 'string' && value.length > 0;

export function createShadowStore(onForget) {
  const sessions = new Map();
  let closed = false;
  return {
    get(sessionID, canonicalRoot) {
      if (closed && canonicalRoot !== undefined) return null;
      if (!sessions.has(sessionID)) {
        sessions.set(sessionID, {
          lease: canonicalRoot === undefined ? null : {
            sessionId: sessionID, canonicalRoot, lifecycleNonce: randomUUID(), historyEpoch: 0, active: true,
          },
          shadow: emptyShadow(), tail: Promise.resolve(), retryPending: false, taskReferences: new Map(),
        });
      }
      return sessions.get(sessionID);
    },
    peek(sessionID) { return sessions.get(sessionID); },
    forEach(visit) { sessions.forEach(visit); },
    active(session) {
      const lease = session?.lease;
      return Boolean(lease?.active && sessions.get(lease.sessionId) === session);
    },
    forget(sessionID) {
      const session = sessions.get(sessionID);
      if (session?.lease) session.lease.active = false;
      if (session) onForget?.(session);
      sessions.delete(sessionID);
    },
    close() {
      closed = true;
      for (const session of sessions.values()) if (session.lease) session.lease.active = false;
      if (onForget) for (const session of sessions.values()) onForget(session);
      sessions.clear();
    },
  };
}

export function emptyShadow(historyEpoch = 0) {
  return {
    order: [], results: new Map(), versions: new Map(), editEpochs: new Map(), fileGenerations: new Map(),
    observations: new Map(),
    latestChanges: new Map(), latestRemovals: new Map(), verifiedReads: new Map(), historyEpoch,
    step: 0, retries: 0, reasons: [], shortened: new Set(), previous: new Set(), selection: null,
  };
}

export function scanHistory(messages, shadow, metrics, { uniqueCallIDs = false } = {}) {
  const started = performance.now();
  const order = [];
  const results = [];
  const groups = new Set();
  const ambiguousGroups = new Set();
  const ambiguousCalls = new Set();
  const callIDs = new Set();
  const repeatedIDs = new Set();
  let calls = new Map();
  let paired = new Set();
  let position = -1;
  let group;
  let lastResultGroup = null;
  let lastUserAssistantPosition = -1;

  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant') {
      position += 1;
      group = stableID(message.id) ? message.id : null;
      if (group && groups.has(group)) ambiguousGroups.add(group);
      groups.add(group);
      calls = new Map();
      paired = new Set();
    } else if (message.role !== 'tool') {
      if (message.role === 'user') lastUserAssistantPosition = position;
      group = null;
      calls = new Map();
      paired = new Set();
    }

    const parts = [];
    for (const [partIndex, part] of (message.content ?? []).entries()) {
      const local = !part.providerExecuted && !part.namespace;
      if (part.type === 'tool-call' && message.role === 'assistant' && local && group && stableID(part.id) && stableID(part.name)) {
        const supported = observationTools.has(part.name) || changeTools.has(part.name);
        const inputHash = supported ? digest(JSON.stringify([part.input])) : null;
        parts.push([part.type, part.id, part.name, inputHash]);
        // A repeated ID in one assistant group makes the pair ambiguous.
        if (calls.has(part.id)) ambiguousCalls.add(JSON.stringify([group, part.id]));
        if (uniqueCallIDs) {
          if (callIDs.has(part.id)) repeatedIDs.add(part.id);
          callIDs.add(part.id);
        }
        calls.set(part.id, { part, inputHash, index, partIndex });
      } else if (part.type === 'tool-result') {
        lastResultGroup = position;
        metrics.tool_results += 1;
        const call = local && message.role === 'tool' && calls.get(part.id);
        if (call) {
          const callKey = JSON.stringify([group, part.id]);
          if (paired.has(callKey)) ambiguousCalls.add(callKey);
          paired.add(callKey);
        }
        if (!call || call.part.name !== part.name) {
          metrics.unpaired_results += 1;
          parts.push([part.type, part.id, part.name]);
          continue;
        }
        // OpenCode 2.3.2 projects local results as ID-less tool messages. Their stable
        // identity comes from the owning assistant message and a unique matching call.
        const key = JSON.stringify([group, part.id, part.name]);
        const supported = observationTools.has(part.name) || changeTools.has(part.name);
        const output = supported && part.resultType !== 'error' ? resultText(part) : undefined;
        if (output !== undefined) {
          metrics.result_fingerprints += 1;
          metrics.result_bytes_hashed = (metrics.result_bytes_hashed ?? 0) + output.length * 2;
        }
        const resultHash = output === undefined ? null :
          createHash('sha256').update(output, 'utf16le').digest('hex');
        const readKey = JSON.stringify([part.name, call.inputHash, resultHash]);
        const fingerprint = JSON.stringify([message.id, readKey, part.result?.type, part.resultType]);
        parts.push([part.type, key, fingerprint]);
        results.push({
          key, fingerprint, resultHash, readKey, group, position, index, partIndex, part, output,
          call: call.part.input, inputHash: call.inputHash, callIndex: call.index, callPartIndex: call.partIndex, callPart: call.part,
          callID: part.id, toolName: part.name,
        });
      } else {
        parts.push([part.type, part.id, part.name, typeof part.text === 'string' ? digest(part.text) : null]);
      }
    }
    order.push(JSON.stringify([message.role, message.id, parts]));
  }

  const known = new Set(shadow.order);
  for (const message of order) {
    if (known.has(message)) metrics.known_messages_reused += 1;
    else metrics.new_messages_processed += 1;
  }
  const appended = order.length >= shadow.order.length && shadow.order.every((id, i) => id === order[i]);
  metrics.scan_duration_ms = performance.now() - started;
  return {
    order, groups, appended, unchanged: appended && order.length === shadow.order.length, lastResultGroup,
    protectedResultGroup: lastResultGroup !== null && lastResultGroup > lastUserAssistantPosition ? lastResultGroup : null,
    assistantCount: position + 1,
    results: results.filter(result => !ambiguousGroups.has(result.group) &&
      !ambiguousCalls.has(JSON.stringify([result.group, result.part.id])) && !repeatedIDs.has(result.part.id)),
  };
}

export async function indexResult(result, files, metrics, previous) {
  if (previous?.fingerprint === result.fingerprint) return previous;
  if (previous) metrics.reparsed_results += 1;
  metrics.new_results_processed += 1;
  const changes = new Map();
  for (const { target, removed } of fileChanges(result)) {
    const file = await files.locate(target);
    if (file) changes.set(file.key, { path: file.path, key: file.key, removed });
  }
  return {
    fingerprint: result.fingerprint,
    size: result.output === undefined ? 0 : Buffer.byteLength(result.output),
    changes, read: null, observation: null,
  };
}

export function prepareReplacements(messages, occurrences, patches, replaceArray = false) {
  const staged = new Map();
  for (const [key, replacement] of patches) {
    const item = occurrences.get(key);
    const message = item && messages[item.index];
    const call = item && messages[item.callIndex]?.content[item.callPartIndex];
    if (!message || message.content[item.partIndex] !== item.part || resultText(item.part) !== item.output ||
        call !== item.callPart || call.id !== item.callID || call.name !== item.toolName ||
        item.part.id !== item.callID || item.part.name !== item.toolName ||
        (item.inputHash !== null && digest(JSON.stringify([call.input])) !== item.inputHash)) {
      throw new Error('worklog: tool result changed while preparing the request');
    }
    const old = staged.get(item.index);
    const content = old?.content ?? message.content.slice();
    const shown = typeof replacement === 'string' ? replacement : replacement.prefix + item.output;
    content[item.partIndex] = withText(item.part, shown);
    if (!old) staged.set(item.index, { ...message, content });
  }
  // Validate every slot before committing. Mutate the request array only, so the
  // hook works with callers that retain the array OpenCode passed in.
  if (replaceArray) return staged;
  if (staged.size && types.isProxy(messages)) throw new Error('worklog: unsupported request array');
  for (const index of staged.keys()) {
    if (!Object.getOwnPropertyDescriptor(messages, index)?.writable) {
      throw new Error('worklog: request message slot is not writable');
    }
  }
  return staged;
}

export const identity = (type, ...fields) => digest(JSON.stringify([2, type, ...fields]));
export const scopedKey = ({ sessionId, canonicalRoot, lifecycleNonce }, epoch) =>
  identity('scope', sessionId, canonicalRoot, lifecycleNonce, epoch);

function newClock(previous, groups) {
  const prior = previous.live;
  let highest = 0;
  let newGroup = false;
  let reset = groups.length > Number.MAX_SAFE_INTEGER - previous.nextOrdinal;
  for (const group of groups) {
    const ordinal = prior.get(group);
    if (ordinal === undefined) {
      if (previous.retired.has(identity('group', group))) reset = true;
      newGroup = true;
    } else {
      if (newGroup || ordinal <= highest) reset = true;
      highest = ordinal;
    }
  }
  const overflow = groups.length > Number.MAX_SAFE_INTEGER - previous.nextOrdinal;
  let nextOrdinal = overflow ? 1 : previous.nextOrdinal;
  const live = new Map(groups.map(group => [group, (!reset && prior.get(group)) || nextOrdinal++]));
  const retired = new Set(previous.retired);
  for (const group of prior.keys()) {
    if (reset || !live.has(group)) retired.add(identity('group', group));
  }
  return { epoch: previous.epoch + Number(reset), live, retired, nextOrdinal, currentStep: nextOrdinal - 1, reset, overflow };
}

export const emptyClock = () => ({ epoch: 0, live: new Map(), retired: new Set(), nextOrdinal: 1, currentStep: 0 });

const local = part => !part.providerExecuted && !part.namespace;
const supportedTool = tool => observationTools.has(tool) || changeTools.has(tool);
const pairKey = (group, callId) => JSON.stringify([group, callId]);
const outputHash = output => typeof output === 'string' ? digestText(output, 'utf16le') : null;

// Durable events are consumed only from the live subscription. Require a
// post-start execution, input-start name, called input and matching success.
export function observeToolEvidence(session, event) {
  const { type, data } = event;
  const lease = session.lease;
  if (!lease?.active) return;
  const scopeKey = scopedKey(lease, lease.historyEpoch);
  if (type === 'session.execution.started') {
    if (event.id && session.executionStart === event.id) return;
    session.executionStart = event.id;
    session.execution = { scopeKey, calls: new Map(), signalIds: new Set() };
    return;
  }
  if (/^session\.execution\.(?:failed|interrupted)$/.test(type)) {
    session.execution = null;
    return;
  }
  if (type === 'session.execution.succeeded') return;
  const execution = session.execution;
  if (execution?.scopeKey !== scopeKey || !stableID(data.assistantMessageID) || !stableID(data.id)) return;
  const { calls: evidence, signalIds } = execution;
  if (event.id) {
    if (signalIds.has(event.id)) return;
    signalIds.add(event.id);
  }
  const key = pairKey(data.assistantMessageID, data.id);
  const previous = evidence.get(key);
  switch (type) {
    case 'session.tool.input.started':
      evidence.set(key, !previous && supportedTool(data.name) ? { name: data.name } : { invalid: true });
      break;
    case 'session.tool.called':
      if (previous?.name) {
        if (data.executed !== false || previous.inputHash) evidence.set(key, { invalid: true });
        else evidence.set(key, { ...previous, inputHash: digest(JSON.stringify([data.input])) });
      }
      break;
    case 'session.tool.success':
      if (previous?.inputHash) {
        const only = data.content?.length === 1 ? data.content[0] : null;
        if (previous.resultHash || data.executed !== false || only?.type !== 'text' || typeof only.text !== 'string') {
          evidence.set(key, { invalid: true });
        } else evidence.set(key, { ...previous, resultHash: outputHash(only.text) });
      }
      break;
    case 'session.tool.failed':
      evidence.set(key, { invalid: true });
      break;
  }
}

function hostMatch(evidence, call, resultHash) {
  const seen = evidence?.get(pairKey(call.group, call.callID));
  return seen?.name === call.toolName && seen.inputHash === call.inputHash &&
    resultHash !== null && seen.resultHash === resultHash;
}

function factualResultFingerprint(part, resultHash) {
  const metadata = part.result?.type === 'content' && resultHash
    ? { ...part.result.value[0], text: undefined } : null;
  return identity('result', resultHash, part.result?.type ?? null, part.resultType ?? null,
    canonicalJSON(part.metadata ?? null), canonicalJSON(part.result?.metadata ?? null), canonicalJSON(metadata));
}

export function verifyProjectionSources(messages, entries, keys) {
  for (const key of keys) {
    const item = entries.get(key);
    const part = item && messages[item.index]?.content[item.partIndex];
    const call = item && messages[item.callIndex]?.content[item.callPartIndex];
    if (!item || part !== item.part || call !== item.callPart || part.id !== item.callID ||
        call.id !== item.callID || part.name !== item.toolName || call.name !== item.toolName ||
        call.providerExecuted || call.namespace || part.providerExecuted || part.namespace ||
        digest(JSON.stringify([call.input])) !== item.inputHash ||
        factualResultFingerprint(part, outputHash(resultText(part))) !== item.resultFingerprint) {
      throw new Error('candidate_validation_failed');
    }
  }
}

export function scanFactualHistory(messages, previous, lease, execution, metrics) {
  const started = performance.now();
  const hookId = (previous.hookId ?? 0) + 1;
  const groups = new Map();
  const groupFacts = new Map();
  const calls = new Map();
  const readIds = new Set();
  const pendingCats = new Map();
  const changeInputs = new Map();
  const resultParts = [];
  const boundary = [];
  const userVersions = [];
  const order = [];
  let assistantIndex = null;
  let group = null;
  let userIndex = -1;
  let protectedResultGroup = null;
  let ambiguous = false;

  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant') {
      assistantIndex = index;
      group = stableID(message.id) ? message.id : null;
      if (!group || groups.has(group)) ambiguous = true;
      if (group) groups.set(group, groups.has(group) ? null : index);
    } else if (message.role !== 'tool') {
      group = null;
      assistantIndex = null;
      if (message.role === 'user') userIndex = index;
    }
    const parts = [];
    for (const [partIndex, part] of (message.content ?? []).entries()) {
      if (message.role === 'assistant' && part.type === 'tool-call' && isReadCall(part.name, part.input)) {
        if (stableID(part.id)) readIds.add(part.id);
        if (part.name === 'shell' && local(part)) {
          if (!pendingCats.has(index)) pendingCats.set(index, new Set());
          pendingCats.get(index).add(part.id);
        }
      }
      if (message.role === 'assistant' && part.type === 'tool-call' && stableID(part.id)) {
        const call = { group, callID: part.id, toolName: part.name, call: part.input,
          inputHash: digest(JSON.stringify([part.input])), callPart: part, callIndex: index, callPartIndex: partIndex };
        calls.set(part.id, !calls.has(part.id) && group && local(part) && stableID(part.name) ? call : null);
        if (local(part) && changeTools.has(part.name)) {
          if (!changeInputs.has(part.id)) changeInputs.set(part.id, []);
          changeInputs.get(part.id).push(call);
        }
        parts.push(['call', part.id, part.name, call.inputHash, local(part)]);
      } else if (part.type === 'tool-result') {
        const output = local(part) && supportedTool(part.name) && part.resultType !== 'error' ? resultText(part) : undefined;
        const resultHash = outputHash(output);
        metrics.tool_results++;
        if (resultHash) {
          metrics.result_fingerprints++;
          metrics.result_bytes_hashed += output.length * 2;
        }
        const resultFingerprint = factualResultFingerprint(part, resultHash);
        resultParts.push({ part, index, partIndex, group, assistantIndex, output, resultHash, resultFingerprint,
          messageId: stableID(message.id) ? message.id : null, toolMessage: message.role === 'tool' });
        parts.push(['result', part.id, part.name, resultFingerprint]);
      } else {
        parts.push([part.type, part.id ?? null, typeof part.text === 'string' ? outputHash(part.text) : null]);
      }
    }
    order.push(JSON.stringify([message.role, message.id, parts]));
    if (message.role === 'assistant' && group) groupFacts.set(group, parts.map(part => JSON.stringify(part)));
    if (message.role !== 'tool') boundary.push(identity('boundary-message', message.role, message.id ?? null,
      message.role === 'assistant' ? null : parts));
    if (message.role === 'user') {
      userVersions.push({ index, version: boundary.at(-1),
        textHash: parts.length === 1 && parts[0][0] === 'text' ? parts[0][2] : null });
    }
  }

  const clock = newClock(previous.clock, [...groups].filter(([, index]) => index !== null).map(([id]) => id));
  const scopeKey = scopedKey(lease, clock.epoch);
  const evidence = execution?.scopeKey === scopeKey ? execution.calls : null;
  const retiredGroup = group => clock.retired.has(identity('group', group));
  const invocations = new Map();
  for (const [id, call] of calls) {
    if (!call || groups.get(call.group) === null) continue;
    const tuple = JSON.stringify([scopeKey, call.group, id, call.toolName, call.inputHash]);
    call.invocationKey = identity('invocation', tuple);
    call.invocationTuple = tuple;
    call.logicalStep = clock.live.get(call.group);
    const present = invocations.get(call.invocationKey);
    if (present && present.invocationTuple !== tuple) throw new Error('invocation identity collision');
    invocations.set(call.invocationKey, call);
  }

  const paired = new Map();
  for (const result of resultParts) {
    const call = calls.get(result.part.id);
    if (!call || groups.get(call.group) === null || !local(result.part) || !result.toolMessage ||
        call.callIndex >= result.index || call.toolName !== result.part.name) {
      if (call) paired.set(call.invocationKey, null);
      continue;
    }
    const resultAnchor = result.messageId ? ['message', result.messageId, result.part.id] : ['pair', call.group, call.callID];
    const occurrenceTuple = JSON.stringify([call.invocationKey, resultAnchor, result.resultFingerprint]);
    const occurrenceId = identity('occurrence', occurrenceTuple);
    if (call.group !== result.group && (retiredGroup(call.group) || !hostMatch(evidence, call, result.resultHash)) &&
        previous.surviving.get(occurrenceId) !== occurrenceTuple) {
      paired.set(call.invocationKey, null);
      continue;
    }
    // A duplicate can invalidate uniqueness without erasing independently
    // established ownership. A rejected ID/name or late match has no owner.
    result.owner = call;
    paired.set(call.invocationKey, paired.has(call.invocationKey) ? null : { ...result, ...call, resultGroup: result.group, resultAnchor,
      position: call.logicalStep, occurrenceId, occurrenceTuple, key: occurrenceId, fingerprint: result.resultFingerprint });
  }

  const results = [...paired.values()].filter(Boolean).sort((a, b) => a.logicalStep - b.logicalStep ||
    a.callPartIndex - b.callPartIndex || a.index - b.index || a.partIndex - b.partIndex);
  // Ownership and uniqueness are final only after every result slot was seen.
  metrics.unpaired_results = resultParts.length - results.length;
  for (const result of results) {
    if (result.callIndex > userIndex && result.index > userIndex) {
      protectedResultGroup = Math.max(protectedResultGroup ?? 0, result.logicalStep);
    }
  }
  const surviving = new Map();
  for (const { occurrenceId, occurrenceTuple } of results) {
    if (surviving.has(occurrenceId) && surviving.get(occurrenceId) !== occurrenceTuple) {
      throw new Error('occurrence identity collision');
    }
    surviving.set(occurrenceId, occurrenceTuple);
  }
  const retiredInvocations = clock.reset ? new Set() : new Set(previous.retiredInvocations);
  const retiredOccurrences = clock.reset ? new Set() : new Set(previous.retiredOccurrences);
  if (!clock.reset) for (const key of previous.surviving.keys()) {
    if (!surviving.has(key)) retiredOccurrences.add(key);
  }
  if (!clock.reset) for (const key of previous.invocations.keys()) {
    if (!invocations.has(key)) retiredInvocations.add(key);
  }
  const prefix = (before, after) => before.length <= after.length && before.every((value, i) => value === after[i]);
  const appended = prefix(previous.order, order);
  const callsSurvive = [...previous.invocations.keys()].every(key => invocations.has(key));
  const groupsExtend = [...previous.groupFacts].every(([id, facts]) => {
    let next = 0;
    for (const fact of groupFacts.get(id) ?? []) if (fact === facts[next]) next++;
    return next === facts.length;
  });
  const priorResultsSurvive = [...previous.surviving].every(([key, tuple]) => surviving.get(key) === tuple);
  const continuous = !clock.reset && !ambiguous && Boolean(previous.boundary.length) &&
    prefix(previous.boundary, boundary) && callsSurvive && groupsExtend && priorResultsSurvive;
  const classification = ambiguous ? 'ambiguous' : continuous ?
    (appended ? 'append' : 'same_group_extension') : 'rewrite';

  for (const call of invocations.values()) {
    const prior = previous.invocations.get(call.invocationKey);
    if (prior && prior.tuple !== call.invocationTuple) throw new Error('invocation identity collision');
    call.firstSeenHook = prior?.firstSeenHook ?? hookId;
    if (prior?.anchor && continuous) call.executionAnchor = prior.anchor;
    else if (!prior && continuous && !retiredGroup(call.group) && !retiredInvocations.has(call.invocationKey)) {
      call.executionAnchor = identity('boundary-anchor', call.invocationKey);
    }
  }
  const causalProofs = new Map();
  for (const result of results) {
    const call = invocations.get(result.invocationKey);
    const hostAllowed = !retiredGroup(call.group) && !retiredInvocations.has(call.invocationKey) &&
      !retiredOccurrences.has(result.occurrenceId);
    const prior = continuous ? previous.causalProofs.get(result.occurrenceId) : null;
    const signaled = hostAllowed && hostMatch(evidence, call, result.resultHash);
    const hostCorrelated = Boolean(signaled || prior?.hostCorrelated);
    const independentlyPaired = Boolean((signaled && result.resultGroup !== call.group) || prior?.independentlyPaired);
    result.executionAnchor = prior?.executionAnchor ?? call.executionAnchor ?? (signaled ?
      identity('host-anchor', call.invocationKey, result.resultHash) : null);
    result.anchorKind = prior?.anchorKind ?? (call.executionAnchor ? 'context_boundary' : signaled ? 'host_events' : null);
    result.firstSeenHook = call.firstSeenHook;
    result.proofFingerprint = identity('causal-proof', result.executionAnchor, hostCorrelated);
    result.historyEvidenceFingerprint = identity('pair-proof', result.invocationKey, result.resultAnchor, independentlyPaired);
    if (result.executionAnchor) causalProofs.set(result.occurrenceId, {
      executionAnchor: result.executionAnchor, anchorKind: result.anchorKind, hostCorrelated, independentlyPaired,
    });
  }
  const pairedSlots = new Set(results.map(result => JSON.stringify([result.index, result.partIndex])));
  // Only a final pair can discharge a cat across groups. Rejected slots
  // bearing its own ID in this group already count below via readIds;
  // do not attribute additional unrelated shell slots to them.
  for (const result of results) pendingCats.get(result.callIndex)?.delete(result.callID);
  for (const { part, assistantIndex, toolMessage } of resultParts) {
    if (toolMessage && local(part) && stableID(part.id)) pendingCats.get(assistantIndex)?.delete(part.id);
  }
  // Aggregate per invocation, never retain rejected bodies or create occurrences.
  const unknownReads = new Set();
  const uncertainChanges = [];
  for (const candidate of resultParts) {
    const { part, output, resultFingerprint, index, partIndex } = candidate;
    if (pairedSlots.has(JSON.stringify([index, partIndex]))) continue;
    const owner = candidate.owner;
    const relevant = !owner || (owner.callIndex > userIndex &&
      (protectedResultGroup === null || owner.logicalStep >= protectedResultGroup));
    // A provisional owner of a rejected copy cannot exclude an unanswered
    // cat in the current group. Use that group's own position for this case.
    const orphanCat = candidate.toolMessage && part.name === 'shell' && local(part) &&
      pendingCats.get(candidate.assistantIndex)?.size &&
      (protectedResultGroup === null || !clock.live.has(candidate.group) ||
        clock.live.get(candidate.group) >= protectedResultGroup);
    const rejectedRead = relevant && (part.name === 'read' || readIds.has(part.id));
    if (index > userIndex && (rejectedRead || orphanCat)) {
      unknownReads.add(stableID(part.id) ? part.id : candidate);
    }
    if (!changeTools.has(part.name) || output === undefined) continue;
    const candidates = (changeInputs.get(part.id) ?? []).filter(call => call.toolName === part.name);
    for (const call of candidates.length ? candidates : [{ call: null, group: null }]) {
      for (const { target } of fileChanges({ part, output, call: call.call })) {
        uncertainChanges.push({ target, logicalStep: clock.live.get(call.group) ?? null,
          key: identity('uncertain-change', part.id, part.name, resultFingerprint, call.group, target) });
      }
    }
  }
  const seen = new Set(previous.order);
  for (const item of order) metrics[seen.has(item) ? 'known_messages_reused' : 'new_messages_processed']++;
  metrics.scan_duration_ms = performance.now() - started;
  return { scopeKey, clock, order, boundary, userVersions, groupFacts, surviving, causalProofs, classification, appended,
    unchanged: appended && previous.order.length === order.length, results, protectedResultGroup, ambiguousReads: unknownReads.size, hookId,
    retiredInvocations, retiredOccurrences, uncertainChanges,
    invocations: new Map([...invocations].map(([key, call]) => [key, { tuple: call.invocationTuple, anchor: call.executionAnchor ?? null, firstSeenHook: call.firstSeenHook }])),
  };
}
