// `orca plugin check` renders each scenario with the plugin's worker on a fresh mock host.
// Never touch the real Orca profile or network from checks: isolate userData in a temp folder,
// serve balance responses from a strict fetch stub and pre-seed a temporary SQLite database.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineCheck } from 'orca/testing'
import { openHistoryDb, type HistorySampleInput } from './history-db'

const publicBase = process.platform === 'win32' ? 'C:\\Users\\Public' : tmpdir()
const tempRoot = mkdtempSync(join(publicBase, process.platform === 'win32' ? 'lbc-' : 'llm-balance-check-'))
process.env.ORCA_USER_DATA_PATH = join(tempRoot, 'ud')
mkdirSync(process.env.ORCA_USER_DATA_PATH, { recursive: true })

process.on('exit', () => {
  try {
    rmSync(tempRoot, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup of the isolated temporary profile.
  }
})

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

// --- Deterministic demo fixtures (fake balances, fake keys, zero network) ---

const PROXY_BALANCE_URL = 'https://api.proxyapi.ru/proxyapi/balance'
const ROUTER_BALANCE_URL = 'https://routerai.ru/api/v1/credits'
const CORP_BALANCE_URL = 'https://corp.proxyapi.ru/proxyapi/balance'
const NEURAL_BALANCE_URL = 'https://api.neuraldeep.ru/v1/limits'

const DEMO_NOW = Math.floor(Date.now() / 1000) * 1000
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

const demoConfigPath = join(tempRoot, 'opencode.json')
writeFileSync(
  demoConfigPath,
  JSON.stringify(
    {
      providers: {
        proxyapi: {
          settings: {
            baseURL: 'https://api.proxyapi.ru/v1',
            apiKey: 'sk-demo-proxyapi-key'
          }
        },
        routerai: {
          settings: {
            baseURL: 'https://routerai.ru/api/v1',
            apiKey: 'sk-demo-routerai-key'
          }
        },
        corp: {
          title: 'ProxyAPI Corp',
          settings: {
            baseURL: 'https://corp.proxyapi.ru/v1',
            apiKey: 'sk-demo-corp-key'
          }
        }
      }
    },
    null,
    2
  ),
  'utf8'
)

const neuralConfigPath = join(tempRoot, 'opencode-neural.json')
writeFileSync(
  neuralConfigPath,
  JSON.stringify(
    {
      providers: {
        neuraldeep: {
          settings: {
            baseURL: 'https://api.neuraldeep.ru/v1',
            apiKey: 'sk-demo-neuraldeep-key'
          }
        }
      }
    },
    null,
    2
  ),
  'utf8'
)

function kopecksToDecimal(kopecks: number): string {
  const sign = kopecks < 0 ? '-' : ''
  const abs = Math.abs(kopecks)
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

type DemoSeriesSpec = {
  sourceId: string
  adapterId: string
  providerKey: string
  title: string
  /** Fresh tick values (also returned by the fetch mock). */
  liveBalanceKop: number
  liveBudgetUsedKop?: number
  budgetLimitRub?: string
  /** Interval spends in kopecks: s1->s2, s2->s3, s3->s4, s4->s5, s5->fresh. */
  intervalKop: readonly [number, number, number, number, number]
}

const DEMO_SERIES: readonly DemoSeriesSpec[] = [
  {
    sourceId: 'proxyapi:proxyapi',
    adapterId: 'proxyapi',
    providerKey: 'proxyapi',
    title: 'ProxyAPI',
    liveBalanceKop: 1_284_560,
    liveBudgetUsedKop: 3_715_440,
    budgetLimitRub: '50000',
    intervalKop: [58_400, 210, 9_650, 265, 280]
  },
  {
    sourceId: 'routerai:routerai',
    adapterId: 'routerai',
    providerKey: 'routerai',
    title: 'RouterAI',
    liveBalanceKop: 6_435,
    intervalKop: [1_240, 18, 1_420, 42, 45]
  },
  {
    sourceId: 'proxyapi:corp',
    adapterId: 'proxyapi',
    providerKey: 'corp',
    title: 'ProxyAPI Corp',
    liveBalanceKop: 4_821_005,
    liveBudgetUsedKop: 5_178_995,
    budgetLimitRub: '100000',
    intervalKop: [184_000, 1_850, 98_400, 3_120, 3_450]
  }
]

// Offsets back from DEMO_NOW: 6.5d, 24h20m, 23h40m, 1h10m, 35m. The live tick lands at `now`,
// so the 1h / 24h / 7d windows each telescope over clean intervals (70m, 24h20m, 6.5d).
const SEED_OFFSETS_MS: readonly number[] = [
  6.5 * DAY_MS,
  24 * HOUR_MS + 20 * MINUTE_MS,
  23 * HOUR_MS + 40 * MINUTE_MS,
  HOUR_MS + 10 * MINUTE_MS,
  35 * MINUTE_MS
]

const retention = { retentionDays: 7, maxSamples: 2880 }

function seedDemoHistory(): void {
  const db = openHistoryDb()
  try {
    const inputs: HistorySampleInput[] = []
    for (const spec of DEMO_SERIES) {
      // points[4] is 35m ago; walk backwards so balance decreases towards liveBalanceKop.
      const balanceKop: number[] = new Array(5)
      const usedKop: number[] = new Array(5)
      let bal = spec.liveBalanceKop + spec.intervalKop[4]
      let used = (spec.liveBudgetUsedKop ?? 0) - spec.intervalKop[4]
      balanceKop[4] = bal
      usedKop[4] = used
      for (let i = 3; i >= 0; i--) {
        bal += spec.intervalKop[i]
        used -= spec.intervalKop[i]
        balanceKop[i] = bal
        usedKop[i] = used
      }
      for (let i = 0; i < SEED_OFFSETS_MS.length; i++) {
        const sample: HistorySampleInput = {
          sourceId: spec.sourceId,
          adapterId: spec.adapterId,
          providerKey: spec.providerKey,
          title: spec.title,
          fetchedAt: DEMO_NOW - SEED_OFFSETS_MS[i],
          balance: kopecksToDecimal(balanceKop[i]),
          currency: 'RUB'
        }
        if (spec.liveBudgetUsedKop !== undefined && spec.budgetLimitRub) {
          sample.budgetLimit = spec.budgetLimitRub
          sample.budgetUsed = kopecksToDecimal(usedKop[i])
        }
        inputs.push(sample)
      }
    }
    db.recordSamples(inputs, retention)
  } finally {
    db.close()
  }
}

seedDemoHistory()

const DEMO_BODIES: Record<string, string> = Object.fromEntries(
  DEMO_SERIES.map((spec) => {
    const url =
      spec.sourceId === 'proxyapi:proxyapi'
        ? PROXY_BALANCE_URL
        : spec.sourceId === 'routerai:routerai'
          ? ROUTER_BALANCE_URL
          : CORP_BALANCE_URL
    const body =
      spec.adapterId === 'routerai'
        ? { data: { credits: kopecksToDecimal(spec.liveBalanceKop) } }
        : {
            balance: kopecksToDecimal(spec.liveBalanceKop),
            ...(spec.liveBudgetUsedKop !== undefined && spec.budgetLimitRub
              ? {
                  budget: {
                    limit: spec.budgetLimitRub,
                    used: kopecksToDecimal(spec.liveBudgetUsedKop)
                  }
                }
              : {})
          }
    return [url, JSON.stringify(body)]
  })
)

DEMO_BODIES[NEURAL_BALANCE_URL] = JSON.stringify({
  schema: 1,
  observed_at: '2026-12-29T08:13:19Z',
  tier: 'starter',
  tier_expires_at: '2027-01-09T12:40:10.689857+00:00',
  unlimited_volume: false,
  options: [],
  bypass: false,
  fair_use: true,
  key: {
    name: 'Демо',
    status: 'ok',
    billing_mode: 'subscription',
    cap: null,
    remaining_rub: null,
    spend_limits: { day: null, week: null, month: null },
    spend_limit: null
  },
  decision: {
    scope: 'chat',
    can_request: true,
    blockers: [],
    notices: [],
    retry_after_sec: null
  },
  blocked_models: [],
  chat: {
    session: {
      used: 53,
      limit: 3000,
      remaining: 2947,
      reset_in_sec: 2800,
      resets_at: '2026-12-29T08:59:59Z',
      window: '3h'
    },
    week: {
      used: 53,
      limit: 15000,
      remaining: 14947,
      reset_in_sec: 488801,
      resets_at: '2027-01-04T00:00:00Z',
      window: 'iso-week'
    },
    rpm: {
      used: 0,
      limit: 40,
      remaining: 40,
      reset_in_sec: 41
    },
    cooldown_sec: 0,
    scope: 'account'
  },
  wallet: {
    balance_rub: 110.662699,
    spent_rub_30d: 2389.337306
  }
})

globalThis.fetch = (async (input: unknown) => {
  const rawUrl =
    typeof input === 'string'
      ? input
      : input && typeof (input as URL).href === 'string'
        ? (input as URL).href
        : String(input)
  const body = DEMO_BODIES[rawUrl]
  if (body === undefined) {
    throw new Error(`panel.check: unexpected network request blocked: ${rawUrl}`)
  }
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })
}) as typeof globalThis.fetch

const demoSettings = {
  ...baseSettings,
  configPath: demoConfigPath,
  sources: ['proxyapi', 'routerai', 'proxyapi:corp'].join('\n')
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
  },
  demo_overview: {
    theme: 'light',
    settings: { ...demoSettings }
  },
  demo_history: {
    theme: 'dark',
    settings: { ...demoSettings },
    persisted: {
      plugin: {
        'llm-balance.tab': 'history'
      }
    }
  },
  demo_neuraldeep: {
    theme: 'light',
    settings: {
      ...baseSettings,
      configPath: neuralConfigPath,
      sources: 'neuraldeep'
    }
  }
})
