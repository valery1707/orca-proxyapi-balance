import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, hostError, mockHost, mountWorker, test, type MockHost } from 'orca/testing'
import * as worker from './worker'

type FetchCall = { url: string; init?: RequestInit }

type StoredHistory = {
  version: number
  samples: Array<{ at: number; balance: number; budget?: { limit: number; used: number } }>
}

type StatusBarUpdate = {
  id: string
  text?: string
  tone?: string
  icon?: string
  tooltip?: string
  visible?: boolean
}

type InternalHost = {
  worker?: { call(method: string, params: unknown): Promise<unknown> }
}

async function withTempConfig(
  content: object | string,
  action: (file: string, directory: string) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'proxyapi-worker-'))
  try {
    const file = join(directory, 'opencode.json')
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
    await action(file, directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function openCodeConfig(apiKey: string): object {
  return {
    providers: {
      proxyapi: {
        settings: {
          baseURL: 'https://api.proxyapi.ru/v1',
          apiKey
        }
      }
    }
  }
}

function settingsFor(
  configPath: string,
  overrides: Record<string, string | number> = {}
): Record<string, string | number> {
  return {
    configPath,
    providerId: 'proxyapi',
    refreshIntervalSec: 15,
    lowBalanceThreshold: 100,
    balanceUrl: '',
    ...overrides
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

async function withFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  action: (calls: FetchCall[]) => Promise<void>
): Promise<void> {
  const globalFetch = globalThis as unknown as { fetch: typeof fetch }
  const original = globalFetch.fetch
  const calls: FetchCall[] = []
  globalFetch.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, init })
    return handler(url, init)
  }) as typeof fetch
  try {
    await action(calls)
  } finally {
    globalFetch.fetch = original
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  timeoutMs: number,
  label: string
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await delay(10)
  }
}

function statusUpdates(host: MockHost): StatusBarUpdate[] {
  return host.callsOf('statusBar.update') as StatusBarUpdate[]
}

function waitForStatus(
  host: MockHost,
  predicate: (update: StatusBarUpdate) => boolean,
  timeoutMs = 3000
): Promise<StatusBarUpdate> {
  return waitFor(
    () => statusUpdates(host).find((update) => predicate(update)),
    timeoutMs,
    'status bar update'
  )
}

function lastStatus(host: MockHost): StatusBarUpdate {
  const updates = statusUpdates(host)
  assert.ok(updates.length > 0, 'expected at least one statusBar.update call')
  return updates[updates.length - 1]
}

function storedHistory(host: MockHost): StoredHistory | undefined {
  const value = host.data().storage.history
  if (typeof value !== 'object' || value === null) return undefined
  return value as unknown as StoredHistory
}

test('shows the current balance in the status bar and reports it from the refresh command', async () => {
  await withTempConfig(openCodeConfig('sk-test'), async (file) => {
    await withFetch(
      () =>
        jsonResponse({
          balance: 287.9877603788,
          budget: { limit: 1000, used: 712.0122396212 }
        }),
      async (calls) => {
        const host = mockHost({ settings: settingsFor(file) })
        const mounted = await mountWorker(worker, { host })
        try {
          const update = await waitForStatus(host, (item) => item.text === 'ProxyAPI: 287,99 ₽')
          assert.equal(update.id, worker.STATUS_BAR_ID)
          assert.equal(update.tone, 'success')
          assert.equal(update.icon, 'gauge')
          assert.equal(update.visible, true)
          assert.match(update.tooltip ?? '', /Бюджет: 712,01 ₽ \/ 1 000,00 ₽/)
          assert.match(update.tooltip ?? '', /api\.proxyapi\.ru\/proxyapi\/balance/)

          assert.equal(calls.length, 1)
          assert.equal(calls[0].url, 'https://api.proxyapi.ru/proxyapi/balance')
          assert.equal(
            new Headers(calls[0].init?.headers).get('authorization'),
            'Bearer sk-test'
          )
          assert.deepEqual(mounted.logs, [])
          assert.deepEqual(mounted.refusals, [])

          const result = await mounted.command(worker.REFRESH_COMMAND)
          assert.equal(typeof result, 'string')
          assert.match(String(result), /287,99 ₽/)
          assert.equal(calls.length, 2)
          assert.deepEqual(mounted.refusals, [])
        } finally {
          await mounted.deactivate()
        }
      }
    )
  })
})

