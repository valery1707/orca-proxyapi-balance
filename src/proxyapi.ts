import { hostMatches, hostnameOf, type BalanceSourceAdapter, type FetchSourceBalanceOptions, type SourceBalanceData } from './adapter'
import type { SpendSample } from './history-db'
import {
  BalanceFetchError,
  fetchJsonBody,
  parseHttpUrl,
  type BalanceFetchErrorCode,
  type FetchLike
} from './http'
import { compareDecimal, decimalFromJson, parseLosslessJson, RUB_FORMATTING, subDecimalStrings } from './money'

export type BalanceBudget = {
  limit: string
  used: string
}

export type BalanceSnapshot = SourceBalanceData & {
  sourceUrl: string
}

export type ProxyApiErrorCode = BalanceFetchErrorCode
export { BalanceFetchError as ProxyApiError } from './http'

export type FetchBalanceOptions = FetchSourceBalanceOptions

export function deriveBalanceUrl(baseURL: string, override?: string): string {
  return proxyApiAdapter.resolveBalanceUrl(baseURL, override)
}

export async function fetchBalance(options: FetchBalanceOptions): Promise<SourceBalanceData> {
  return proxyApiAdapter.fetchBalance(options)
}

export const proxyApiAdapter: BalanceSourceAdapter = {
  id: 'proxyapi',
  displayName: 'ProxyAPI',
  defaultCurrency: 'RUB',
  formatting: RUB_FORMATTING,

  matchesProvider(providerId: string, baseURL?: string): boolean {
    if (providerId.trim().toLowerCase() === 'proxyapi') return true
    return hostMatches(hostnameOf(baseURL), 'proxyapi.ru')
  },

  resolveBalanceUrl(baseURL: string, override?: string): string {
    const custom = override?.trim()
    if (custom) {
      return parseHttpUrl(custom, 'Некорректный URL баланса ProxyAPI').toString()
    }
    const parsed = parseHttpUrl(baseURL, 'Некорректный baseURL провайдера')
    return new URL('/proxyapi/balance', parsed.origin).toString()
  },

  async fetchBalance(options: FetchSourceBalanceOptions): Promise<SourceBalanceData> {
    const url = proxyApiAdapter.resolveBalanceUrl(options.baseURL, options.balanceUrl)
    const text = await fetchJsonBody({
      serviceName: 'ProxyAPI',
      url,
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      fetchImpl: options.fetchImpl as FetchLike | undefined
    })

    let data: unknown
    try {
      data = parseLosslessJson(text)
    } catch {
      throw new BalanceFetchError('invalid_response', 'ProxyAPI вернул ответ, который не является JSON.')
    }

    const record = asRecord(data)
    if (!record) {
      throw new BalanceFetchError('invalid_response', 'ProxyAPI вернул неожиданный ответ: ожидался объект.')
    }

    const balance = decimalFromJson(record.balance)
    if (balance === undefined) {
      throw new BalanceFetchError(
        'invalid_response',
        'ProxyAPI вернул неожиданный ответ: поле balance отсутствует или не является числом.'
      )
    }

    let budget: BalanceBudget | undefined
    if (record.budget !== undefined && record.budget !== null) {
      const budgetRecord = asRecord(record.budget)
      const limit = budgetRecord ? decimalFromJson(budgetRecord.limit) : undefined
      const used = budgetRecord ? decimalFromJson(budgetRecord.used) : undefined
      if (limit === undefined || used === undefined) {
        throw new BalanceFetchError(
          'invalid_response',
          'ProxyAPI вернул неожиданный ответ: поле budget имеет неверный формат.'
        )
      }
      budget = { limit, used }
    }

    return {
      balance,
      currency: 'RUB',
      ...(budget ? { budget } : {}),
      fetchedAt: (options.now ?? Date.now)(),
      sourceUrl: url
    }
  },

  computeSpend(prev: SpendSample, curr: SpendSample): string | null {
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
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}
