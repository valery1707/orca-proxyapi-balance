import { assert, test } from 'orca/testing'
import {
  appendSample,
  createEmptyHistory,
  HISTORY_MAX_AGE_MS,
  HISTORY_MAX_SAMPLES,
  HISTORY_VERSION,
  parseHistory,
  sampleFromSnapshot,
  type HistoryData,
  type HistorySample
} from './history'

function sample(at: number, balance: number, budget?: { limit: number; used: number }): HistorySample {
  return budget ? { at, balance, budget } : { at, balance }
}

test('parses missing, malformed and empty values into an empty history', () => {
  const empty = { version: HISTORY_VERSION, samples: [] }
  assert.deepEqual(parseHistory(null), empty)
  assert.deepEqual(parseHistory(undefined), empty)
  assert.deepEqual(parseHistory('garbage'), empty)
  assert.deepEqual(parseHistory({ version: 1 }), empty)
  assert.deepEqual(parseHistory({ version: 1, samples: [] }), empty)
  assert.deepEqual(parseHistory({ version: 1, samples: [{ at: 'x', balance: 1 }] }), empty)
})

test('normalizes samples: drops invalid ones, sorts by time and dedupes timestamps', () => {
  const parsed = parseHistory({
    version: 1,
    samples: [
      { at: 300, balance: 3 },
      { at: 100, balance: 1, budget: { limit: 10, used: 9 } },
      { at: 200, balance: 'broken' },
      { at: 200, balance: 2, budget: { limit: 10 } },
      { at: Number.NaN, balance: 5 },
      { at: 300, balance: 33, extra: 'ignored' },
      { at: -1, balance: 4 },
      'nope'
    ]
  })

  assert.deepEqual(parsed, {
    version: 1,
    samples: [
      { at: 100, balance: 1, budget: { limit: 10, used: 9 } },
      { at: 200, balance: 2 },
      { at: 300, balance: 33 }
    ]
  })
})

test('migrates legacy bare arrays and objects with a missing or unknown version', () => {
  assert.deepEqual(parseHistory([{ at: 10, balance: 1 }]), {
    version: 1,
    samples: [{ at: 10, balance: 1 }]
  })
  assert.deepEqual(parseHistory({ samples: [{ at: 20, balance: 2 }] }), {
    version: 1,
    samples: [{ at: 20, balance: 2 }]
  })
  assert.deepEqual(parseHistory({ version: 2, samples: [{ at: 30, balance: 3 }] }), {
    version: 1,
    samples: [{ at: 30, balance: 3 }]
  })
})

test('builds a sample from a snapshot without internal fields', () => {
  const built = sampleFromSnapshot({
    balance: 12.5,
    budget: { limit: 100, used: 87.5 },
    fetchedAt: 1_700_000_000_000,
    sourceUrl: 'https://api.proxyapi.ru/proxyapi/balance'
  })
  assert.deepEqual(built, {
    at: 1_700_000_000_000,
    balance: 12.5,
    budget: { limit: 100, used: 87.5 }
  })
})

test('appends samples in order without mutating the input history', () => {
  const first = appendSample(createEmptyHistory(), sample(1000, 10))
  assert.deepEqual(first, { version: 1, samples: [sample(1000, 10)] })

  const second = appendSample(first, sample(2000, 20, { limit: 50, used: 30 }))
  assert.deepEqual(second.samples, [sample(1000, 10), sample(2000, 20, { limit: 50, used: 30 })])
  assert.deepEqual(first.samples, [sample(1000, 10)])
})

test('replaces the newest sample at the same timestamp and ignores older or invalid ones', () => {
  const history: HistoryData = {
    version: 1,
    samples: [sample(1000, 10), sample(2000, 20)]
  }

  assert.deepEqual(appendSample(history, sample(2000, 25)).samples, [
    sample(1000, 10),
    sample(2000, 25)
  ])

  const older = appendSample(history, sample(1500, 15))
  assert.equal(older, history)
  assert.deepEqual(older.samples, history.samples)
  assert.equal(appendSample(history, sample(Number.NaN, 1)), history)
  assert.equal(appendSample(history, sample(3000, Number.POSITIVE_INFINITY)), history)
})

test('prunes samples by count, keeping the newest ones', () => {
  let history = createEmptyHistory()
  for (let index = 0; index < 5; index++) {
    history = appendSample(history, sample(1000 + index, index), {
      maxSamples: 3,
      maxAgeMs: HISTORY_MAX_AGE_MS
    })
  }
  assert.deepEqual(
    history.samples.map((item) => item.at),
    [1002, 1003, 1004]
  )

  assert.deepEqual(
    appendSample(history, sample(2000, 1), { maxSamples: 0, maxAgeMs: HISTORY_MAX_AGE_MS }).samples,
    []
  )
})

test('prunes samples by age relative to the newest sample, keeping the cutoff boundary', () => {
  const history: HistoryData = {
    version: 1,
    samples: [sample(1000, 1), sample(2000, 2), sample(3000, 3)]
  }
  const pruned = appendSample(history, sample(4000, 4), { maxSamples: 100, maxAgeMs: 2000 })
  assert.deepEqual(
    pruned.samples.map((item) => item.at),
    [2000, 3000, 4000]
  )

  const boundary = appendSample(history, sample(3000, 3), { maxSamples: 100, maxAgeMs: 1000 })
  assert.deepEqual(
    boundary.samples.map((item) => item.at),
    [2000, 3000]
  )
})

test('uses defaults that bound history by both count and age', () => {
  let history = createEmptyHistory()
  for (let index = 0; index < 4; index++) {
    history = appendSample(history, sample(index * 1000, index))
  }
  assert.equal(history.samples.length, 4)

  const full: HistoryData = {
    version: 1,
    samples: Array.from({ length: HISTORY_MAX_SAMPLES }, (_, index) => sample(index + 1, index))
  }
  const appended = appendSample(full, sample(HISTORY_MAX_SAMPLES + 1, 1))
  assert.equal(appended.samples.length, HISTORY_MAX_SAMPLES)
  assert.equal(appended.samples[0].at, 2)

  const old: HistoryData = {
    version: 1,
    samples: [sample(1000, 1), sample(1000 + HISTORY_MAX_AGE_MS + 1, 2)]
  }
  const aged = appendSample(old, sample(1000 + HISTORY_MAX_AGE_MS + 2, 3))
  assert.deepEqual(
    aged.samples.map((item) => item.at),
    [1000 + HISTORY_MAX_AGE_MS + 1, 1000 + HISTORY_MAX_AGE_MS + 2]
  )
})
