import { trustSystemCertificates } from './tls'

export type BalanceFetchErrorCode =
  | 'config'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'auth'
  | 'rate_limited'
  | 'http'
  | 'invalid_response'

export class BalanceFetchError extends Error {
  readonly code: BalanceFetchErrorCode
  readonly status?: number

  constructor(code: BalanceFetchErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'BalanceFetchError'
    this.code = code
    this.status = status
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type FetchJsonBodyOptions = {
  serviceName: string
  url: string
  apiKey: string
  timeoutMs?: number
  signal?: AbortSignal
  fetchImpl?: FetchLike
}

/** Performs an authenticated GET and returns raw response text (so JSON numbers stay exact). */
export async function fetchJsonBody(options: FetchJsonBodyOptions): Promise<string> {
  const { serviceName, url, apiKey } = options
  const timeoutMs = Math.max(1, options.timeoutMs ?? 10_000)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new BalanceFetchError('network', `В этой среде недоступен fetch для запроса к ${serviceName}.`)
  }
  if (!options.fetchImpl) {
    trustSystemCertificates()
  }

  if (options.signal?.aborted) {
    throw new BalanceFetchError('aborted', `Запрос баланса ${serviceName} отменён.`)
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
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    })

    const body = await response.text().catch(() => '')

    if (!response.ok) {
      throw httpError(serviceName, response.status, body, apiKey)
    }

    return body
  } catch (error) {
    if (error instanceof BalanceFetchError) throw error
    if (options.signal?.aborted) {
      throw new BalanceFetchError('aborted', `Запрос баланса ${serviceName} отменён.`)
    }
    if (timedOut) {
      throw new BalanceFetchError(
        'timeout',
        `${serviceName} не ответил за ${formatSeconds(timeoutMs)}.`
      )
    }
    const reason = scrubSecret(describeError(error), apiKey)
    throw new BalanceFetchError('network', `Не удалось связаться с ${serviceName}: ${reason}`)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }
}

export function parseHttpUrl(raw: string, errorMessage: string): URL {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new BalanceFetchError('config', `${errorMessage}: ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BalanceFetchError('config', `${errorMessage} (допустимы только http/https): ${raw}`)
  }
  return parsed
}

function httpError(
  serviceName: string,
  status: number,
  body: string,
  apiKey: string
): BalanceFetchError {
  const detail = extractErrorDetail(body, apiKey)
  const suffix = detail ? `: ${detail}` : ''
  if (status === 401) {
    return new BalanceFetchError(
      'auth',
      `${serviceName} отклонил ключ (HTTP 401). Проверьте apiKey в конфиге OpenCode${suffix}.`,
      status
    )
  }
  if (status === 403) {
    return new BalanceFetchError(
      'auth',
      `${serviceName} запретил запрос баланса (HTTP 403). Проверьте права ключа в кабинете ${serviceName}${suffix}.`,
      status
    )
  }
  if (status === 429) {
    return new BalanceFetchError(
      'rate_limited',
      `${serviceName} ограничил частоту запросов (HTTP 429). Увеличьте интервал обновления${suffix}.`,
      status
    )
  }
  return new BalanceFetchError('http', `${serviceName} вернул ошибку HTTP ${status}${suffix}.`, status)
}

function extractErrorDetail(body: string, apiKey: string): string {
  const trimmed = body.trim()
  if (!trimmed) return ''

  try {
    const parsed = JSON.parse(trimmed) as unknown
    const record = asRecord(parsed)
    if (record) {
      if (typeof record.error === 'string' && record.error.trim()) {
        return truncate(scrubSecret(record.error.trim(), apiKey))
      }
      const nested = asRecord(record.error)
      if (nested && typeof nested.message === 'string' && nested.message.trim()) {
        return truncate(scrubSecret(nested.message.trim(), apiKey))
      }
      if (typeof record.message === 'string' && record.message.trim()) {
        return truncate(scrubSecret(record.message.trim(), apiKey))
      }
      if (typeof record.detail === 'string' && record.detail.trim()) {
        return truncate(scrubSecret(record.detail.trim(), apiKey))
      }
    }
  } catch {
    // Not JSON; fall through to plain text.
  }

  return truncate(scrubSecret(trimmed.replace(/\s+/g, ' '), apiKey))
}

function scrubSecret(text: string, apiKey: string): string {
  if (!apiKey) return text
  return text.split(apiKey).join('***')
}

function truncate(value: string, maxLength = 160): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return scrubSecret(String(error), '')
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