test('uses warning and danger tones for low and depleted balances', async () => {
  await withTempConfig(openCodeConfig('sk-test'), async (file) => {
    let balance = 287.99
    await withFetch(
      () => jsonResponse({ balance }),
      async () => {
        const warningHost = mockHost({
          settings: settingsFor(file, { lowBalanceThreshold: 500 })
        })
        const warningWorker = await mountWorker(worker, { host: warningHost })
        try {
          const update = await waitForStatus(warningHost, (item) => item.tone === 'warning')
          assert.equal(update.text, 'ProxyAPI: 287,99 ₽')
        } finally {
          await warningWorker.deactivate()
        }

        balance = 0
        const dangerHost = mockHost({
          settings: settingsFor(file, { lowBalanceThreshold: 100 })
        })
        const dangerWorker = await mountWorker(worker, { host: dangerHost })
        try {
          const update = await waitForStatus(dangerHost, (item) => item.tone === 'danger')
          assert.equal(update.text, 'ProxyAPI: 0,00 ₽')
        } finally {
          await dangerWorker.deactivate()
        }
      }
    )
  })
})

test('shows a config error and recommends {file:...} when an env variable is missing', async () => {
  const previous = process.env.PROXYAPI_API_KEY
  delete process.env.PROXYAPI_API_KEY
  try {
    const config = {
      providers: {
        proxyapi: {
          settings: {
            baseURL: 'https://api.proxyapi.ru/v1',
            apiKey: '{env:PROXYAPI_API_KEY}'
          }
        }
      }
    }
    await withTempConfig(config, async (file) => {
      const host = mockHost({ settings: settingsFor(file) })
      const mounted = await mountWorker(worker, { host })
      try {
        const update = await waitForStatus(host, (item) => item.text === 'ProxyAPI: ошибка')
        assert.equal(update.tone, 'danger')
        assert.match(update.tooltip ?? '', /PROXYAPI_API_KEY/)
        assert.match(update.tooltip ?? '', /\{file:/)
        assert.ok(
          mounted.logs.some((line) => line.includes('PROXYAPI_API_KEY') && line.includes('{file:'))
        )

        const result = await mounted.command(worker.REFRESH_COMMAND)
        assert.match(String(result), /ошибка/)
        assert.match(String(result), /\{file:/)
        assert.deepEqual(mounted.refusals, [])
      } finally {
        await mounted.deactivate()
      }
    })
  } finally {
    if (previous === undefined) delete process.env.PROXYAPI_API_KEY
    else process.env.PROXYAPI_API_KEY = previous
  }
})

test('keeps the last known balance in the tooltip when a later refresh fails', async () => {
  await withTempConfig(openCodeConfig('sk-secret'), async (file) => {
    let mode: 'ok' | 'unauthorized' = 'ok'
    await withFetch(
      () =>
        mode === 'ok'
          ? jsonResponse({ balance: 42.5 })
          : jsonResponse({ error: { message: 'invalid token' } }, 401),
      async (calls) => {
        const host = mockHost({ settings: settingsFor(file) })
        const mounted = await mountWorker(worker, { host })
        try {
          await waitForStatus(host, (item) => item.text === 'ProxyAPI: 42,50 ₽')
          await waitFor(
            () => storedHistory(host)?.samples.length === 1,
            3000,
            'the first history sample'
          )
          mode = 'unauthorized'

          const result = await mounted.command(worker.REFRESH_COMMAND)
          assert.match(String(result), /HTTP 401/)

          const update = await waitForStatus(host, (item) => item.text === 'ProxyAPI: ошибка')
          assert.equal(update.tone, 'danger')
          assert.match(update.tooltip ?? '', /HTTP 401/)
          assert.match(update.tooltip ?? '', /Последний известный баланс: 42,50 ₽/)
          assert.ok(mounted.logs.length >= 1)
          for (const line of [update.tooltip ?? '', String(result), ...mounted.logs]) {
            assert.ok(!line.includes('sk-secret'), 'the API key must not leak into UI or logs')
          }
          assert.equal(calls.length, 2)
          assert.equal(storedHistory(host)?.samples.length, 1)
          assert.deepEqual(mounted.refusals, [])
        } finally {
          await mounted.deactivate()
        }
      }
    )
  })
})

test('re-reads settings when they change and refreshes immediately', async () => {
  await withTempConfig(openCodeConfig('sk-first'), async (fileA) => {
    const fileB = join(dirname(fileA), 'other-opencode.json')
    await writeFile(fileB, JSON.stringify(openCodeConfig('sk-second')), 'utf8')

    let balance = 10
    await withFetch(
      () => jsonResponse({ balance }),
      async (calls) => {
        const host = mockHost({ settings: settingsFor(fileA) })
        const mounted = await mountWorker(worker, { host })
        try {
          await waitForStatus(host, (item) => item.text === 'ProxyAPI: 10,00 ₽')

          balance = 20
          const internal = host as unknown as InternalHost
          assert.ok(internal.worker, 'expected the internal mock worker bridge')
          await internal.worker.call('settings.set', { key: 'configPath', value: fileB })

          await waitForStatus(host, (item) => item.text === 'ProxyAPI: 20,00 ₽')
          assert.equal(calls.length, 2)
          assert.equal(
            new Headers(calls[1].init?.headers).get('authorization'),
            'Bearer sk-second'
          )
          assert.deepEqual(mounted.refusals, [])
        } finally {
          await mounted.deactivate()
        }
      }
    )
  })
})

test('polls again after the refresh interval', async () => {
  await withTempConfig(openCodeConfig('sk-test'), async (file) => {
    let balance = 10
    await withFetch(
      () => jsonResponse({ balance }),
      async (calls) => {
        const host = mockHost({ settings: settingsFor(file, { refreshIntervalSec: 5 }) })
        const mounted = await mountWorker(worker, { host })
        try {
          await waitForStatus(host, (item) => item.text === 'ProxyAPI: 10,00 ₽')
          balance = 20
          await waitForStatus(host, (item) => item.text === 'ProxyAPI: 20,00 ₽', 7000)
          assert.equal(calls.length, 2)
          assert.deepEqual(mounted.logs, [])
          assert.deepEqual(mounted.refusals, [])
        } finally {
          await mounted.deactivate()
        }
      }
    )
  })
})

test('deactivate aborts an in-flight request and stops updating the status bar', async () => {
  await withTempConfig(openCodeConfig('sk-test'), async (file) => {
    let started = 0
    const hangingFetch = (_url: string, init?: RequestInit): Promise<Response> => {
      started++
      return new Promise((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) {
          reject(new Error('aborted'))
          return
        }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }

    await withFetch(hangingFetch, async () => {
      const host = mockHost({ settings: settingsFor(file) })
      const mounted = await mountWorker(worker, { host })
      await waitFor(() => started === 1, 2000, 'the first fetch call')
      await mounted.deactivate()
      await delay(30)

      const updates = statusUpdates(host)
      assert.deepEqual(
        updates.map((update) => update.text),
        ['ProxyAPI: …']
      )
      assert.deepEqual(mounted.logs, [])
      assert.deepEqual(mounted.refusals, [])
    })
  })
})

test('stores each successful reading in history storage', async () => {
  await withTempConfig(openCodeConfig('sk-test'), async (file) => {
    let balance = 10
    await withFetch(
      () => jsonResponse({ balance, budget: { limit: 100, used: 90 } }),
      async () => {
        const host = mockHost({ settings: settingsFor(file) })
        const mounted = await mountWorker(worker, { host })
        try {
          await waitFor(
            () => storedHistory(host)?.samples.length === 1,
            3000,
            'the first history sample'
          )
          balance = 20
          await delay(5)
          await mounted.command(worker.REFRESH_COMMAND)

          const history = storedHistory(host)
          assert.ok(history, 'expected stored history')
          assert.equal(history.version, 1)
          assert.equal(history.samples.length, 2)
          assert.equal(history.samples[0].balance, 10)
          assert.equal(history.samples[1].balance, 20)
          assert.ok(history.samples[1].at >= history.samples[0].at)
          assert.deepEqual(history.samples[0].budget, { limit: 100, used: 90 })
          assert.deepEqual(history.samples[1].budget, { limit: 100, used: 90 })
          assert.deepEqual(mounted.refusals, [])
        } finally {
          await mounted.deactivate()
        }
      }
    )
  })
})

test('appends new readings to history already stored', async () => {
  await withTempConfig(openCodeConfig('sk-test'), async (file) => {
    const earlier = Date.now() - 60_000
    await withFetch(
      () => jsonResponse({ balance: 20 }),
      async () => {
        const host = mockHost({
          settings: settingsFor(file),
          storage: { history: { version: 1, samples: [{ at: earlier, balance: 42 }] } }
        })
        const mounted = await mountWorker(worker, { host })
        try {
          await waitFor(
            () => storedHistory(host)?.samples.length === 2,
            3000,
            'the appended history sample'
          )
          const history = storedHistory(host)
          assert.ok(history)
          assert.equal(history.samples[0].at, earlier)
          assert.equal(history.samples[0].balance, 42)
          assert.equal(history.samples[1].balance, 20)
          assert.ok(history.samples[1].at > earlier)
          assert.deepEqual(mounted.refusals, [])
        } finally {
          await mounted.deactivate()
        }
      }
    )
  })
})

test('replaces malformed history with a fresh one', async () => {
  await withTempConfig(openCodeConfig('sk-test'), async (file) => {
    await withFetch(
      () => jsonResponse({ balance: 7.5 }),
      async () => {
        const host = mockHost({
          settings: settingsFor(file),
          storage: { history: 'garbage' }
        })
        const mounted = await mountWorker(worker, { host })
        try {
          await waitFor(
            () => storedHistory(host)?.samples.length === 1,
            3000,
            'the fresh history sample'
          )
          const history = storedHistory(host)
          assert.ok(history)
          assert.equal(history.version, 1)
          assert.equal(history.samples[0].balance, 7.5)
          assert.deepEqual(mounted.refusals, [])
        } finally {
          await mounted.deactivate()
        }
      }
    )
  })
})

test('logs history storage failures without breaking the status bar', async () => {
  await withTempConfig(openCodeConfig('sk-test'), async (file) => {
    await withFetch(
      () => jsonResponse({ balance: 150 }),
      async () => {
        const host = mockHost({ settings: settingsFor(file) })
        host.respond('storage.get', () => {
          throw hostError('action_failed', 'storage unavailable')
        })
        const mounted = await mountWorker(worker, { host })
        try {
          const update = await waitForStatus(host, (item) => item.text === 'ProxyAPI: 150,00 ₽')
          assert.equal(update.tone, 'success')
          await waitFor(
            () => mounted.logs.some((line) => line.includes('history update failed')),
            2000,
            'the history failure log'
          )
          assert.ok(mounted.logs.some((line) => line.includes('storage unavailable')))

          const result = await mounted.command(worker.REFRESH_COMMAND)
          assert.match(String(result), /150,00 ₽/)
          assert.equal(
            mounted.logs.filter((line) => line.includes('history update failed')).length,
            1
          )
          assert.deepEqual(mounted.refusals, [])
        } finally {
          await mounted.deactivate()
        }
      }
    )
  })
})

test('the last status update after a failed command is still an error state', async () => {
  await withTempConfig(openCodeConfig('sk-test'), async (file) => {
    await withFetch(
      () => jsonResponse({ balance: 'not a number' }),
      async () => {
        const host = mockHost({ settings: settingsFor(file) })
        const mounted = await mountWorker(worker, { host })
        try {
          const update = await waitForStatus(host, (item) => item.text === 'ProxyAPI: ошибка')
          assert.equal(update.tone, 'danger')
          assert.match(update.tooltip ?? '', /поле balance/)
          assert.equal(lastStatus(host).text, 'ProxyAPI: ошибка')
          assert.deepEqual(mounted.refusals, [])
        } finally {
          await mounted.deactivate()
        }
      }
    )
  })
})
