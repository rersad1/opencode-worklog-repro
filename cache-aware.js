import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { buildProjection, captureProjectionInputs, commitProjection, occurrenceRange, inspectRequest, requestSize, validPin, verifyProjectionInputs } from './context-builder.js';
import { stageFileDiff } from './file-diff.js';
import { carrierFormat } from './experiment-profiles.js';
import { canonicalContentHash, factualFiles, fileChanges, isReadCall, javaDependencyWorkspace, recognizeRead, snapshotJavaDependencies, verifyRead } from './observations.js';
import { createShadowStore, emptyClock, identity, observeToolEvidence, scanFactualHistory, scopedKey } from './shadow-context.js';
import { snapshotCache } from './snapshot-cache.js';
import { taskScope, decay, replayUtility, recordTaskScope, taskFileLimit, taskKey } from './utility.js';

const bytes = value => Buffer.byteLength(value);
const marker = observation => '[worklog: observation ' + observation.id + ']';
const emptyProjection = () => ({ history: [], order: [], historyBytes: 0, placements: new Map(), visible: new Set(),
  evicted: new Set(), patches: new Map(), batchStep: 0 });
export function startState(config) {
  return {
    clock: emptyClock(), order: [], boundary: [], groupFacts: new Map(), causalProofs: new Map(), invocations: new Map(), surviving: new Map(), retiredInvocations: new Set(), retiredOccurrences: new Set(),
    records: new Map(), files: new Map(), lineages: new Map(), revisions: new Map(), lifetimes: new Map(),
    uncertainChanges: new Set(),
    snapshots: snapshotCache(config.snapshotSessionBytes, config.snapshotTtlMs), step: 0, retries: 0, epoch: 0,
    projection: emptyProjection(), failed: null, invalidatedPins: new Set(),
  };
}

function containsProjectChange(event, root) {
  const switched = event.messages.findLast(message => message.role === 'user' && message.content?.length === 1 &&
    /^The working directory has been changed to .+\.$/.test(message.content[0].text ?? ''));
  const location = event.location?.directory ?? switched?.content[0].text.slice('The working directory has been changed to '.length, -1);
  return location !== undefined && path.resolve(root, location) !== root;
}

const emptyUtility = Object.freeze({ activation: 0, activationStep: null, lastDirectReadStep: null, score: 0 });
const currentProof = lineage => lineage.validity.status === 'current' || lineage.validity.recoverable;
const coordinates = (scope, pathKey, version, generation, start, end, contentHash, normalizationVersion) =>
  identity('fragment-coordinates', scope, pathKey, version, generation, [start, end], contentHash, normalizationVersion);
const compareId = (a, b) => a < b ? -1 : Number(a !== b);
const changeTools = new Set(['edit', 'write', 'patch']);
const readTools = new Set(['read', 'shell']);
const count = (map, key) => { map[key] = (map[key] ?? 0) + 1; };

function validity(lineage, status, reason, recoverable = false) {
  lineage.validity = Object.freeze({ revisionId: lineage.revision?.revisionId ?? null, status, reason, recoverable });
}

export function canonicalRevision(scopeKey, fields, registry, previous = registry) {
  const segments = [...fields.provenanceSegments].sort((a, b) =>
    a.originalRange[0] - b.originalRange[0] || a.originalRange[1] - b.originalRange[1] ||
    a.currentRange[0] - b.currentRange[0] || a.currentRange[1] - b.currentRange[1] ||
    compareId(a.sourceOccurrenceId, b.sourceOccurrenceId) ||
    compareId(a.sourceRevisionId ?? '', b.sourceRevisionId ?? '') || compareId(a.kind, b.kind) ||
    compareId(a.sourceContentHash, b.sourceContentHash) || a.normalizationVersion - b.normalizationVersion);
  const canonical = new Map(segments.map(segment => [JSON.stringify([
    segment.kind, segment.sourceOccurrenceId, segment.sourceRevisionId, segment.originalRange,
    segment.currentRange, segment.sourceContentHash, segment.normalizationVersion,
  ]), segment]));
  const { lineageId, predecessorId, pathKey, verifiedVersion, generation, range, contentHash,
    completeness, normalizationVersion, proofKind } = fields;
  const tuple = JSON.stringify([scopeKey, lineageId, predecessorId, pathKey, verifiedVersion, generation,
    range, contentHash, completeness, normalizationVersion, proofKind, [...canonical.keys()]]);
  const revisionId = identity('revision', tuple);
  const existing = registry.get(revisionId) ?? previous.get(revisionId);
  if (existing && existing.tuple !== tuple) throw new Error('revision identity collision');
  const revision = existing?.revision ?? Object.freeze({
    revisionId, lineageId, predecessorId, pathKey, verifiedVersion, generation, range: Object.freeze([...range]),
    contentHash, completeness, normalizationVersion, proofKind, provenanceSegments: Object.freeze(
      [...canonical.values()].map(segment => Object.freeze({ ...segment,
        originalRange: Object.freeze([...segment.originalRange]), currentRange: Object.freeze([...segment.currentRange]) }))),
  });
  registry.set(revisionId, { tuple, revision });
  return revision;
}

function buildRevision(scopeKey, lineage, registry, previous) {
  const [start, end] = lineage.range;
  const whole = [...lineage.segments.values()].some(segment => segment.whole);
  const proofKind = [...lineage.segments.values()].some(segment => segment.byteExact) ?
    'whole_file_bytes_at_hook' : 'range_text_at_hook';
  lineage.revision = canonicalRevision(scopeKey, {
    lineageId: lineage.lineageId, predecessorId: lineage.predecessorId, pathKey: lineage.pathKey,
    verifiedVersion: lineage.version, generation: lineage.generation, range: lineage.range,
    contentHash: lineage.contentHash, completeness: end === start ? 'empty' : whole ? 'whole' : 'partial',
    normalizationVersion: lineage.normalizationVersion, proofKind, provenanceSegments: [...lineage.segments.values()].map(
      ({ whole: _whole, byteExact: _byteExact, ...segment }) => segment),
  }, registry, previous);
  validity(lineage, lineage.validity.status, lineage.validity.reason, lineage.validity.recoverable);
  lineage.sourceOccurrenceIds = Object.freeze([...lineage.segments.keys()].sort(compareId));
}

function demandsFor(lineages, records, edits, prior) {
  const demands = new Map();
  function add(file, reason, owner, version = null, generation = null) {
    if (!demands.has(file.key)) demands.set(file.key, { pathKey: file.key, file, version, generation,
      reasons: new Set(), ownerRefs: new Set() });
    const demand = demands.get(file.key);
    if (reason) demand.reasons.add(reason);
    if (owner) demand.ownerRefs.add(owner);
  }
  for (const lineage of lineages.values()) if (currentProof(lineage)) {
    add(lineage.file, lineage.validity.recoverable ? 'pending_retry_eligible' : 'current_proof',
      lineage.lineageId, lineage.version, lineage.generation);
  }
  for (const record of records.values()) {
    if (record.status === 'admitted' && !prior.invalidatedPins.has(record.occurrenceId) &&
        prior.projection.placements.get('obs_' + record.occurrenceId) === 'pinned') {
      add(record.read.file, 'active_pin', record.occurrenceId);
    }
    if (record.read && (!record.status || record.status === 'pending') && record.executionAnchor) {
      add(record.read.file, record.status ? 'pending_retry_eligible' : 'admission', record.occurrenceId);
    }
  }
  for (const edit of edits.values()) for (const change of edit.changes) add(change.file, null, null);
  return demands;
}

function changedEvidence(record, state, observation, capacityAvailable) {
  const first = record.firstEvidence;
  if (!first) return null;
  if (observation.stamp && observation.stamp !== first.stamp) return 'file_version_changed';
  if (observation.reason === 'deleted') return 'availability_changed';
  if (record.retryTrigger === 'capacity_released') return capacityAvailable ? 'capacity_released' : null;
  if ((state?.lastProbeReadable ?? state?.readable) === false && observation.readable === true) {
    return 'availability_changed';
  }
  if (record.attemptedHistoryFingerprint !== record.historyEvidenceFingerprint) return 'history_evidence_extended';
  if (record.attemptedProofFingerprint !== record.proofFingerprint) return 'proof_changed';
  if (state?.availability === 'available' && state.availabilityEpoch !== record.attemptedAvailabilityEpoch) {
    return 'availability_changed';
  }
  return null;
}

function evidenceKey(scopeKey, occurrenceId, state, capacityEpoch, proofFingerprint) {
  return identity('evidence', scopeKey, occurrenceId, state.generation, state.version, state.availabilityEpoch,
    capacityEpoch, proofFingerprint);
}

