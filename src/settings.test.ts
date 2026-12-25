import { assert, test } from 'orca/testing'
import {
  DEFAULT_SETTINGS,
  MAX_REFRESH_INTERVAL_SEC,
  MIN_REFRESH_INTERVAL_SEC,
  parseSettings,
  refreshIntervalMs
} from './settings'

test('falls back to defaults when settings are missing or malformed', () => {
  assert.deepEqual(parseSettings({}), DEFAULT_SETTINGS)
  assert.deepEqual(
    parseSettings({
      configPath: 42,
      providerId: '   ',
      refreshIntervalSec: 'fast',
      lowBalanceThreshold: null,
      balanceUrl: false
    }),
    DEFAULT_SETTINGS
  )
})

test('parses values and clamps numeric ranges', () => {
  assert.deepEqual(
    parseSettings({
      configPath: '  ~/.config/opencode/opencode.json  ',
      providerId: '  custom  ',
      refreshIntervalSec: 30,
      lowBalanceThreshold: 250.5,
      balanceUrl: '  https://proxy.example.test/balance  '
    }),
    {
      configPath: '~/.config/opencode/opencode.json',
      providerId: 'custom',
      refreshIntervalSec: 30,
      lowBalanceThreshold: 250.5,
      balanceUrl: 'https://proxy.example.test/balance'
    }
  )

  assert.equal(parseSettings({ refreshIntervalSec: 1 }).refreshIntervalSec, MIN_REFRESH_INTERVAL_SEC)
  assert.equal(
    parseSettings({ refreshIntervalSec: 99_999 }).refreshIntervalSec,
    MAX_REFRESH_INTERVAL_SEC
  )
  assert.equal(parseSettings({ refreshIntervalSec: 12.6 }).refreshIntervalSec, 13)
  assert.equal(parseSettings({ lowBalanceThreshold: -10 }).lowBalanceThreshold, 0)
  assert.equal(parseSettings({ lowBalanceThreshold: 0 }).lowBalanceThreshold, 0)
  assert.equal(refreshIntervalMs(DEFAULT_SETTINGS), 15_000)
})
