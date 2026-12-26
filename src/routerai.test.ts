import { assert, test } from 'orca/testing'
import { BalanceFetchError } from './http'
import { routerAiAdapter } from './routerai'

const API_KEY = 'routerai-secret-key-987654'

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } })
}

test('matches provider key and RouterAI hosts', () => {
  assert.equal(routerAiAdapter.id, 'routerai')
  assert.equal(routerAiAdapter.displayName, 'RouterAI')
  assert.equal(routerAiAdapter.defaultCurrency, 'RUB')
  assert.ok(routerAiAdapter.matchesProvider('RouterAI'))
  assert.ok(routerAiAdapter.matchesProvider('my-router', 'https://routerai.ru/api/v1'))
  assert.ok(routerAiAdapter.matchesProvider('api', 'https://sub.routerai.ru/api/v1'))
  assert.ok(!routerAiAdapter.matchesProvider('proxyapi', 'https://api.proxyapi.ru/v1'))
  assert.ok(!routerAiAdapter.matchesProvider('evil', 'https://routerai.ru.evil.example/v1'))
})

test('derives /credits URL from various baseURL shapes', () => {
  assert.equal(routerAiAdapter.resolveBalanceUrl('https://routerai.ru/api/v1'), 'https://routerai.ru/api/v1/credits')
  assert.equal(routerAiAdapter.resolveBalanceUrl('https://routerai.ru/api/v1/'), 'https://routerai.ru/api/v1/credits')
  assert.equal(routerAiAdapter.resolveBalanceUrl('https://routerai.ru/api'), 'https://routerai.ru/api/v1/credits')
  assert.equal(routerAiAdapter.resolveBalanceUrl('https://routerai.ru'), 'https://routerai.ru/api/v1/credits')
  assert.equal(routerAiAdapter.resolveBalanceUrl('https://routerai.ru/'), 'https://routerai.ru/api/v1/credits')
  assert.equal(routerAiAdapter.resolveBalanceUrl('https://routerai.ru/custom'), 'https://routerai.ru/custom/v1/credits')
  assert.equal(
    routerAiAdapter.resolveBalanceUrl('https://routerai.ru/api/v1', 'https://proxy.corp/credits'),
    'https://proxy.corp/credits'
  )
  assert.throws(
    () => routerAiAdapter.resolveBalanceUrl('ftp://routerai.ru/api/v1'),
    (error: unknown) => error instanceof BalanceFetchError
  )
})

test('fetches data.credits with exact decimal precision and RUB currency', async () => {
  let calledUrl = ''
  const result = await routerAiAdapter.fetchBalance({
    baseURL: 'https://routerai.ru/api/v1',
    apiKey: API_KEY,
    fetchImpl: async (input, init) => {
      calledUrl = String(input)
      assert.equal((init?.headers as Record<string, string>)?.Authorization, `Bearer ${API_KEY}`)
      return jsonResponse('{"data":{"credits":1234.567890123456789}}')
    },
    now: () => 999_111
  })
  assert.equal(calledUrl, 'https://routerai.ru/api/v1/credits')
  assert.equal(result.balance, '1234.567890123456789')
  assert.equal(result.currency, 'RUB')
  assert.equal(result.budget, undefined)
  assert.equal(result.fetchedAt, 999_111)
  assert.equal(result.sourceUrl, 'https://routerai.ru/api/v1/credits')
})

test('reports RouterAI invalid responses and auth errors in Russian', async () => {
  for (const body of ['nope', '{}', '{"data":{}}', '{"data":{"credits":"NaN"}}', '{"data":null}']) {
    try {
      await routerAiAdapter.fetchBalance({
        baseURL: 'https://routerai.ru/api/v1',
        apiKey: API_KEY,
        fetchImpl: async () => jsonResponse(body)
      })
      assert.fail('expected BalanceFetchError')
    } catch (error) {
      assert.ok(error instanceof BalanceFetchError)
      assert.equal(error.code, 'invalid_response')
      assert.ok(error.message.includes('RouterAI'))
    }
  }

  try {
    await routerAiAdapter.fetchBalance({
      baseURL: 'https://routerai.ru/api/v1',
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
  const spend = routerAiAdapter.computeSpend.bind(routerAiAdapter)
  assert.equal(
    spend(
      { balance: '1000.0000000000000005', currency: 'RUB', budgetLimit: null, budgetUsed: null },
      { balance: '900.5', currency: 'RUB', budgetLimit: null, budgetUsed: null }
    ),
    '99.5000000000000005'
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
