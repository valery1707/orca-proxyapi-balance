import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  HistoryDb,
  resolveHistoryDbPath,
  type HistorySampleInput,
  type SpendSample
} from './history-db'
import { compareDecimal, subDecimalStrings } from './money'

function spendFor(
  _sourceId: string,
  prev: SpendSample,
  curr: SpendSample
): string | null {
  if (prev.currency !== curr.currency) return null
  if (
    prev.budgetUsed !== null &&
    curr.budgetUsed !== null &&
    compareDecimal(curr.budgetUsed, prev.budgetUsed) >= 0
  ) {
    return subDecimalStrings(curr.budgetUsed, prev.budgetUsed)
  }
  return compareDecimal(prev.balance, curr.balance) >= 0
    ? subDecimalStrings(prev.balance, curr.balance)
    : '0'
}

function sample(
  sourceId: string,
  adapterId: string,
  providerKey: string,
  fetchedAt: number,
  balance: string,
  extra: Partial<HistorySampleInput> = {}
): HistorySampleInput {
  return {
    sourceId,
    adapterId,
    providerKey,
    title: providerKey,
    fetchedAt,
    balance,
    currency: 'RUB',
    ...extra
  }
}

test('derives SQLite path inside plugins-data by pluginKey and falls back to :memory:', () => {
  const userData = resolve('/tmp/orca-user-data-test')
  assert.equal(resolveHistoryDbPath({ env: {} }), ':memory:')
  assert.equal(resolveHistoryDbPath({ env: { ORCA_USER_DATA_PATH: '   ' } }), ':memory:')

  const installedRoot = join(userData, 'plugins', 'local.llm-balance', 'abcdef123456')
  assert.equal(
    resolveHistoryDbPath({
      env: { ORCA_USER_DATA_PATH: userData },
      pluginRoot: installedRoot,
      manifestId: 'llm-balance'
    }),
    join(userData, 'plugins-data', 'local.llm-balance', 'history.sqlite')
  )

  assert.equal(
    resolveHistoryDbPath({
      env: { ORCA_USER_DATA_PATH: userData },
      pluginRoot: resolve('/tmp/some-checkout'),
      manifestId: 'llm-balance'
    }),
    join(userData, 'plugins-data', 'local.llm-balance', 'history.sqlite')
  )

  assert.equal(
    resolveHistoryDbPath({
      env: { ORCA_USER_DATA_PATH: userData },
      pluginRoot: resolve('/tmp/some-checkout'),
      manifestId: 'llm-balance',
      manifestPublisher: 'acme'
    }),
    join(userData, 'plugins-data', 'acme.llm-balance', 'history.sqlite')
  )

  assert.equal(
    resolveHistoryDbPath({
      filePath: ':memory:',
      env: { ORCA_USER_DATA_PATH: userData }
    }),
    ':memory:'
  )
})

