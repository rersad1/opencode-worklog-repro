import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const maxFileBytes = 4 * 1024 * 1024;
const readHeader = /^Read file (.+), (?:lines (\d+)-(\d+)(?: \(offset \d+ is past the end; the file has \d+ lines?\))?|(0) lines)$/;
const readTrailer = /^\[Output truncated\. Continue reading with offset: \d+\]$/;
const catCommand = /^cat[ \t]+(?:--[ \t]+)?([A-Za-z0-9_./\\:-]+)$/;

export function digestText(value, encoding = 'utf8') {
  const hash = createHash('sha256');
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + 1024, value.length);
    if (encoding === 'utf8' && end < value.length && (value.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
    hash.update(value.slice(start, end), encoding);
    start = end;
  }
  return hash.digest('hex');
}

export const digest = value => createHash('sha256').update(value).digest('hex');
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;

function localPath(root, value, cwd = root) {
  if (typeof value !== 'string' || !value || /[\r\n\0]/.test(value)) return null;
  try {
    const absolute = value.startsWith('file:') ? fileURLToPath(value) : path.resolve(cwd, value);
    const relative = path.relative(root, absolute);
    return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ? null : absolute;
  } catch {
    return null;
  }
}

const signature = info => [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs, info.birthtimeNs].join(':');

export function filesAtRequest(root, versions, metrics, cachedSnapshot) {
  const locations = new Map();
  const snapshots = new Map();

  function locate(value, cwd = root) {
    const absolute = localPath(root, value, cwd);
    if (!absolute) return null;
    const key = pathKey(absolute);
    if (!locations.has(key)) locations.set(key, identify(absolute));
    return locations.get(key);
  }

  async function identify(absolute) {
    // A removed file can still be an edit target. Resolve its nearest existing parent as well.
    let location = absolute;
    while (true) {
      try {
        if (pathKey(await realpath(location)) !== pathKey(location)) return null;
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' || location === root) return null;
        location = path.dirname(location);
      }
    }
    const relative = path.relative(root, absolute).split(path.sep).join('/');
    return { absolute, path: relative, key: pathKey(relative), missing: location !== absolute };
  }

  async function fileAt(value, cwd = root, needContent = false) {
    const file = await locate(value, cwd);
    if (!file) return null;
    const cached = snapshots.get(file.key);
    if (cached && (!needContent || cached.contentChecked || cached.file.snapshot?.raw !== undefined)) {
      return cached.file;
    }
    const inspected = { ...file, snapshot: null };
    snapshots.set(file.key, { file: inspected, contentChecked: needContent });
    await inspect(inspected, needContent);
    return inspected;
  }

  async function inspect(file, needContent) {
    metrics.file_checks += 1;
    const cached = versions.get(file.key);
    versions.delete(file.key);
    if (file.missing) return;
    let handle;
    try {
      const info = await stat(file.absolute, { bigint: true });
      if (!info.isFile() || info.size > maxFileBytes) return;
      const stamp = signature(info);
      if (cached?.stamp === stamp) {
        const previous = needContent && cachedSnapshot?.(file.key, cached.version);
        if (!needContent || previous) {
          file.snapshot = previous || { version: cached.version };
          versions.set(file.key, cached);
          return;
        }
      }
      const flags = process.platform === 'win32' ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      handle = await open(file.absolute, flags);
      const before = await handle.stat({ bigint: true });
      if (signature(before) !== stamp) return;
      const buffer = Buffer.alloc(Number(before.size) + 1);
      metrics.file_reads += 1;
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (BigInt(length) !== before.size || signature(after) !== stamp ||
          pathKey(await realpath(file.absolute)) !== pathKey(file.absolute) ||
          signature(await stat(file.absolute, { bigint: true })) !== stamp) return;
      const bytes = buffer.subarray(0, length);
      if (bytes.includes(0)) return;
      const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      const lines = raw.replace(/^\uFEFF/, '').split('\n');
      if (lines.at(-1) === '') lines.pop();
      let version = cached?.stamp === stamp ? cached.version : null;
      if (!version) {
        metrics.file_hashes += 1;
        version = digest(bytes);
      }
      file.snapshot = { raw, lines, version };
      versions.set(file.key, { stamp, version });
    } catch {
      // An unavailable or changing file does not provide a verified version.
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  return { fileAt, locate, versions };
}

export function resultText(part) {
  if (part.result?.type === 'text' && typeof part.result.value === 'string') return part.result.value;
  if (part.result?.type === 'content' && Array.isArray(part.result.value) && part.result.value.length === 1 &&
      part.result.value[0]?.type === 'text' && typeof part.result.value[0].text === 'string') {
    return part.result.value[0].text;
  }
}

export function withText(part, text) {
  const result = part.result.type === 'text' ? { ...part.result, value: text }
    : { ...part.result, value: [{ ...part.result.value[0], text }] };
  return { ...part, result };
}

function readPage(output) {
  const [header, ...body] = output.split('\n');
  const match = readHeader.exec(header);
  if (!match) return null;
  const [, shownPath, from, to, empty] = match;
  const start = empty ? 1 : Number(from);
  const end = empty ? 0 : Number(to);
  const trailer = readTrailer.test(body.at(-1)) ? body.pop() : null;
  const continuationOffset = trailer ? Number(trailer.match(/(\d+)\]$/)[1]) : null;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end - start + 1 !== body.length) return null;
  const lines = [];
  for (const [index, line] of body.entries()) {
    const prefix = (start + index) + ': ';
    if (!line.startsWith(prefix)) return null;
    lines.push(line.slice(prefix.length));
  }
  return { shownPath, start, end, lines, continuationOffset, explicitEmpty: Boolean(empty), pastEnd: header.includes(' is past the end;'),
    clipped: lines.some(line => /\.\.\. \(line truncated to 2000 chars\)$/.test(line)) };
}

