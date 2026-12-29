import type { BalanceSnapshot, BalanceSourceAdapter, FetchSourceBalanceOptions } from './adapter'
import {
  providerDisplayTitle,
  resolveOpenCodeBaseUrl,
  resolveOpenCodeProviderFromLoaded,
  type LoadedOpenCodeConfig
} from './opencode-config'
import { proxyApiAdapter } from './proxyapi'
import { routerAiAdapter } from './routerai'
import { neuralDeepAdapter } from './neuraldeep'

export const ADAPTERS: readonly BalanceSourceAdapter[] = [proxyApiAdapter, routerAiAdapter, neuralDeepAdapter]

export type SourceTarget = {
  /** Deterministic id `${adapterId}:${providerKey}`. */
  sourceId: string
  adapter: BalanceSourceAdapter
  providerKey: string
  /** Compact label for the status bar slot (`ProxyAPI`, `RouterAI`, or provider id). */
  label: string
  /** Human-readable title for tooltips and panel cards. */
  title: string
}

export type SourceSelection = {
  targets: SourceTarget[]
  problems: string[]
}

export type SourceSelector = {
  raw: string
  adapterId?: string
  providerKey: string
}

export function getAdapterById(adapterId: string): BalanceSourceAdapter | undefined {
  const normalized = adapterId.trim().toLowerCase()
  return ADAPTERS.find((adapter) => adapter.id === normalized)
}

export function findAdapterForProvider(
  providerId: string,
  baseURL?: string
): BalanceSourceAdapter | undefined {
  const byId = getAdapterById(providerId)
  if (byId) return byId
  return ADAPTERS.find((adapter) => adapter.matchesProvider(providerId, baseURL))
}

export function parseSourceSelectors(raw: string): SourceSelector[] {
  const result: SourceSelector[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const colon = trimmed.indexOf(':')
    if (colon > 0) {
      const prefix = trimmed.slice(0, colon).trim()
      const rest = trimmed.slice(colon + 1).trim()
      if (rest) {
        result.push({ raw: trimmed, adapterId: prefix, providerKey: rest })
        continue
      }
    }
    result.push({ raw: trimmed, providerKey: trimmed })
  }
  return result
}

export function parseBalanceUrlOverrides(raw: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim()
    if (key && value) map.set(key, value)
  }
  return map
}

export function lookupBalanceUrlOverride(
  overrides: Map<string, string>,
  target: Pick<SourceTarget, 'sourceId' | 'providerKey'>
): string | undefined {
  return overrides.get(target.sourceId) ?? overrides.get(target.providerKey)
}

/** Selects sources from `LoadedOpenCodeConfig` either automatically or from the `sources` list. */
export async function selectSourceTargets(
  loaded: LoadedOpenCodeConfig,
  sourcesRaw: string
): Promise<SourceSelection> {
  const problems: string[] = []
  const targets: SourceTarget[] = []
  const seenSourceIds = new Set<string>()

  const pushTarget = (target: SourceTarget): void => {
    if (seenSourceIds.has(target.sourceId)) return
    seenSourceIds.add(target.sourceId)
    targets.push(target)
  }

  if (sourcesRaw.trim() === '') {
    for (const providerKey of Object.keys(loaded.providers)) {
      let baseURL: string | undefined
      try {
        baseURL = await resolveOpenCodeBaseUrl(loaded, providerKey)
      } catch {
        // A provider without a usable baseURL may still match by its provider key.
      }
      const adapter = findAdapterForProvider(providerKey, baseURL)
      if (!adapter) continue
      pushTarget(makeTarget(loaded, adapter, providerKey))
    }
    return { targets, problems }
  }

  for (const selector of parseSourceSelectors(sourcesRaw)) {
    if (selector.adapterId !== undefined) {
      const adapter = getAdapterById(selector.adapterId)
      if (!adapter) {
        problems.push(
          `Строка «${selector.raw}» в sources: неизвестный адаптер «${selector.adapterId}» (доступны: proxyapi, routerai).`
        )
        continue
      }
      pushTarget(makeTarget(loaded, adapter, selector.providerKey))
      continue
    }

    const providerKey = selector.providerKey
    let baseURL: string | undefined
    try {
      baseURL = await resolveOpenCodeBaseUrl(loaded, providerKey)
    } catch {
      // Fall back to matching by provider key alone.
    }
    const adapter = findAdapterForProvider(providerKey, baseURL)
    if (!adapter) {
      problems.push(
        `Провайдер «${providerKey}» из sources: не удалось подобрать адаптер (укажите proxyapi:${providerKey} или routerai:${providerKey} либо проверьте baseURL).`
      )
      continue
    }
    pushTarget(makeTarget(loaded, adapter, providerKey))
  }

  return { targets, problems }
}

export type PollSourceOptions = {
  timeoutMs?: number
  signal?: AbortSignal
  fetchImpl?: FetchSourceBalanceOptions['fetchImpl']
  now?: () => number
}

export async function pollSourceTarget(
  target: SourceTarget,
  loaded: LoadedOpenCodeConfig,
  overrides: Map<string, string>,
  options: PollSourceOptions = {}
): Promise<BalanceSnapshot> {
  const config = await resolveOpenCodeProviderFromLoaded(loaded, target.providerKey)
  const data = await target.adapter.fetchBalance({
    baseURL: config.baseURL,
    apiKey: config.apiKey,
    balanceUrl: lookupBalanceUrlOverride(overrides, target),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    now: options.now
  })
  return {
    ...data,
    sourceId: target.sourceId,
    adapterId: target.adapter.id,
    providerKey: target.providerKey,
    title: target.title
  }
}

function makeTarget(
  loaded: LoadedOpenCodeConfig,
  adapter: BalanceSourceAdapter,
  providerKey: string
): SourceTarget {
  const isCanonical = providerKey.trim().toLowerCase() === adapter.id
  const label = isCanonical ? adapter.displayName : providerKey
  const fallbackTitle = isCanonical ? adapter.displayName : `${adapter.displayName} (${providerKey})`
  const title = providerDisplayTitle(loaded.providers[providerKey], fallbackTitle)
  return {
    sourceId: `${adapter.id}:${providerKey}`,
    adapter,
    providerKey,
    label,
    title
  }
}
