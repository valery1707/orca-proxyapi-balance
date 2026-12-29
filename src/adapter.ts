import type { SpendSample } from './history-db'
import type { FetchLike } from './http'
import type { AmountFormatting } from './money'

export type SourceBalanceBudget = {
  limit: string
  used: string
}

export type SourceBalanceQuota = {
  used: string
  limit: string
  window?: string
  resetsAt?: number
  resetInSec?: number
}

export type SourceSubscriptionData = {
  tier: string
  expiresAt: number
  quotas: Record<string, SourceBalanceQuota>
}

export type SourceBalanceData = {
  balance: string
  currency: string
  budget?: SourceBalanceBudget
  subscription?: SourceSubscriptionData
  fetchedAt: number
  sourceUrl: string
}

export type BalanceSnapshot = SourceBalanceData & {
  sourceId: string
  adapterId: string
  providerKey: string
  title: string
}

export type FetchSourceBalanceOptions = {
  baseURL: string
  apiKey: string
  /** Optional full URL override; otherwise derived from `baseURL` by the adapter. */
  balanceUrl?: string
  timeoutMs?: number
  signal?: AbortSignal
  fetchImpl?: FetchLike
  now?: () => number
}

export interface BalanceSourceAdapter {
  readonly id: string
  readonly displayName: string
  readonly defaultCurrency: string
  readonly formatting: AmountFormatting
  matchesProvider(providerId: string, baseURL?: string): boolean
  resolveBalanceUrl(baseURL: string, override?: string): string
  fetchBalance(options: FetchSourceBalanceOptions): Promise<SourceBalanceData>
  /** Exact interval spend for two adjacent samples, or `null` when currencies differ. */
  computeSpend(prev: SpendSample, curr: SpendSample): string | null
}

export function hostnameOf(baseURL: string | undefined): string | undefined {
  if (!baseURL) return undefined
  try {
    return new URL(baseURL).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

export function hostMatches(hostname: string | undefined, domain: string): boolean {
  if (!hostname) return false
  return hostname === domain || hostname.endsWith(`.${domain}`)
}