test('persists exact decimals across reopen and computes LAG spend per source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'llm-balance-db-'))
  const file = join(dir, 'nested', 'history.sqlite')
  let db: HistoryDb | undefined
  try {
    db = new HistoryDb(file)
    db.recordSamples(
      [
        sample('proxyapi:proxyapi', 'proxyapi', 'proxyapi', 1000, '100.000000001', {
          budgetLimit: '1000',
          budgetUsed: '10.5'
        }),
        sample('proxyapi:proxyapi', 'proxyapi', 'proxyapi', 2000, '95.123456789', {
          budgetLimit: '1000',
          budgetUsed: '12.125'
        }),
        sample('proxyapi:proxyapi', 'proxyapi', 'proxyapi', 3000, '98.0000000005', {
          budgetLimit: '1000',
          budgetUsed: '13.625'
        })
      ],
      { retentionDays: 7, maxSamples: 100 }
    )
    db.recordSamples(
      [
        sample('routerai:routerai', 'routerai', 'routerai', 1500, '50.0000000001'),
        sample('routerai:routerai', 'routerai', 'routerai', 2500, '48.5')
      ],
      { retentionDays: 7, maxSamples: 100 }
    )
    db.close()
    db = new HistoryDb(file)

    const page1 = db.queryHistory({ sourceId: 'proxyapi:proxyapi', limit: 2, offset: 0 }, spendFor)
    assert.equal(page1.total, 3)
    assert.deepEqual(
      page1.entries.map((e) => [e.fetchedAt, e.balance, e.spend]),
      [
        [3000, '98.0000000005', '1.5'],
        [2000, '95.123456789', '1.625']
      ]
    )

    const page2 = db.queryHistory({ sourceId: 'proxyapi:proxyapi', limit: 2, offset: 2 }, spendFor)
    assert.equal(page2.entries.length, 1)
    assert.equal(page2.entries[0].fetchedAt, 1000)
    assert.equal(page2.entries[0].spend, null)

    // Upsert on identical (source_id, fetched_at) replaces the row without duplicating it.
    db.recordSamples(
      [
        sample('proxyapi:proxyapi', 'proxyapi', 'proxyapi', 3000, '97.5', {
          budgetLimit: '1000',
          budgetUsed: '13.125'
        })
      ],
      { retentionDays: 7, maxSamples: 100 }
    )
    const all = db.queryHistory({ limit: 10, offset: 0 }, spendFor)
    assert.equal(all.total, 5)
    const byKey = new Map(all.entries.map((e) => [`${e.sourceId}@${e.fetchedAt}`, e]))
    assert.equal(byKey.get('proxyapi:proxyapi@3000')?.balance, '97.5')
    assert.equal(byKey.get('proxyapi:proxyapi@3000')?.spend, '1')
    assert.equal(byKey.get('routerai:routerai@2500')?.spend, '1.5000000001')
    assert.equal(byKey.get('routerai:routerai@1500')?.spend, null)

    // Window sum uses the predecessor before `fromMs` for the interval ending inside the window.
    assert.deepEqual(db.sumSpendWindow('proxyapi:proxyapi', 1500, 3000, spendFor), {
      spend: '2.625',
      currency: 'RUB',
      samples: 2
    })
    assert.deepEqual(db.sumSpendWindow('proxyapi:proxyapi', 1000, 1000, spendFor), {
      spend: '0',
      currency: 'RUB',
      samples: 1
    })
    assert.deepEqual(db.sumSpendWindow('proxyapi:proxyapi', 50_000, 60_000, spendFor), {
      spend: null,
      currency: null,
      samples: 0
    })

    // Currency change breaks comparability with the previous sample.
    db.recordSamples(
      [sample('proxyapi:proxyapi', 'proxyapi', 'proxyapi', 4000, '50', { currency: 'USD' })],
      { retentionDays: 7, maxSamples: 100 }
    )
    const currencyChange = db.queryHistory({ sourceId: 'proxyapi:proxyapi', limit: 1, offset: 0 }, spendFor)
    assert.equal(currencyChange.entries[0].currency, 'USD')
    assert.equal(currencyChange.entries[0].spend, null)

    const sources = db.listSources()
    assert.equal(sources.length, 2)
    assert.deepEqual(
      sources.map((s) => s.sourceId).sort(),
      ['proxyapi:proxyapi', 'routerai:routerai']
    )
    db.close()
    db = undefined
  } finally {
    db?.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('applies retention per source and cascades deletes from sources to samples', () => {
  const db = new HistoryDb(':memory:')
  try {
    const day = 86_400_000
    db.recordSamples(
      [
        sample('a:one', 'a', 'one', day, '100'),
        sample('a:one', 'a', 'one', 5 * day, '90'),
        sample('a:one', 'a', 'one', 10 * day, '80'),
        sample('a:one', 'a', 'one', 12 * day, '70'),
        sample('b:two', 'b', 'two', 2 * day, '50')
      ],
      { retentionDays: 3, maxSamples: 3 }
    )

    const aRows = db.queryHistory({ sourceId: 'a:one', limit: 50, offset: 0 }, spendFor)
    assert.deepEqual(
      aRows.entries.map((e) => e.fetchedAt),
      [12 * day, 10 * day] // 3 newest by count -> [12d, 10d, 5d], then age < 12d-3d = 9d drops 5d
    )
    // Source B's retention is measured from B's own max timestamp, not global max.
    const bRows = db.queryHistory({ sourceId: 'b:two', limit: 50, offset: 0 }, spendFor)
    assert.equal(bRows.total, 1)

    db.recordSamples(
      [
        sample('a:one', 'a', 'one', 12 * day, '70'),
        sample('a:one', 'a', 'one', 12.5 * day, '65'),
        sample('a:one', 'a', 'one', 13 * day, '60'),
        sample('a:one', 'a', 'one', 14 * day, '55')
      ],
      { retentionDays: 30, maxSamples: 3 }
    )
    assert.deepEqual(
      db.queryHistory({ sourceId: 'a:one', limit: 50, offset: 0 }, spendFor).entries.map((e) => e.fetchedAt),
      [14 * day, 13 * day, 12.5 * day]
    )

    assert.equal(db.clearHistory('a:one'), 1)
    assert.equal(db.queryHistory({ sourceId: 'a:one', limit: 50, offset: 0 }, spendFor).total, 0)
    assert.equal(db.queryHistory({ limit: 50, offset: 0 }, spendFor).total, 1)

    assert.equal(db.clearHistory(), 1)
    assert.equal(db.listSources().length, 0)
    assert.equal(db.queryHistory({ limit: 50, offset: 0 }, spendFor).total, 0)
  } finally {
    db.close()
  }
})
