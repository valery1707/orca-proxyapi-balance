import { assert, test } from 'orca/testing'
import {
  deriveBalanceUrl,
  fetchBalance,
  ProxyApiError,
  proxyApiAdapter
} from './proxyapi'

const API_KEY = 'sk-super-secret-key-12345'
const BASE_URL = 'https://api.proxyapi.ru/v1'

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } })
}

async function expectProxyApiError(
  action: () => Promise<unknown>,
  code: ProxyApiError['code'],
  pattern?: RegExp
): Promise<ProxyApiError> {
  try {
    await action()
    assert.fail(`expected ProxyApiError(${code})`)
  } catch (error) {
    assert.ok(error instanceof ProxyApiError, `expected ProxyApiError, got ${String(error)}`)
    assert.equal(error.code, code)
    if (pattern) assert.match(error.message, pattern)
    return error
  }
}

test('derives the balance URL from baseURL origin and supports http(s) override', () => {
  assert.equal(deriveBalanceUrl('https://api.proxyapi.ru/v1'), 'https://api.proxyapi.ru/proxyapi/balance')
  assert.equal(deriveBalanceUrl('http://localhost:8080/openai/v1/'), 'http://localhost:8080/proxyapi/balance')
  assert.equal(
    deriveBalanceUrl(BASE_URL, '  https://gateway.example.com/custom/balance  '),
    'https://gateway.example.com/custom/balance'
  )
  assert.equal(proxyApiAdapter.id, 'proxyapi')
  assert.ok(proxyApiAdapter.matchesProvider('ProxyAPI'))
  assert.ok(proxyApiAdapter.matchesProvider('corp-proxy', 'https://api.proxyapi.ru/v1'))
  assert.ok(!proxyApiAdapter.matchesProvider('openai', 'https://api.openai.com/v1'))
})

test('rejects non-http URLs and non-http baseURL', async () => {
  await expectProxyApiError(
    () => fetchBalance({ baseURL: BASE_URL, apiKey: API_KEY, balanceUrl: 'ftp://example.com/balance' }),
    'config'
  )
  await expectProxyApiError(
    () => fetchBalance({ baseURL: 'not a url', apiKey: API_KEY }),
    'config'
  )
})

test('reads exact decimal balance and budget without float rounding loss', async () => {
  let calledUrl = ''
  let authHeader = ''
  const result = await fetchBalance({
    baseURL: BASE_URL,
    apiKey: API_KEY,
    fetchImpl: async (input, init) => {
      calledUrl = String(input)
      authHeader = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '')
      return jsonResponse(
        '{"balance": 287.98776037880001, "budget": {"limit": 1000.0000000000000001, "used": 712.01223962119999}}'
      )
    },
    now: () => 123_456
  })
  assert.equal(calledUrl, 'https://api.proxyapi.ru/proxyapi/balance')
  assert.equal(authHeader, `Bearer ${API_KEY}`)
  assert.equal(result.balance, '287.98776037880001')
  assert.equal(result.currency, 'RUB')
  assert.deepEqual(result.budget, { limit: '1000.0000000000000001', used: '712.01223962119999' })
  assert.equal(result.fetchedAt, 123_456)
  assert.equal(result.sourceUrl, 'https://api.proxyapi.ru/proxyapi/balance')
})

test('accepts numeric string balance and null/missing budget, rejects malformed fields', async () => {
  const stringBalance = await fetchBalance({
    baseURL: BASE_URL,
    apiKey: API_KEY,
    fetchImpl: async () => jsonResponse('{"balance": "1234.567890123456789", "budget": null}')
  })
  assert.equal(stringBalance.balance, '1234.567890123456789')
  assert.equal(stringBalance.budget, undefined)

  const noBudget = await fetchBalance({
    baseURL: BASE_URL,
    apiKey: API_KEY,
    fetchImpl: async () => jsonResponse('{"balance": 10}')
  })
  assert.equal(noBudget.balance, '10')

  for (const bad of [
    'not json',
    '[1,2]',
    '{"budget":{"limit":1,"used":0}}',
    '{"balance":"abc"}',
    '{"balance":100,"budget":{"limit":"oops","used":1}}',
    '{"balance":100,"budget":"bad"}'
  ]) {
    await expectProxyApiError(
      () => fetchBalance({ baseURL: BASE_URL, apiKey: API_KEY, fetchImpl: async () => jsonResponse(bad) }),
      'invalid_response'
    )
  }
})

test('maps HTTP errors and scrubs API key from server details', async () => {
  const cases: Array<[number, ProxyApiError['code']]> = [
    [401, 'auth'],
    [403, 'auth'],
    [429, 'rate_limited'],
    [500, 'http']
  ]
  for (const [status, code] of cases) {
    const err = await expectProxyApiError(
      () =>
        fetchBalance({
          baseURL: BASE_URL,
          apiKey: API_KEY,
          fetchImpl: async () =>
            jsonResponse(`{"error":{"message":"Rejected token ${API_KEY}, please rotate"}}`, status)
        }),
      code,
      new RegExp(String(status))
    )
    assert.ok(!err.message.includes(API_KEY), `key leaked in message: ${err.message}`)
    assert.ok(err.message.includes('***'))
  }
})

test('classifies network failures, timeouts and external aborts without leaking key', async () => {
  await expectProxyApiError(
    () =>
      fetchBalance({
        baseURL: BASE_URL,
        apiKey: API_KEY,
        fetchImpl: async () => {
          throw new Error(`connect ECONNREFUSED while using ${API_KEY}`)
        }
      }),
    'network',
    /\*\*\*/
  )

  await expectProxyApiError(
    () =>
      fetchBalance({
        baseURL: BASE_URL,
        apiKey: API_KEY,
        timeoutMs: 20,
        fetchImpl: (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
      }),
    'timeout'
  )

  const controller = new AbortController()
  controller.abort()
  await expectProxyApiError(
    () =>
      fetchBalance({
        baseURL: BASE_URL,
        apiKey: API_KEY,
        signal: controller.signal,
        fetchImpl: async () => jsonResponse('{"balance":1}')
      }),
    'aborted'
  )
})

test('computes spend from budget.used delta with balance-drop fallback', () => {
  const spend = proxyApiAdapter.computeSpend.bind(proxyApiAdapter)
  assert.equal(
    spend(
      { balance: '900', currency: 'RUB', budgetLimit: '1000', budgetUsed: '100.0000000000000001' },
      { balance: '880', currency: 'RUB', budgetLimit: '1000', budgetUsed: '110.0000000000000003' }
    ),
    '10.0000000000000002'
  )
  // Budget reset (used went down) -> balance drop.
  assert.equal(
    spend(
      { balance: '500', currency: 'RUB', budgetLimit: '1000', budgetUsed: '990' },
      { balance: '480', currency: 'RUB', budgetLimit: '1000', budgetUsed: '0' }
    ),
    '20'
  )
  // Top-up without budget -> zero spend, never negative.
  assert.equal(
    spend(
      { balance: '100', currency: 'RUB', budgetLimit: null, budgetUsed: null },
      { balance: '250', currency: 'RUB', budgetLimit: null, budgetUsed: null }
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
