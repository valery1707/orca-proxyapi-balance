import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assert,
  hostError,
  mockHost,
  mount,
  mountWorker,
  test,
  type MockRequests,
  type TestPanel
} from 'orca/testing'
import type {
  BalanceSnapshotView,
  HistoryEntryView,
  HistoryPageView,
  HistorySourceItem,
  SourceCardView
} from './bridge'
import * as panelModule from './panel'
import * as workerModule from './worker'

const TABLE_QUERY = { type: 'Table' }
const TABS_QUERY = { type: 'Tabs', label: 'Разделы LLM Balance' }
const FILTER_QUERY = { type: 'Select', label: 'Источник истории' }

function makeCard(overrides: Partial<SourceCardView> = {}): SourceCardView {
  return {
    sourceId: 'proxyapi:proxyapi',
    adapterId: 'proxyapi',
    providerKey: 'proxyapi',
    title: 'ProxyAPI',
    label: 'ProxyAPI',
    tone: 'success',
    statusText: 'Норма',
    balanceText: '287,99 ₽',
    isStale: false,
    budgetText: '712,01 ₽ / 1 000,00 ₽',
    currency: 'RUB',
    sourceUrl: 'https://api.proxyapi.ru/proxyapi/balance',
    errorMessage: null,
    updatedText: '02.01.2026 10:00:00',
    fetchedAt: Date.UTC(2026, 0, 2, 10, 0, 0),
    spend1hText: '10,50 ₽',
    spend24hText: '25,00 ₽',
    spend7dText: '100,00 ₽',
    subscription: null,
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<BalanceSnapshotView> = {}): BalanceSnapshotView {
  return {
    generatedAt: Date.UTC(2026, 0, 2, 10, 0, 5),
    refreshing: false,
    configPath: '/tmp/opencode.json',
    sources: [makeCard()],
    problems: [],
    historyAvailable: true,
    historyError: null,
    ...overrides
  }
}

function makeEntry(
  sourceId: string,
  sourceTitle: string,
  index: number,
  baseTime: number,
  overrides: Partial<HistoryEntryView> = {}
): HistoryEntryView {
  const fetchedAt = baseTime - index * 60_000
  const whole = 1000 + index
  return {
    key: `${sourceId}@${fetchedAt}`,
    sourceId,
    sourceTitle,
    fetchedAt,
    timeText: '02.01.2026 10:00:00',
    balanceText: `${whole},12 ₽`,
    budgetText: '10,00 ₽ / 100,00 ₽',
    spendText: index === 0 ? '—' : '1,50 ₽',
    balance: `${whole}.123456789012345678`,
    currency: 'RUB',
    budgetLimit: '100.00000000000000001',
    budgetUsed: `${whole}.00000000000000002`,
    spend: index === 0 ? null : '1.5000000000000000001',
    ...overrides
  }
}

function makePage(entries: HistoryEntryView[], total: number, offset: number, limit: number): HistoryPageView {
  return {
    entries,
    total,
    offset,
    limit,
    hasMore: offset + entries.length < total,
    error: null
  }
}

function keyValueItems(view: TestPanel, index = 0): Array<{ label: string; value: string }> {
  const kv = view.findAll({ type: 'KeyValue' })[index]
  return (kv?.props.items as Array<{ label: string; value: string }> | undefined) ?? []
}

function tableRows(view: TestPanel): Array<{ key: string; cells: Record<string, string> }> {
  return (
    (view.find({ type: 'Table' })?.props.rows as
      | Array<{ key: string; cells: Record<string, string> }>
      | undefined) ?? []
  )
}

function assertCleanView(view: { errors: readonly unknown[]; warnings: readonly string[]; refusals: readonly unknown[] }): void {
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
}

test('renders overview cards, budget, stale badge, problems and history warnings; refreshes and handles snapshot events', async () => {
  const initial = makeSnapshot({
    sources: [
      makeCard(),
      makeCard({
        sourceId: 'routerai:routerai',
        adapterId: 'routerai',
        providerKey: 'routerai',
        title: 'RouterAI',
        label: 'RouterAI',
        tone: 'danger',
        statusText: 'Ошибка (старые данные)',
        balanceText: '1 234,57 ₽',
        isStale: true,
        budgetText: null,
        errorMessage: 'RouterAI вернул ошибку HTTP 500',
        spend1hText: null
      })
    ],
    problems: ['Строка «unknown:x» в sources: неизвестный адаптер «unknown».'],
    historyAvailable: false,
    historyError: 'SQLite временно недоступна (тест)'
  })

  let refreshCount = 0
  const requests: MockRequests = {
    'llm-balance.getSnapshot': initial,
    'llm-balance.refresh': () => {
      refreshCount++
      return makeSnapshot({
        sources: [makeCard({ balanceText: '300,00 ₽' })]
      })
    },
    'llm-balance.history': (input) => {
      const limit = input?.limit ?? 50
      const offset = input?.offset ?? 0
      return makePage([], 0, offset, limit)
    },
    'llm-balance.sources': [
      { sourceId: 'proxyapi:proxyapi', title: 'ProxyAPI', adapterId: 'proxyapi', samplesCount: 1 }
    ] satisfies HistorySourceItem[]
  }

  const host = mockHost({ requests })
  const view = await mount(panelModule, { host })
  try {
    assert.ok(view.find({ type: 'Heading', text: 'LLM Balance' }))
    assert.ok(view.find({ text: '287,99 ₽' }))
    assert.ok(view.find({ text: '1 234,57 ₽' }))
    assert.ok(view.find({ text: 'Ошибка (старые данные)' }))
    assert.ok(view.find({ text: 'RouterAI вернул ошибку HTTP 500' }))
    const kv0 = keyValueItems(view, 0)
    assert.ok(
      kv0.some((item) => item.label === 'Бюджет (исп. / лимит)' && item.value === '712,01 ₽ / 1 000,00 ₽')
    )
    assert.ok(kv0.some((item) => item.label === 'Расход за 1 ч' && item.value === '10,50 ₽'))
    const kv1 = keyValueItems(view, 1)
    assert.ok(kv1.some((item) => item.label === 'Расход за 1 ч' && item.value === '—'))

    const calloutTexts = view.findAll({ type: 'Callout' }).map((c) => c.text)
    assert.ok(calloutTexts.some((t) => t.includes('Замечания к источникам') && t.includes('unknown')))
    assert.ok(calloutTexts.some((t) => t.includes('История SQLite недоступна') && t.includes('тест')))

    await view.press({ type: 'Button', text: 'Обновить' })
    assert.equal(refreshCount, 1)
    assert.ok(view.find({ text: '300,00 ₽' }))
    assert.ok(!view.find({ text: '287,99 ₽' }))

    await view.post(
      'llm-balance.snapshot',
      makeSnapshot({ sources: [makeCard({ balanceText: '500,50 ₽' })] })
    )
    assert.ok(view.find({ text: '500,50 ₽' }))
    assert.ok(
      !view.findAll({ type: 'Callout' }).some((c) => c.text.includes('Замечания к источникам'))
    )

    assertCleanView(view)
    assert.deepEqual(host.refusals, [])
  } finally {
    await view.unmount()
  }
})

test('navigates history tab, paginates, filters by source and clears in two steps with cancel/confirm', async () => {
  const base = Date.UTC(2026, 0, 2, 12, 0, 0)
  const entriesA = Array.from({ length: 120 }, (_, i) =>
    makeEntry('proxyapi:proxyapi', 'ProxyAPI', i, base - i * 1000)
  )
  const entriesB = Array.from({ length: 3 }, (_, i) =>
    makeEntry('routerai:routerai', 'RouterAI', i, base - i * 1000)
  )

  const historyCalls: Array<{ sourceId?: string; limit?: number; offset?: number }> = []
  const clearCalls: Array<{ sourceId?: string }> = []
  let refreshCalls = 0

  const allEntries = (): HistoryEntryView[] =>
    [...entriesA, ...entriesB].sort((a, b) => b.fetchedAt - a.fetchedAt || a.sourceId.localeCompare(b.sourceId))

  const requests: MockRequests = {
    'llm-balance.getSnapshot': makeSnapshot(),
    'llm-balance.refresh': () => {
      refreshCalls++
      return makeSnapshot()
    },
    'llm-balance.sources': (): HistorySourceItem[] => [
      { sourceId: 'proxyapi:proxyapi', title: 'ProxyAPI', adapterId: 'proxyapi', samplesCount: entriesA.length },
      { sourceId: 'routerai:routerai', title: 'RouterAI', adapterId: 'routerai', samplesCount: entriesB.length }
    ],
    'llm-balance.history': (input) => {
      const req = input ?? {}
      historyCalls.push(req)
      const limit = req.limit ?? 50
      const offset = req.offset ?? 0
      const filtered = !req.sourceId
        ? allEntries()
        : req.sourceId === 'proxyapi:proxyapi'
          ? entriesA
          : req.sourceId === 'routerai:routerai'
            ? entriesB
            : []
      return makePage(filtered.slice(offset, offset + limit), filtered.length, offset, limit)
    },
    'llm-balance.clearHistory': (input) => {
      const req = input ?? {}
      clearCalls.push(req)
      if (req.sourceId === 'proxyapi:proxyapi') {
        const deleted = entriesA.length > 0 ? 1 : 0
        entriesA.length = 0
        return { deleted }
      }
      if (req.sourceId === 'routerai:routerai') {
        const deleted = entriesB.length > 0 ? 1 : 0
        entriesB.length = 0
        return { deleted }
      }
      const deleted = (entriesA.length > 0 ? 1 : 0) + (entriesB.length > 0 ? 1 : 0)
      entriesA.length = 0
      entriesB.length = 0
      return { deleted }
    }
  }

  const host = mockHost({ requests })
  const view = await mount(panelModule, { host })
  try {
    await view.select(TABS_QUERY, 'history')
    assert.equal(view.valueOf(TABS_QUERY), 'history')
    assert.equal(view.persisted.plugin['llm-balance.tab'], 'history')

    assert.deepEqual(view.columnsOf(TABLE_QUERY), ['time', 'source', 'balance', 'spend', 'budget'])
    assert.equal(view.rowsOf(TABLE_QUERY).length, 50)
    assert.ok(view.find({ text: 'Записей на странице: 50 из 123 (смещение 0)' }))
    assert.equal(view.find({ type: 'Button', text: 'Новее' })?.disabled, true)
    assert.equal(view.find({ type: 'Button', text: 'Раньше' })?.disabled, false)

    // Next page (older entries).
    await view.press({ type: 'Button', text: 'Раньше' })
    assert.ok(view.find({ text: 'Записей на странице: 50 из 123 (смещение 50)' }))
    assert.equal(view.rowsOf(TABLE_QUERY)[0], allEntries()[50]?.key)
    assert.equal(historyCalls[historyCalls.length - 1]?.offset, 50)

    // Third page has 23 rows.
    await view.press({ type: 'Button', text: 'Раньше' })
    assert.ok(view.find({ text: 'Записей на странице: 23 из 123 (смещение 100)' }))
    assert.equal(view.rowsOf(TABLE_QUERY).length, 23)
    assert.equal(view.find({ type: 'Button', text: 'Раньше' })?.disabled, true)

    // Back to newer page.
    await view.press({ type: 'Button', text: 'Новее' })
    assert.ok(view.find({ text: 'Записей на странице: 50 из 123 (смещение 50)' }))
    await view.press({ type: 'Button', text: 'Новее' })
    assert.ok(view.find({ text: 'Записей на странице: 50 из 123 (смещение 0)' }))

    // Filter by one source resets offset to 0.
    await view.select(FILTER_QUERY, 'routerai:routerai')
    assert.equal(view.valueOf(FILTER_QUERY), 'routerai:routerai')
    assert.equal(view.persisted.plugin['llm-balance.sourceFilter'], 'routerai:routerai')
    assert.equal(view.rowsOf(TABLE_QUERY).length, 3)
    assert.deepEqual(historyCalls[historyCalls.length - 1], {
      sourceId: 'routerai:routerai',
      limit: 50,
      offset: 0
    })

    // Step 1 then Cancel: nothing is deleted.
    await view.press({ type: 'Button', text: 'Очистить историю' })
    assert.ok(view.find({ type: 'Button', text: 'Подтвердить очистку' }))
    assert.ok(view.find({ text: 'Будет удалена история выбранного источника. Для отмены нажмите «Отмена».' }))
    await view.press({ type: 'Button', text: 'Отмена' })
    assert.ok(view.find({ type: 'Button', text: 'Очистить историю' }))
    assert.equal(clearCalls.length, 0)
    assert.equal(view.rowsOf(TABLE_QUERY).length, 3)

    // Step 1 then Confirm: clears only the selected source.
    await view.press({ type: 'Button', text: 'Очистить историю' })
    await view.press({ type: 'Button', text: 'Подтвердить очистку' })
    assert.deepEqual(clearCalls, [{ sourceId: 'routerai:routerai' }])
    assert.equal(view.rowsOf(TABLE_QUERY).length, 0)
    assert.ok(view.find({ text: 'История очищена. Удалено источников: 1.' }))
    assert.equal(refreshCalls, 0, 'clearing history does not auto-trigger network refresh')

    // Switch to "all sources" sentinel and clear everything.
    await view.select(FILTER_QUERY, 'all')
    assert.equal(view.rowsOf(TABLE_QUERY).length, 50)
    await view.press({ type: 'Button', text: 'Очистить историю' })
    assert.ok(view.find({ text: 'Будет удалена история всех источников. Для отмены нажмите «Отмена».' }))
    await view.press({ type: 'Button', text: 'Подтвердить очистку' })
    assert.deepEqual(clearCalls[clearCalls.length - 1], {})
    assert.equal(view.rowsOf(TABLE_QUERY).length, 0)
    assert.ok(view.find({ text: 'История очищена. Удалено источников: 1.' }))

    assertCleanView(view)
    assert.deepEqual(host.refusals, [])
  } finally {
    await view.unmount()
  }
})

/** Minimal RFC-4180-style parser for `;`-separated CSV with CRLF and quoted cells. */
function parseCsv(text: string): string[][] {
  const input = text.startsWith('\uFEFF') ? text.slice(1) : text
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ';') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r' && input[i + 1] === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i++
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

test('exports exact unrounded decimals to CSV with BOM, semicolons, quoting, filter and multi-page loading', async () => {
  const base = Date.UTC(2026, 0, 2, 12, 0, 0)
  const trickyTitle = 'Прокси; с «кавычками» и "двойными"\nи переносом'
  const corpEntries = Array.from({ length: 520 }, (_, i) =>
    makeEntry('proxyapi:corp', i === 0 ? trickyTitle : 'Прокси', i, base, {
      balance: `${1000 + i}.12345678901234567890123`,
      spend: i === 0 ? null : `${i}.0000000000000000007`,
      budgetLimit: i % 2 === 0 ? '1000.00000000000000001' : null
    })
  )
  const otherEntries = Array.from({ length: 5 }, (_, i) =>
    makeEntry('routerai:routerai', 'RouterAI', i, base, {
      balance: `${500 + i}.999999999999999999`
    })
  )

  const exportHistoryCalls: Array<{ sourceId?: string; limit?: number; offset?: number }> = []
  const requests: MockRequests = {
    'llm-balance.getSnapshot': makeSnapshot(),
    'llm-balance.history': (input) => {
      const req = input ?? {}
      if (req.limit === 500) exportHistoryCalls.push(req)
      const limit = req.limit ?? 50
      const offset = req.offset ?? 0
      const filtered =
        req.sourceId === 'proxyapi:corp'
          ? corpEntries
          : req.sourceId === 'routerai:routerai'
            ? otherEntries
            : [...corpEntries, ...otherEntries]
      return makePage(filtered.slice(offset, offset + limit), filtered.length, offset, limit)
    },
    'llm-balance.sources': [
      { sourceId: 'proxyapi:corp', title: 'Прокси', adapterId: 'proxyapi', samplesCount: corpEntries.length }
    ]
  }

  const host = mockHost({ requests })
  const view = await mount(panelModule, { host })
  try {
    await view.select(TABS_QUERY, 'history')
    await view.select(FILTER_QUERY, 'proxyapi:corp')

    await view.press({ type: 'Button', text: 'Экспорт CSV' })

    const saved = host.callsOf('files.saveAs') as Array<{
      suggestedName?: string
      mimeType?: string
      data: string
    }>
    assert.equal(saved.length, 1)
    assert.match(saved[0]?.suggestedName ?? '', /^llm-balance-history-\d{8}-\d{6}\.csv$/)
    assert.equal(saved[0]?.mimeType, 'text/csv;charset=utf-8')

    const data = saved[0]?.data ?? ''
    assert.ok(data.startsWith('\uFEFF'), 'UTF-8 BOM for Excel')
    assert.ok(!data.includes('999999999999999999'), 'other sources excluded by current filter')

    const parsed = parseCsv(data)
    assert.equal(parsed.length, 521, 'header + 520 rows')
    assert.deepEqual(parsed[0], [
      'Источник',
      'ID источника',
      'Время (мс)',
      'Дата и время',
      'Баланс (точно)',
      'Валюта',
      'Лимит бюджета',
      'Использовано бюджета',
      'Расход за интервал (точно)'
    ])
    assert.equal(parsed[1]?.[0], trickyTitle, 'quoted title survives round-trip')
    assert.equal(parsed[1]?.[4], '1000.12345678901234567890123')
    assert.equal(parsed[1]?.[6], '1000.00000000000000001')
    assert.equal(parsed[1]?.[8], '', 'null spend exported as empty cell')
    assert.equal(parsed[2]?.[8], '1.0000000000000000007')
    assert.equal(parsed[520]?.[4], '1519.12345678901234567890123')

    // Multi-page export used pages of 500 (offsets 0 and 500) with the active filter.
    assert.equal(exportHistoryCalls.length, 2)
    assert.deepEqual(exportHistoryCalls[0], { sourceId: 'proxyapi:corp', limit: 500, offset: 0 })
    assert.deepEqual(exportHistoryCalls[1], { sourceId: 'proxyapi:corp', limit: 500, offset: 500 })
    assert.ok(view.find({ text: 'Экспортировано строк: 520.' }))

    // Cancelled dialog shows a notice and never counts as a refusal.
    host.respond('files.saveAs', { status: 'cancelled' })
    await view.press({ type: 'Button', text: 'Экспорт CSV' })
    assert.ok(view.find({ text: 'Экспорт CSV отменён.' }))

    assertCleanView(view)
    assert.deepEqual(host.refusals, [])
  } finally {
    await view.unmount()
  }
})

test('displays request failures and history page errors in callouts without throwing', async () => {
  const requests: MockRequests = {
    'llm-balance.getSnapshot': () => {
      throw hostError('unavailable', 'воркер не отвечает')
    },
    'llm-balance.history': (input) => ({
      ...makePage([], 0, input?.offset ?? 0, input?.limit ?? 50),
      error: 'SQLite locked: база занята'
    }),
    'llm-balance.sources': []
  }

  const host = mockHost({ requests })
  const view = await mount(panelModule, { host })
  try {
    assert.ok(view.find({ text: 'воркер не отвечает' }))
    await view.press({ type: 'Button', text: 'Скрыть ошибку' })
    assert.ok(!view.find({ text: 'воркер не отвечает' }))

    await view.select(TABS_QUERY, 'history')
    const callouts = view.findAll({ type: 'Callout' }).map((c) => c.text)
    assert.ok(callouts.some((t) => t.includes('Не удалось прочитать историю') && t.includes('SQLite locked')))

    assertCleanView(view)
  } finally {
    await view.unmount()
  }
})

test('integration: real worker + real panel + real SQLite on one mockHost', async () => {
  const previousUserData = process.env.ORCA_USER_DATA_PATH
  const originalFetch = globalThis.fetch
  const originalDateNow = Date.now
  const dir = await mkdtemp(join(tmpdir(), 'llm-integration-'))
  const userDataDir = join(dir, 'user-data')
  const configPath = join(dir, 'opencode.json')
  await mkdir(userDataDir, { recursive: true })
  await writeFile(
    configPath,
    JSON.stringify({
      providers: {
        proxyapi: {
          settings: { baseURL: 'https://api.proxyapi.ru/v1', apiKey: 'sk-int-proxy' }
        },
        routerai: {
          settings: { baseURL: 'https://routerai.ru/api/v1', apiKey: 'sk-int-router' }
        }
      }
    }),
    'utf8'
  )

  process.env.ORCA_USER_DATA_PATH = userDataDir
  let round = 1
  const clock = { now: Date.UTC(2026, 0, 2, 10, 0, 0) }
  Date.now = () => clock.now

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    clock.now += 1_000
    if (url === 'https://api.proxyapi.ru/proxyapi/balance') {
      return new Response(
        round === 1
          ? '{"balance":300.0000000000000001,"budget":{"limit":1000,"used":700.0000000000000001}}'
          : '{"balance":287.5,"budget":{"limit":1000,"used":712.5000000000000001}}',
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url === 'https://routerai.ru/api/v1/credits') {
      round++
      return new Response('{"data":{"credits":1234.567890123456789}}', {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    throw new Error(`Unexpected integration URL: ${url}`)
  }) as typeof fetch

  const host = mockHost({
    settings: {
      configPath,
      sources: '',
      balanceUrls: '',
      refreshIntervalSec: 3600,
      lowBalanceThreshold: 100,
      historyRetentionDays: 7,
      historyMaxSamples: 2880
    }
  })

  const w = await mountWorker(workerModule, { host })
  let view: Awaited<ReturnType<typeof mount>> | undefined
  try {
    view = await mount(panelModule, { host })
    assert.ok(view.find({ text: '300,00 ₽' }))
    assert.ok(view.find({ text: '1 234,57 ₽' }))

    // Refresh from the panel -> real worker command -> real SQLite write -> real history read.
    await view.press({ type: 'Button', text: 'Обновить' })
    await view.select(TABS_QUERY, 'history')
    assert.equal(view.rowsOf(TABLE_QUERY).length, 4)
    assert.ok(
      tableRows(view).some((row) => row.cells.spend === '12,50 ₽'),
      `exact budget.used delta from worker appears in table: ${JSON.stringify(tableRows(view))}`
    )

    // Worker -> panel event bridge (deliver posts emitted by worker into plugin.on).
    const snapshotPosts = w.posts.filter((p) => p.event === 'llm-balance.snapshot')
    assert.ok(snapshotPosts.length >= 2)
    const lastPost = snapshotPosts[snapshotPosts.length - 1]
    await view.post('llm-balance.snapshot', lastPost?.payload as BalanceSnapshotView)
    await view.select(TABS_QUERY, 'overview')
    assert.ok(view.find({ text: '287,50 ₽' }))
    await view.select(TABS_QUERY, 'history')

    // CSV export of real SQLite rows keeps 16+ digit precision from upstream.
    await view.press({ type: 'Button', text: 'Экспорт CSV' })
    const saved = host.callsOf('files.saveAs') as Array<{ data: string }>
    assert.equal(saved.length, 1)
    assert.ok(saved[0]?.data.includes('12.5000000000000001'), saved[0]?.data.slice(0, 200))
    assert.ok(saved[0]?.data.includes('1234.567890123456789'))

    // Two-step per-source clear against real SQLite.
    await view.select(FILTER_QUERY, 'routerai:routerai')
    assert.equal(view.rowsOf(TABLE_QUERY).length, 2)
    await view.press({ type: 'Button', text: 'Очистить историю' })
    await view.press({ type: 'Button', text: 'Подтвердить очистку' })
    assert.equal(view.rowsOf(TABLE_QUERY).length, 0)
    assert.ok(view.find({ text: 'История очищена. Удалено источников: 1.' }))

    await view.select(FILTER_QUERY, 'all')
    assert.equal(view.rowsOf(TABLE_QUERY).length, 2)

    assertCleanView(view)
    assert.deepEqual(w.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    if (view) await view.unmount()
    await w.deactivate()
    process.env.ORCA_USER_DATA_PATH = previousUserData
    if (previousUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
    globalThis.fetch = originalFetch
    Date.now = originalDateNow
    await rm(dir, { recursive: true, force: true })
  }
})
