import type { BalanceBudget, BalanceSnapshot } from './proxyapi'

export const HISTORY_KEY = 'history'
export const HISTORY_VERSION = 1
export const HISTORY_MAX_SAMPLES = 2_880
export const HISTORY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export type HistorySample = {
  /** Epoch milliseconds when the balance was fetched. */
  at: number
  balance: number
  budget?: BalanceBudget
}

export type HistoryData = {
  version: typeof HISTORY_VERSION
  samples: HistorySample[]
}

export type HistoryLimits = {
  maxSamples: number
  maxAgeMs: number
}

export const DEFAULT_HISTORY_LIMITS: HistoryLimits = {
  maxSamples: HISTORY_MAX_SAMPLES,
  maxAgeMs: HISTORY_MAX_AGE_MS
}

export function createEmptyHistory(): HistoryData {
  return { version: HISTORY_VERSION, samples: [] }
}

/**
 * Normalizes whatever `storage.get('history')` returned into the current shape.
 * Accepts the versioned object, a bare samples array (legacy) and objects with a
 * `samples` array but a missing/older/newer version. Invalid samples are dropped,
 * samples are sorted by time and duplicates at the same timestamp keep the later entry.
 */
export function parseHistory(value: unknown): HistoryData {
  const rawSamples = extractSamples(value)
  if (rawSamples.length === 0) return createEmptyHistory()

  const parsed: HistorySample[] = []
  for (const item of rawSamples) {
    const sample = parseSample(item)
    if (sample) parsed.push(sample)
  }
  if (parsed.length === 0) return createEmptyHistory()

  const sorted = parsed
    .map((sample, index) => ({ sample, index }))
    .sort((left, right) => left.sample.at - right.sample.at || left.index - right.index)
    .map((entry) => entry.sample)

  const deduped: HistorySample[] = []
  for (const sample of sorted) {
    const last = deduped[deduped.length - 1]
    if (last && last.at === sample.at) deduped[deduped.length - 1] = sample
    else deduped.push(sample)
  }

  return { version: HISTORY_VERSION, samples: deduped }
}

export function sampleFromSnapshot(snapshot: BalanceSnapshot): HistorySample {
  const sample: HistorySample = {
    at: snapshot.fetchedAt,
    balance: snapshot.balance
  }
  if (snapshot.budget) {
    sample.budget = { limit: snapshot.budget.limit, used: snapshot.budget.used }
  }
  return sample
}

/**
 * Appends a sample to a normalized history and prunes it by age and count.
 * A sample older than the newest stored one is ignored; a sample with the same
 * timestamp replaces the newest one. Returns the same history object when the
 * sample is invalid or ignored.
 */
export function appendSample(
  history: HistoryData,
  sample: HistorySample,
  limits: HistoryLimits = DEFAULT_HISTORY_LIMITS
): HistoryData {
  const valid = parseSample(sample)
  if (!valid) return history

  const samples = history.samples
  const last = samples[samples.length - 1]

  if (last && valid.at < last.at) return history

  let next: HistorySample[]
  if (last && valid.at === last.at) {
    next = [...samples.slice(0, -1), valid]
  } else {
    next = [...samples, valid]
  }

  return {
    version: HISTORY_VERSION,
    samples: pruneSamples(next, limits)
  }
}

function pruneSamples(samples: HistorySample[], limits: HistoryLimits): HistorySample[] {
  const newest = samples[samples.length - 1]
  if (!newest) return samples

  const maxSamples = Number.isFinite(limits.maxSamples)
    ? Math.max(0, Math.floor(limits.maxSamples))
    : samples.length
  const maxAgeMs = Number.isFinite(limits.maxAgeMs)
    ? Math.max(0, limits.maxAgeMs)
    : Number.POSITIVE_INFINITY
  const cutoff = newest.at - maxAgeMs

  let kept = samples.filter((sample) => sample.at >= cutoff)
  if (kept.length > maxSamples) kept = kept.slice(kept.length - maxSamples)
  return kept
}

function extractSamples(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  const record = asRecord(value)
  if (!record) return []
  return Array.isArray(record.samples) ? record.samples : []
}

function parseSample(value: unknown): HistorySample | undefined {
  const record = asRecord(value)
  if (!record) return undefined

  const at = record.at
  const balance = record.balance
  if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) return undefined
  if (typeof balance !== 'number' || !Number.isFinite(balance)) return undefined

  const budget = parseBudget(record.budget)
  return budget ? { at, balance, budget } : { at, balance }
}

function parseBudget(value: unknown): BalanceBudget | undefined {
  const record = asRecord(value)
  if (!record) return undefined
  const limit = record.limit
  const used = record.used
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return undefined
  if (typeof used !== 'number' || !Number.isFinite(used)) return undefined
  return { limit, used }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}
