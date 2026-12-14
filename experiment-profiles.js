import path from 'node:path';
import { digest } from './observations.js';

const MiB = 1024 * 1024;

const tail = { layout: 'stable_marker_tail', relevance: 'event', freshness: 'file_hash', coverage: 'exact_only',
  pinStrategy: 'none', cleanupSchedule: 'immediate' };
const pinned = { layout: 'hybrid_pinned_tail', pinStrategy: 'explicit' };
const diff = { freshness: 'line_diff' };
const union = { coverage: 'interval_union' };
const rewrite = { ...tail, layout: 'rewrite' };

const profiles = new Map([
  ['off', { legacy: 'off' }],
  ['cleanup', { legacy: 'cleanup' }],
  ['half-life-budgeted', { legacy: 'half_life', budgetBytes: 2200 }],
  ['event-budgeted', { legacy: 'event', budgetBytes: 2200 }],
  ['event-unbounded', { legacy: 'event', budgetBytes: null }],
  ['half-life-budgeted-v2', { legacy: 'half_life', budgetBytes: 2200, algorithmVersion: 2 }],
  ['event-budgeted-v2', { legacy: 'event', budgetBytes: 2200, algorithmVersion: 2 }],
  ['masking-fixed', { ...rewrite, relevance: 'fixed_window' }],
  ['half-life-unbounded', { ...rewrite, relevance: 'half_life' }],
  ['dcp-external', { external: true }],
  ['rewrite-batched', { ...rewrite, cleanupSchedule: 'every_k_steps' }],
  ['rewrite-savings', { ...rewrite, cleanupSchedule: 'accumulated_savings' }],
  ['tail-all', { ...tail, relevance: 'all' }],
  ['tail-fixed', { ...tail, relevance: 'fixed_window' }],
  ['tail-half-life', { ...tail, relevance: 'half_life' }],
  ['tail-event', tail],
  ['tail-event-pinned', { ...tail, ...pinned }],
  ['tail-event-diff', { ...tail, ...diff }],
  ['tail-event-union', { ...tail, ...union }],
  ['tail-event-pinned-diff', { ...tail, ...pinned, ...diff }],
  ['tail-event-full', { ...tail, ...pinned, ...diff, ...union }],
]);

export const profileNames = Object.freeze([...profiles.keys()]);

