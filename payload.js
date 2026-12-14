const redacted = '[redacted]';
const textLimit = '[text limit]';
const maxInputChars = 1024 * 1024;
const maxEntries = 100;
const maxDepth = 7;

// Match structured field names and the same labels in free text. Keep token
// counters such as output_tokens distinct from credential names.
const secretLabel = /(?:[\w.-]{0,80}(?:api[-_.]?(?:key|token)|(?:access|refresh|session|auth)[-_.]?token|access[-_.]?key(?:[-_.]?id)?|password|passwd|secret|authorization(?:[-_.]?header)?|(?:set[-_.]?)?cookie(?:[-_.]?header)?|private[-_.]?key|credential)s?|[\w.-]{0,80}token|tokens)/.source;
const secretField = new RegExp('^' + secretLabel + '$', 'i');
const quotedValue = /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'/.source;
const assignment = new RegExp('\\b(' + secretLabel + ')' + /(["']?\s*[:=]\s*)/.source +
  '(?:' + quotedValue + '|[^\\s,;{}&]+)', 'gi');
const commandFlag = new RegExp('(--' + secretLabel + '(?:[ \\t]*=[ \\t]*|[ \\t]+))(?!--)' +
  '(?:' + quotedValue + '|[^\\s;&|<>]+)', 'gi');
const credentialHeader = /(\b(?:HTTP[-_])?(?:(?:Proxy[-_])?Authorization|(?:Set[-_])?Cookie)(?:[-_]?Header)?[ \t]*[:=][ \t]*)[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gi;

function redact(value) {
  return value
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, '[redacted key]')
    .replace(credentialHeader, '$1' + redacted)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#"'<>]+@/gi, '$1' + redacted + '@')
    .replace(commandFlag, '$1' + redacted)
    .replace(/\bBearer\s+(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"'\x60,;]+)/gi, 'Bearer ' + redacted)
    .replace(/\b(?:sk-(?:proj-|ant-)?[\w-]{16,}|gh[pousr]_[\w]{16,}|github_pat_[\w_]{16,}|xox[baprs]-[\w-]{16,})(?![\w-])/g, redacted)
    .replace(assignment, '$1$2' + redacted);
}

function text(value, limit, budget) {
  if (typeof value !== 'string') return null;
  if (limit === 0) return { text: '', truncated: value.length > 0 };
  // Reject an oversized input whole so a cut cannot hide the syntax that
  // identifies a credential. Redaction always precedes preview truncation.
  if (value.length > budget.chars) {
    budget.cuts += 1;
    return { text: textLimit.slice(0, limit), truncated: true };
  }
  budget.chars -= value.length;
  const safe = redact(value);
  const truncated = safe.length > limit;
  if (truncated) budget.cuts += 1;
  return { text: safe.slice(0, limit), truncated };
}

function clean(value, limit, budget, depth, options = {}) {
  budget.nodes -= 1;
  if (typeof value === 'string' || typeof value === 'bigint') return text(String(value), limit, budget).text;
  if (value == null || typeof value === 'function' || typeof value === 'symbol') return null;
  if (typeof value !== 'object') return value;
  if (depth >= maxDepth) {
    budget.cuts += 1;
    return '[depth limit]';
  }

  if (Array.isArray(value)) {
    const items = [];
    for (let index = 0; index < Math.min(value.length, maxEntries) && budget.nodes > 0; index++) {
      const item = Object.getOwnPropertyDescriptor(value, index)?.value;
      items.push(clean(item, limit, budget, depth + 1));
    }
    if (items.length < value.length) budget.cuts += 1;
    return items;
  }

  const { previews, captureLimit, lists, prefix = '' } = options;
  const copy = Object.create(null);
  let count = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (count++ >= maxEntries || budget.nodes <= 0) {
      budget.cuts += 1;
      break;
    }
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property || !Object.hasOwn(property, 'value') || property.value === undefined) continue;
    const safeKey = text(key, Math.min(limit, 1000), budget).text;
    if (Object.hasOwn(copy, safeKey)) {
      budget.cuts += 1;
      continue;
    }
    if (secretField.test(key) || key.length > 1000 || safeKey === textLimit) {
      if (key.length > 1000) budget.cuts += 1;
      copy[safeKey] = redacted;
      budget.nodes -= 1;
      continue;
    }
    if (lists && Array.isArray(property.value)) {
      copy[safeKey] = [];
      lists.push({ target: copy, key: safeKey, name: prefix + safeKey, value: property.value, depth: depth + 1 });
      continue;
    }
    const format = previews && Object.hasOwn(previews, key) ? previews[key] : null;
    if (format) {
      budget.nodes -= 1;
      copy[safeKey] = format(property.value, { captureLimit, limit, budget, depth: depth + 1 });
    } else {
      const childOptions = lists && !prefix && key === 'cleanup' ? { lists, prefix: 'cleanup.' } : undefined;
      copy[safeKey] = clean(property.value, limit, budget, depth + 1, childOptions);
    }
  }
  return copy;
}

function memoryDecision(data, limit, budget) {
  // Visit the scalar metrics and count maps before spending the remaining
  // budget on observation and replacement lists.
  const lists = [];
  const safe = clean(data, limit, budget, 1, { lists });
  const truncation = Object.create(null);
  for (const { target, key, name, value, depth } of lists) {
    const before = budget.cuts;
    const retained = budget.nodes > 0 ? clean(value, limit, budget, depth) : [];
    target[key] = retained;
    if (retained.length < value.length || budget.cuts > before) {
      truncation[name] = { truncated: true, original_count: value.length, retained_count: retained.length };
    }
  }
  if (Object.keys(truncation).length) safe.truncation = truncation;
  return safe;
}

function argumentsPreview(value, { captureLimit, budget, depth }) {
  if (!captureLimit) return null;
  const nodes = Math.min(400, budget.nodes);
  const argumentBudget = { nodes, chars: budget.chars, cuts: 0 };
  const safe = clean(value, captureLimit, argumentBudget, depth);
  budget.nodes -= nodes - argumentBudget.nodes;
  budget.chars = argumentBudget.chars;
  const serialized = JSON.stringify(safe);
  if (!argumentBudget.cuts && serialized.length <= captureLimit) return safe;
  return { preview: serialized.slice(0, captureLimit), truncated: true };
}

function toolOutput(parts, { captureLimit, budget }) {
  if (!captureLimit) return null;
  if (!Array.isArray(parts)) return [];
  let remaining = captureLimit;
  return parts.slice(0, 32).map(part => {
    if (part?.type !== 'text') return {
      type: text(part?.type, captureLimit, budget)?.text,
      name: text(part?.name, Math.min(240, captureLimit), budget)?.text,
      mime: text(part?.mime, captureLimit, budget)?.text,
    };
    const piece = text(part.text, remaining, budget);
    remaining -= piece?.text.length ?? 0;
    return { type: 'text', ...piece };
  });
}

function errorPreview(error, { captureLimit, limit, budget, depth }) {
  if (!error) return null;
  return {
    type: clean(error.type, limit, budget, depth + 1),
    message: capture(error.message, { captureLimit, budget }),
  };
}

const capture = (value, { captureLimit, budget }) => captureLimit ? text(value, captureLimit, budget) : null;
const previews = {
  'prompt.queued': { prompt: capture },
  'tool.call': { arguments: argumentsPreview },
  'tool.result': { output: toolOutput, error: errorPreview },
  'assistant.text': { content: capture },
  'step.finished': { error: errorPreview },
  'step.failed': { error: errorPreview },
  'step.retry': { error: errorPreview },
  'execution.finished': { error: errorPreview },
};

export function sanitizeEvent({ data, ...event }, { captureText, maxTextChars }) {
  const budget = { nodes: 10_000, chars: maxInputChars, cuts: 0 };
  const safe = clean(event, maxTextChars, budget, 0);
  safe.data = event.type === 'memory.decision' ? memoryDecision(data, maxTextChars, budget) :
    clean(data, maxTextChars, budget, 1, { previews: previews[event.type], captureLimit: captureText ? maxTextChars : 0 });
  return safe;
}