async function indexFactual(history, prior, files, metrics) {
  const records = new Map();
  const edits = new Map();
  const editPaths = new Map();
  const fresh = new Set();
  const previousCalls = new Map([...prior.records.values()].map(record => [record.invocationKey, record]));
  for (const result of history.results) {
    const old = prior.records.get(result.occurrenceId);
    if (old && old.tuple !== result.occurrenceTuple) throw new Error('occurrence identity collision');
    let record = old ? { ...old } : {
      occurrenceId: result.occurrenceId, invocationKey: result.invocationKey, tuple: result.occurrenceTuple,
      size: typeof result.output === 'string' ? bytes(result.output) : 0,
    };
    if (!old) {
      if (previousCalls.has(result.invocationKey)) metrics.reparsed_results++;
      metrics.new_results_processed++;
      fresh.add(result.key);
      if (readTools.has(result.toolName)) {
        const read = await recognizeRead(result, files, files.root);
        if (read) record.read = read;
        else Object.assign(record, { status: 'unsupported', reason: 'unsupported_result' });
      } else if (changeTools.has(result.toolName)) {
        const changes = new Map();
        for (const { target, removed } of fileChanges(result)) {
          const file = await files.locate(target);
          if (file) changes.set(file.key, { file, pathKey: file.key, removed: Boolean(removed) || Boolean(changes.get(file.key)?.removed),
            oldLease: null, newLease: null, transitionProof: null });
        }
        record.changes = [...changes.values()];
      }
    }
    if (record.read) {
      metrics.recognized_results++;
      const executionAnchor = result.executionAnchor;
      record.executionAnchor = executionAnchor;
      record.proofFingerprint = result.proofFingerprint;
      record.historyEvidenceFingerprint = result.historyEvidenceFingerprint;
      if (!record.status && !executionAnchor) {
        Object.assign(record, { status: 'historical_unknown', reason: 'missing_execution_anchor' });
      }
    }
    if (record.changes?.length) {
      const edit = {
        scopeKey: history.scopeKey, eventId: result.occurrenceId, logicalStep: result.logicalStep,
        groupOrdinal: result.logicalStep, position: [result.index, result.partIndex],
        callFingerprint: result.inputHash, changes: record.changes,
        executionAnchor: result.executionAnchor ?? old?.editAnchor ?? null,
      };
      record.editAnchor = edit.executionAnchor;
      edits.set(result.key, edit);
      for (const change of edit.changes) {
        if (!editPaths.has(change.pathKey)) editPaths.set(change.pathKey, []);
        editPaths.get(change.pathKey).push({ edit, change, fresh: !old });
      }
    }
    records.set(result.occurrenceId, record);
  }
  const uncertainChanges = new Set();
  for (const candidate of history.uncertainChanges) {
    if (uncertainChanges.has(candidate.key)) continue;
    const file = await files.locate(candidate.target);
    if (!file) continue;
    uncertainChanges.add(candidate.key);
    if (!editPaths.has(file.key)) editPaths.set(file.key, []);
    editPaths.get(file.key).push({ edit: { logicalStep: candidate.logicalStep }, uncertain: true,
      fresh: !prior.uncertainChanges.has(candidate.key), change: { pathKey: file.key, removed: false } });
  }
  return { records, edits, editPaths, fresh, uncertainChanges };
}

async function reconcilePath(demand, prior, related, lineages, files, cache, history, config, metrics, held, pending) {
  const key = demand.pathKey;
  const file = await files.locate(demand.file.path);
  let probe = await files.probe(file);
  if (file && probe.stamp && pending.some(record =>
    record.retryTrigger === 'availability_changed' && record.firstEvidence.stamp === probe.stamp)) {
    probe = await files.probeReadable(file, probe);
  }
  const lastObservedStamp = probe.stamp ?? prior?.lastObservedStamp ?? null;
  const stampChanged = Boolean(prior?.lastObservedStamp && probe.stamp && prior.lastObservedStamp !== probe.stamp);
  const active = lineages.filter(currentProof);
  const verifiedBefore = prior?.lastVerifiedStamp ?? null;
  const edits = related.filter(item => item.fresh);
  const ambiguous = edits.length > 1 || edits.some(item => item.uncertain) || edits.some(({ edit }) => active.some(lineage =>
    [...lineage.readSteps.values()].includes(edit.logicalStep)));
  const chopped = edits.some(({ change }) => change.removed) && probe.reason !== 'deleted';
  const deleted = probe.reason === 'deleted';
  const replaced = Boolean(prior?.lastVerifiedIdentity && probe.fileIdentity &&
    prior.lastVerifiedIdentity !== probe.fileIdentity);
  let gap = ambiguous || chopped || replaced || (stampChanged && prior.version === null) || (!file && Boolean(prior?.lastVerifiedStamp)) || (prior?.availability === 'unavailable' && verifiedBefore && probe.stamp &&
    probe.stamp !== verifiedBefore && active.length > 0);
  const generationFor = version => (prior?.generation ?? 0) + Number(Boolean(prior &&
    (gap || deleted || prior.availability === 'deleted' || (prior.version !== null && prior.version !== version))));
  const old = active.length && prior ? cache.acquire(key, prior.version, prior.generation) : null;
  if (old) held.add(old);
  const reuse = old && !gap && !deleted && prior.stamp === probe.stamp;
  const retries = new Map();
  for (const record of pending) {
    const trigger = changedEvidence(record, prior, probe,
      record.retryTrigger === 'capacity_released' && (Boolean(reuse) || cache.canReserve(record.requiredBytes)));
    if (trigger) retries.set(record.occurrenceId, trigger);
  }
  const canRetry = retries.size > 0;
  const retryValidity = active.some(lineage => lineage.validity.recoverable) &&
    (prior?.stamp !== probe.stamp || (prior.requiredBytes && cache.canReserve(prior.requiredBytes)));
  const needContent = demand.reasons.has('admission') || active.some(lineage => lineage.validity.status === 'current') ||
    pending.some(record => retries.has(record.occurrenceId) && record.firstEvidence.stamp === probe.stamp) ||
    retryValidity || (edits.length > 0 && Boolean(prior?.version) && prior.stamp !== probe.stamp);
  let observed = reuse ? { ...probe, snapshot: old } : needContent && file ? await files.read(file, probe, generationFor, old) : probe;
  let lostOld = false;
  if (observed.reason === 'snapshot_capacity' && old && !reuse) {
    // The old allocation remains live until the transition has explicitly lost mapping eligibility.
    gap ||= !probe.stamp || probe.stamp !== prior?.stamp;
    lostOld = true;
    held.delete(old);
    old.release();
    cache.drop(key);
    observed = await files.read(file, probe, generationFor);
  }
  const snapshot = observed.snapshot;
  if (!snapshot && stampChanged) gap = true;
  if (snapshot) held.add(snapshot);
  if (observed.reason === 'snapshot_capacity') metrics.snapshot_limit_count++;
  const status = snapshot ? 'available' : deleted ? 'deleted' :
    (!needContent && probe.stamp && prior?.availability === 'available' && probe.stamp === prior.stamp)
      ? 'available' : 'unavailable';
  const version = snapshot?.version ?? (deleted ? null : prior?.version ?? null);
  const generation = snapshot?.generation ?? (prior?.generation ?? 0) + Number(Boolean(prior &&
    ((deleted && prior.availability !== 'deleted') || (gap && prior.continuity !== 'gap'))));
  const readable = snapshot ? true : observed.readable ?? (observed.reason === 'snapshot_unavailable' && observed.stamp ?
    false : prior?.readable ?? null);
  // Full IO and the bounded access probe are independent observations. A
  // failed full read must not reset the edge detector for a successful probe.
  const lastProbeReadable = snapshot ? true : probe.readable ?? prior?.lastProbeReadable ?? null;
  const priorAccess = prior?.lastProbeReadable ?? prior?.readable;
  const access = lastProbeReadable ?? readable;
  const accessChanged = priorAccess != null && access != null && priorAccess !== access;
  const availabilityEpoch = (prior?.availabilityEpoch ?? 0) + Number(Boolean(prior && (prior.availability !== status || accessChanged)));
  const state = { pathKey: key, canonicalPath: demand.file.absolute, version, generation, stamp: probe.stamp ?? null,
    lastObservedStamp, readable, lastProbeReadable,
    lastVerifiedStamp: snapshot ? probe.stamp : verifiedBefore,
    lastVerifiedIdentity: snapshot ? probe.fileIdentity : prior?.lastVerifiedIdentity ?? null,
    availability: status, availabilityEpoch,
    continuity: gap ? 'gap' : snapshot ? 'proven' : prior?.continuity ?? 'unknown',
    snapshotRef: snapshot ? Object.freeze({ version, generation }) : null,
    requiredBytes: observed.reason === 'snapshot_capacity' ? observed.requiredBytes : needContent ? undefined : prior?.requiredBytes };
  const changed = Boolean(prior && ((prior.version !== null && prior.version !== version) || prior.generation !== generation));
  const previousChangeHook = prior?.lastChangeHook ?? 0;
  state.lastChangeHook = changed || gap ? history.hookId : previousChangeHook;
  let reason = deleted ? 'deleted' : gap ? 'history_gap' : changed ? 'file_changed' : observed.reason ?? null;
  if (lostOld && !deleted) reason = 'snapshot_unavailable';
  const transition = {
    scopeKey: history.scopeKey, pathKey: key, oldVersion: prior?.version ?? null, newVersion: version,
    oldGeneration: prior?.generation ?? 0, newGeneration: generation,
    oldSnapshotRef: old && !lostOld ? prior.snapshotRef : null, newSnapshotRef: state.snapshotRef,
    ordered: !gap, removed: deleted, continuity: state.continuity, reason, transitionProof: null,
  };

  let mapping;
  if (changed && !gap && !deleted && old && snapshot && config.freshness === 'line_diff' && active.length) {
    const started = performance.now();
    mapping = stageFileDiff(old.lines, snapshot.lines, active, config);
    metrics.diff_count++;
    metrics.diff_duration_ms += performance.now() - started;
    if (!mapping) metrics.diff_fallback_count++;
  }
  for (const lineage of active) {
    if (deleted || (changed && !gap && config.freshness === 'file_hash')) {
      validity(lineage, 'stale', deleted ? 'deleted' : 'file_changed');
    } else if (gap || (changed && (!snapshot || !old))) {
      validity(lineage, 'unverified', lostOld ? 'snapshot_unavailable' : reason);
    } else if (!snapshot) {
      validity(lineage, 'unverified', 'snapshot_unavailable', Boolean(verifiedBefore && (!probe.stamp || probe.stamp === verifiedBefore)));
    } else if (changed) {
      const mapped = mapping?.get(lineage) ?? { reason: 'diff_limit' };
      if (mapped.reason) validity(lineage, mapped.reason === 'range_changed' ? 'stale' : 'unverified', mapped.reason);
      else {
        metrics[lineage.range[0] === mapped.start ? 'unchanged_ranges' : 'remapped_ranges']++;
        lineage.predecessorId = lineage.revision.revisionId;
        lineage.range = [mapped.start, mapped.end];
        lineage.version = version;
        lineage.generation = generation;
        for (const [id, segment] of lineage.segments) lineage.segments.set(id, { ...segment,
          kind: 'line_remap', sourceRevisionId: lineage.predecessorId, currentRange: lineage.range,
          whole: mapped.start === 0 && mapped.end === snapshot.lines.length, byteExact: false });
      }
    } else if (lineage.validity.recoverable && probe.stamp === verifiedBefore) {
      validity(lineage, 'current', null);
    }
    if (lineage.validity.status !== 'current') {
      metrics[lineage.validity.status === 'stale' ? 'invalidated_ranges' : 'unverified_ranges']++;
    }
  }
  if (old && old !== snapshot && held.delete(old)) old.release();
  return { state, snapshot, transition, observed, changed, gap, canRetry, retries, previousChangeHook };
}