function matchesReadLine(shown, line) {
  if (line === undefined) return false;
  const normalized = line.replace(/\r$/, '');
  if (shown === line || shown === normalized) return true;
  const clipped = shown.match(/^(.*)\.\.\. \(line truncated to 2000 chars\)$/u);
  return clipped && clipped[1].length >= 1999 && normalized.length > 2000 && normalized.startsWith(clipped[1]);
}

export async function readObservation(result, fileAt, root, { exact = false } = {}) {
  const { call, part, output } = result;
  if (typeof output !== 'string') return null;
  if (part.name === 'read') {
    const page = readPage(output);
    if (!page) return null;
    const requested = localPath(root, call?.path);
    const shown = localPath(root, page.shownPath);
    if (!requested || !shown || pathKey(requested) !== pathKey(shown)) return null;
    const file = await fileAt(requested, root, true);
    if (!file) return null;
    const { snapshot } = file;
    const matches = snapshot && (page.end === 0 ? snapshot.lines.length === 0 :
      page.lines.every((line, index) => {
        const original = snapshot.lines[page.start - 1 + index];
        return exact ? original !== undefined && (line === original || line === original.replace(/\r$/, '')) :
          matchesReadLine(line, original);
      }));
    return { file, start: page.start, end: page.end, source: 'read', code: page.lines.join('\n'), matches,
      clipped: page.clipped, continuationOffset: page.continuationOffset };
  }
  if (part.name !== 'shell' || call?.background || typeof call?.command !== 'string') return null;
  const match = catCommand.exec(call.command.trim());
  if (!match || match[1].startsWith('-') || (process.platform !== 'win32' && match[1].includes('\\'))) return null;
  const cwd = call.workdir === undefined ? root : localPath(root, call.workdir);
  if (!cwd) return null;
  const file = await fileAt(match[1], cwd, true);
  const { snapshot } = file ?? {};
  if (!snapshot || (output !== snapshot.raw &&
      output !== snapshot.raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'))) return null;
  return { file, start: 1, end: snapshot.lines.length, source: 'shell:cat', code: output, matches: true };
}

export function fileChanges({ call, part, output }) {
  if (typeof output !== 'string') return [];
  if (part.name === 'edit' && /^Edited .+ \(\d+ replacements?\)$/.test(output)) return [{ target: call?.path }];
  if (part.name === 'write' && /^(?:Wrote|Created) file successfully: /.test(output)) return [{ target: call?.path }];
  if (part.name !== 'patch' || !output.startsWith('Success. Updated the following files:\n')) return [];
  return output.split('\n').slice(1).flatMap(line => {
    const match = /^([ADM]) (.+)$/.exec(line);
    return match ? [{ target: match[2], removed: match[1] === 'D' }] : [];
  });
}

const javaMaskedText = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|"""[\s\S]*?(?:"""|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
const javaParameter = /^\s*(?:final\s+)?([A-Z][\w$]*)\s+[A-Za-z_$][\w$]*\s*$/;
const javaField = /\bprivate\s+final\s+([A-Z][\w$]*)\s+[\w$]+\s*=\s*new\s+\1\s*\(/g;
const javaImport = /\bimport\s+(?:static\s+)?[\w$.]+\.([\w$]+)\s*;/g;
const javaConstructor = name =>
  new RegExp('(?:^|[\\n{;])\\s*(?:(?:public|protected|private)\\s+)?' + name + '\\s*\\(([^()]*)\\)', 'g');

export function javaDependencies(file, code) {
  const basename = path.posix.basename(file, '.java');
  if (!file.endsWith('.java') || !/^[A-Za-z_$][\w$]*$/.test(basename)) return [];

  // Use only visible source lines. Strip comments and literals before matching Java declarations.
  const source = code.replace(javaMaskedText,
    match => match.replace(/[^\n]/g, ' '));
  const name = basename.replaceAll('$', '\\$');
  if (!new RegExp('\\bclass\\s+' + name + '(?![\\w$])').test(source) ||
      /\bimport\s+[\w.]+\.\*\s*;/.test(source)) return [];
  const types = new Set();
  const constructor = javaConstructor(name);
  for (const [, parameters] of source.matchAll(constructor)) {
    for (const parameter of parameters.split(',')) {
      const type = javaParameter.exec(parameter)?.[1];
      if (type) types.add(type);
    }
  }
  for (const [, type] of source.matchAll(javaField)) {
    types.add(type);
  }
  const imports = new Set([...source.matchAll(javaImport)].map(match => match[1]));
  return [...types].filter(type => type !== basename && !imports.has(type))
    .map(type => pathKey(path.posix.join(path.posix.dirname(file), type + '.java')));
}

function javaSnapshotBasename(file) {
  if (!file.endsWith('.java')) return null;
  const basename = path.posix.basename(file, '.java');
  return /^[A-Za-z_$][\w$]*$/.test(basename) ? basename : null;
}

export function javaDependencyWorkspace(file, snapshot, start, end) {
  if (end <= start || !javaSnapshotBasename(file)) return 0;
  const lines = snapshot.lines;
  let units = end - start - 1;
  for (let index = start; index < end; index++) units += lines[index].length;
  // Bound the joined source, UTF-16 mask, decoded mask, largest capture and
  // one parameter slice. The range array and each retained name are separate.
  return 1024 + 10 * units + 8 * (end - start);
}

function maskedJavaSource(code) {
  let mask;
  for (const match of code.matchAll(javaMaskedText)) {
    if (!mask) {
      mask = Buffer.alloc(code.length * 2);
      mask.write(code, 'utf16le');
    }
    const end = match.index + match[0].length;
    for (let index = match.index; index < end; index++) {
      if (code.charCodeAt(index) === 10) continue;
      mask[index * 2] = 32;
      mask[index * 2 + 1] = 0;
    }
  }
  return mask ? mask.toString('utf16le') : code;
}

export function snapshotJavaDependencies(file, snapshot, start, end, reserveNames = () => true) {
  const basename = javaSnapshotBasename(file);
  if (!basename || end <= start) return [];
  const lines = snapshot.lines;
  const source = maskedJavaSource(end === start + 1 ? lines[start] : lines.slice(start, end).join('\n'));
  const name = basename.replaceAll('$', '\\$');
  if (!new RegExp('\\bclass\\s+' + name + '(?![\\w$])').test(source) ||
      /\bimport\s+[\w.]+\.\*\s*;/.test(source)) return [];
  const types = new Set();
  const directory = path.posix.dirname(file);
  let retainedBytes = 0;
  function remember(type) {
    if (type === basename || types.has(type)) return true;
    // Set and result entries, and the type, relative path and resolver strings.
    retainedBytes += 256 + 8 * (directory.length + type.length + 6);
    if (!reserveNames(retainedBytes)) return false;
    types.add(type);
    return true;
  }
  for (const [, parameters] of source.matchAll(javaConstructor(name))) {
    let offset = 0;
    for (;;) {
      const delimiter = parameters.indexOf(',', offset);
      const end = delimiter < 0 ? parameters.length : delimiter;
      const type = javaParameter.exec(parameters.slice(offset, end))?.[1];
      if (type && !remember(type)) return null;
      if (delimiter < 0) break;
      offset = delimiter + 1;
    }
  }
  for (const [, type] of source.matchAll(javaField)) if (!remember(type)) return null;
  for (const [, type] of source.matchAll(javaImport)) types.delete(type);
  return [...types].map(type => pathKey(path.posix.join(directory, type + '.java')));
}

// Reuse the raw stage's byte allowance once decoding releases the raw Buffer.
const contentHashWorkspace = size => Math.min(8192, size);

export function canonicalContentHash(snapshot, start, end) {
  const hash = createHash('sha256').update('[2,"canonical-content",[');
  if (start === end) return hash.update(']]').digest('hex');
  const buffer = Buffer.alloc(contentHashWorkspace(snapshot.rawByteLength));
  const hex = '0123456789abcdef';
  const escapes = { 8: 98, 9: 116, 10: 110, 12: 102, 13: 114 };
  let used = 0;
  function byte(value) {
    buffer[used++] = value;
    if (used === buffer.length) {
      hash.update(buffer);
      used = 0;
    }
  }
  const lines = snapshot.lines;
  for (let index = start; index < end; index++) {
    if (index !== start) byte(44);
    byte(34);
    const line = lines[index];
    for (let offset = 0; offset < line.length;) {
      const point = line.codePointAt(offset);
      offset += point > 0xffff ? 2 : 1;
      if (point === 34 || point === 92) {
        byte(92);
        byte(point);
      } else if (point < 32) {
        byte(92);
        if (escapes[point]) byte(escapes[point]);
        else {
          byte(117);
          byte(48);
          byte(48);
          byte(hex.charCodeAt(point >> 4));
          byte(hex.charCodeAt(point & 15));
        }
      } else if (point < 0x80) {
        byte(point);
      } else {
        if (point < 0x800) byte(0xc0 | (point >> 6));
        else {
          if (point < 0x10000) byte(0xe0 | (point >> 12));
          else {
            byte(0xf0 | (point >> 18));
            byte(0x80 | ((point >> 12) & 63));
          }
          byte(0x80 | ((point >> 6) & 63));
        }
        byte(0x80 | (point & 63));
      }
    }
    byte(34);
  }
  if (used) hash.update(buffer.subarray(0, used));
  return hash.update(']]').digest('hex');
}

export const normalizationVersion = 2;

function lineCount(bytes, start) {
  let count = 0;
  for (let index = start; index < bytes.length; index++) {
    if (bytes[index] === 10) count++;
  }
  return count + Number(bytes.length > start && bytes[bytes.length - 1] !== 10);
}

export function snapshotReservation(byteLength, count) {
  // Snapshot bookkeeping, metadata, both arrays, line objects and a lease.
  // UTF-8 bytes bound the UTF-16 code units. Each decoder result is itself
  // the retained line; no whole-file decoded or normalized intermediate exists.
  return 1024 + byteLength * 3 + count * 48;
}

function decodeLines(buffer, start, count) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const lines = new Array(count);
  const lineStarts = new Array(count);
  let offset = 0;
  let index = 0;
  let units = 0;
  while (start < buffer.length) {
    const lf = buffer.indexOf(10, start);
    const end = lf < 0 ? buffer.length : lf - Number(lf > start && buffer[lf - 1] === 13);
    const line = decoder.decode(buffer.subarray(start, end));
    lineStarts[index] = offset;
    lines[index++] = line;
    units += line.length;
    offset += line.length + 1;
    start = lf < 0 ? buffer.length : lf + 1;
  }
  return { lines: Object.freeze(lines), lineStarts: Object.freeze(lineStarts), units };
}

export function factualFiles(root, scopeKey, cache, metrics, fenced) {
  const locations = new Map();
  const safePath = (value, cwd) => localPath(root, value, cwd);

  async function locate(value, cwd = root) {
    const absolute = safePath(value, cwd);
    if (!absolute) return null;
    if (!locations.has(absolute)) locations.set(absolute, identify(absolute));
    return locations.get(absolute);
  }

  async function identify(absolute) {
    let existing = absolute;
    let resolved;
    for (;;) {
      try {
        resolved = await realpath(existing);
        if (pathKey(resolved) !== pathKey(existing)) return null;
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' || existing === root) return null;
        existing = path.dirname(existing);
      }
    }
    if (!fenced()) return null;
    const canonical = existing === absolute ? resolved : path.join(resolved, path.relative(existing, absolute));
    if (!canonical.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return null;
    const key = path.relative(root, canonical).split(path.sep).join('/');
    return { absolute: canonical, key, path: key, missing: existing !== absolute };
  }

  async function probe(file) {
    metrics.file_checks++;
    if (!file) return { reason: 'path_unavailable', stamp: null };
    if (file.missing) return { reason: 'deleted', stamp: null };
    try {
      const info = await stat(file.absolute, { bigint: true });
      if (!fenced()) return { reason: 'scope_closed', stamp: null };
      if (!info.isFile()) return { reason: 'unsupported_file', stamp: null };
      return { stamp: signature(info), size: Number(info.size), fileIdentity: [info.dev, info.ino, info.birthtimeNs].join(':'),
        reason: info.size > maxFileBytes ? 'unsupported_file' : null };
    } catch {
      return { reason: 'snapshot_unavailable', stamp: null };
    }
  }

  const openFlags = process.platform === 'win32' ? constants.O_RDONLY :
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

  async function probeReadable(file, evidence) {
    if (!evidence.stamp || evidence.reason) return evidence;
    const scratch = evidence.size ? cache.reserve(1) : null;
    if (evidence.size && !scratch) return evidence;
    let handle;
    try {
      handle = await open(file.absolute, openFlags);
      if (!fenced() || signature(await handle.stat({ bigint: true })) !== evidence.stamp) {
        return { ...evidence, readable: false };
      }
      const readable = (!evidence.size || (await handle.read(Buffer.alloc(1), 0, 1, 0)).bytesRead === 1) &&
        await realpath(file.absolute) === file.absolute &&
        signature(await stat(file.absolute, { bigint: true })) === evidence.stamp && fenced();
      return { ...evidence, readable };
    } catch {
      return { ...evidence, readable: false };
    } finally {
      scratch?.release();
      await handle?.close().catch(() => {});
    }
  }

  async function read(file, evidence, generationFor, previous) {
    if (!evidence.stamp || evidence.reason) return evidence;
    const { size, stamp } = evidence;
    let requiredBytes = 1024 + size;
    const reservation = cache.reserve(requiredBytes);
    if (!reservation) return { ...evidence, reason: 'snapshot_capacity', requiredBytes };
    let handle;
    let buffer;
    let length = 0;
    try {
      handle = await open(file.absolute, openFlags);
      if (!fenced() || signature(await handle.stat({ bigint: true })) !== stamp || !fenced()) return {};
      buffer = Buffer.alloc(size);
      metrics.file_reads++;
      while (length < size && fenced()) {
        const { bytesRead } = await handle.read(buffer, length, size - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (!fenced() || length !== size || signature(await handle.stat({ bigint: true })) !== stamp ||
          await realpath(file.absolute) !== file.absolute ||
          signature(await stat(file.absolute, { bigint: true })) !== stamp || !fenced()) return {};
      if (buffer.includes(0)) return { reason: 'unsupported_file' };
      const bom = buffer.length >= 3 && buffer[0] === 239 && buffer[1] === 187 && buffer[2] === 191 ? 3 : 0;
      let version = null;
      if (previous) {
        metrics.file_hashes++;
        version = digest(buffer);
        if (previous.version === version && previous.generation === generationFor(version)) {
          return { ...evidence, snapshot: previous, reason: null };
        }
      }
      const count = lineCount(buffer, bom);
      requiredBytes = snapshotReservation(size, count);
      if (!reservation.resize(requiredBytes)) return { ...evidence, reason: 'snapshot_capacity', requiredBytes };
      const { lines, lineStarts, units } = decodeLines(buffer, bom, count);
      if (version === null) {
        metrics.file_hashes++;
        version = digest(buffer);
      }
      const generation = generationFor(version);
      const snapshot = Object.freeze({
        scope: scopeKey, pathKey: file.key, version, generation, rawDigest: version, rawByteLength: size,
        canonicalLines: lines, lines, normalizationVersion, lineStarts, completeness: count ? 'whole' : 'empty',
        finalLF: buffer.at(-1) === 10,
      });
      buffer = null;
      const snapshotLease = reservation.publish(snapshot, 896 + units * 2 + count * 48 + contentHashWorkspace(size));
      return { ...evidence, snapshot: snapshotLease, reason: snapshotLease ? null : 'snapshot_capacity', requiredBytes };
    } catch (error) {
      return { ...evidence, readable: length > 0,
        reason: error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? 'unsupported_file' : 'snapshot_unavailable' };
    } finally {
      buffer = null;
      reservation.release();
      await handle?.close().catch(() => {});
    }
  }

  return { locate, probe, probeReadable, read, safePath, root };
}

// Retain only offsets into the host-owned transcript. Unlike the legacy
// display parser, the proof path does not materialize copies of page lines.
function numberedPage(output) {
  const headerEnd = output.indexOf('\n');
  const header = headerEnd === -1 ? output : output.slice(0, headerEnd);
  const match = readHeader.exec(header);
  if (!match || header.includes(' is past the end;')) return null;
  const [, shownPath, from, to, empty] = match;
  const start = empty ? 1 : Number(from);
  const end = empty ? 0 : Number(to);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 ||
      (!empty && end < start)) return null;
  const firstLineOffset = headerEnd === -1 ? output.length + 1 : headerEnd + 1;
  let offset = firstLineOffset;
  for (let row = start; row <= end; row++) {
    const prefix = row + ': ';
    if (!output.startsWith(prefix, offset)) return null;
    const delimiter = output.indexOf('\n', offset);
    const lineEnd = delimiter === -1 ? output.length : delimiter;
    const clipped = '... (line truncated to 2000 chars)';
    if (lineEnd - offset >= prefix.length + clipped.length && output.startsWith(clipped, lineEnd - clipped.length)) return null;
    offset = lineEnd + 1;
  }
  let continuationOffset = null;
  if (offset <= output.length) {
    // A host continuation ordinal is a safe integer in a small trailer.
    if (output.length - offset > 80) return null;
    const trailer = output.slice(offset);
    if (!readTrailer.test(trailer)) return null;
    continuationOffset = Number(trailer.match(/(\d+)\]$/)[1]);
    if (!Number.isSafeInteger(continuationOffset) || continuationOffset !== end + 1) return null;
  }
  return { shownPath, start: start - 1, end, firstLineOffset, continuationOffset };
}

export function isReadCall(name, input) {
  return name === 'read' || (name === 'shell' && !input?.background &&
    typeof input?.command === 'string' && catCommand.test(input.command.trim()));
}

export async function recognizeRead(result, files, root) {
  const { call, output, toolName } = result;
  if (typeof output !== 'string') return null;
  if (toolName === 'read') {
    const page = numberedPage(output);
    if (!page || (page.end > 0 && page.start + 1 !== (call?.offset ?? 1))) return null;
    const requested = files.safePath(call?.path);
    const shown = files.safePath(page.shownPath);
    if (!requested || !shown || pathKey(requested) !== pathKey(shown)) return null;
    const file = await files.locate(requested);
    if (!file || /^agents\.md$/i.test(path.basename(file.path))) return null;
    if (requested !== shown && (await files.locate(shown))?.key !== file.key) return null;
    return { file, start: page.start, end: page.end, firstLineOffset: page.firstLineOffset,
      source: 'read', continuationOffset: page.continuationOffset };
  }
  if (toolName !== 'shell' || call?.background || typeof call?.command !== 'string') return null;
  const match = catCommand.exec(call.command.trim());
  if (!match || match[1].startsWith('-') || (process.platform !== 'win32' && match[1].includes('\\'))) return null;
  const cwd = call.workdir === undefined ? root : files.safePath(call.workdir);
  if (!cwd) return null;
  const file = await files.locate(match[1], cwd);
  if (!file || /^agents\.md$/i.test(path.basename(file.path))) return null;
  return { file, source: 'shell:cat', continuationOffset: null };
}

export function verifyRead(read, output, snapshot) {
  const lines = snapshot.lines;
  if (read.source === 'read') {
    if (read.end > lines.length || (read.end === 0 && lines.length !== 0)) return null;
    let offset = read.firstLineOffset;
    for (let index = read.start; index < read.end; index++) {
      const start = offset + String(index + 1).length + 2;
      const delimiter = output.indexOf('\n', start);
      const end = delimiter === -1 ? output.length : delimiter;
      if (end - start !== lines[index].length || !output.startsWith(lines[index], start)) return null;
      offset = end + 1;
    }
    return { start: read.start, end: read.end, proofKind: 'range_text_at_hook' };
  }
  const exact = output.isWellFormed() && Buffer.byteLength(output) === snapshot.rawByteLength && digestText(output) === snapshot.rawDigest;
  if (!exact) {
    let offset = 0;
    for (const [index, line] of lines.entries()) {
      if (!output.startsWith(line, offset)) return null;
      offset += line.length;
      if (index < lines.length - 1 || snapshot.finalLF) {
        if (output[offset++] !== '\n') return null;
      }
    }
    if (output.length !== offset) return null;
  }
  return { start: 0, end: lines.length, proofKind: exact ? 'whole_file_bytes_at_hook' : 'range_text_at_hook' };
}
