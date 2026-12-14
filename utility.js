import { digestText } from './observations.js';

export function activationAt(observation, step, halfLife) {
  return observation.activation * 2 ** (-(step - observation.activationStep) / halfLife);
}

export function boost(observation, step, weight, halfLife) {
  observation.activation = activationAt(observation, step, halfLife) + weight;
  observation.activationStep = step;
}

export const taskKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
export const taskFileLimit = 1024;

function taskPaths(taskFiles, text) {
  const references = new Set();
  for (const [token] of text.matchAll(/(?:\.[/\\])?[\p{L}\p{N}_-]+(?:[./\\][\p{L}\p{N}_-]+)+/gu)) {
    const pathname = taskKey(token.replaceAll('\\', '/').replace(/^\.\//, ''));
    if (taskFiles.has(pathname)) references.add(pathname);
  }
  return references;
}

export function rememberTaskPrompt(store, taskFiles, event) {
  const references = taskPaths(taskFiles, event.prompt.text);
  if (references.size) store.get(event.sessionID).taskReferences.set(event.messageID, references);
}

export function activeTaskPaths(messages, session) {
  const prompt = session.taskReferences.size
    ? messages.findLast(message => message.role === 'user' && session.taskReferences.has(message.id))
    : undefined;
  return session.taskReferences.get(prompt?.id) ?? new Set();
}

export const maxActivation = Number.MAX_SAFE_INTEGER;
const eventOrder = (a, b) => a.logicalStep - b.logicalStep || a.messageIndex - b.messageIndex ||
  a.partIndex - b.partIndex || (a.eventKey < b.eventKey ? -1 : Number(a.eventKey !== b.eventKey));

export function replayUtility(events, currentStep, halfLife) {
  const ledger = [...events.values()].sort(eventOrder);
  const states = new Map();
  for (const event of ledger) {
    const { targetLineageId, logicalStep, weight, kind } = event;
    if (!Number.isSafeInteger(logicalStep) || logicalStep < 1 || logicalStep > currentStep) {
      throw new RangeError('invalid logical event step');
    }
    let state = states.get(targetLineageId);
    if (!state) {
      state = { activation: 0, activationStep: null, lastDirectReadStep: null, impulse: 0 };
      states.set(targetLineageId, state);
    }
    if (state.activationStep !== logicalStep) {
      state.activation = state.activationStep === null ? 0 :
        decay(Math.min(maxActivation, state.activation + state.impulse), logicalStep - state.activationStep, halfLife);
      state.activationStep = logicalStep;
      state.impulse = 0;
    }
    state.impulse = Math.min(maxActivation, state.impulse + weight);
    if (kind === 'direct_read') state.lastDirectReadStep = logicalStep;
  }
  for (const [id, state] of states) {
    const { activationStep, lastDirectReadStep } = state;
    const activation = Math.min(maxActivation, state.activation + state.impulse);
    states.set(id, Object.freeze({ activation, activationStep, lastDirectReadStep,
      score: decay(activation, currentStep - activationStep, halfLife) }));
  }
  return { ledger, states };
}

export function decay(value, age, halfLife) {
  if (!Number.isSafeInteger(age) || age < 0) throw new RangeError('invalid logical age');
  return value * 2 ** (-(age / halfLife));
}

// Modern profiles distinguish a witnessed empty prompt from a missing hook.
// A named prompt supersedes previous references in transcript order only.
export function recordTaskScope(session, files, event) {
  if (!files.size || !event.messageID) return;
  const id = event.messageID;
  const proof = session.taskReferences.get(id) ?? { epoch: session.taskEpoch ?? 0 };
  const hash = digestText(event.prompt.text, 'utf16le');
  if (proof.hash) {
    if (proof.hash !== hash && !proof.conflict) {
      // The next history may already have compacted this ID away. Record
      // loss now, without deriving a new path or authority from the conflict.
      proof.conflict = true;
      if (!proof.superseded) session.taskEpoch = (session.taskEpoch ?? 0) + 1;
    }
    return;
  }
  // An ID first seen without a callback keeps its original epoch. Delivery
  // after rollback cannot promote that older message into a fresh prompt.
  proof.hash = hash;
  proof.paths = taskPaths(files, event.prompt.text);
  session.taskReferences.set(id, proof);
  if (proof.paths.size && !proof.superseded) {
    session.namedRevision = (session.namedRevision ?? 0) + 1;
    (session.pendingNamedPrompts ??= new Map()).set(id, session.namedRevision);
  }
}

export function taskScope(messages, userVersions, session, files, capturedRevision = session.namedRevision) {
  let paths = new Set();
  if (!files.size) return { paths, lost: false };
  const epoch = session.taskEpoch ?? 0;
  const seen = new Set();
  let named = null;
  let gap = null;
  let lost = epoch !== 0;
  for (const { index, version, textHash } of userVersions) {
    const message = messages[index];
    const id = message.id;
    const proof = session.taskReferences.get(id) ?? { epoch };
    proof.version ??= version;
    if (id) session.taskReferences.set(id, proof);
    // A boundary fingerprint is not evidence that a multipart message
    // represents this callback. Only one exact text part proves the binding.
    if (!textHash || textHash !== proof.hash || proof.version !== version || proof.conflict || seen.has(id)) {
      gap = version;
      lost = true;
      // Even without a hook, visible allowlisted references remain obligations.
      // This never grants authority to clear a gap or generates read facts.
      for (const path of proof.paths ?? []) paths.add(path);
      for (const part of message.content ?? []) {
        if (part.type !== 'text' || typeof part.text !== 'string') continue;
        for (const path of taskPaths(files, part.text)) paths.add(path);
      }
    } else if (proof.paths.size) {
      named = id;
      paths = new Set(proof.paths);
      lost = proof.epoch !== epoch || Boolean(proof.superseded);
      if (!lost) gap = null;
    }
    seen.add(id);
  }
  // Callback order is not transcript order. Check every new named callback
  // against this snapshot before advancing the active task. A missing one
  // invalidates this epoch; only a fresh named prompt can repair it.
  const pending = session.pendingNamedPrompts;
  const fresh = pending?.has(named);
  const active = session.lastNamedPrompt;
  let missing = !fresh && active && !seen.has(active) ? active : null;
  let deferred = false;
  if (pending?.size) {
    for (const [id, revision] of pending) {
      if (!seen.has(id)) {
        // A callback newer than this snapshot cannot be missing from it.
        // Keep it pending for the next context without retiring its epoch.
        if (revision > capturedRevision) {
          deferred = true;
          continue;
        }
        missing ??= id;
      }
      pending.delete(id);
    }
  }
  if (!seen.size || missing) {
    gap = 'missing:' + (missing ?? '');
    lost = true;
  }
  if (named && !lost) {
    if (active && active !== named) session.taskReferences.get(active).superseded = true;
    session.lastNamedPrompt = named;
    for (const id of seen) {
      if (id === named) break;
      if (id) session.taskReferences.get(id).superseded = true;
    }
  }
  // Anchor the gap to the preceding task and the unresolved message.
  // Removing that message cannot make earlier proofs current again.
  const key = gap && JSON.stringify([named, gap]);
  if (key && key !== session.taskGap) {
    session.taskEpoch = epoch + 1;
    // The gap belongs to this older snapshot. Carry forward only callbacks
    // that arrived later, have never appeared in history, and have not been
    // invalidated by an intervening feed interruption or conflict.
    if (deferred) for (const id of pending.keys()) {
      const proof = session.taskReferences.get(id);
      if (!proof.version && !proof.conflict && proof.epoch === epoch) proof.epoch = session.taskEpoch;
    }
  }
  session.taskGap = key;
  return { paths, lost: lost || deferred };
}