export function canonicalJSON(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJSON).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().filter(key => value[key] !== undefined)
      .map(key => JSON.stringify(key) + ':' + canonicalJSON(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function profileError(message) { throw new Error('worklog: ' + message); }

export const carrierFormat = 'worklog-tail-v1';

function verifiedCarrierRoutes(routes) {
  if (!Array.isArray(routes)) profileError('invalid verifiedCarrierRoutes');
  return Object.freeze(routes.map(route => {
    const { providerID, modelID, variant = null, endpoint, adapter, hostVersion, format, fixed } = route ?? {};
    let url;
    try { url = new URL(endpoint); } catch { profileError('invalid verified carrier endpoint'); }
    if (![providerID, modelID, adapter, hostVersion].every(value => typeof value === 'string' && value.length) ||
        (variant !== null && (typeof variant !== 'string' || !variant)) || !['http:', 'https:'].includes(url.protocol) ||
        url.username || url.password || url.search || url.hash || format !== carrierFormat || fixed !== true) {
      profileError('invalid verified carrier route');
    }
    return Object.freeze({ providerID, modelID, variant, endpoint: url.href.replace(/\/$/, ''), adapter, hostVersion, format, fixed });
  }));
}

export function resolveExperiment({ policy, experimentProfile = 'tail-event-full', ...overrides }) {
  const preset = profiles.get(experimentProfile);
  if (!preset) profileError('unknown experiment profile ' + experimentProfile);
  if (preset.external) profileError('dcp-external requires a separately installed and verified DCP version');
  if (policy !== undefined && (policy !== 'cache_aware' || preset.legacy)) profileError('conflicting policy and experimentProfile');

  const { halfLifeSteps = 8, directWeight = 1, relationWeight = 0.5, fullScoreThreshold = 0.8,
    protectedTaskFiles = [] } = overrides;
  const common = { halfLifeSteps, directWeight, relationWeight, fullScoreThreshold, protectedTaskFiles };
  for (const [name, value] of Object.entries(common)) {
    if (name !== 'protectedTaskFiles' && (!Number.isFinite(value) || value < 0 || (name === 'halfLifeSteps' && value === 0) || (!preset.legacy && value > Number.MAX_SAFE_INTEGER))) {
      profileError('invalid ' + name);
    }
  }
  if (!Array.isArray(protectedTaskFiles) || protectedTaskFiles.some(value => typeof value !== 'string' ||
      !/^(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+$/u.test(value))) {
    profileError('invalid protectedTaskFiles');
  }

  const settings = { ...common, protectedTaskFiles: Object.freeze([...protectedTaskFiles]) };
  const result = { schemaVersion: preset.legacy && !preset.algorithmVersion ? 1 : 2, experimentProfile };
  if (preset.legacy) {
    const { budgetBytes = preset.budgetBytes ?? (preset.legacy === 'cleanup' ? null : 8192) } = overrides;
    if (Object.keys(overrides).some(key => !Object.hasOwn(common, key) && key !== 'budgetBytes')) profileError('unexpected legacy profile override');
    if (preset.algorithmVersion) {
      if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 0) profileError('invalid budgetBytes');
      result.algorithmVersion = preset.algorithmVersion;
    }
    Object.assign(result, settings, { policy: preset.legacy, budgetBytes: preset.budgetBytes === null && !('budgetBytes' in overrides) ? null : budgetBytes });
  } else {
    const limits = {
      fixedWindow: 6, batchSteps: 4, savingsBytes: 4096, maxPinnedFileBytes: 16 * 1024, maxPinnedBytes: 64 * 1024,
      snapshotSessionBytes: 16 * MiB, snapshotTtlMs: 10 * 60_000, maxDiffLines: 20_000,
      maxDiffEdits: 2000, maxDiffComponents: 2000, maxDiffWork: 2_000_000, maxDiffMs: 30, maxRequestBytes: 2 * MiB,
      contextWindowTokens: null, outputReserveTokens: 2048,
    };
    const { pinnedCandidates = [], carrierProviders = ['openai', 'openrouter'], verifiedCarrierRoutes: routes = [] } = overrides;
    for (const key of Object.keys(overrides)) {
      if (Object.hasOwn(common, key) || key === 'pinnedCandidates' || key === 'carrierProviders' || key === 'verifiedCarrierRoutes') continue;
      if (!Object.hasOwn(limits, key)) profileError('invalid profile override ' + key);
      const value = overrides[key];
      if (!(value === null && key === 'contextWindowTokens') && !(Number.isSafeInteger(value) && value > 0)) {
        profileError('invalid ' + key);
      }
      limits[key] = value;
    }
    if (!Array.isArray(pinnedCandidates) || pinnedCandidates.some(value =>
      typeof value !== 'string' || !value || path.posix.isAbsolute(value) ||
      /[\\\x00-\x1f]/.test(value) || value.includes(':') ||
      value.split('/').some(part => !part || part === '.' || part === '..'))) profileError('invalid pinnedCandidates');
    if (pinnedCandidates.length && preset.pinStrategy !== 'explicit') profileError('profile does not support pinnedCandidates');
    if (!Array.isArray(carrierProviders) || carrierProviders.some(value => typeof value !== 'string' || !value.trim())) {
      profileError('invalid carrierProviders');
    }
    Object.assign(result, settings, preset, limits, {
      policy: 'cache_aware', kernelVersion: 2, budgetBytes: null,
      pinnedCandidates: Object.freeze([...new Set(pinnedCandidates)]),
      carrierProviders: Object.freeze([...new Set(carrierProviders)]),
      verifiedCarrierRoutes: verifiedCarrierRoutes(routes),
    });
  }
  return Object.freeze({ ...result, profileHash: digest(canonicalJSON(result)) });
}
