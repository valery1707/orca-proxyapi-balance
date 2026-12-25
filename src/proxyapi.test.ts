import { assert, test } from 'orca/testing'
import { deriveBalanceUrl, fetchBalance, ProxyApiError } from './proxyapi'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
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

test('derives the balance URL from baseURL and supports an override', () => {
  assert.equal(
    deriveBalanceUrl('https://api.proxyapi.ru/v1'),
    'https://api.proxyapi.ru/proxyapi/balance'
  )
  assert.equal(
    deriveBalanceUrl('https://gateway.example.test/openai/v1', 'https://gateway.example.test/custom/balance'),
    'https://gateway.example.test/custom/balance'
  )
  assert.throws(
    () => deriveBalanceUrl('not a url'),
    (error: unknown) => error instanceof ProxyApiError && error.code === 'config'
  )
})

test('requests the balance with the bearer token and parses the budget', async () => {
  let seenUrl = ''
  let seenInit: RequestInit | undefined

  const snapshot = await fetchBalance({
    baseURL: 'https://api.proxyapi.ru/v1',
    apiKey: 'secret-key',
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, init) => {
      seenUrl = url
      seenInit = init
      return jsonResponse({ balance: 37.66, budget: { limit: 50, used: 12.34 } })
    }
  })

  assert.equal(seenUrl, 'https://api.proxyapi.ru/proxyapi/balance')
  assert.equal(seenInit?.method, 'GET')
  const headers = new Headers(seenInit?.headers)
  assert.equal(headers.get('authorization'), 'Bearer secret-key')
  assert.equal(headers.get('accept'), 'application/json')
  assert.deepEqual(snapshot, {
    balance: 37.66,
    budget: { limit: 50, used: 12.34 },
    fetchedAt: 1_700_000_000_000,
    sourceUrl: 'https://api.proxyapi.ru/proxyapi/balance'
  })
})

test('uses an explicit balance URL override', async () => {
  let seenUrl = ''
  await fetchBalance({
    baseURL: 'https://api.proxyapi.ru/v1',
    balanceUrl: 'https://proxy.example.test/balance',
    apiKey: 'secret-key',
    fetchImpl: async (url) => {
      seenUrl = url
      return jsonResponse({ balance: 1 })
    }
  })
  assert.equal(seenUrl, 'https://proxy.example.test/balance')
})

test('maps HTTP errors to clear messages', async () => {
  const options = {
    baseURL: 'https://api.proxyapi.ru/v1',
    apiKey: 'secret-key'
  }

  await expectProxyApiError(
    () => fetchBalance({ ...options, fetchImpl: async () => jsonResponse({}, 401) }),
    'auth',
    /HTTP 401/
  )
  await expectProxyApiError(
    () => fetchBalance({ ...options, fetchImpl: async () => jsonResponse({}, 403) }),
    'auth',
    /Запрос баланса/
  )
  await expectProxyApiError(
    () => fetchBalance({ ...options, fetchImpl: async () => jsonResponse({}, 429) }),
    'rate_limited',
    /HTTP 429/
  )
  await expectProxyApiError(
    () =>
      fetchBalance({
        ...options,
        fetchImpl: async () => jsonResponse({ error: { message: 'upstream failed' } }, 502)
      }),
    'http',
    /HTTP 502: upstream failed/
  )
})

test('rejects malformed responses', async () => {
  const options = {
    baseURL: 'https://api.proxyapi.ru/v1',
    apiKey: 'secret-key'
  }

  await expectProxyApiError(
    () => fetchBalance({ ...options, fetchImpl: async () => new Response('not json', { status: 200 }) }),
    'invalid_response'
  )
  await expectProxyApiError(
    () => fetchBalance({ ...options, fetchImpl: async () => jsonResponse({ balance: '12' }) }),
    'invalid_response'
  )
  await expectProxyApiError(
    () =>
      fetchBalance({
        ...options,
        fetchImpl: async () => jsonResponse({ balance: 1, budget: { limit: 10 } })
      }),
    'invalid_response'
  )
})

test('maps network failures, timeouts and cancellation', async () => {
  const options = {
    baseURL: 'https://api.proxyapi.ru/v1',
    apiKey: 'secret-key'
  }

  await expectProxyApiError(
    () =>
      fetchBalance({
        ...options,
        fetchImpl: async () => {
          throw new TypeError('fetch failed')
        }
      }),
    'network',
    /fetch failed/
  )

  const hangingFetch = (_url: string, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted) {
        reject(new Error('aborted'))
        return
      }
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })

  await expectProxyApiError(
    () => fetchBalance({ ...options, timeoutMs: 20, fetchImpl: hangingFetch }),
    'timeout'
  )

  const controller = new AbortController()
  controller.abort()
  await expectProxyApiError(
    () => fetchBalance({ ...options, signal: controller.signal, fetchImpl: hangingFetch }),
    'aborted'
  )
})