function dependencyWindow(sourceVersion, sourceGeneration, causalGroupOrdinal) {
  return { sourceVersion, sourceGeneration, causalGroupOrdinal, sourceRevisionId: null, targets: null, status: 'unknown' };
}

async function assessDependencyProof(proof, lineage, snapshot, files, cache, metrics) {
  const [start, end] = lineage.range;
  const available = cache.workspaceCapacity;
  let required = proof.workspaceBytes ?? javaDependencyWorkspace(lineage.pathKey, snapshot, start, end);
  function rejected() {
    if (proof.status !== 'unknown' || proof.failedCapacity !== available) {
      metrics.dependency_capacity_count = (metrics.dependency_capacity_count ?? 0) + 1;
    }
    return { ...proof, status: 'unknown', reason: 'snapshot_capacity', workspaceBytes: required, failedCapacity: available };
  }
  if (available < required) return rejected();
  if (proof.targets !== null) return { ...proof, status: 'known', reason: null, failedCapacity: null };
  if (proof.failedCapacity != null && available <= proof.failedCapacity) return proof;
  if (!required) return { ...proof, targets: new Set(), status: 'known', workspaceBytes: 0 };

  const base = proof.workspaceBytes === undefined ? required :
    javaDependencyWorkspace(lineage.pathKey, snapshot, start, end);
  const workspace = cache.reserve(base);
  required = base;
  if (!workspace) return rejected();
  try {
    const paths = snapshotJavaDependencies(lineage.pathKey, snapshot, start, end, names => {
      required = base + names;
      return workspace.resize(required);
    });
    if (!paths) return rejected();
    const targets = new Set();
    for (const target of paths) {
      const dependency = await files.locate(target);
      if (dependency && dependency.key !== lineage.pathKey) targets.add(dependency.key);
    }
    return { ...proof, targets, status: 'known', reason: null, workspaceBytes: required, failedCapacity: null };
  } finally {
    workspace.release();
  }
}

function admit(result, record, pathResult, history, editPaths, lineages, matchKeys, lifetimes, metrics) {
  const { scopeKey } = history;
  const { state, snapshot, observed } = pathResult;
  const first = record.firstEvidence;
  const read = record.read;
  const later = editPaths.some(({ edit, uncertain }) => !uncertain && edit.logicalStep > result.logicalStep);
  const uncertain = editPaths.some(item => item.edit.logicalStep === result.logicalStep ||
    (item.uncertain && (item.edit.logicalStep === null || item.edit.logicalStep > result.logicalStep)));
  const late = result.firstSeenHook < history.hookId;
  const observedLateChange = !first && late && (pathResult.previousChangeHook >= result.firstSeenHook || pathResult.changed || pathResult.gap);
  const contradicted = later || observedLateChange || pathResult.transition.removed || (first && (pathResult.gap ||
    (observed.stamp && first.stamp !== observed.stamp) ||
    (first.version !== null && (state.version !== first.version || state.generation !== first.generation))));
  if (contradicted) {
    Object.assign(record, { status: 'terminal', reason: later ? 'intervening_edit' : 'continuity_lost' });
    return;
  }
  if (uncertain) {
    Object.assign(record, { status: 'historical_unknown', reason: 'uncertain_edit_order' });
    return;
  }
  if (!result.executionAnchor || (first && first.executionAnchor !== result.executionAnchor)) {
    Object.assign(record, { status: 'historical_unknown', reason: 'missing_execution_anchor' });
    return;
  }
  const trigger = first && (pathResult.retries.get(record.occurrenceId) ??
    changedEvidence(record, state, observed, false));
  if (first && !trigger) return;
  const capacityEpoch = (record.capacityEpoch ?? 0) + Number(trigger === 'capacity_released');
  const proofFingerprint = identity('admission-evidence', record.proofFingerprint, record.historyEvidenceFingerprint);
  const key = evidenceKey(scopeKey, result.occurrenceId, state, capacityEpoch, proofFingerprint);
  if (key === record.attemptedEvidenceKey) return;
  Object.assign(record, { attemptedEvidenceKey: key, capacityEpoch, lastRetryTrigger: trigger || null,
    attemptedProofFingerprint: record.proofFingerprint, attemptedHistoryFingerprint: record.historyEvidenceFingerprint,
    attemptedAvailabilityEpoch: state.availabilityEpoch });
  if (!snapshot) {
    if (observed.reason === 'unsupported_file') {
      Object.assign(record, { status: 'unsupported', reason: 'unsupported_file' });
    } else if (observed.stamp) {
      record.firstEvidence ??= Object.freeze({
        scopeKey, occurrenceId: result.occurrenceId, owningOrdinal: result.logicalStep,
        executionAnchor: result.executionAnchor, boundaryId: result.executionAnchor, generation: state.generation,
        version: state.lastVerifiedStamp === observed.stamp ? state.version : null, stamp: observed.stamp, continuity: state.continuity, availabilityEpoch: state.availabilityEpoch,
        checkedAtHookId: history.scopeKey + ':' + history.hookId, initialProofKind: null,
        proofFingerprint,
      });
      Object.assign(record, { status: 'pending', reason: observed.reason ?? 'snapshot_unavailable',
        retryTrigger: observed.reason === 'snapshot_capacity' ? 'capacity_released' : 'availability_changed',
        requiredBytes: observed.requiredBytes });
    } else {
      Object.assign(record, { status: 'historical_unknown', reason: 'missing_continuity_anchor' });
    }
    return;
  }
  const proof = verifyRead(read, result.output, snapshot);
  if (!proof) {
    Object.assign(record, { status: 'terminal', reason: 'exact_text_mismatch' });
    return;
  }
  const { start, end, proofKind } = proof;
  const { pathKey, version, generation, normalizationVersion } = snapshot;
  const whole = start === 0 && end === snapshot.lines.length && read.continuationOffset === null;
  const contentHash = canonicalContentHash(snapshot, start, end);
  const originKey = coordinates(scopeKey, pathKey, version, generation, start, end, contentHash, normalizationVersion);
  let lineage = matchKeys.get(originKey);
  if (!lineage) {
    const lifetimeOrdinal = (lifetimes.get(originKey) ?? -1) + 1;
    lifetimes.set(originKey, lifetimeOrdinal);
    const lineageId = identity('lineage', originKey, lifetimeOrdinal);
    lineage = {
      lineageId, originKey, lifetimeOrdinal, predecessorId: null, pathKey, file: read.file,
      version, generation, range: [start, end], contentHash, normalizationVersion,
      segments: new Map(), readSteps: new Map(),
      displayId: 'frag_' + identity('display-lineage', pathKey, version, generation, [start, end], contentHash,
        lifetimeOrdinal),
    };
    validity(lineage, 'current', null);
    matchKeys.set(originKey, lineage);
    lineages.set(lineageId, lineage);
  }
  const range = Object.freeze([start, end]);
  const occurrenceId = result.occurrenceId;
  const fact = Object.freeze({
    occurrenceId, invocationKey: result.invocationKey, scopeKey, assistantMessageId: result.group,
    callId: result.callID, toolName: result.toolName, inputFingerprint: result.inputHash,
    resultFingerprint: result.resultFingerprint, resultAnchor: Object.freeze([...result.resultAnchor]),
    survivingAnchor: result.occurrenceTuple, originalResultHash: result.resultHash, originalContentHash: contentHash,
    originalResultRef: Object.freeze({ invocationKey: result.invocationKey, occurrenceId }),
    pathKey, originalRange: range, source: read.source, completeness: start === end ? 'empty' :
      read.continuationOffset !== null ? 'truncated' : whole ? 'whole' : 'partial',
    continuationOffset: read.continuationOffset, observedVersion: null, originalGeneration: null,
  });
  lineage.segments.set(occurrenceId, { kind: 'tool_result', sourceOccurrenceId: occurrenceId,
    sourceRevisionId: null, originalRange: range, currentRange: range, sourceContentHash: contentHash,
    normalizationVersion, whole, byteExact: proofKind === 'whole_file_bytes_at_hook' });
  lineage.readSteps.set(occurrenceId, result.logicalStep);
  Object.assign(record, {
    status: 'admitted', reason: null, anchorKind: result.anchorKind, fact, lineageId: lineage.lineageId, verifiedVersion: version,
    verifiedGeneration: generation, whole, shortTask: whole && snapshot.rawByteLength <= taskFileLimit,
    dependencyProofs: pathKey.endsWith('.java') ? [dependencyWindow(version, generation, result.logicalStep)] : [],
  });
  metrics.new_observations++;
}

