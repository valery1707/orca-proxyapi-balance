import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assert,
  mockHost,
  mountWorker,
  test,
  type MockHost,
  type TestWorker
} from 'orca/testing'
import { HistoryDb, resolveHistoryDbPath } from './history-db'
import * as worker from './worker'

type FetchCall = { url: string; init?: RequestInit }

type StatusBarUpdate = {
  id: string
  text?: string
  tone?: string
  icon?: string
  tooltip?: string
  visible?: boolean
}

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>

type Sandbox = {
  dir: string
  userDataDir: string
  configPath: string
  fetchCalls: FetchCall[]
  mount(settings?: Record<string, string | number>): Promise<TestWorker>
  setUserDataPath(path: string): void
}

async function withSandbox(
  options: {
    config?: unknown
    settings?: Record<string, string | number>
    onFetch?: FetchHandler
  },
  action: (sandbox: Sandbox) => Promise<void>
): Promise<void> {
  const previousUserData = process.env.ORCA_USER_DATA_PATH
  const originalFetch = globalThis.fetch
  const originalDateNow = Date.now
  const dir = await mkdtemp(join(tmpdir(), 'llm-worker-'))
  const userDataDir = join(dir, 'user-data')
  const configPath = join(dir, 'opencode.json')
  const fetchCalls: FetchCall[] = []
  const mountedWorkers: TestWorker[] = []

  await mkdir(userDataDir, { recursive: true })
  if (options.config !== undefined) {
    await writeFile(
      configPath,
      typeof options.config === 'string' ? options.config : JSON.stringify(options.config),
      'utf8'
    )
  }
  process.env.ORCA_USER_DATA_PATH = userDataDir

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    fetchCalls.push({ url, init })
    if (!options.onFetch) {
      throw new Error(`Unexpected network request in test: ${url}`)
    }
    return options.onFetch(url, init)
  }) as typeof fetch

  const sandbox: Sandbox = {
    dir,
    userDataDir,
    configPath,
    fetchCalls,
    async mount(settingsOverrides = {}) {
      const host = mockHost({
        settings: {
          configPath,
          sources: '',
          balanceUrls: '',
          refreshIntervalSec: 3600,
          lowBalanceThreshold: 100,
          historyRetentionDays: 7,
          historyMaxSamples: 2880,
          ...options.settings,
          ...settingsOverrides
        }
      })
      const mounted = await mountWorker(worker, { host })
      mountedWorkers.push(mounted)
      return mounted
    },
    setUserDataPath(path: string) {
      process.env.ORCA_USER_DATA_PATH = path
    }
  }

  try {
    await action(sandbox)
  } finally {
    for (const mounted of mountedWorkers.reverse()) {
      await mounted.deactivate()
    }
    process.env.ORCA_USER_DATA_PATH = previousUserData
    if (previousUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
    globalThis.fetch = originalFetch
    Date.now = originalDateNow
    await rm(dir, { recursive: true, force: true })
  }
}

function settingsKey(host: MockHost): { call(method: string, params: unknown): Promise<unknown> } {
  const bridge = (host as unknown as { worker?: { call(m: string, p: unknown): Promise<unknown> } })
    .worker
  assert.ok(bridge, 'mockHost exposes a worker bridge')
  return bridge
}

function statusUpdates(host: MockHost): StatusBarUpdate[] {
  return host.callsOf('statusBar.update') as StatusBarUpdate[]
}

function lastSlots(host: MockHost): Map<string, StatusBarUpdate> {
  const map = new Map<string, StatusBarUpdate>()
  for (const update of statusUpdates(host)) {
    map.set(update.id, update)
  }
  return map
}

function slotCalls(host: MockHost, id: string): StatusBarUpdate[] {
  return statusUpdates(host).filter((update) => update.id === id)
}

