import { diffArrays } from 'diff';

export const canonicalLines = snapshot => snapshot.lines.map(line => line.replace(/\r$/, ''));

export function lineMapping(before, after, {
  maxDiffLines, maxDiffEdits, maxDiffMs, maxDiffComponents = 2000, maxDiffWork = 2_000_000,
}, now = () => performance.now()) {
  if (before.length + after.length > maxDiffLines) return null;
  const deadline = now() + maxDiffMs;
  let remaining = maxDiffWork;
  const spend = (count = 0) => {
    remaining -= count;
    return remaining >= 0 && now() <= deadline;
  };
  const changes = diffArrays(before, after, { timeout: maxDiffMs, maxEditLength: maxDiffEdits });
  if (!changes || changes.length > maxDiffComponents || !spend()) return null;
  const equal = [];
  let oldIndex = 0;
  let newIndex = 0;
  let edits = 0;
  for (const { added, removed, value } of changes) {
    if (!spend()) return null;
    if (added || removed) edits += value.length;
    if (edits > maxDiffEdits) return null;
    // Reconstruct both input sequences from the edit script before using EQUAL blocks.
    for (const [i, line] of value.entries()) {
      if (!added && before[oldIndex + i] !== line) return null;
      if (!removed && after[newIndex + i] !== line) return null;
    }
    if (!added && !removed) equal.push({ start: oldIndex, end: oldIndex + value.length, shift: newIndex - oldIndex });
    if (!added) oldIndex += value.length;
    if (!removed) newIndex += value.length;
  }
  if (oldIndex !== before.length || newIndex !== after.length || !spend()) return null;
  return { before, after, equal, spend };
}

// KMP checks the expected alignment and rejects competing occurrences. All
// scans share the file's work counter and watchdog, including prefix building.
function uniqueOccurrence(lines, source, start, length, expected, spend) {
  const prefix = new Int32Array(length);
  for (let i = 1, matched = 0; i < length; i++) {
    if (!spend(1)) return null;
    while (matched && source[start + i] !== source[start + matched]) {
      if (!spend(1)) return null;
      matched = prefix[matched - 1];
    }
    if (source[start + i] === source[start + matched]) matched++;
    prefix[i] = matched;
  }
  let found = false;
  for (let i = 0, matched = 0; i < lines.length; i++) {
    if (!spend(1)) return null;
    while (matched && lines[i] !== source[start + matched]) {
      if (!spend(1)) return null;
      matched = prefix[matched - 1];
    }
    if (lines[i] === source[start + matched]) matched++;
    if (matched === length) {
      if (expected === null) return true;
      if (i - matched + 1 !== expected) return false;
      found = true;
      matched = prefix[matched - 1];
    }
  }
  return found;
}

export function mapRange(mapping, start, end) {
  if (!mapping?.spend()) return { reason: 'diff_limit' };
  const { before, after, equal, spend } = mapping;
  if (start === end) return before.length === 0 && after.length === 0
    ? { start: 0, end: 0 } : { reason: 'range_changed' };
  let block;
  for (const candidate of equal) {
    if (!spend(1)) return { reason: 'diff_limit' };
    if (start >= candidate.start && end <= candidate.end) {
      block = candidate;
      break;
    }
  }
  if (!block) {
    // A complete match outside an EQUAL block could have been moved. Its
    // identity cannot be proved by the edit script.
    const elsewhere = uniqueOccurrence(after, before, start, end - start, null, spend);
    return { reason: elsewhere === null ? 'diff_limit' : elsewhere ? 'ambiguous_mapping' : 'range_changed' };
  }
  const next = start + block.shift;
  for (const [lines, expected] of [[before, start], [after, next]]) {
    const unique = uniqueOccurrence(lines, before, start, end - start, expected, spend);
    if (unique === null) return { reason: 'diff_limit' };
    if (!unique) return { reason: 'ambiguous_mapping' };
  }
  return { start: next, end: end + block.shift };
}

export function stageFileDiff(before, after, ranges, limits, now) {
  const mapping = lineMapping(before, after, limits, now);
  if (!mapping) return null;
  const staged = new Map();
  const ordered = [...ranges].sort((a, b) => a.range[0] - b.range[0] || a.range[1] - b.range[1]);
  for (const item of ordered) {
    const mapped = mapRange(mapping, ...item.range);
    if (mapped.reason === 'diff_limit') return null;
    staged.set(item, mapped);
  }
  return mapping.spend() ? staged : null;
}
