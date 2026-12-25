import type { JsonValue } from 'orca/worker'

export type BalanceSettings = {
  configPath: string
  providerId: string
  refreshIntervalSec: number
  lowBalanceThreshold: number
  balanceUrl: string
}

export const MIN_REFRESH_INTERVAL_SEC = 5
export const MAX_REFRESH_INTERVAL_SEC = 3600

export const DEFAULT_SETTINGS: BalanceSettings = {
  configPath: '',
  providerId: 'proxyapi',
  refreshIntervalSec: 15,
  lowBalanceThreshold: 100,
  balanceUrl: ''
}

/**
 * Turns the raw settings map from `orca.settings.get()` into typed settings.
 * Missing or malformed values fall back to defaults; numeric ranges are clamped.
 */
export function parseSettings(raw: Record<string, JsonValue>): BalanceSettings {
  const configPath = typeof raw.configPath === 'string' ? raw.configPath.trim() : ''
  const providerId =
    typeof raw.providerId === 'string' && raw.providerId.trim() !== ''
      ? raw.providerId.trim()
      : DEFAULT_SETTINGS.providerId

  const intervalRaw =
    typeof raw.refreshIntervalSec === 'number' && Number.isFinite(raw.refreshIntervalSec)
      ? raw.refreshIntervalSec
      : DEFAULT_SETTINGS.refreshIntervalSec
  const refreshIntervalSec = clamp(
    Math.round(intervalRaw),
    MIN_REFRESH_INTERVAL_SEC,
    MAX_REFRESH_INTERVAL_SEC
  )

  const thresholdRaw =
    typeof raw.lowBalanceThreshold === 'number' && Number.isFinite(raw.lowBalanceThreshold)
      ? raw.lowBalanceThreshold
      : DEFAULT_SETTINGS.lowBalanceThreshold
  const lowBalanceThreshold = Math.max(0, thresholdRaw)

  const balanceUrl = typeof raw.balanceUrl === 'string' ? raw.balanceUrl.trim() : ''

  return {
    configPath,
    providerId,
    refreshIntervalSec,
    lowBalanceThreshold,
    balanceUrl
  }
}

export function refreshIntervalMs(settings: BalanceSettings): number {
  return settings.refreshIntervalSec * 1000
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value))
}