function foldFactual(history, records, edits, lineages, prior, config) {
  const events = new Map();
  const targets = new Map();
  function add(result, kind, lineageId, pathKey, weight) {
    const eventKey = identity('logical-event', result.occurrenceId, kind, lineageId, pathKey);
    events.set(eventKey, Object.freeze({ eventKey, kind, logicalStep: result.logicalStep,
      messageIndex: result.callIndex, partIndex: result.callPartIndex, sourceOccurrenceId: result.occurrenceId,
      targetLineageId: lineageId, targetPathKey: pathKey, weight }));
  }

  for (const result of history.results) {
    const record = records.get(result.key);
    if (record.status !== 'admitted') continue;
    const lineage = lineages.get(record.lineageId);
    add(result, 'direct_read', lineage.lineageId, null, config.directWeight);
    for (const proof of record.dependencyProofs) {
      if (proof.status !== 'known') continue;
      for (const pathKey of proof.targets) {
        if (!targets.has(pathKey)) targets.set(pathKey, []);
        targets.get(pathKey).push({ lineageId: record.lineageId, from: proof.causalGroupOrdinal, until: proof.until });
      }
    }
  }
  for (const result of history.results) {
    const edit = edits.get(result.key);
    if (!edit?.executionAnchor) continue;
    for (const change of edit.changes) {
      for (const dependency of targets.get(change.pathKey) ?? []) {
        if (dependency.from < edit.logicalStep && (dependency.until === undefined || edit.logicalStep < dependency.until)) {
          add(result, 'related_edit', dependency.lineageId, change.pathKey, config.relationWeight);
        }
      }
    }
  }
  const { ledger, states } = replayUtility(events, history.clock.currentStep, config.halfLifeSteps);
  for (const lineage of lineages.values()) lineage.utilityState = states.get(lineage.lineageId) ?? emptyUtility;
  const previousRelated = prior.relatedEventKeys ?? new Map();
  const relatedEventKeys = new Map([...previousRelated].filter(([, event]) =>
    edits.has(event.sourceOccurrenceId) && lineages.has(event.targetLineageId)));
  for (const { kind, eventKey, sourceOccurrenceId, targetLineageId } of ledger) {
    if (kind === 'related_edit') relatedEventKeys.set(eventKey, { sourceOccurrenceId, targetLineageId });
  }
  return { ledger, relatedEventKeys, newImpulses: ledger.filter(event =>
    !prior.eventKeys?.has(event.eventKey) && !previousRelated.has(event.eventKey)) };
}

// The returned delta contains metadata only. The caller owns held leases through request preparation.
export async function reconcileFactual(history, prior, files, config, metrics, held) {
  const { scopeKey, clock } = history;
  const { snapshots: cache } = prior;
  if (clock.reset) prior = { ...startState(config), snapshots: cache };
  const { records, edits, editPaths, fresh, uncertainChanges } = await indexFactual(history, prior, files, metrics);
  const lineages = new Map();
  const revisions = new Map();
  const lifetimes = new Map(prior.lifetimes);
  const previousRevisions = prior.revisions;
  const pathLineages = new Map();
  for (const result of history.results) {
    const record = records.get(result.key);
    if (record.status !== 'admitted') continue;
    const old = prior.lineages.get(record.lineageId);
    if (!lineages.has(old.lineageId)) {
      const lineage = { ...old, segments: new Map(), readSteps: new Map() };
      lineages.set(old.lineageId, lineage);
      if (!pathLineages.has(old.pathKey)) pathLineages.set(old.pathKey, []);
      pathLineages.get(old.pathKey).push(lineage);
    }
    const lineage = lineages.get(old.lineageId);
    lineage.segments.set(result.key, old.segments.get(result.key));
    lineage.readSteps.set(result.key, result.logicalStep);
  }
  // Canonicalize surviving provenance before taking a predecessor for a transition.
  const priorProofs = new Map();
  for (const lineage of lineages.values()) {
    buildRevision(scopeKey, lineage, priorProofs, previousRevisions);
    for (const id of lineage.segments.keys()) {
      const record = records.get(id);
      record.dependencyProofs = record.dependencyProofs.map(proof =>
        proof.until === undefined && proof.sourceVersion === lineage.version && proof.sourceGeneration === lineage.generation ?
          { ...proof, sourceRevisionId: lineage.revision.revisionId } : proof);

    }
  }
  const changedEdits = [...edits.values()].filter(edit => fresh.has(edit.eventId));
  const demands = demandsFor(lineages, records, changedEdits, prior);
  const pending = new Map();
  for (const record of records.values()) if (record.status === 'pending') {
    const key = record.read.file.key;
    if (!pending.has(key)) pending.set(key, []);
    pending.get(key).push(record);
  }
  cache.expire();
  cache.prune(new Set([...lineages.values()].filter(currentProof).map(lineage => lineage.pathKey)));
  const paths = new Map();
  const snapshots = new Map();
  const fileStates = new Map();
  const transitions = new Map();
  const retaining = key => pathLineages.get(key)?.some(currentProof) ? 0 : 1;
  const orderedDemands = [...demands].sort(([a], [b]) => retaining(a) - retaining(b) || compareId(a, b));
  for (const [key, demand] of orderedDemands) {
    const reconciled = await reconcilePath(demand, prior.files.get(key), editPaths.get(key) ?? [], pathLineages.get(key) ?? [],
      files, cache, history, config, metrics, held, pending.get(key) ?? []);
    paths.set(key, reconciled);
    fileStates.set(key, reconciled.state);
    const retain = pathLineages.get(key)?.some(currentProof) || demand.reasons.has('admission') || reconciled.canRetry;
    if (reconciled.snapshot && retain) snapshots.set(key, reconciled.snapshot);
    if (!retain) {
      cache.drop(key);
      if (reconciled.snapshot && held.delete(reconciled.snapshot)) reconciled.snapshot.release();
      reconciled.snapshot = null;
      reconciled.state.snapshotRef = null;
    }
    if (reconciled.changed || reconciled.transition.reason) transitions.set(key, reconciled.transition);
  }
  const matchKeys = new Map();
  for (const lineage of lineages.values()) {
    const reconciled = paths.get(lineage.pathKey);
    if (reconciled?.changed || reconciled?.gap || (reconciled && !currentProof(lineage))) {
      const sourceEdits = (editPaths.get(lineage.pathKey) ?? []).filter(item => item.fresh);
      const cutoff = sourceEdits.length === 1 && reconciled.transition.ordered ? sourceEdits[0].edit.logicalStep :
        prior.clock.currentStep + 1;
      for (const id of lineage.segments.keys()) {
        const record = records.get(id);
        const openProof = record.dependencyProofs.find(proof => proof.until === undefined);
        if (!openProof) continue;
        record.dependencyProofs = record.dependencyProofs.map(proof => proof === openProof ? { ...proof, until: cutoff } : proof);
        if (lineage.generation === reconciled.state.generation && lineage.validity.status === 'current' &&
            lineage.generation !== openProof.sourceGeneration) {
          // An exact remap starts a new dependency window at this boundary.
          record.dependencyProofs.push(dependencyWindow(lineage.version, lineage.generation, history.clock.currentStep));
        }
      }
    }
    if (lineage.validity.status !== 'current') continue;
    const key = coordinates(scopeKey, lineage.pathKey, lineage.version, lineage.generation, ...lineage.range,
      lineage.contentHash, lineage.normalizationVersion);
    if (!matchKeys.has(key)) {
      matchKeys.set(key, lineage);
    } else {
      const competing = matchKeys.get(key);
      if (competing) validity(competing, 'unverified', 'ambiguous_mapping');
      validity(lineage, 'unverified', 'ambiguous_mapping');
      matchKeys.set(key, null);
    }
  }
  for (const result of history.results) {
    const record = records.get(result.key);
    if (record.read && (!record.status || record.status === 'pending')) {
      const key = record.read.file.key;
      const pathResult = paths.get(key);
      if (pathResult) admit(result, record, pathResult, history, editPaths.get(key) ?? [],
        lineages, matchKeys, lifetimes, metrics);
      else Object.assign(record, { status: 'historical_unknown', reason: 'missing_execution_anchor' });
    }
  }
  const invalidatedPins = new Set();
  const livePaths = new Set();
  for (const record of records.values()) {
    if (record.status === 'admitted') {
      const lineage = lineages.get(record.lineageId);
      if (prior.invalidatedPins.has(record.occurrenceId) || lineage.validity.status !== 'current' ||
          lineage.version !== record.verifiedVersion || lineage.generation !== record.verifiedGeneration) {
        invalidatedPins.add(record.occurrenceId);
      }
      livePaths.add(record.fact.pathKey);
    }
    if (record.status === 'pending') livePaths.add(record.read.file.key);
  }
  for (const edit of edits.values()) for (const change of edit.changes) livePaths.add(change.pathKey);
  for (const [key, file] of prior.files) {
    if (!fileStates.has(key) && (livePaths.has(key) || file.version !== null || file.generation > 0 || file.lastChangeHook > 0)) {
      fileStates.set(key, { ...file, snapshotRef: null });
    }
  }
  for (const [key, file] of fileStates) {
    if (!livePaths.has(key) && file.version === null && file.generation === 0 && !file.lastChangeHook) fileStates.delete(key);
  }
  const snapshotKeys = new Set([...lineages.values()].filter(lineage => lineage.validity.status === 'current').map(item => item.pathKey));
  cache.prune(snapshotKeys);
  for (const [key, lease] of snapshots) if (!snapshotKeys.has(key)) {
    snapshots.delete(key);
    held.delete(lease);
    lease.release();
    const info = fileStates.get(key);
    if (info) info.snapshotRef = null;
  }
  // Assess open windows against the final co-resident snapshots. Earlier
  // hooks may have cached analysis, but do not grant permanent workspace.
  for (const lineage of lineages.values()) {
    buildRevision(scopeKey, lineage, revisions, priorProofs);
    const snapshot = snapshots.get(lineage.pathKey);
    const matches = lineage.validity.status === 'current' &&
      snapshot?.version === lineage.version && snapshot.generation === lineage.generation;
    const evidence = [];
    for (const id of lineage.sourceOccurrenceIds) {
      const record = records.get(id);
      const proofs = [];
      for (const priorProof of record.dependencyProofs) {
        const open = priorProof.until === undefined;
        const proof = matches && open && priorProof.sourceVersion === snapshot.version &&
          priorProof.sourceGeneration === snapshot.generation ?
          await assessDependencyProof(priorProof, lineage, snapshot, files, cache, metrics) : priorProof;
        proofs.push(proof);
        const targets = proof.status === 'known' && proof.targets.size ? [...proof.targets].sort(compareId) : [null];
        for (const targetPathKey of targets) evidence.push(Object.freeze({
          sourceRevisionId: open ? lineage.revision.revisionId : proof.sourceRevisionId,
          sourceVersion: proof.sourceVersion, sourceGeneration: proof.sourceGeneration,
          targetPathKey, kind: 'legacy_java_path', precision: 'path',
          evidenceRef: id, causalGroupOrdinal: proof.causalGroupOrdinal,
          status: open ? proof.status : 'unknown',
          ...(proof.reason ? { reason: proof.reason } : {}),
        }));
      }
      record.dependencyProofs = proofs;
    }
    lineage.dependencyEvidence = Object.freeze(evidence);
    lineage.latestRevisionId = lineage.revision.revisionId;
  }
  const { ledger, newImpulses, relatedEventKeys } = foldFactual(history, records, edits, lineages, prior, config);
  return {
    clock, hookId: history.hookId, order: history.order, boundary: history.boundary, groupFacts: history.groupFacts,
    causalProofs: history.causalProofs, invocations: history.invocations, surviving: history.surviving,
    retiredInvocations: history.retiredInvocations, retiredOccurrences: history.retiredOccurrences,
    records, edits, lineages, revisions, lifetimes, uncertainChanges, files: fileStates, transitions, proofDemands: demands,
    ledger, eventKeys: new Set(ledger.map(event => event.eventKey)), relatedEventKeys, invalidatedPins,
    step: clock.currentStep, epoch: clock.epoch, snapshotsForRequest: snapshots, fresh, newImpulses,
  };
}

