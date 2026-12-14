export function activationAt(observation, step, halfLife) {
  return observation.activation * 2 ** (-(step - observation.activationStep) / halfLife);
}

export function boost(observation, step, weight, halfLife) {
  observation.activation = activationAt(observation, step, halfLife) + weight;
  observation.activationStep = step;
}

export const taskKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
export const taskFileLimit = 1024;

export function rememberTaskPrompt(store, taskFiles, event) {
  const references = new Set();
  for (const [token] of event.prompt.text.matchAll(/(?:\.[/\\])?[\p{L}\p{N}_-]+(?:[./\\][\p{L}\p{N}_-]+)+/gu)) {
    const pathname = taskKey(token.replaceAll('\\', '/').replace(/^\.\//, ''));
    if (taskFiles.has(pathname)) references.add(pathname);
  }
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
