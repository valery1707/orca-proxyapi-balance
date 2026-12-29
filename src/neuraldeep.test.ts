import { assert, test } from 'orca/testing'
import { BalanceFetchError } from './http'
import { neuralDeepAdapter } from './neuraldeep'

const API_KEY = 'neuraldeep-secret-key-123456'

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } })
}

const SUBSCRIPTION_RESPONSE = JSON.stringify({
  schema: 1,
  observed_at: '2026-12-29T08:13:19Z',
  tier: 'starter',
  tier_expires_at: '2027-01-09T12:40:10.689857+00:00',
  unlimited_volume: false,
  options: [],
  bypass: false,
  fair_use: true,
  key: {
    name: 'Полина',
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
  flash: {
    pct_used: 42,
    resets_at: '2027-01-01',
    reset_in_sec: 218800,
    exhausted: false
  },
  vector: {
    session: {
      used: 0,
      limit: 80000,
      remaining: 80000,
      reset_in_sec: 2800,
      resets_at: '2026-12-29T08:59:59Z',
      window: '3h'
    },
    week: {
      used: 0,
      limit: 800000,
      remaining: 800000,
      reset_in_sec: 488801,
      resets_at: '2027-01-04T00:00:00Z',
      window: 'iso-week'
    },
    rpm_limit: 200,
    inflight_limit: 8,
    cooldown_sec: 0,
    scope: 'account'
  },
  parallel_limit: 8,
  abuse_cooldown_sec: 0,
  daily_capacity: {
    pct_used: 0.1,
    exhausted: false,
    resets_at: '2026-12-30T00:00:00+00:00'
  },
  night: {
    enabled: true,
    active: false,
    capacity_factor: 2,
    window_start_msk: 0,
    window_end_msk: 6
  },
  wallet: {
    balance_rub: 110.662699,
    spent_rub_30d: 2389.337306
  },
  kimi: {
    pct_used: 42,
    period_end: '2027-01-09T12:40:10.689857+00:00',
    days_left: 11,
    exhausted: false
  }
})

test('matches provider key and NeuralDeep hosts', () => {
  assert.equal(neuralDeepAdapter.id, 'neuraldeep')
  assert.equal(neuralDeepAdapter.displayName, 'NeuralDeep')
  assert.equal(neuralDeepAdapter.defaultCurrency, 'RUB')
  assert.ok(neuralDeepAdapter.matchesProvider('NeuralDeep'))
  assert.ok(neuralDeepAdapter.matchesProvider('api', 'https://api.neuraldeep.ru/v1'))
  assert.ok(neuralDeepAdapter.matchesProvider('sub', 'https://sub.neuraldeep.ru/v1'))
  assert.ok(!neuralDeepAdapter.matchesProvider('proxyapi', 'https://api.proxyapi.ru/v1'))
  assert.ok(!neuralDeepAdapter.matchesProvider('evil', 'https://neuraldeep.ru.evil.example/v1'))
})

test('derives /v1/limits URL and supports overrides', () => {
  assert.equal(
    neuralDeepAdapter.resolveBalanceUrl('https://api.neuraldeep.ru/v1'),
    'https://api.neuraldeep.ru/v1/limits'
  )
  assert.equal(
    neuralDeepAdapter.resolveBalanceUrl('https://api.neuraldeep.ru'),
    'https://api.neuraldeep.ru/v1/limits'
  )
  assert.equal(
    neuralDeepAdapter.resolveBalanceUrl('https://api.neuraldeep.ru/v1', 'https://proxy.corp/limits'),
    'https://proxy.corp/limits'
  )
  assert.throws(
    () => neuralDeepAdapter.resolveBalanceUrl('ftp://api.neuraldeep.ru/v1'),
    (error: unknown) => error instanceof BalanceFetchError
  )
})

test('fetches subscription limits and wallet balance from /v1/limits', async () => {
  let calledUrl = ''
  const result = await neuralDeepAdapter.fetchBalance({
    baseURL: 'https://api.neuraldeep.ru/v1',
    apiKey: API_KEY,
    fetchImpl: async (input, init) => {
      calledUrl = String(input)
      assert.equal((init?.headers as Record<string, string>)?.Authorization, `Bearer ${API_KEY}`)
      return jsonResponse(SUBSCRIPTION_RESPONSE)
    },
    now: () => 777_222
  })

  assert.equal(calledUrl, 'https://api.neuraldeep.ru/v1/limits')
  assert.equal(result.balance, '110.662699')
  assert.equal(result.currency, 'RUB')
  assert.equal(result.fetchedAt, 777_222)
  assert.equal(result.sourceUrl, 'https://api.neuraldeep.ru/v1/limits')

  const sub = result.subscription
  assert.ok(sub)
  assert.equal(sub.tier, 'starter')
  assert.equal(sub.expiresAt, Date.parse('2027-01-09T12:40:10.689857+00:00'))
  assert.equal(sub.quotas.session.used, '53')
  assert.equal(sub.quotas.session.limit, '3000')
  assert.equal(sub.quotas.session.window, '3h')
  assert.equal(sub.quotas.session.resetInSec, 2800)
  assert.equal(sub.quotas.session.resetsAt, Date.parse('2026-12-29T08:59:59Z'))
  assert.equal(sub.quotas.week.limit, '15000')
  assert.equal(sub.quotas.week.resetInSec, 488801)
  assert.equal(sub.quotas.rpm.limit, '40')
})

test('pay-as-you-go mode leaves subscription empty', async () => {
  const payg = JSON.stringify({
    key: { billing_mode: 'pay-as-you-go' },
    wallet: { balance_rub: 12.5 }
  })
  const result = await neuralDeepAdapter.fetchBalance({
    baseURL: 'https://api.neuraldeep.ru/v1',
    apiKey: API_KEY,
    fetchImpl: async () => jsonResponse(payg)
  })
  assert.equal(result.balance, '12.5')
  assert.equal(result.subscription, undefined)
})

test('reports NeuralDeep invalid responses and auth errors in Russian', async () => {
  for (const body of ['nope', '{}', '{"wallet":null}', '{"wallet":{"balance_rub":"NaN"}}']) {
    try {
      await neuralDeepAdapter.fetchBalance({
        baseURL: 'https://api.neuraldeep.ru/v1',
        apiKey: API_KEY,
        fetchImpl: async () => jsonResponse(body)
      })
      assert.fail('expected BalanceFetchError')
    } catch (error) {
      assert.ok(error instanceof BalanceFetchError)
      assert.equal(error.code, 'invalid_response')
      assert.ok(error.message.includes('NeuralDeep'))
    }
  }

  try {
    await neuralDeepAdapter.fetchBalance({
      baseURL: 'https://api.neuraldeep.ru/v1',
      apiKey: API_KEY,
      fetchImpl: async () => jsonResponse('{"error":"invalid"}', 401)
    })
    assert.fail('expected auth error')
  } catch (error) {
    assert.ok(error instanceof BalanceFetchError)
    assert.equal(error.code, 'auth')
  }
})

test('computes spend from balance drop only', () => {
  const spend = neuralDeepAdapter.computeSpend.bind(neuralDeepAdapter)
  assert.equal(
    spend(
      { balance: '110.662699', currency: 'RUB', budgetLimit: null, budgetUsed: null },
      { balance: '100.112699', currency: 'RUB', budgetLimit: null, budgetUsed: null }
    ),
    '10.55'
  )
  assert.equal(
    spend(
      { balance: '100', currency: 'RUB', budgetLimit: null, budgetUsed: null },
      { balance: '300', currency: 'RUB', budgetLimit: null, budgetUsed: null }
    ),
    '0'
  )
  assert.equal(
    spend(
      { balance: '100', currency: 'RUB', budgetLimit: null, budgetUsed: null },
      { balance: '90', currency: 'USD', budgetLimit: null, budgetUsed: null }
    ),
    null
  )
})