function currentEntry(entry, snapshots) {
  const snapshot = snapshots.get(entry.observation.key);
  const { start, end, status, generation, version } = entry.fragment;
  return status === 'current' && snapshot?.version === version && snapshot.generation === generation &&
    start >= 0 && end >= start && end <= snapshot.lines.length;
}

export function selectCoverage(entries, protectedGroup, taskPaths, snapshots, config, unmanaged = [], uncertainty = {}) {
  const current = entries.filter(entry => currentEntry(entry, snapshots));
  const currentKeys = new Set(current.map(entry => entry.key));
  const required = new Set();
  const task = new Map();
  const unavailable = new Set();
  const reread = [];
  const byTask = new Map();
  for (const entry of entries) {
    if (entry.position === protectedGroup) {
      if (currentKeys.has(entry.key)) required.add(entry.key);
      else unavailable.add(entry.key);
    }
    const key = taskKey(entry.observation.path);
    if (!taskPaths.has(key) || !currentKeys.has(entry.key)) continue;
    if (!byTask.has(key)) byTask.set(key, []);
    byTask.get(key).push(entry);
  }
  for (const item of unmanaged) if (item.position === protectedGroup) unavailable.add(item.key);
  let partialTask = false;
  for (const key of taskPaths) {
    const ranges = byTask.get(key) ?? [];
    const snapshot = ranges.length ? snapshots.get(ranges[0].observation.key) : null;
    const whole = ranges.find(entry => entry.fragment.start === 0 && entry.fragment.end === snapshot.lines.length);
    let full = whole ? [whole] : [];
    if (!whole && snapshot && config.coverage === 'interval_union') {
      let end = 0;
      for (const entry of [...ranges].sort((a, b) => a.fragment.start - b.fragment.start || b.fragment.end - a.fragment.end)) {
        if (entry.fragment.start > end) break;
        if (entry.fragment.end <= end) continue;
        full.push(entry);
        end = entry.fragment.end;
      }
      if (end !== snapshot.lines.length) full = [];
    }
    if (full.length) {
      task.set(key, full[0]);
      for (const entry of full) required.add(entry.key);
    } else {
      partialTask ||= ranges.length > 0;
      reread.push({ path: key, status: ranges.length ? 'partial' : 'unavailable', reason: 'reread_needed',
        version: snapshot?.version ?? null, generation: snapshot?.generation ?? null,
        range: snapshot ? [0, snapshot.lines.length] : null });
    }
  }
  const recent = new Set(current.slice(-config.fixedWindow).map(entry => entry.key));
  const desired = new Set(current.filter(entry => required.has(entry.key) || (config.relevance === 'fixed_window'
    ? recent.has(entry.key) : config.relevance === 'all' || entry.score >= config.fullScoreThreshold)).map(entry => entry.key));
  const unknown = Object.freeze({
    ambiguous_result_pairing: uncertainty.ambiguousReads ?? 0,
    lost_task_scope: Number(Boolean(uncertainty.lost)),
  });
  const unknownCount = unknown.ambiguous_result_pairing + unknown.lost_task_scope;
  const reasons = Object.keys(unknown).filter(reason => unknown[reason]);
  if (unavailable.size || reread.length) reasons.push('reread_needed');
  const completeness = !reasons.length ? 'complete' : required.size || partialTask ? 'partial' : 'unavailable';
  return { required, desired, current: currentKeys, task, unavailable, reread,
    unknown, unknownCount, reasons: Object.freeze(reasons), completeness };
}

function pinProof(entry, snapshot, invalidated) {
  const { observation, fragment } = entry;
  if (invalidated.has(entry.occurrenceId) || !observation.whole || !currentEntry(entry, new Map([[observation.key, snapshot]])) ||
      observation.version !== fragment.version || observation.generation !== fragment.generation ||
      observation.start !== 1 || observation.end !== snapshot.lines.length ||
      fragment.start !== 0 || fragment.end !== snapshot.lines.length) return null;
  return Object.freeze({
    pinId: observation.id, occurrenceId: entry.occurrenceId, key: entry.key, callId: entry.callID,
    pathKey: observation.key, verifiedVersion: observation.version, generation: observation.generation,
    range: Object.freeze([0, snapshot.lines.length]), completeness: snapshot.lines.length ? 'whole' : 'empty',
    contentHash: entry.revision.contentHash, originalResultHash: observation.resultHash,
    admissionProofId: identity('pin-admission', entry.occurrenceId, observation.resultHash, observation.version, observation.generation,
      [0, snapshot.lines.length], entry.revision.contentHash),
  });
}

function rewritePlacement(entries, selection, previous, fresh, step, boundaryDebt, config, forced) {
  const ideal = new Map();
  const seen = new Set();
  let savings = 0;
  for (const entry of entries) {
    const { key, observation, fragment } = entry;
    const at = observation.path + ':' + observation.start + '-' + observation.end;
    let patch;
    if (!selection.current.has(key)) patch = '[worklog: stale] ' + at + ' (historical; reread)';
    else if (!selection.desired.has(key)) patch = '[worklog: brief] ' + at;
    else {
      const proof = entry.revision.revisionId;
      if (seen.has(proof)) patch = '[worklog: duplicate] ' + at;
      seen.add(proof);
    }
    if (patch && (!selection.current.has(key) || bytes(patch) < entry.size)) {
      ideal.set(key, patch);
      const prior = previous.patches.get(key);
      if (selection.current.has(key) && !selection.required.has(key) && prior !== patch) {
        savings += Math.max(0, (prior ? bytes(prior) : entry.size) - bytes(patch));
      }
    }
  }
  // Initialization at step zero precedes the first logical tool group. Start
  // the existing cleanup cadence at the first positive step, once.
  const beginSchedule = previous.prepared?.logicalStep === 0 && step > 0;
  const batch = forced || boundaryDebt || !previous.prepared || beginSchedule || config.cleanupSchedule === 'immediate' ||
    (config.cleanupSchedule === 'every_k_steps' && step - previous.batchStep >= config.batchSteps) ||
    (config.cleanupSchedule === 'accumulated_savings' && savings >= config.savingsBytes);
  const patches = new Map();
  const selected = [];
  const covered = new Set();
  const duplicates = [];
  const staleCalls = [];
  const detailCalls = [];
  for (const entry of entries) {
    const { key, observation, fragment, callID, revision } = entry;
    let patch = batch || !selection.current.has(key) || selection.desired.has(key) || fresh.has(key) ?
      ideal.get(key) : previous.patches.get(key);
    if (typeof patch === 'string' && patch.startsWith('[worklog: duplicate]') && !covered.has(revision.revisionId)) patch = undefined;
    if (!patch && selection.current.has(key)) {
      if (observation.version !== fragment.version || observation.generation !== fragment.generation) {
        patch = { kind: 'current_range', revision };
      }
      covered.add(revision.revisionId);
      selected.push(entry);
    } else if (typeof patch === 'string' && patch.startsWith('[worklog: duplicate]')) duplicates.push(callID);
    else if (typeof patch === 'string' && patch.startsWith('[worklog: stale]')) staleCalls.push(callID);
    else if (typeof patch === 'string' && patch.startsWith('[worklog: brief]')) detailCalls.push(callID);
    if (patch) patches.set(key, patch);
  }
  return { patches, selected, duplicates, staleCalls, detailCalls, batchStep: batch ? step : previous.batchStep };
}

