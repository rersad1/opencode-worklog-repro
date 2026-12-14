import { performance } from 'node:perf_hooks';
import { createCacheAwareMemory } from './cache-aware.js';
import { resolveExperiment } from './experiment-profiles.js';
import { digest, filesAtRequest, javaDependencies, readObservation } from './observations.js';
import { createShadowStore, emptyShadow, indexResult, prepareReplacements, scanHistory } from './shadow-context.js';
import { activationAt, activeTaskPaths, boost, rememberTaskPrompt, taskFileLimit, taskKey } from './utility.js';

const markers = {
  omitted: '[worklog: omitted]',
  stale: '[worklog: stale]',
  duplicate: '[worklog: duplicate]',
  historical: '[worklog: historical]\n',
};

const bytes = value => Buffer.byteLength(value, 'utf8');
const taskPathPattern = /^(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+$/u;

export function memoryOptions(options = {}) {
  const profile = options?.policy === 'cache_aware' || options?.experimentProfile !== undefined
    ? resolveExperiment(options) : null;
  if (profile?.policy === 'cache_aware') return profile;
  const {
    policy = 'off', budgetBytes = 8192, halfLifeSteps = 8, directWeight = 1, relationWeight = 0.5,
    protectedTaskFiles = [], fullScoreThreshold = 0.8,
  } = profile ?? options ?? {};
  if (!['off', 'half_life', 'event', 'cleanup'].includes(policy) ||
      !(budgetBytes === null && ['event', 'cleanup'].includes(policy) ||
        Number.isSafeInteger(budgetBytes) && budgetBytes >= 0) ||
      !Number.isFinite(halfLifeSteps) || halfLifeSteps <= 0 ||
      ![directWeight, relationWeight].every(weight => Number.isFinite(weight) && weight >= 0) ||
      !Number.isFinite(fullScoreThreshold) || fullScoreThreshold < 0 ||
      !Array.isArray(protectedTaskFiles) ||
      !protectedTaskFiles.every(file => typeof file === 'string' && taskPathPattern.test(file))) {
    throw new Error('worklog: неверные параметры memory (policy, budgetBytes, halfLifeSteps, directWeight, relationWeight, fullScoreThreshold, protectedTaskFiles)');
  }
  return profile ?? { policy, budgetBytes, halfLifeSteps, directWeight, relationWeight, protectedTaskFiles, fullScoreThreshold };
}

function choose(occurrences, scores, lastResultGroup, previous, taskPaths, options) {
  const { policy, budgetBytes } = options;
  const kept = new Set();
  const shortened = new Set();
  const restored = new Set();
  const stale = new Set();
  const protectedTask = new Set();
  const duplicates = [];
  const patches = new Map();
  const candidates = [];
  const preferred = new Map();
  let before = 0;
  let after = 0;
  let protectedBytes = 0;

  for (const item of occurrences) preferred.set(item.observation.id, item);
  for (const item of occurrences) {
    const { observation, part, position, size } = item;
    const { id } = observation;
    before += size;
    const latest = position === lastResultGroup;
    const task = preferred.get(id) === item && !observation.stale && observation.verified &&
      observation.shortWholeFile && taskPaths.has(observation.key);
    if (task) protectedTask.add(id);
    if (observation.stale) stale.add(id);
    if (policy === 'off' || !observation.stale && !observation.verified) {
      if (latest || task) protectedBytes += size;
      kept.add(id);
      after += size;
      continue;
    }

    let replacement;
    let shownBytes = size;
    if (preferred.get(id) !== item) {
      replacement = markers.duplicate;
      duplicates.push(part.id);
    } else if (latest || task) {
      if (observation.stale) {
        replacement = { prefix: markers.historical };
        shownBytes += bytes(markers.historical);
      } else {
        kept.add(id);
      }
      protectedBytes += shownBytes;
    } else if (observation.stale) {
      replacement = markers.stale;
    } else {
      if (size > bytes(markers.omitted)) replacement = markers.omitted;
      candidates.push({ item, cost: replacement ? size - bytes(replacement) : 0 });
    }
    after += typeof replacement === 'string' ? bytes(replacement) : shownBytes;
    if (replacement) patches.set(item.key, replacement);
  }

  const minimum = policy === 'off' ? protectedBytes : after;
  candidates.sort((a, b) => {
    const left = a.item.observation;
    const right = b.item.observation;
    return scores.get(right.id) - scores.get(left.id) ||
      right.lastStep - left.lastStep || left.id.localeCompare(right.id);
  });
  for (const { item, cost } of candidates) {
    const { id } = item.observation;
    if (cost === 0 || after + cost <= budgetBytes) {
      kept.add(id);
      patches.delete(item.key);
      after += cost;
    } else {
      shortened.add(id);
    }
  }
  for (const id of kept) {
    if (previous.has(id) && !stale.has(id)) restored.add(id);
  }
  for (const item of occurrences) {
    if (item.observation.stale && patches.get(item.key) === markers.stale) shortened.add(item.observation.id);
  }
  return { before, after, minimum, protectedBytes, protectedTask, kept, shortened, restored, stale, duplicates, patches };
}

function chooseWithoutBudget(occurrences, scores, lastResultGroup, previous, taskPaths, options) {
  const { policy, fullScoreThreshold } = options;
  const patches = new Map();
  const seen = new Map();
  const kept = new Set();
  const shortened = new Set();
  const stale = new Set();
  const protectedTask = new Set();
  const duplicates = [];
  const staleCalls = [];
  const detailCalls = [];
  let exactDuplicateResults = 0;
  let before = 0;
  let after = 0;
  let protectedBytes = 0;

  for (const item of occurrences) {
    const { observation, output, part, position, size } = item;
    const { id, path, start, end, hash } = observation;
    const range = path + ':' + (end === 0 ? '0' : start + '-' + end);
    const task = observation.verified && observation.shortWholeFile && taskPaths.has(observation.key);
    const protectedResult = task || position === lastResultGroup;
    let shown = output;

    if (observation.stale) {
      stale.add(id);
      staleCalls.push(part.id);
      shown = '[worklog: stale] ' + range;
    } else {
      if (task) protectedTask.add(id);
      const duplicateKey = observation.verified && JSON.stringify([observation.key, hash, start, end, item.resultHash]);
      const earlier = duplicateKey && seen.get(duplicateKey);
      const duplicate = earlier?.output === output;
      if (duplicate) exactDuplicateResults += 1;
      if (duplicate && earlier.full) {
        const marker = '[worklog: duplicate] ' + range + ' (earlier result)';
        if (bytes(marker) < size) {
          shown = marker;
          duplicates.push(part.id);
        }
      }

      if (policy === 'event' && shown === output && observation.verified && !protectedResult && scores.get(id) < fullScoreThreshold) {
        const marker = '[worklog: brief] ' + range + ' (reread for full text)';
        if (bytes(marker) < size) {
          shown = marker;
          detailCalls.push(part.id);
          shortened.add(id);
        }
      }
      if (duplicateKey && (!duplicate || shown === output)) {
        seen.set(duplicateKey, { output, full: shown === output });
      }
      if (shown === output) {
        kept.add(id);
        if (protectedResult) protectedBytes += size;
      }
    }

    before += size;
    after += bytes(shown);
    if (shown !== output) patches.set(item.key, shown);
  }

  const restored = new Set([...kept].filter(id => previous.has(id) && !shortened.has(id)));
  return {
    before, after, minimum: null, protectedBytes, protectedTask, kept, shortened, restored, stale, duplicates, patches,
    cleanup: { exact_duplicate_results: exactDuplicateResults, stale_results: staleCalls.length, stale_calls: staleCalls,
      detail_calls: detailCalls, full_score_threshold: policy === 'event' ? fullScoreThreshold : null },
  };
}

async function captureRead(result, files, root, position, state, withoutBudget, policy, versionedIdentity) {
  const cached = state.verifiedReads.get(result.readKey);
  if (cached && !(state.latestChanges.get(cached.key) >= position) &&
      (await files.fileAt(cached.path))?.snapshot?.version === cached.hash) return cached;
  const read = await readObservation(result, files.fileAt, root);
  if (!read) return null;
  const { file, start, end, source, code, matches } = read;
  const laterEdit = state.latestChanges.get(file.key) >= position;
  const stale = state.latestRemovals.get(file.key) >= position || laterEdit && (matches === false || !withoutBudget);
  const hash = matches && !stale && !laterEdit ? file.snapshot.version : null;
  const observation = {
    path: file.path, key: file.key, hash, start, end, source, stale,
    contentHash: hash ?? digest(code),
    shortWholeFile: hash !== null && start === 1 && end === file.snapshot.lines.length &&
      bytes(file.snapshot.raw) <= taskFileLimit,
    dependencies: stale || !hash || policy === 'cleanup' ? [] : javaDependencies(file.path, code),
  };
  if (versionedIdentity) {
    const incomplete = read.clipped || read.continuationOffset != null;
    const completeFile = hash !== null && start === 1 && end === file.snapshot.lines.length;
    observation.payloadHash = digest(code);
    observation.completeness = incomplete ? 'truncated' : !hash ? 'unknown' :
      completeFile ? (end === 0 ? 'empty' : 'whole') : 'partial';
  }
  if (hash) state.verifiedReads.set(result.readKey, observation);
  return observation;
}

export function createMemory(root, options, runtime) {
  if (options.policy === 'cache_aware') return createCacheAwareMemory(root, options, runtime);
  const store = createShadowStore();
  const { policy, halfLifeSteps, directWeight, relationWeight, budgetBytes } = options;
  const versionedIdentity = options.algorithmVersion === 2;
  const withoutBudget = policy === 'cleanup' || budgetBytes === null;
  const taskFiles = new Set(options.protectedTaskFiles.map(taskKey));

  async function synchronize(original, session, metrics) {
    const old = session.shadow;
    const history = scanHistory(original, old, metrics);
    const first = old.step === 0;
    const retry = !first && (session.retryPending || history.unchanged);
    session.retryPending = false;

    // Replay policy state on a rewritten history or when another result from a
    // previously processed parallel group arrives. Reuse the parsed results.
    const lastPosition = old.lastResultGroup ?? -1;
    const replay = !history.appended || history.results.some(result =>
      result.position <= lastPosition && !old.results.has(result.key));
    const state = replay ? emptyShadow(old.historyEpoch + Number(!history.appended)) : old;
    state.step = first ? history.assistantCount + 1 : old.step + Number(!retry);
    if (replay) {
      state.previous = retry ? old.previous : old.shortened;
      state.reasons = [];
      state.fileGenerations = new Map(old.fileGenerations);
    } else if (!retry) {
      state.previous = state.shortened;
      state.reasons = [];
    }
    state.retries = retry ? old.retries + 1 : 0;
    const files = filesAtRequest(root, old.versions, metrics);
    const records = new Map();
    const batches = new Map();
    for (const result of history.results) {
      const prior = old.results.get(result.key);
      const record = await indexResult(result, files, metrics, prior);
      records.set(result.key, record);
      if (!replay && record === prior) continue;
      if (!batches.has(result.position)) batches.set(result.position, []);
      batches.get(result.position).push({ result, record, fresh: record !== prior });
      for (const file of record.changes.values()) {
        state.latestChanges.set(file.key, result.position);
        if (file.removed) state.latestRemovals.set(file.key, result.position);
      }
    }

    for (const [position, batch] of batches) {
      for (const item of batch) {
        if (!item.fresh) {
          if (item.record.read?.hash) state.verifiedReads.set(item.result.readKey, item.record.read);
          continue;
        }
        item.record.read = await captureRead(item.result, files, root, position, state, withoutBudget, policy, versionedIdentity);
        if (item.record.read) metrics.new_observations += 1;
      }
    }

    const note = (observation, step, weight, reason) => {
      if (policy === 'cleanup') return;
      boost(observation, step, weight, halfLifeSteps);
      if (weight && step === state.step) state.reasons.push({ observation_id: observation.id, weight, ...reason });
    };

    let statusChanged = false;
    const checkVersion = async observation => {
      if (observation.stale || !observation.hash) return false;
      const currentHash = (await files.fileAt(observation.path))?.snapshot?.version;
      const verified = currentHash === observation.hash;
      if (observation.verified !== verified) statusChanged = true;
      observation.verified = verified;
      const changed = Boolean(currentHash) && !verified;
      if (changed) {
        statusChanged = true;
        observation.stale = true;
      }
      return changed;
    };
    const previousObservations = replay
      ? new Set([...records.values()].map(record => record.observation))
      : state.observations.values();
    const changedVersions = new Set();
    for (const observation of previousObservations) {
      if (observation && await checkVersion(observation)) changedVersions.add(observation.key);
    }
    // A file may return to a previous hash after an edit. Advance its generation
    // once per observed version change so confirmed reads cannot reuse a stale ID.
    for (const key of changedVersions) {
      state.fileGenerations.set(key, (state.fileGenerations.get(key) ?? 0) + 1);
    }

    let priorStep = 0;
    for (const [position, batch] of batches) {
      const recordedStep = batch.find(({ record }) => record.step !== undefined)?.record.step;
      const inferredStep = first || replay ? state.step - (history.assistantCount - position - 1) : state.step;
      const step = Math.max(2, priorStep, recordedStep ?? inferredStep);
      priorStep = step;
      for (const { record } of batch) record.step = step;
      const changed = new Set(batch.flatMap(({ record }) => [...record.changes.values()]
        .filter(file => !withoutBudget || file.removed).map(file => file.key)));
      if (changed.size) {
        for (const observation of state.observations.values()) {
          if (changed.has(observation.key)) observation.stale = true;
        }
      }
      for (const { result, record } of batch) {
        for (const file of record.changes.values()) {
          if (!withoutBudget || file.removed) state.editEpochs.set(file.key, result.key);
          if (policy === 'cleanup') continue;
          for (const observation of state.observations.values()) {
            if (!observation.stale && observation.verified && observation.dependencies.includes(file.key)) {
              note(observation, step, relationWeight,
                { kind: 'related_edit', file_id: digest(file.key).slice(0, 16), path: file.path, call_id: result.part.id });
            }
          }
        }
      }

      for (const { result, record, fresh } of batch) {
        const read = record.read;
        if (!read) continue;
        const parallelEdit = batch.some(({ record }) => record.changes.has(read.key));
        const stale = read.stale || state.latestRemovals.get(read.key) >= position || !withoutBudget && parallelEdit;
        const hash = stale || parallelEdit ? null : read.hash;
        const previous = record.observation;
        const currentGeneration = state.fileGenerations.get(read.key) ?? 0;
        const generation = hash !== null && previous?.hash === hash ? previous.generation : currentGeneration;
        const identity = [read.key, hash ?? 'unverified:' + read.contentHash, read.start, read.end,
          state.editEpochs.get(read.key), generation, stale];
        if (versionedIdentity) identity.push(result.resultHash, read.payloadHash, read.source, read.completeness);
        const id = digest(JSON.stringify(identity)).slice(0, 16);
        let observation = state.observations.get(id);
        if (!observation) {
          observation = {
            ...read, id, hash, generation, stale: stale || generation !== currentGeneration,
            verified: false, lastStep: step, activationStep: step, activation: 0,
          };
          await checkVersion(observation);
          state.observations.set(id, observation);
        }
        record.observation = observation;
        if (observation.verified && !observation.stale) {
          observation.lastStep = step;
          if (fresh || replay) note(observation, step, directWeight, { kind: 'direct_read', source: read.source, call_id: result.part.id });
        }
      }
    }

    if (replay) {
      const activeFiles = new Set([...state.observations.values()].map(observation => observation.key));
      for (const key of files.versions.keys()) {
        if (!activeFiles.has(key)) files.versions.delete(key);
      }
      for (const key of state.fileGenerations.keys()) {
        if (!activeFiles.has(key)) state.fileGenerations.delete(key);
      }
    }
    Object.assign(state, {
      order: history.order, results: records, versions: files.versions, lastResultGroup: history.lastResultGroup,
    });
    return { state, history, retry, statusChanged };
  }

  async function apply(event, session) {
    const started = performance.now();
    const metrics = {
      new_messages_processed: 0, known_messages_reused: 0, new_results_processed: 0, reparsed_results: 0,
      new_observations: 0, result_fingerprints: 0, tool_results: 0, recognized_results: 0, unrecognized_results: 0, unpaired_results: 0,
      file_checks: 0, file_reads: 0, file_hashes: 0, policy_reused: false,
    };
    const original = event.messages;
    const { state, history, retry, statusChanged } = await synchronize(original, session, metrics);
    const occurrences = new Map();
    const visible = new Map();
    for (const result of history.results) {
      const record = state.results.get(result.key);
      const observation = record.observation;
      if (!observation) continue;
      if (!visible.has(observation.id)) visible.set(observation.id, { observation, callIds: [] });
      visible.get(observation.id).callIds.push(result.part.id);
      occurrences.set(result.key, { ...result, size: record.size, observation });
    }
    metrics.recognized_results = occurrences.size;
    metrics.unrecognized_results = metrics.tool_results - occurrences.size;

    const taskPaths = activeTaskPaths(original, session);
    const taskSignature = JSON.stringify([...taskPaths].sort());
    let selection = state.selection;
    if (retry && history.unchanged && !statusChanged && selection?.taskSignature === taskSignature) {
      metrics.policy_reused = true;
    } else {
      const scores = new Map();
      for (const { observation } of visible.values()) {
        let score = null;
        if (!observation.stale && policy === 'half_life') score = 2 ** (-(state.step - observation.lastStep) / halfLifeSteps);
        if (!observation.stale && policy === 'event') score = activationAt(observation, state.step, halfLifeSteps);
        scores.set(observation.id, score);
      }
      const select = withoutBudget ? chooseWithoutBudget : choose;
      selection = {
        ...select([...occurrences.values()], scores, history.protectedResultGroup, state.previous, taskPaths, options),
        scores, taskSignature,
      };
    }
    const {
      kept, shortened, restored, stale, duplicates, before, after, minimum, protectedBytes, protectedTask, patches, scores,
    } = selection;
    const replacements = prepareReplacements(original, occurrences, patches);
    if (event.messages !== original) throw new Error('worklog: request messages changed during analysis');

    const decision = {
      session_id: event.sessionID, step: state.step, retry: state.retries, policy, history_epoch: state.historyEpoch,
      ...(options.experimentProfile ? { experiment_profile: options.experimentProfile, profile_hash: options.profileHash } : {}),
      budget_unit: 'utf8_bytes', budget_bytes: withoutBudget ? null : budgetBytes, before_bytes: before, after_bytes: after,
      protected_bytes: protectedBytes, protected_over_budget: !withoutBudget && protectedBytes > budgetBytes,
      protected_task: [...protectedTask],
      minimum_bytes: minimum, minimum_over_budget: !withoutBudget && minimum > budgetBytes,
      kept: [...kept], shortened: [...shortened], restored: [...restored], stale: [...stale], duplicate_calls: duplicates,
      observations: [...visible.values()].map(({ observation, callIds }) => ({
        id: observation.id, path: observation.path, start: observation.start, end: observation.end,
        version: observation.hash, source: observation.source, last_step: observation.lastStep,
        status: observation.stale ? 'stale' : observation.verified ? 'current' : 'unverified',
        score: scores.get(observation.id), call_ids: callIds,
      })),
      impulses: policy === 'event' ? state.reasons.slice() : [],
      ...(selection.cleanup ? { cleanup: selection.cleanup } : {}),
      ...metrics,
    };

    for (const [index, message] of replacements) original[index] = message;
    state.shortened = shortened;
    state.selection = selection;
    session.shadow = state;
    return { ...decision, hook_duration_ms: performance.now() - started };
  }

  return {
    prompt: event => rememberTaskPrompt(store, taskFiles, event),
    context(event) {
      const session = store.get(event.sessionID);
      const decision = session.tail.then(async () => {
        try {
          return await apply(event, session);
        } catch (error) {
          // Discard partial analysis. The next request can rebuild from OpenCode.
          session.shadow = emptyShadow(session.shadow.historyEpoch + 1);
          throw error;
        }
      });
      session.tail = decision.catch(() => {});
      return decision;
    },
    retry(event) {
      if (event.decision.retry) store.get(event.sessionID).retryPending = true;
    },
    forget: store.forget,
  };
}
