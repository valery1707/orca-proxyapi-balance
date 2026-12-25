import { trustSystemCertificates } from './tls'

export type BalanceBudget = {
  limit: number
  used: number
}

export type BalanceSnapshot = {
  balance: number
  budget?: BalanceBudget
  fetchedAt: number
  sourceUrl: string
}

export type ProxyApiErrorCode =
  | 'config'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'auth'
  | 'rate_limited'
  | 'http'
  | 'invalid_response'

export class ProxyApiError extends Error {
  readonly code: ProxyApiErrorCode
  readonly status?: number

  constructor(code: ProxyApiErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'ProxyApiError'
    this.code = code
    this.status = status
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type FetchBalanceOptions = {
  baseURL: string
  apiKey: string
  /** Optional full URL override; otherwise <origin>/proxyapi/balance is used. */
  balanceUrl?: string
  timeoutMs?: number
  signal?: AbortSignal
  fetchImpl?: FetchLike
  now?: () => number
}

export function deriveBalanceUrl(baseURL: string, override?: string): string {
  const custom = override?.trim()
  if (custom) {
    try {
      return new URL(custom).toString()
    } catch {
      throw new ProxyApiError('config', `Некорректный URL баланса ProxyAPI: ${custom}`)
    }
  }

  let parsed: URL
  try {
    parsed = new URL(baseURL)
  } catch {
    throw new ProxyApiError('config', `Некорректный baseURL провайдера: ${baseURL}`)
  }
  return new URL('/proxyapi/balance', parsed.origin).toString()
}

export async function fetchBalance(options: FetchBalanceOptions): Promise<BalanceSnapshot> {
  const url = deriveBalanceUrl(options.baseURL, options.balanceUrl)
  const timeoutMs = Math.max(1, options.timeoutMs ?? 10_000)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new ProxyApiError('network', 'В этой среде недоступен fetch для запроса к ProxyAPI.')
  }
  if (!options.fetchImpl) {
    trustSystemCertificates()
  }

  if (options.signal?.aborted) {
    throw new ProxyApiError('aborted', 'Запрос баланса ProxyAPI отменён.')
  }

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onExternalAbort = (): void => controller.abort()
  if (options.signal) {
    if (options.signal.aborted) controller.abort()
    else options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw httpError(response.status, body)
    }

    let data: unknown
    try {
      data = await response.json()
    } catch {
      throw new ProxyApiError('invalid_response', 'ProxyAPI вернул ответ, который не является JSON.')
    }

    const parsed = parseBalanceResponse(data)
    return {
      ...parsed,
      fetchedAt: (options.now ?? Date.now)(),
      sourceUrl: url
    }
  } catch (error) {
    if (error instanceof ProxyApiError) throw error
    if (options.signal?.aborted) {
      throw new ProxyApiError('aborted', 'Запрос баланса ProxyAPI отменён.')
    }
    if (timedOut) {
      throw new ProxyApiError(
        'timeout',
        `ProxyAPI не ответил за ${formatSeconds(timeoutMs)}.`
      )
    }
    throw new ProxyApiError('network', `Не удалось связаться с ProxyAPI: ${describeError(error)}`)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }
}

function parseBalanceResponse(data: unknown): { balance: number; budget?: BalanceBudget } {
  const record = asRecord(data)
  if (!record) {
    throw new ProxyApiError('invalid_response', 'ProxyAPI вернул неожиданный ответ: ожидался объект.')
  }

  const balance = record.balance
  if (typeof balance !== 'number' || !Number.isFinite(balance)) {
    throw new ProxyApiError(
      'invalid_response',
      'ProxyAPI вернул неожиданный ответ: поле balance отсутствует или не является числом.'
    )
  }

  let budget: BalanceBudget | undefined
  if (record.budget !== undefined && record.budget !== null) {
    const budgetRecord = asRecord(record.budget)
    if (
      !budgetRecord ||
      typeof budgetRecord.limit !== 'number' ||
      !Number.isFinite(budgetRecord.limit) ||
      typeof budgetRecord.used !== 'number' ||
      !Number.isFinite(budgetRecord.used)
    ) {
      throw new ProxyApiError(
        'invalid_response',
        'ProxyAPI вернул неожиданный ответ: поле budget имеет неверный формат.'
      )
    }
    budget = { limit: budgetRecord.limit, used: budgetRecord.used }
  }

  return budget ? { balance, budget } : { balance }
}

function httpError(status: number, body: string): ProxyApiError {
  const detail = extractErrorDetail(body)
  if (status === 401) {
    return new ProxyApiError(
      'auth',
      'ProxyAPI отклонил ключ (HTTP 401). Проверьте apiKey в конфиге OpenCode.',
      status
    )
  }
  if (status === 403) {
    return new ProxyApiError(
      'auth',
      'ProxyAPI запретил запрос баланса (HTTP 403). Проверьте, что у ключа включено разрешение «Запрос баланса».',
      status
    )
  }
  if (status === 429) {
    return new ProxyApiError(
      'rate_limited',
      'ProxyAPI ограничил частоту запросов (HTTP 429). Увеличьте интервал обновления.',
      status
    )
  }
  const suffix = detail ? `: ${detail}` : ''
  return new ProxyApiError('http', `ProxyAPI вернул ошибку HTTP ${status}${suffix}.`, status)
}

function extractErrorDetail(body: string): string {
  const trimmed = body.trim()
  if (!trimmed) return ''

  try {
    const parsed = JSON.parse(trimmed)
    const record = asRecord(parsed)
    if (record) {
      if (typeof record.error === 'string' && record.error.trim()) return truncate(record.error.trim())
      const nested = asRecord(record.error)
      if (nested && typeof nested.message === 'string' && nested.message.trim()) {
        return truncate(nested.message.trim())
      }
      if (typeof record.message === 'string' && record.message.trim()) return truncate(record.message.trim())
    }
  } catch {
    // Not JSON; fall through to plain text.
  }

  return truncate(trimmed.replace(/\s+/g, ' '))
}

function truncate(value: string, maxLength = 160): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = (error as Error & { cause?: unknown }).cause
  const causeRecord = asRecord(cause)
  const causeCode = causeRecord && typeof causeRecord.code === 'string' ? causeRecord.code : ''
  if (causeCode && !error.message.includes(causeCode)) return `${error.message} (${causeCode})`
  return error.message
}

function formatSeconds(milliseconds: number): string {
  const seconds = milliseconds / 1000
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} с`
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}