export function planPlacement(entries, selection, fresh, previous, state, snapshots, boundaryDebt, config, forced = false) {
  const placements = new Map();
  const pinned = new Map();
  const invalidatedPins = [];
  const aliases = new Map();
  const pins = new Map();
  let pinnedBytes = 0;
  const common = { placements, pinned, invalidatedPins, aliases, pins, pinnedBytes, selection, forced };
  if (config.layout === 'rewrite') return { ...common,
    ...rewritePlacement(entries, selection, previous, fresh, state.step, boundaryDebt, config, forced) };

  const candidates = new Set(config.pinnedCandidates.map(taskKey));
  const byId = new Map(entries.map(entry => [entry.observation.id, entry]));
  for (const [id, prior] of previous.pins ?? []) {
    const entry = byId.get(id);
    const snapshot = entry && snapshots.get(entry.observation.key);
    if (!entry || state.invalidatedPins.has(prior.occurrenceId) || !validPin(prior, entry, entry, snapshot)) {
      invalidatedPins.push({ id, pinId: id, reason: entry?.fragment.reason ?? 'pin_proof_lost',
        oldGeneration: prior.generation, currentGeneration: snapshot?.generation ?? null, index: entry?.index ?? null });
      continue;
    }
    if (forced && !selection.desired.has(prior.key)) continue;
    pinned.set(prior.pathKey, prior);
    pins.set(id, prior);
    placements.set(id, 'pinned');
    pinnedBytes += entry.size;
  }
  if (config.pinStrategy === 'explicit') for (const entry of entries) {
    if (forced && !selection.desired.has(entry.key)) continue;
    const { observation } = entry;
    if (pinned.has(observation.key) || previous.placements.has(observation.id) ||
        !candidates.has(taskKey(observation.path)) || entry.size > config.maxPinnedFileBytes ||
        pinnedBytes + entry.size > config.maxPinnedBytes) continue;
    const proof = pinProof(entry, snapshots.get(observation.key), state.invalidatedPins);
    if (!proof) continue;
    pinned.set(observation.key, proof);
    pins.set(observation.id, proof);
    placements.set(observation.id, 'pinned');
    pinnedBytes += entry.size;
  }
  const patches = new Map();
  const selected = [];
  const invalidated = new Set(invalidatedPins.map(pin => pin.id));
  for (const entry of entries) {
    const { observation, fragment, key } = entry;
    if (placements.has(observation.id)) continue;
    placements.set(observation.id, 'marked');
    patches.set(key, marker(observation));
    const pin = pinned.get(observation.key);
    if (pin && validPin(pin, byId.get(pin.pinId), entry, snapshots.get(observation.key))) aliases.set(key, pin);
    const optionalNote = previous.visible.has(fragment.id) || invalidated.has(observation.id);
    if (selection.desired.has(key) || (aliases.has(key) && !forced) ||
        (!selection.current.has(key) && (selection.unavailable.has(key) || (optionalNote && !forced)))) selected.push(entry);
  }
  return { ...common, patches, selected, pinnedBytes, batchStep: previous.batchStep, duplicates: [], staleCalls: [], detailCalls: [] };
}

const transportKey = (model, agent) => JSON.stringify([model?.providerID ?? null, model?.id ?? null, model?.variant ?? null, agent ?? null]);
const routeKey = route => route && identity('route', route.providerID, route.modelID, route.variant ?? null, route.endpoint, route.adapter);
const modelMatches = (route, model) => route.providerID === model?.providerID && route.modelID === model?.id &&
  (route.variant ?? null) === (model?.variant ?? null);

function matchingURL(endpoint, value) {
  if (!endpoint || !value) return false;
  try {
    const base = new URL(endpoint);
    const target = new URL(value);
    return base.origin === target.origin && !target.username && !target.password &&
      base.pathname.replace(/\/$/, '') === target.pathname.replace(/\/$/, '') && !target.search && !target.hash;
  } catch {
    return false;
  }
}

function matchesHTTP(baseURL, url) {
  // A path prefix could also name another route. Only the HTTP shape used by
  // the verified carrier adapter can discharge a pending handoff.
  return typeof baseURL === 'string' && matchingURL(baseURL.replace(/\/$/, '') + '/chat/completions', url);
}

// The OpenCode context hook exposes Model.Ref, not a URL. A fixed binding is
// explicit plugin configuration, checked against the local host catalog.
export async function resolveHostCarrierRoute(ctx, model, config) {
  const routes = config.verifiedCarrierRoutes.filter(route => route.fixed && route.hostVersion === ctx.app?.version &&
    modelMatches(route, model));
  if (!routes.length || !ctx.provider?.get || !ctx.model?.list || !ctx.plugin?.list) return null;
  const [{ data: provider }, { data: models }, { data: plugins }] = await Promise.all([
    ctx.provider.get({ providerID: model.providerID }), ctx.model.list(), ctx.plugin.list(),
  ]);
  if (plugins.some(item => item.state?.status === 'active' && item.features?.server &&
      item.source?.type !== 'builtin' && item.id !== 'local.worklog')) return null;
  const info = models.find(item => item.id === model.id && item.providerID === model.providerID);
  if (!info || provider.integrationID) return null;
  const variant = info.variants?.find(item => item.id === model.variant);
  const endpoint = variant?.settings?.baseURL ?? info.settings?.baseURL ?? provider.settings?.baseURL;
  const adapter = info.package ?? provider.package;
  // Only the configured, fixed HTTP adapter has a verified wire fixture.
  if (adapter !== '@opencode/ai/providers/openai-compatible') return null;
  return routes.find(route => route.adapter === adapter && matchingURL(route.endpoint, endpoint)) ?? null;
}

function carrierCapability(model, route, runtime, config, transport, scopeKey) {
  const key = routeKey(route);
  if (key && transport.rejected.get(key) === scopeKey) return 'rejected';
  return config.carrierProviders.includes(model?.providerID) && route && modelMatches(route, model) &&
    config.verifiedCarrierRoutes.some(known => known.hostVersion === runtime.hostVersion && known.format === carrierFormat &&
      routeKey(known) === key) ? 'supported' : 'unknown';
}

function hasPendingTransport(state) {
  return Boolean(state && (state.ambiguous || state.offers.length || state.handoff));
}

function retirePendingTransport(state) {
  state.ambiguous = hasPendingTransport(state);
  state.offers.length = 0;
  state.handoff = null;
}

function transportAttempt(transport, key, scopeKey, epoch, route, prepared, carrier) {
  return Object.freeze({
    attemptId: identity('attempt', scopeKey, ++transport.sequence), preparedId: prepared?.preparedId ?? null,
    scopeKey, epoch, routeKey: routeKey(route), dispatchStatus: 'unknown', outcome: 'unknown',
    observedAt: null, evidenceSource: null, key, route, carrier: prepared ? carrier : null,
  });
}

function offerTransport(transport, key, scopeKey, epoch, route, prepared, carrier) {
  if (transport.ambiguous) return;
  if (transport.offers.length === 4) {
    retirePendingTransport(transport);
    return;
  }
  transport.offers.push(transportAttempt(transport, key, scopeKey, epoch, route, prepared, carrier));
}

const allowedFallbacks = new Set(['candidate_overflow', 'original_overflow', 'missing_verified_snapshot', 'snapshot_capacity',
  'candidate_validation_failed', 'unwritable_request', 'scope_closed', 'project_location_changed',
  'unsupported_carrier_provider', 'provider_rejected_carrier']);

