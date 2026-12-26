import type { JsonValue } from 'orca/worker'

export type BalanceSettings = {
  configPath: string
  /** Empty = auto-discovery; otherwise newline-separated `providerId` or `adapter:providerId`. */
  sources: string
  /** Newline-separated `<providerId или adapter:providerId> = <url>`. */
  balanceUrls: string
  refreshIntervalSec: number
  lowBalanceThreshold: number
  historyRetentionDays: number
  historyMaxSamples: number
}

export const MIN_REFRESH_INTERVAL_SEC = 5
export const MAX_REFRESH_INTERVAL_SEC = 3600
export const MIN_RETENTION_DAYS = 1
export const MAX_RETENTION_DAYS = 365
export const MIN_MAX_SAMPLES = 10
export const MAX_MAX_SAMPLES = 100_000

export const DEFAULT_SETTINGS: BalanceSettings = {
  configPath: '',
  sources: '',
  balanceUrls: '',
  refreshIntervalSec: 15,
  lowBalanceThreshold: 100,
  historyRetentionDays: 7,
  historyMaxSamples: 2880
}

/**
 * Turns the raw settings map from `orca.settings.get()` into typed settings.
 * Missing or malformed values fall back to defaults; numeric ranges are clamped.
 */
export function parseSettings(raw: Record<string, JsonValue>): BalanceSettings {
  const configPath = typeof raw.configPath === 'string' ? raw.configPath.trim() : ''
  const sources = typeof raw.sources === 'string' ? raw.sources : DEFAULT_SETTINGS.sources
  const balanceUrls = typeof raw.balanceUrls === 'string' ? raw.balanceUrls : DEFAULT_SETTINGS.balanceUrls

  const intervalRaw = numberOr(raw.refreshIntervalSec, DEFAULT_SETTINGS.refreshIntervalSec)
  const refreshIntervalSec = clamp(
    Math.round(intervalRaw),
    MIN_REFRESH_INTERVAL_SEC,
    MAX_REFRESH_INTERVAL_SEC
  )

  const thresholdRaw = numberOr(raw.lowBalanceThreshold, DEFAULT_SETTINGS.lowBalanceThreshold)
  const lowBalanceThreshold = Math.max(0, thresholdRaw)

  const daysRaw = numberOr(raw.historyRetentionDays, DEFAULT_SETTINGS.historyRetentionDays)
  const historyRetentionDays = clamp(
    Math.round(daysRaw),
    MIN_RETENTION_DAYS,
    MAX_RETENTION_DAYS
  )

  const maxSamplesRaw = numberOr(raw.historyMaxSamples, DEFAULT_SETTINGS.historyMaxSamples)
  const historyMaxSamples = clamp(
    Math.round(maxSamplesRaw),
    MIN_MAX_SAMPLES,
    MAX_MAX_SAMPLES
  )

  return {
    configPath,
    sources,
    balanceUrls,
    refreshIntervalSec,
    lowBalanceThreshold,
    historyRetentionDays,
    historyMaxSamples
  }
}

export function refreshIntervalMs(settings: BalanceSettings): number {
  return settings.refreshIntervalSec * 1000
}

function numberOr(value: JsonValue | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value))
}
