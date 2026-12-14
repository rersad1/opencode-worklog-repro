import { canonicalJSON } from './experiment-profiles.js';
import { digest } from './observations.js';

const usageValue = value => Number.isFinite(value) && value >= 0 ? value : null;

export function normalizeUsage(usage, source) {
  if (!usage) return null;
  if (source === 'opencode') {
    const uncached = usageValue(usage.input);
    const read = usageValue(usage.cache?.read);
    const write = usageValue(usage.cache?.write);
    return { uncached, read, write, input: [uncached, read, write].includes(null) ? null : uncached + read + write,
      output: usageValue(usage.output), reasoning: usageValue(usage.reasoning), cost: null };
  }
  if (source !== 'openrouter') throw new Error('Unknown usage source');
  const input = usageValue(usage.prompt_tokens);
  const read = usageValue(usage.prompt_tokens_details?.cached_tokens);
  const write = usageValue(usage.prompt_tokens_details?.cache_write_tokens);
  const reported = (read ?? 0) + (write ?? 0);
  return { input, read, write, uncached: input !== null && read !== null && write !== null && reported <= input ? input - reported : null,
    output: usageValue(usage.completion_tokens), reasoning: usageValue(usage.completion_tokens_details?.reasoning_tokens),
    cost: usageValue(usage.cost) };
}

export function inputCost(usage, rates) {
  if (!usage || [usage.uncached, usage.read, usage.write].includes(null)) return null;
  return usage.uncached * rates.uncached + usage.read * rates.read + usage.write * rates.write;
}

export function requestMetrics(requests) {
  let previous = Buffer.alloc(0);
  return requests.map((request, i) => {
    const { messages = [], ...fields } = request;
    // Put fixed fields first. This is a proxy over the complete model input
    // serialized by the adapter, with message order preserved.
    const data = canonicalJSON(fields) + '\n' + canonicalJSON(messages);
    const current = Buffer.from(data);
    let prefix = 0;
    while (prefix < previous.length && prefix < current.length && previous[prefix] === current[prefix]) prefix++;
    const costs = [0, 0.1, 0.25, 0.5, 1].map(read => ({
      cache_read_fraction: read, relative_byte_cost: current.length - prefix + prefix * read,
    }));
    previous = current;
    return { request: i + 1, sha256: digest(data), bytes: current.length, adjacent_prefix_bytes: i ? prefix : null,
      first_changed_byte: i && prefix < current.length ? prefix : null, conditional_byte_costs: costs };
  });
}