export function createCacheAwareMemory(root, config, runtime = {}) {
  const retiredTransport = new Set();
  const store = createShadowStore(session => {
    // A Worklog lease ending does not cancel requests already handed to the host.
    // Only retain whether an older lease could still deliver an unbound hook.
    if (session.preparing || hasPendingTransport(session.transport)) retiredTransport.add(session.lease.sessionId);
    session.experiment?.snapshots.close();
  });
  const taskFiles = new Set(config.protectedTaskFiles.map(taskKey));
  // Request identity comes from the host. Weak keys also fence duplicate or
  // late HTTP hooks after an epoch reset or a reincarnated session ID.
  const observedRequests = new WeakMap();

  function transportState(session) {
    return session.transport ??= { sequence: 0, offers: [], ambiguous: retiredTransport.delete(session.lease.sessionId),
      handoff: null, lastDispatch: null, rejected: new Map() };
  }

  async function apply(event, session, held, capturedRevision) {
    const started = performance.now();
    const state = session.experiment ??= startState(config);
    const metrics = {
      new_messages_processed: 0, known_messages_reused: 0, new_results_processed: 0, reparsed_results: 0,
      new_observations: 0, result_fingerprints: 0, result_bytes_hashed: 0, tool_results: 0, unpaired_results: 0,
      recognized_results: 0, file_checks: 0, file_reads: 0, file_hashes: 0, diff_count: 0, diff_duration_ms: 0,
      diff_fallback_count: 0, remapped_ranges: 0, unchanged_ranges: 0, invalidated_ranges: 0, unverified_ranges: 0,
      snapshot_limit_count: 0, dependency_capacity_count: 0, admission_counts: {}, admission_reasons: {}, causal_anchor_counts: {},
    };
    const impulses = [];
    const base = () => ({
      session_id: event.sessionID, policy: 'cache_aware', experiment_profile: config.experimentProfile,
      profile_hash: config.profileHash, step: state.step, retry: state.retries, history_epoch: state.epoch, budget_bytes: null,
      budget_unit: 'utf8_bytes', before_bytes: null, after_bytes: null, kept: [], shortened: [], restored: [], stale: [],
      duplicate_calls: [], protected_task: [], observations: [], impulses,
      ...metrics, snapshot_bytes: state.snapshots.bytes, hook_duration_ms: performance.now() - started,
    });
    const transport = transportState(session);
    let offeredRoute = null;
    let offerScope;
    let offerEpoch;
    let dispatchKey;
    let projectionMetrics = {};
    const fallback = reason => {
      state.failed = reason;
      if (store.active(session)) {
        const epoch = session.lease.historyEpoch;
        offerTransport(transport, dispatchKey ?? null, offerScope ?? scopedKey(session.lease, epoch), epoch,
          dispatchKey === undefined ? null : offeredRoute, null, false);
      }
      return { ...base(), ...projectionMetrics, fallback_count: 1, fallback_reason: reason,
        prepared: false, historical_text_certified_current: false,
        transport_dispatch: 'unknown', transport_outcome: 'unknown' };
    };
    if (!store.active(session)) return fallback('scope_closed');
    let captured;
    try { captured = inspectRequest(event, true); } catch { return fallback('unwritable_request'); }
    const { original, system } = captured;
    if (containsProjectChange(event, root) || await realpath(root).catch(() => null) !== root) {
      if (store.active(session)) store.forget(event.sessionID);
      return fallback('project_location_changed');
    }
    if (!store.active(session)) return fallback('scope_closed');

    const history = scanFactualHistory(original, state, session.lease, session.execution, metrics);
    const retry = state.hookId !== undefined && history.unchanged;
    const userIndex = original.findLastIndex(message => message.role === 'user');
    const userTurn = history.order[userIndex];
    const fenced = () => store.active(session);
    const files = factualFiles(root, history.scopeKey, state.snapshots, metrics, fenced);
    const { snapshotsForRequest: snapshots, fresh, newImpulses, ...delta } =
      await reconcileFactual(history, state, files, config, metrics, held);
    if (!fenced()) return fallback('scope_closed');
    if (await realpath(root).catch(() => null) !== root) {
      if (fenced()) store.forget(event.sessionID);
      return fallback('project_location_changed');
    }
    if (!fenced()) return fallback('scope_closed');
    if (history.clock.reset) session.execution = null;
    session.lease.historyEpoch = history.clock.epoch;
    const retries = retry ? state.retries + 1 : 0;
    Object.assign(state, delta, { retries, hookId: history.hookId, userTurn });
    if (history.clock.overflow) metrics.logical_epoch_reset = 'ordinal_capacity';
    offerScope = history.scopeKey;
    offerEpoch = history.clock.epoch;
    if (history.clock.reset) {
      retirePendingTransport(transport);
      transport.lastDispatch = null;
      transport.rejected.clear();
    }
    const priorPrepared = state.projection;
    const sameHistory = priorPrepared.prepared?.scopeKey === history.scopeKey;
    const boundaryDebt = Boolean(state.boundaryDebt || !sameHistory || priorPrepared.lastPreparedUserTurn !== userTurn);
    state.boundaryDebt = boundaryDebt;

    const entries = new Map();
    const unmanaged = [];
    const eventResults = new Map(history.results.map(result => [result.occurrenceId, result]));
    for (const result of history.results) {
      const record = state.records.get(result.key);
      if (record.status) count(metrics.admission_counts, record.status);
      if (record.reason) count(metrics.admission_reasons, record.reason);
      if (record.status !== 'admitted') {
        if (record.read || isReadCall(result.toolName, result.call)) unmanaged.push(result);
        continue;
      }
      count(metrics.causal_anchor_counts, record.anchorKind);
      const { fact } = record;
      const lineage = state.lineages.get(record.lineageId);
      const { utilityState, validity } = lineage;
      const [start, end] = lineage.range;
      const observation = { id: 'obs_' + result.occurrenceId, path: lineage.file.path, key: fact.pathKey,
        start: fact.originalRange[0] + 1, end: fact.originalRange[1], source: fact.source, version: record.verifiedVersion,
        generation: record.verifiedGeneration, whole: record.whole, shortTask: record.shortTask, resultHash: fact.originalResultHash };
      const fragment = { id: lineage.displayId, start, end, version: lineage.version, generation: lineage.generation,
        status: validity.status, reason: validity.reason };
      const score = config.relevance === 'half_life' ?
        decay(1, state.step - utilityState.lastDirectReadStep, config.halfLifeSteps) : utilityState.score;
      entries.set(result.key, { ...result, observation, fragment, revision: lineage.revision, lineageId: lineage.lineageId, score, size: record.size });
    }
    if (config.relevance === 'event') for (const impulse of newImpulses) {
      const result = eventResults.get(impulse.sourceOccurrenceId);
      if (impulse.kind === 'direct_read') {
        impulses.push({ kind: impulse.kind, observation_id: entries.get(result.key).observation.id,
          call_id: result.callID, weight: impulse.weight });
      } else {
        impulses.push({ kind: impulse.kind, fragment_id: state.lineages.get(impulse.targetLineageId).displayId,
          call_id: result.callID, weight: impulse.weight });
      }
    }
    const windowCheck = config.contextWindowTokens === null ? 'unknown' : 'configured_estimate';
    let inputFailure;
    try {
      verifyProjectionInputs(event, captured);
      captured.inputs = captureProjectionInputs(captured, config.maxRequestBytes);
    } catch (error) {
      inputFailure = allowedFallbacks.has(error.message) ? error.message : 'candidate_validation_failed';
    }
    const inputs = captured.inputs;
    if (!inputFailure) {
      try {
        offeredRoute = await runtime.route?.(inputs.model) ?? null;
      } catch {
        offeredRoute = null;
      }
    }
    if (!fenced()) return fallback('scope_closed');
    // A prompt callback or feed gap can arrive while awaiting the route.
    const scope = taskScope(original, history.userVersions, session, taskFiles, capturedRevision);
    const selection = selectCoverage([...entries.values()], history.protectedResultGroup,
      scope.paths, snapshots, config, unmanaged, { ambiguousReads: history.ambiguousReads, lost: scope.lost });
    projectionMetrics = { window_check: windowCheck, window_scope: 'local_json_proxy',
      required_coverage_status: selection.completeness, required_current_count: selection.required.size,
      required_unavailable_count: selection.unavailable.size + selection.reread.length,
      required_unknown_count: selection.unknownCount, required_unknown: selection.unknown,
      required_coverage_reason: selection.reasons[0] ?? null, required_coverage_reasons: selection.reasons,
      desired_current_count: selection.desired.size, boundary_debt: boundaryDebt };
    if (inputFailure) return fallback(inputFailure);
    try { verifyProjectionInputs(event, captured); } catch { return fallback('candidate_validation_failed'); }
    dispatchKey = transportKey(inputs.model, captured.agent);
    const hostMax = runtime.hostVersion === '2.4.2' && Number.isSafeInteger(inputs.maxTokens) && inputs.maxTokens > 0 ? inputs.maxTokens : 0;
    const reserveTokens = Math.max(config.outputReserveTokens, hostMax);
    const limit = windowCheck === 'unknown' ? config.maxRequestBytes :
      Math.max(0, Math.min(config.maxRequestBytes, 2 * (config.contextWindowTokens - reserveTokens)));
    const route = routeKey(offeredRoute);
    const capability = carrierCapability(inputs.model, offeredRoute, runtime, config, transport, history.scopeKey);
    projectionMetrics.carrier_capability = capability;
    try {
      if (requestSize({ messages: original, system, tools: captured.tools, options: captured.options }, limit) > limit) {
        return fallback('original_overflow');
      }
    } catch {
      return fallback('candidate_validation_failed');
    }
    if (config.layout !== 'rewrite' && capability !== 'supported') return fallback(
      capability === 'rejected' ? 'provider_rejected_carrier' : 'unsupported_carrier_provider');

    // Reuse only slots whose factual path lifetime has survived since preparation.
    const liveKeys = new Map();
    for (const { observation, lineageId } of entries.values()) {
      if (!liveKeys.has(observation.key)) liveKeys.set(observation.key, new Set());
      liveKeys.get(observation.key).add(lineageId);
    }
    const compatible = sameHistory && priorPrepared.prepared.routeKey === route;
    const previous = compatible ? { ...priorPrepared, order: priorPrepared.order.filter(key =>
      [...(priorPrepared.liveKeys.get(key) ?? [])].some(id => liveKeys.get(key)?.has(id))) } : emptyProjection();
    const beforeBytes = [...entries.values()].reduce((sum, entry) => sum + entry.size, 0);
    let candidate;
    let planned;
    function render(forced) {
      const workspaces = [];
      planned = planPlacement([...entries.values()], selection, fresh, previous, state, snapshots, boundaryDebt || !compatible, config, forced);
      try {
        candidate = buildProjection(event, original, system, entries, planned, previous, snapshots, config, state.snapshots,
          size => {
            const reservation = state.snapshots.reserve(size);
            if (reservation) workspaces.push(reservation);
            return reservation;
          }, limit);
      } finally {
        for (const reservation of workspaces) reservation.release();
      }
    }
    let prepared;
    let nextProjection;
    let diagnostic;
    try {
      try { render(false); }
      catch (error) {
        if (error.message !== 'candidate_overflow') throw error;
        projectionMetrics.forced_cleanup = true;
        render(true);
      }
      if (!fenced()) return fallback('scope_closed');
      prepared = Object.freeze({
        preparedId: identity('prepared', history.scopeKey, state.hookId, candidate.hash), scopeKey: history.scopeKey,
        sessionEpoch: history.clock.epoch, logicalStep: state.step, candidateHash: candidate.hash, routeKey: route,
        userTurnId: userTurn ?? null, historyFingerprint: identity('history', history.order),
        candidateDescriptor: Object.freeze({ serializedBytes: candidate.size, valid: true,
          prefixBoundary: null, inputDescriptor: null }),
        logicalCoverage: Object.freeze({ required: selection.required.size, desired: selection.desired.size,
          unavailable: selection.unavailable.size + selection.reread.length, unknown: selection.unknown,
          reasons: selection.reasons, completeness: selection.completeness }),
        renderedCoverage: Object.freeze({ ranges: candidate.coverage.currentRanges.length, pins: candidate.coverage.pins.length,
          aliases: candidate.coverage.aliases.length, notes: candidate.coverage.notes, extras: candidate.coverage.extras,
          historical: candidate.coverage.historicalNotes.length, partial: candidate.coverage.partialRanges.length,
          unknown: candidate.coverage.unknown, completeness: candidate.coverage.completeness,
          unavailable: candidate.coverage.unavailableRanges.length }),
      });
      const { patches } = candidate;
      const { selected, placements, pins, pinned, pinnedBytes, batchStep, invalidatedPins,
        duplicates, staleCalls, detailCalls } = planned;
      const pinnedEntries = [...entries.values()].filter(entry => placements.get(entry.observation.id) === 'pinned');
      const visible = new Set([...selected, ...pinnedEntries].filter(entry => entry.fragment.status === 'current').map(entry => entry.fragment.id));
      const evicted = new Set([...entries.values()].filter(entry => entry.fragment.status === 'current' && !visible.has(entry.fragment.id))
        .map(entry => entry.fragment.id));
      const restored = [...visible].filter(id => previous.evicted.has(id));
      const afterBytes = beforeBytes + candidate.metrics.suffix_bytes + [...patches].reduce((delta, [key, text]) =>
        delta + bytes(text) - entries.get(key).size, 0);
      const prefixReason = state.failed ? 'after_fail_open' : invalidatedPins.length ? 'pinned_invalidated' :
        !history.appended ? 'history_changed' : candidate.metrics.prefix_change_reason ??
        (candidate.metrics.earliest_changed_message !== null ? 'history_projection_changed' : null);
      nextProjection = { history: candidate.history, order: candidate.order, historyBytes: candidate.metrics.history_bytes,
        stable: candidate.stable, placements, pins, visible, evicted, patches, batchStep, suffix: Boolean(candidate.suffix),
        prepared, lastPreparedUserTurn: userTurn, liveKeys };
      diagnostic = {
        ...base(), ...candidate.metrics, ...projectionMetrics, prefix_change_reason: prefixReason, fallback_count: 0,
        prepared: true, boundary_debt: false, prepared_bytes: candidate.size, rendered_current_count: candidate.coverage.currentRanges.length,
        rendered_alias_count: candidate.coverage.aliases.length, rendered_note_count: candidate.coverage.notes,
        rendered_historical_count: candidate.coverage.historicalNotes.length,
        rendered_unknown_count: selection.unknownCount,
        rendered_partial_count: candidate.coverage.partialRanges.length, rendered_unavailable_count: candidate.coverage.unavailableRanges.length,
        input_evidence: 'unknown', transport_dispatch: 'unknown', transport_outcome: 'unknown',
        unrecognized_results: metrics.tool_results - metrics.recognized_results,
        before_bytes: beforeBytes, after_bytes: afterBytes, pinned_bytes: pinnedBytes, pinned_count: pinned.size,
        marked_count: [...placements.values()].filter(value => value === 'marked').length,
        dynamic_count: selected.filter(entry => entry.fragment.status === 'current' && !pinned.has(entry.observation.key)).length,
        unavailable_count: selected.filter(entry => entry.fragment.status !== 'current').length,
        evicted_count: evicted.size, reactivation_count: restored.length, agent_reread_count: [...entries.values()].filter(entry =>
          fresh.has(entry.key) && [...state.lineages.get(state.records.get(entry.key).lineageId).readSteps.values()].some(
            step => step < entry.logicalStep)).length,
        refresh_count: 0, invalidated_pins: invalidatedPins,
        kept: [...visible], shortened: [...evicted], restored, duplicate_calls: duplicates,
        stale: [...new Set([...entries.values()].filter(entry => entry.fragment.status === 'stale').map(entry => entry.fragment.id))],
        protected_task: [...selection.task.values()].map(entry => entry.observation.id),
        cleanup: { stale_calls: staleCalls, detail_calls: detailCalls },
        observations: [...entries.values()].map(({ observation, fragment, position, score, callID }) => ({
          id: observation.id, path: observation.path, start: observation.start, end: observation.end,
          source: observation.source, version: observation.version, generation: observation.generation,
          fragment_id: fragment.id, status: fragment.status, reason: fragment.reason, call_ids: [callID], score, position,
          current_range: fragment.status === 'current' ? occurrenceRange(fragment.start, fragment.end) : null,
          current_version: fragment.status === 'current' ? fragment.version : null,
          verification: fragment.status === 'current' ? 'text_verified' : null,
          placement: placements.get(observation.id),
        })),
      };
      commitProjection(event, original, system, candidate, entries, captured);
    } catch (error) {
      return fallback(allowedFallbacks.has(error.message) ? error.message : 'candidate_validation_failed');
    }
    state.projection = nextProjection;
    state.boundaryDebt = false;
    state.failed = null;
    offerTransport(transport, dispatchKey, offerScope, offerEpoch, offeredRoute, prepared, Boolean(candidate.suffix));
    return diagnostic;
  }

  return {
    prompt: event => {
      const session = store.get(event.sessionID, root);
      if (session) recordTaskScope(session, taskFiles, event);
    },
    observe(event) {
      const session = store.get(event.data.sessionID, root);
      if (!session) return;
      observeToolEvidence(session, event);
      if (event.type === 'session.execution.failed' || event.type === 'session.execution.interrupted') {
        session.taskEpoch = (session.taskEpoch ?? 0) + 1;
      }
    },
    eventStreamLost() {
      store.forEach(session => {
        session.execution = null;
        session.taskEpoch = (session.taskEpoch ?? 0) + 1;
      });
    },
    modelRequest(event) {
      const session = store.peek(event.sessionID);
      if (!store.active(session) || event.kind !== 'primary') return;
      const state = transportState(session);
      if (state.ambiguous) return;
      if (state.handoff) {
        retirePendingTransport(state);
        return;
      }
      const key = transportKey(event.model, event.agent);
      const matches = typeof event.baseURL === 'string' ? state.offers.filter(offer =>
        (offer.key === null || offer.key === key) && (!offer.route || matchingURL(offer.route.endpoint, event.baseURL))) : [];
      // Keep alternatives until an exact HTTP observation discharges a unique
      // handoff. Even an unbound model hook may still produce an HTTP request.
      state.handoff = { key, baseURL: event.baseURL, offer: matches.length === 1 ? matches[0] : null };
    },
    httpRequest(event) {
      const session = store.peek(event.sessionID);
      if (!store.active(session) || event.kind !== 'primary' || typeof event.request?.url !== 'string' ||
          observedRequests.has(event.request)) return;
      const state = transportState(session);
      const key = transportKey(event.model, event.agent);
      const epoch = session.lease.historyEpoch;
      const scopeKey = scopedKey(session.lease, epoch);
      const next = state.handoff;
      let offer;
      if (next?.key === key && matchesHTTP(next.baseURL, event.request.url)) {
        state.handoff = null;
        if (next.offer?.scopeKey === scopeKey) {
          offer = next.offer;
          state.offers.splice(state.offers.indexOf(offer), 1);
        }
      }
      offer ??= transportAttempt(state, key, scopeKey, epoch, null, null, null);
      const previousDispatch = state.lastDispatch;
      const observedAt = Date.now();
      const attempt = Object.freeze({ ...offer, key, dispatchStatus: 'observed', observedAt, evidenceSource: 'http_request_hook' });
      const dispatch = Object.freeze({ attemptId: attempt.attemptId, preparedId: attempt.preparedId,
        inputDescriptor: null, observedAt, evidenceSource: 'http_request_hook' });
      observedRequests.set(event.request, { attempt, responded: false });
      state.lastDispatch = dispatch;
      return { attempt, dispatch, previousDispatch };
    },
    httpResponse(event) {
      const session = store.peek(event.sessionID);
      if (!store.active(session) || event.kind !== 'primary') return;
      const observed = observedRequests.get(event.request);
      const attempt = observed?.attempt;
      if (!attempt || observed.responded || typeof event.response?.status !== 'number' ||
          attempt.scopeKey !== scopedKey(session.lease, session.lease.historyEpoch) ||
          attempt.key !== transportKey(event.model, event.agent)) return;
      observed.responded = true;
      if (event.response.status !== 400) return attempt;
      const rejected = Object.freeze({ ...attempt, outcome: 'rejected', evidenceSource: 'http_response_400' });
      if (attempt.carrier === true) transportState(session).rejected.set(attempt.routeKey, attempt.scopeKey);
      return rejected;
    },
    retry() {
      // The hook has no request identity or endpoint. The next context proves
      // replay by history, and only a correlated response can reject a route.
      return null;
    },
    forget: store.forget,
    close() {
      store.close();
      retiredTransport.clear();
    },
    context(event) {
      const session = store.get(event.sessionID, root);
      if (session) session.preparing = (session.preparing ?? 0) + 1;
      const held = new Set();
      const capturedRevision = session?.namedRevision ?? 0;
      const decision = (session?.tail ?? Promise.resolve()).then(() => {
        if (!session) throw new Error('scope closed');
        return apply(event, session, held, capturedRevision);
      }).catch(() => {
        if (store.active(session)) store.forget(event.sessionID);
        return {
          session_id: event.sessionID, policy: 'cache_aware', experiment_profile: config.experimentProfile,
          profile_hash: config.profileHash, step: null, retry: null, before_bytes: null, after_bytes: null,
          kept: [], restored: [], observations: [], impulses: [], fallback_count: 1, fallback_reason: session ? 'synchronization_failed' : 'scope_closed',
        };
      }).finally(() => {
        if (session) session.preparing--;
        for (const lease of held) lease.release();
      });
      if (session) session.tail = decision;
      return decision;
    },
  };
}
