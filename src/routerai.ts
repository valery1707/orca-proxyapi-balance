import {
  hostMatches,
  hostnameOf,
  type BalanceSourceAdapter,
  type FetchSourceBalanceOptions,
  type SourceBalanceData
} from './adapter'
import type { SpendSample } from './history-db'
import { BalanceFetchError, fetchJsonBody, parseHttpUrl } from './http'
import { compareDecimal, decimalFromJson, parseLosslessJson, RUB_FORMATTING, subDecimalStrings } from './money'

export const routerAiAdapter: BalanceSourceAdapter = {
  id: 'routerai',
  displayName: 'RouterAI',
  defaultCurrency: 'RUB',
  formatting: RUB_FORMATTING,

  matchesProvider(providerId: string, baseURL?: string): boolean {
    if (providerId.trim().toLowerCase() === 'routerai') return true
    return hostMatches(hostnameOf(baseURL), 'routerai.ru')
  },

  resolveBalanceUrl(baseURL: string, override?: string): string {
    const custom = override?.trim()
    if (custom) {
      return parseHttpUrl(custom, 'Некорректный URL баланса RouterAI').toString()
    }
    const parsed = parseHttpUrl(baseURL, 'Некорректный baseURL провайдера')
    const origin = parsed.origin
    const pathname = parsed.pathname.replace(/\/+$/, '')

    if (pathname === '') {
      return `${origin}/api/v1/credits`
    }
    if (pathname.endsWith('/v1')) {
      return `${origin}${pathname}/credits`
    }
    return `${origin}${pathname}/v1/credits`
  },

  async fetchBalance(options: FetchSourceBalanceOptions): Promise<SourceBalanceData> {
    const url = routerAiAdapter.resolveBalanceUrl(options.baseURL, options.balanceUrl)
    const text = await fetchJsonBody({
      serviceName: 'RouterAI',
      url,
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      fetchImpl: options.fetchImpl
    })

    let parsed: unknown
    try {
      parsed = parseLosslessJson(text)
    } catch {
      throw new BalanceFetchError('invalid_response', 'RouterAI вернул ответ, который не является JSON.')
    }

    const root = asRecord(parsed)
    const data = root ? asRecord(root.data) : undefined
    const credits = data ? decimalFromJson(data.credits) : undefined
    if (credits === undefined) {
      throw new BalanceFetchError(
        'invalid_response',
        'RouterAI вернул неожиданный ответ: поле data.credits отсутствует или не является числом.'
      )
    }

    return {
      balance: credits,
      currency: 'RUB',
      fetchedAt: (options.now ?? Date.now)(),
      sourceUrl: url
    }
  },

  computeSpend(prev: SpendSample, curr: SpendSample): string | null {
    if (prev.currency !== curr.currency) return null
    return compareDecimal(prev.balance, curr.balance) >= 0
      ? subDecimalStrings(prev.balance, curr.balance)
      : '0'
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}
