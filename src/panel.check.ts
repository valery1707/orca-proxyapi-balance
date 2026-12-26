// `orca plugin check` renders each scenario with the plugin's worker on a fresh mock host.
// Never touch the real Orca profile from checks: force the history DB into memory.
process.env.ORCA_USER_DATA_PATH = ''

import { writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineCheck } from 'orca/testing'

const baseDir = join(tmpdir(), 'llm-balance-panel-check')
mkdirSync(baseDir, { recursive: true })

const nonMatchingConfigPath = join(baseDir, 'opencode-nonmatching.json')
writeFileSync(
  nonMatchingConfigPath,
  JSON.stringify({
    providers: {
      openai: {
        settings: {
          baseURL: 'https://api.openai.com/v1',
          apiKey: 'sk-check-only-not-a-secret'
        }
      }
    }
  }),
  'utf8'
)

// Points at a directory that is never created: fails fast with `config_not_found`, no network.
const missingConfigPath = join(baseDir, 'definitely-missing', 'opencode.json')

const baseSettings = {
  sources: '',
  balanceUrls: '',
  refreshIntervalSec: 3600,
  lowBalanceThreshold: 100,
  historyRetentionDays: 7,
  historyMaxSamples: 2880
}

export default defineCheck({
  config_missing: {
    settings: {
      ...baseSettings,
      configPath: missingConfigPath
    }
  },
  auto_no_matching_providers: {
    settings: {
      ...baseSettings,
      configPath: nonMatchingConfigPath
    }
  },
  explicit_sources_with_problems: {
    theme: 'light',
    settings: {
      ...baseSettings,
      configPath: nonMatchingConfigPath,
      sources: [
        'routerai:missing-router',
        'proxyapi:missing-proxy',
        'unknownadapter:foo',
        'plain_unknown'
      ].join('\n')
    },
    persisted: {
      plugin: {
        'llm-balance.tab': 'history'
      }
    }
  }
})
