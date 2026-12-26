import { assert, test } from 'orca/testing'
import {
  DEFAULT_SETTINGS,
  MAX_MAX_SAMPLES,
  MAX_REFRESH_INTERVAL_SEC,
  MAX_RETENTION_DAYS,
  MIN_MAX_SAMPLES,
  MIN_REFRESH_INTERVAL_SEC,
  MIN_RETENTION_DAYS,
  parseSettings,
  refreshIntervalMs
} from './settings'

test('falls back to defaults when settings are missing or malformed', () => {
  assert.deepEqual(parseSettings({}), DEFAULT_SETTINGS)
  assert.deepEqual(
    parseSettings({
      configPath: 42,
      sources: 123,
      balanceUrls: false,
      refreshIntervalSec: 'fast',
      lowBalanceThreshold: null,
      historyRetentionDays: '7',
      historyMaxSamples: Number.NaN
    }),
    DEFAULT_SETTINGS
  )
})

test('parses strings, trims configPath and clamps numeric ranges', () => {
  assert.deepEqual(
    parseSettings({
      configPath: '  ~/.config/opencode/opencode.json  ',
      sources: '  proxyapi\n# комментарий  ',
      balanceUrls: 'routerai = https://routerai.ru/api/v1/credits',
      refreshIntervalSec: 30,
      lowBalanceThreshold: 250.5,
      historyRetentionDays: 30,
      historyMaxSamples: 500
    }),
    {
      configPath: '~/.config/opencode/opencode.json',
      sources: '  proxyapi\n# комментарий  ',
      balanceUrls: 'routerai = https://routerai.ru/api/v1/credits',
      refreshIntervalSec: 30,
      lowBalanceThreshold: 250.5,
      historyRetentionDays: 30,
      historyMaxSamples: 500
    }
  )

  const clamped = parseSettings({
    refreshIntervalSec: 1,
    lowBalanceThreshold: -50,
    historyRetentionDays: 0,
    historyMaxSamples: 2
  })
  assert.equal(clamped.refreshIntervalSec, MIN_REFRESH_INTERVAL_SEC)
  assert.equal(clamped.lowBalanceThreshold, 0)
  assert.equal(clamped.historyRetentionDays, MIN_RETENTION_DAYS)
  assert.equal(clamped.historyMaxSamples, MIN_MAX_SAMPLES)

  const upper = parseSettings({
    refreshIntervalSec: 999_999,
    historyRetentionDays: 10_000,
    historyMaxSamples: 10_000_000
  })
  assert.equal(upper.refreshIntervalSec, MAX_REFRESH_INTERVAL_SEC)
  assert.equal(upper.historyRetentionDays, MAX_RETENTION_DAYS)
  assert.equal(upper.historyMaxSamples, MAX_MAX_SAMPLES)
})

test('computes refresh interval in milliseconds', () => {
  assert.equal(refreshIntervalMs(parseSettings({ refreshIntervalSec: 20 })), 20_000)
})
