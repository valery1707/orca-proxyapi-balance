import {
  hostMatches,
  hostnameOf,
  type BalanceSourceAdapter,
  type FetchSourceBalanceOptions,
  type SourceBalanceData,
  type SourceBalanceQuota,
  type SourceSubscriptionData
} from './adapter'
import type { SpendSample } from './history-db'
import { BalanceFetchError, fetchJsonBody, parseHttpUrl, type FetchLike } from './http'
import {
  compareDecimal,
  decimalFromJson,
  parseLosslessJson,
  RUB_FORMATTING,
  subDecimalStrings
} from './money'

export const neuralDeepAdapter: BalanceSourceAdapter = {
  id: 'neuraldeep',
  displayName: 'NeuralDeep',
  defaultCurrency: 'RUB',
  formatting: RUB_FORMATTING,

  matchesProvider(providerId: string, baseURL?: string): boolean {
    if (providerId.trim().toLowerCase() === 'neuraldeep') return true
    return hostMatches(hostnameOf(baseURL), 'neuraldeep.ru')
  },

  resolveBalanceUrl(baseURL: string, override?: string): string {
    const custom = override?.trim()
    if (custom) {
      return parseHttpUrl(custom, 'Некорректный URL баланса NeuralDeep').toString()
    }
    const parsed = parseHttpUrl(baseURL, 'Некорректный baseURL провайдера')
    return new URL('/v1/limits', parsed.origin).toString()
  },

  async fetchBalance(options: FetchSourceBalanceOptions): Promise<SourceBalanceData> {
    const url = neuralDeepAdapter.resolveBalanceUrl(options.baseURL, options.balanceUrl)
    const text = await fetchJsonBody({
      serviceName: 'NeuralDeep',
      url,
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      fetchImpl: options.fetchImpl as FetchLike | undefined
    })

    let parsed: unknown
    try {
      parsed = parseLosslessJson(text)
    } catch {
      throw new BalanceFetchError('invalid_response', 'NeuralDeep вернул ответ, который не является JSON.')
    }

    const root = asRecord(parsed)
    if (!root) {
      throw new BalanceFetchError('invalid_response', 'NeuralDeep вернул неожиданный ответ: ожидался объект.')
    }

    const wallet = asRecord(root.wallet)
    const balance = wallet ? decimalFromJson(wallet.balance_rub) : undefined
    if (balance === undefined) {
      throw new BalanceFetchError(
        'invalid_response',
        'NeuralDeep вернул неожиданный ответ: поле wallet.balance_rub отсутствует или не является числом.'
      )
    }

    const result: SourceBalanceData = {
      balance,
      currency: 'RUB',
      fetchedAt: (options.now ?? Date.now)(),
      sourceUrl: url
    }

    const key = asRecord(root.key)
    if (key && key.billing_mode === 'subscription') {
      const subscription: SourceSubscriptionData = {
        tier: typeof root.tier === 'string' ? root.tier : 'unknown',
        expiresAt: typeof root.tier_expires_at === 'string' ? Date.parse(root.tier_expires_at) : 0,
        quotas: {}
      }

      const chat = asRecord(root.chat)
      if (chat) {
        const session = mapQuota(chat.session)
        if (session) subscription.quotas.session = session

        const week = mapQuota(chat.week)
        if (week) subscription.quotas.week = week

        const rpm = mapQuota(chat.rpm)
        if (rpm) subscription.quotas.rpm = rpm
      }

      result.subscription = subscription
    }

    return result
  },

  computeSpend(prev: SpendSample, curr: SpendSample): string | null {
    if (prev.currency !== curr.currency) return null
    return compareDecimal(prev.balance, curr.balance) >= 0
      ? subDecimalStrings(prev.balance, curr.balance)
      : '0'
  }
}

function mapQuota(value: unknown): SourceBalanceQuota | undefined {
  const quota = asRecord(value)
  if (!quota) return undefined
  const used = decimalFromJson(quota.used) ?? '0'
  const limit = decimalFromJson(quota.limit) ?? '0'
  const resetInSecRaw = decimalFromJson(quota.reset_in_sec)
  return {
    used,
    limit,
    window: typeof quota.window === 'string' ? quota.window : undefined,
    resetsAt: typeof quota.resets_at === 'string' ? Date.parse(quota.resets_at) : undefined,
    resetInSec: resetInSecRaw !== undefined ? Number(resetInSecRaw) : undefined
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}