function rawJson(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } })
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string
): Promise<void> {
  const start = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('polls multiple sources into separate slots, stores exact decimals in SQLite and manages history', async () => {
  const config = {
    providers: {
      proxyapi: {
        title: 'Основной ProxyAPI',
        settings: { baseURL: 'https://api.proxyapi.ru/v1', apiKey: 'sk-proxy-key' }
      },
      routerai: {
        settings: { baseURL: 'https://routerai.ru/api/v1', apiKey: 'sk-router-key' }
      },
      corp: {
        title: 'Корпоративный прокси',
        settings: { baseURL: 'https://api.proxyapi.ru/v1', apiKey: 'sk-corp-key' }
      },
      openai: {
        settings: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-openai-key' }
      }
    }
  }

  let round = 1
  const clock = { now: Date.UTC(2026, 0, 2, 10, 0, 0) }
  Date.now = () => clock.now

  await withSandbox(
    {
      config,
      settings: {
        balanceUrls: [
          'corp = https://wrong.example/balance',
          'proxyapi:corp = https://gateway.corp.example/custom/balance'
        ].join('\n')
      },
      onFetch: (url) => {
        clock.now += 1_000
        if (url === 'https://api.proxyapi.ru/proxyapi/balance') {
          return rawJson(
            round === 1
              ? '{"balance": 287.9877603788, "budget": {"limit": 1000, "used": 712.0122396212}}'
              : '{"balance": 277.4877603788, "budget": {"limit": 1000, "used": 722.5122396213}}'
          )
        }
        if (url === 'https://routerai.ru/api/v1/credits') {
          return rawJson(
            round === 1
              ? '{"data":{"credits":1234.567890123456789}}'
              : '{"data":{"credits":1230.067890123456789}}'
          )
        }
        if (url === 'https://gateway.corp.example/custom/balance') {
          return rawJson(
            round === 1
              ? '{"balance":"50.123456789012345678","budget":{"limit":"100","used":"49.876543210987654322"}}'
              : '{"balance":"60","budget":{"limit":"100","used":"40"}}'
          )
        }
        throw new Error(`Unexpected URL: ${url}`)
      }
    },
    async (sandbox) => {
      const mounted = await sandbox.mount()
      const host = mounted.host

      const snap1 = await mounted.request('llm-balance.getSnapshot')
      assert.equal(snap1.sources.length, 3)
      assert.equal(snap1.historyAvailable, true)
      assert.equal(snap1.historyError, null)
      assert.deepEqual(snap1.problems, [])
      assert.equal(snap1.configPath, sandbox.configPath)

      const [c0, c1, c2] = snap1.sources
      assert.equal(c0.sourceId, 'proxyapi:proxyapi')
      assert.equal(c0.label, 'ProxyAPI')
      assert.equal(c0.title, 'Основной ProxyAPI')
      assert.equal(c0.balanceText, '287,99 ₽')
      assert.equal(c0.budgetText, '712,01 ₽ / 1 000,00 ₽')
      assert.equal(c0.isStale, false)
      assert.equal(c0.spend1hText, '0,00 ₽')

      assert.equal(c1.sourceId, 'routerai:routerai')
      assert.equal(c1.balanceText, '1 234,57 ₽')
      assert.equal(c1.budgetText, null)

      assert.equal(c2.sourceId, 'proxyapi:corp')
      assert.equal(c2.label, 'corp')
      assert.equal(c2.title, 'Корпоративный прокси')
      assert.equal(c2.balanceText, '50,12 ₽')
      assert.equal(c2.sourceUrl, 'https://gateway.corp.example/custom/balance')

      const slots = lastSlots(host)
      assert.equal(slots.get('balance-1')?.text, 'ProxyAPI: 287,99 ₽')
      assert.equal(slots.get('balance-1')?.tone, 'success')
      assert.equal(slots.get('balance-1')?.icon, 'gauge')
      assert.equal(slots.get('balance-1')?.visible, true)
      assert.ok(slots.get('balance-1')?.tooltip?.includes('Бюджет: 712,01 ₽ / 1 000,00 ₽'))
      assert.equal(slots.get('balance-2')?.text, 'RouterAI: 1 234,57 ₽')
      assert.equal(slots.get('balance-3')?.text, 'corp: 50,12 ₽')
      assert.equal(slots.get('balance-3')?.visible, true)
      for (let i = 4; i <= 8; i++) {
        // Unused slots are explicitly hidden once, then deduplicated by lastSentSlots.
        assert.deepEqual(slotCalls(host, `balance-${i}`), [{ id: `balance-${i}`, visible: false }])
      }

      assert.equal(sandbox.fetchCalls.length, 3)
      assert.ok(sandbox.fetchCalls.every((c) => !c.url.includes('openai.com')))
      assert.ok(
        sandbox.fetchCalls.every((c) => !c.url.includes('wrong.example')),
        'sourceId override takes priority over providerKey override'
      )
      const routerCall = sandbox.fetchCalls.find((c) => c.url.includes('routerai.ru'))
      assert.equal(new Headers(routerCall?.init?.headers).get('authorization'), 'Bearer sk-router-key')

      // Exact decimal strings are preserved in SQLite and exposed for CSV/audit.
      const history1 = await mounted.request('llm-balance.history', { limit: 50 })
      assert.equal(history1.error, null)
      assert.equal(history1.total, 3)
      const routerRow = history1.entries.find((e) => e.sourceId === 'routerai:routerai')
      assert.equal(routerRow?.balance, '1234.567890123456789')
      assert.equal(routerRow?.spend, null)
      assert.equal(history1.entries[0].key.includes('@'), true)

      const sources1 = await mounted.request('llm-balance.sources')
      assert.equal(sources1.length, 3)
      assert.ok(sources1.every((s) => s.samplesCount === 1))

      // Legacy JSON storage key is never written.
      assert.equal(host.data().storage.history, undefined)

      // Second tick: budget delta / balance drop / top-up spend.
      round = 2
      const summary = await mounted.command(worker.REFRESH_COMMAND)
      assert.equal(typeof summary, 'string')
      assert.match(String(summary), /ProxyAPI: 277,49 ₽/)
      assert.match(String(summary), /RouterAI: 1 230,07 ₽/)

      const history2 = await mounted.request('llm-balance.history', { limit: 50 })
      assert.equal(history2.total, 6)
      const latestBySource = new Map<string, (typeof history2.entries)[number]>()
      for (const entry of history2.entries) {
        if (!latestBySource.has(entry.sourceId)) latestBySource.set(entry.sourceId, entry)
      }
      assert.equal(latestBySource.get('proxyapi:proxyapi')?.spend, '10.5000000001')
      assert.equal(latestBySource.get('routerai:routerai')?.spend, '4.5')
      assert.equal(latestBySource.get('proxyapi:corp')?.spend, '0')

      // Spend on page 2 (limit=3, offset=3) still uses LAG across the whole series, not just the page.
      const olderPage = await mounted.request('llm-balance.history', { limit: 3, offset: 3 })
      assert.equal(olderPage.entries.length, 3)
      assert.ok(olderPage.entries.every((e) => e.spend === null))
      const boundaryPage = await mounted.request('llm-balance.history', {
        sourceId: 'routerai:routerai',
        limit: 1,
        offset: 1
      })
      assert.equal(boundaryPage.total, 2)
      assert.equal(boundaryPage.hasMore, false)
      assert.equal(boundaryPage.entries[0]?.spend, null)

      for (let i = 4; i <= 8; i++) {
        assert.equal(slotCalls(host, `balance-${i}`).length, 1, `slot ${i} not re-sent`)
      }

      const snap2 = await mounted.request('llm-balance.getSnapshot')
      assert.equal(snap2.sources[0]?.spend1hText, '10,50 ₽')
      assert.equal(snap2.sources[0]?.spend24hText, '10,50 ₽')
      assert.equal(snap2.sources[1]?.spend1hText, '4,50 ₽')
      assert.equal(snap2.sources[2]?.spend1hText, '0,00 ₽')

      const sources2 = await mounted.request('llm-balance.sources')
      assert.ok(sources2.every((s) => s.samplesCount === 2))

      // Clear only one source's history.
      const cleared = await mounted.request('llm-balance.clearHistory', {
        sourceId: 'routerai:routerai'
      })
      assert.deepEqual(cleared, { deleted: 1 })
      const afterClear = await mounted.request('llm-balance.history', { limit: 50 })
      assert.equal(afterClear.total, 4)
      const clearedOnly = await mounted.request('llm-balance.history', {
        sourceId: 'routerai:routerai'
      })
      assert.equal(clearedOnly.total, 0)
      assert.equal(clearedOnly.entries.length, 0)
      const clearAgain = await mounted.request('llm-balance.clearHistory', {
        sourceId: 'routerai:routerai'
      })
      assert.deepEqual(clearAgain, { deleted: 0 })

      assert.ok(mounted.posts.some((p) => p.event === 'llm-balance.snapshot'))
      assert.deepEqual(mounted.logs, [])
      assert.deepEqual(mounted.refusals, [])
      assert.deepEqual(host.refusals, [])

      // Data survives on disk in plugins-data/<pluginKey>/history.sqlite.
      const dbPath = resolveHistoryDbPath({ env: { ORCA_USER_DATA_PATH: sandbox.userDataDir } })
      await mounted.deactivate()
      const reopened = new HistoryDb(dbPath)
      try {
        const stored = reopened.listSources()
        assert.equal(stored.length, 2)
        const page = reopened.queryHistory(
          { limit: 10, offset: 0 },
          (_sourceId, prev, curr) => (prev.currency === curr.currency ? '0' : null)
        )
        assert.equal(page.total, 4)
      } finally {
        reopened.close()
      }
    }
  )
})

test('places >8 sources into 8 slots with overflow tooltip and hides extra slots only once on shrink', async () => {
  const sources10 = Array.from({ length: 10 }, (_, i) => `proxyapi:p${i + 1}`).join('\n')
  await withSandbox(
    {
      config: {
        providers: {
          openai: { settings: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-o' } }
        }
      }
    },
    async (sandbox) => {
      const mounted = await sandbox.mount({ sources: sources10 })
      const host = mounted.host
      const snap = await mounted.request('llm-balance.getSnapshot')

      assert.equal(snap.sources.length, 10)
      assert.equal(sandbox.fetchCalls.length, 0, 'missing providers fail before any HTTP request')

      for (let i = 1; i <= 8; i++) {
        const slot = lastSlots(host).get(`balance-${i}`)
        assert.equal(slot?.visible, true)
        assert.equal(slot?.text, `p${i}: ошибка`)
        assert.equal(slot?.tone, 'danger')
      }
      const eighth = lastSlots(host).get('balance-8')
      assert.ok(eighth?.tooltip?.includes('… и ещё 2 ист. (см. панель LLM Balance)'))
      assert.ok((eighth?.tooltip?.length ?? 0) <= 256)

      // Explicit missing provider keeps an error card without global `problems` noise.
      assert.deepEqual(snap.problems, [])
      assert.ok(snap.sources[0]?.errorMessage?.includes('p1'))
      assert.equal(snap.sources[0]?.isStale, false)
      assert.equal(snap.sources[0]?.balanceText, '—')

      // Shrink to 1 source through settings.onDidChange.
      await settingsKey(host).call('settings.set', { key: 'sources', value: 'proxyapi:p1' })
      const snapAfter = await mounted.request('llm-balance.getSnapshot')
      assert.equal(snapAfter.sources.length, 1)

      const afterSlots = lastSlots(host)
      assert.equal(afterSlots.get('balance-1')?.text, 'p1: ошибка')
      assert.equal(afterSlots.get('balance-1')?.visible, true)
      for (let i = 2; i <= 8; i++) {
        const id = `balance-${i}`
        assert.deepEqual(afterSlots.get(id), { id, visible: false })
        const hideCalls = slotCalls(host, id).filter((u) => u.visible === false)
        assert.equal(hideCalls.length, 1, `${id} hidden exactly once`)
      }

      // Subsequent refreshes do not re-send unchanged hidden slots.
      await mounted.command('llm-balance.refresh')
      for (let i = 2; i <= 8; i++) {
        const hideCalls = slotCalls(host, `balance-${i}`).filter((u) => u.visible === false)
        assert.equal(hideCalls.length, 1)
      }
      assert.deepEqual(mounted.refusals, [])
    }
  )
})

test('shows neutral placeholder when zero sources match and danger error when config is missing', async () => {
  await withSandbox(
    {
      config: {
        providers: {
          openai: { settings: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-o' } }
        }
      }
    },
    async (sandbox) => {
      const mounted = await sandbox.mount()
      const snap = await mounted.request('llm-balance.getSnapshot')
      assert.deepEqual(snap.sources, [])
      assert.deepEqual(snap.problems, [])

      const slot1 = lastSlots(sandbox && mounted.host).get('balance-1')
      assert.equal(slot1?.text, 'LLM: нет источников')
      assert.equal(slot1?.tone, 'neutral')
      assert.equal(slot1?.visible, true)
      assert.equal(sandbox.fetchCalls.length, 0)
      assert.equal(await mounted.command('llm-balance.refresh'), 'LLM Balance: источники не найдены')
      assert.deepEqual(mounted.refusals, [])
    }
  )

  await withSandbox(
    {
      settings: {
        configPath: join(tmpdir(), `llm-missing-${process.pid}-${Date.now()}`, 'nope', 'opencode.json')
      }
    },
    async (sandbox) => {
      const mounted = await sandbox.mount()
      const snap = await mounted.request('llm-balance.getSnapshot')
      assert.deepEqual(snap.sources, [])
      assert.ok(snap.problems.length > 0)
      assert.ok(snap.problems[0]?.includes('не найден'))

      const slot1 = lastSlots(mounted.host).get('balance-1')
      assert.equal(slot1?.text, 'LLM: ошибка')
      assert.equal(slot1?.tone, 'danger')
      assert.equal(slot1?.visible, true)
      assert.equal(sandbox.fetchCalls.length, 0)

      // Repeating the same config failure logs it once.
      await mounted.command('llm-balance.refresh')
      assert.equal(
        mounted.logs.filter((line) => line.includes('ошибка конфига OpenCode')).length,
        1
      )
      assert.deepEqual(mounted.refusals, [])
    }
  )
})

test('keeps polling and status bar alive on SQLite failure, logs once per failure streak and recovers', async () => {
  await withSandbox(
    {
      config: {
        providers: {
          proxyapi: {
            settings: { baseURL: 'https://api.proxyapi.ru/v1', apiKey: 'sk-db-fail' }
          }
        }
      },
      onFetch: () => rawJson('{"balance":150.25}')
    },
    async (sandbox) => {
      // Point ORCA_USER_DATA_PATH at an existing regular file: mkdir of plugins-data fails.
      const blockerFile = join(sandbox.dir, 'user-data-is-a-file')
      await writeFile(blockerFile, 'not a directory', 'utf8')
      sandbox.setUserDataPath(blockerFile)

      const mounted = await sandbox.mount()
      const snap1 = await mounted.request('llm-balance.getSnapshot')
      assert.equal(snap1.historyAvailable, false)
      assert.ok(snap1.historyError && snap1.historyError.length > 0)
      assert.equal(snap1.sources[0]?.balanceText, '150,25 ₽')
      assert.equal(snap1.sources[0]?.spend1hText, null)
      assert.equal(lastSlots(mounted.host).get('balance-1')?.text, 'ProxyAPI: 150,25 ₽')

      const page = await mounted.request('llm-balance.history', { limit: 50 })
      assert.equal(page.entries.length, 0)
      assert.equal(page.total, 0)
      assert.ok(page.error && page.error.length > 0)

      const cleared = await mounted.request('llm-balance.clearHistory', {})
      assert.deepEqual(cleared, { deleted: 0 })

      // Repeat failing ticks: history error is logged once for the failure streak.
      await mounted.command('llm-balance.refresh')
      await mounted.command('llm-balance.refresh')
      assert.equal(
        mounted.logs.filter((line) => line.includes('ошибка истории SQLite')).length,
        1
      )

      // Recover: point to a writable directory and refresh.
      sandbox.setUserDataPath(sandbox.userDataDir)
      await mounted.command('llm-balance.refresh')
      const snap2 = await mounted.request('llm-balance.getSnapshot')
      assert.equal(snap2.historyAvailable, true)
      assert.equal(snap2.historyError, null)
      assert.equal(snap2.sources[0]?.balanceText, '150,25 ₽')

      const page2 = await mounted.request('llm-balance.history', { limit: 50 })
      assert.equal(page2.error, null)
      assert.equal(page2.total, 1)
      assert.equal(
        mounted.logs.filter((line) => line.includes('ошибка истории SQLite')).length,
        1
      )
      assert.deepEqual(mounted.refusals, [])
    }
  )
})

test('keeps last known balance with stale badge on source errors, deduplicates logs and recovers', async () => {
  let fail = false
  await withSandbox(
    {
      config: {
        providers: {
          proxyapi: {
            settings: { baseURL: 'https://api.proxyapi.ru/v1', apiKey: 'sk-secret-stale' }
          }
        }
      },
      onFetch: () =>
        fail
          ? rawJson('{"error":{"message":"upstream broke for sk-secret-stale"}}', 500)
          : rawJson('{"balance":42.5}')
    },
    async (sandbox) => {
      const mounted = await sandbox.mount()
      const first = await mounted.request('llm-balance.getSnapshot')
      assert.equal(first.sources[0]?.isStale, false)
      assert.equal(first.sources[0]?.balanceText, '42,50 ₽')
      assert.equal(lastSlots(mounted.host).get('balance-1')?.text, 'ProxyAPI: 42,50 ₽')

      fail = true
      const result = String(await mounted.command('llm-balance.refresh'))
      assert.match(result, /HTTP 500/)

      const stale = await mounted.request('llm-balance.getSnapshot')
      const card = stale.sources[0]
      assert.ok(card)
      assert.equal(card.isStale, true)
      assert.equal(card.balanceText, '42,50 ₽')
      assert.equal(card.statusText, 'Ошибка (старые данные)')
      assert.equal(card.tone, 'danger')
      assert.ok(card.errorMessage?.includes('HTTP 500'))
      assert.equal(card.fetchedAt, first.sources[0]?.fetchedAt)

      const slot = lastSlots(mounted.host).get('balance-1')
      assert.equal(slot?.text, 'ProxyAPI: ошибка')
      assert.equal(slot?.tone, 'danger')
      assert.ok(slot?.tooltip?.includes('Последний известный баланс: 42,50 ₽'))
      for (const text of [slot?.tooltip ?? '', card.errorMessage ?? '', result, ...mounted.logs]) {
        assert.ok(!text.includes('sk-secret-stale'), `API key leaked: ${text}`)
      }

      // Identical failure on next tick does not log a duplicate and does not add history rows.
      await mounted.command('llm-balance.refresh')
      assert.equal(mounted.logs.filter((line) => line.includes('[proxyapi:proxyapi]')).length, 1)
      const page = await mounted.request('llm-balance.history', {})
      assert.equal(page.total, 1)

      // Recovery.
      fail = false
      await mounted.command('llm-balance.refresh')
      const recovered = await mounted.request('llm-balance.getSnapshot')
      assert.equal(recovered.sources[0]?.isStale, false)
      assert.equal(recovered.sources[0]?.errorMessage, null)
      assert.equal(recovered.sources[0]?.balanceText, '42,50 ₽')
      assert.equal(lastSlots(mounted.host).get('balance-1')?.text, 'ProxyAPI: 42,50 ₽')
      assert.equal(mounted.logs.filter((line) => line.includes('[proxyapi:proxyapi]')).length, 1)
      assert.deepEqual(mounted.refusals, [])
    }
  )
})

test('deactivate aborts an in-flight request and stops status bar updates', async () => {
  let started = 0
  await withSandbox(
    {
      config: {
        providers: {
          proxyapi: {
            settings: { baseURL: 'https://api.proxyapi.ru/v1', apiKey: 'sk-hang' }
          }
        }
      },
      onFetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          started++
          const signal = init?.signal
          if (signal?.aborted) {
            reject(new Error('aborted'))
            return
          }
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
    },
    async (sandbox) => {
      const mounted = await sandbox.mount()
      await waitForCondition(() => started === 1, 3_000, 'first fetch call')
      await mounted.deactivate()

      const countAfterDeactivate = statusUpdates(mounted.host).length
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(statusUpdates(mounted.host).length, countAfterDeactivate)
      assert.deepEqual(mounted.logs, [])
      assert.deepEqual(mounted.refusals, [])
    }
  )
})
