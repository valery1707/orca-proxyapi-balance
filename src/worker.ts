import type { OrcaWorkerApi, Disposable } from 'orca/worker'
import type { BalanceSnapshot, BalanceSourceAdapter } from './adapter'
import type {
  BalanceSnapshotView,
  BridgeTone,
  HistoryEntryView,
  HistoryPageView,
  HistorySourceItem,
  SourceCardView
} from './bridge'
import {
  formatAmountText,
  formatBudget,
  formatDateTime,
  MAX_TOOLTIP,
  presentBalance,
  presentError,
  presentNoSources,
  statusBadgeText,
  truncateText,
  type StatusPresentation
} from './format'
import {
  openHistoryDb,
  type HistoryDb,
  type HistorySampleInput,
  type SpendSample,
  type SpendWindowSummary
} from './history-db'
import { loadOpenCodeConfig, type LoadedOpenCodeConfig } from './opencode-config'
import { compareDecimal, RUB_FORMATTING, subDecimalStrings, type AmountFormatting } from './money'
import { parseSettings, refreshIntervalMs, type BalanceSettings } from './settings'
import {
  getAdapterById,
  parseBalanceUrlOverrides,
  pollSourceTarget,
  selectSourceTargets,
  type SourceTarget
} from './sources'

export const STATUS_BAR_SLOT_IDS = [
  'balance-1',
  'balance-2',
  'balance-3',
  'balance-4',
  'balance-5',
  'balance-6',
  'balance-7',
  'balance-8'
] as const
export const STATUS_BAR_ID = STATUS_BAR_SLOT_IDS[0]
export const REFRESH_COMMAND = 'llm-balance.refresh'
export const SNAPSHOT_EVENT = 'llm-balance.snapshot' as const

const STATUS_ICON = 'gauge' as const
const FETCH_TIMEOUT_MS = 10_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const MAX_SLOTS = STATUS_BAR_SLOT_IDS.length

type SlotPayload = {
  id: string
  text?: string
  icon?: typeof STATUS_ICON
  tone?: BridgeTone
  tooltip?: string
  visible: boolean
}

type SourceOutcome =
  | { ok: true; snapshot: BalanceSnapshot }
  | { ok: false; message: string }

type TickResult =
  | { status: 'done'; snapshot: BalanceSnapshotView }
  | { status: 'superseded' }

type SpendWindows = {
  spend1h: SpendWindowSummary
  spend24h: SpendWindowSummary
  spend7d: SpendWindowSummary
}

type Runtime = {
  start(): void
  dispose(): void
}

let activeRuntime: Runtime | undefined

export default function activate(orca: OrcaWorkerApi): void {
  activeRuntime?.dispose()
  const runtime = createRuntime(orca)
  activeRuntime = runtime
  runtime.start()
}

export function deactivate(): void {
  activeRuntime?.dispose()
  activeRuntime = undefined
}

function createRuntime(orca: OrcaWorkerApi): Runtime {
  const disposables: Disposable[] = []
  let disposed = false
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: AbortController | undefined
  let currentRefresh: Promise<TickResult> | undefined
  let initialRefreshSettled: Promise<void> | undefined

  let historyDb: HistoryDb | null = null
  let historyError: string | null = null
  let lastHistoryLogError = ''
  let lastConfigLogError = ''

  const lastGoodBySource = new Map<string, BalanceSnapshot>()
  const lastSourceLogError = new Map<string, string>()
  let lastTargets: SourceTarget[] = []
  let lastProblems: string[] = []
  let lastConfigPath = ''
  let lastSettings = parseSettings({})

  const lastSentSlots = new Map<string, string>()
  let statusQueue: Promise<void> = Promise.resolve()

  let lastSnapshotView: BalanceSnapshotView = {
    generatedAt: Date.now(),
    refreshing: true,
    configPath: '',
    sources: [],
    problems: [],
    historyAvailable: false,
    historyError: null
  }

  function safeLog(message: string): void {
    try {
      orca.log(message)
    } catch {
      // Logging must never break polling or shutdown.
    }
  }

  function markHistoryOk(): void {
    historyError = null
    lastHistoryLogError = ''
  }

  function logHistoryErrorOnce(error: unknown): void {
    const message = describeError(error)
    historyError = message
    if (message === lastHistoryLogError) return
    lastHistoryLogError = message
    safeLog(`LLM Balance: ошибка истории SQLite: ${message}`)
  }

  /** Opens the DB if needed; called at most once per tick or request path. */
  function ensureHistoryDb(): HistoryDb | null {
    if (disposed) return null
    if (historyDb) return historyDb
    try {
      historyDb = openHistoryDb()
      markHistoryOk()
      return historyDb
    } catch (error) {
      historyDb = null
      logHistoryErrorOnce(error)
      return null
    }
  }

  function closeHistoryDb(): void {
    if (!historyDb) return
    const db = historyDb
    historyDb = null
    try {
      db.close()
    } catch (error) {
      logHistoryErrorOnce(error)
    }
  }

  function logSourceErrorOnce(sourceId: string, message: string): void {
    if (lastSourceLogError.get(sourceId) === message) return
    lastSourceLogError.set(sourceId, message)
    safeLog(`LLM Balance [${sourceId}]: ${message}`)
  }

  function computeSourceSpend(
    sourceId: string,
    prev: SpendSample,
    curr: SpendSample
  ): string | null {
    const adapter = adapterForSourceId(sourceId)
    if (adapter) return adapter.computeSpend(prev, curr)
    if (prev.currency !== curr.currency) return null
    return compareDecimal(prev.balance, curr.balance) >= 0
      ? subDecimalStrings(prev.balance, curr.balance)
      : '0'
  }

  function adapterForSourceId(sourceId: string): BalanceSourceAdapter | undefined {
    const colon = sourceId.indexOf(':')
    const adapterId = colon > 0 ? sourceId.slice(0, colon) : sourceId
    return getAdapterById(adapterId)
  }

  function formattingForSource(sourceId: string, adapterId?: string): AmountFormatting {
    return (
      (adapterId ? getAdapterById(adapterId)?.formatting : undefined) ??
      adapterForSourceId(sourceId)?.formatting ??
      RUB_FORMATTING
    )
  }

  function clearTimer(): void {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  function scheduleNext(currentSettings: BalanceSettings, forGeneration: number): void {
    if (disposed || forGeneration !== generation) return
    clearTimer()
    timer = setTimeout(() => {
      timer = undefined
      if (disposed || forGeneration !== generation) return
      void requestRefresh().catch((error) => {
        if (!disposed) safeLog(`LLM Balance: сбой фонового обновления: ${describeError(error)}`)
      })
    }, refreshIntervalMs(currentSettings))
    unrefTimer(timer)
  }

  function isStale(myGeneration: number, controller: AbortController): boolean {
    return disposed || myGeneration !== generation || controller.signal.aborted
  }

  function requestRefresh(): Promise<TickResult> {
    clearTimer()
    const myGeneration = ++generation
    inFlight?.abort()
    const controller = new AbortController()
    inFlight = controller

    const promise = executeRefresh(myGeneration, controller).catch((error): TickResult => {
      if (isStale(myGeneration, controller)) return { status: 'superseded' }
      const message = describeError(error)
      safeLog(`LLM Balance: непредвиденная ошибка обновления: ${message}`)
      void updateStatusBarSlots(configErrorSlotPayloads(message), myGeneration).catch(() => undefined)
      const view = buildSnapshotView(
        lastTargets,
        new Map(lastTargets.map((target) => [target.sourceId, { ok: false as const, message }])),
        [message],
        lastSettings,
        lastConfigPath
      )
      commitView(view, myGeneration, controller)
      scheduleNext(lastSettings, myGeneration)
      return { status: 'done', snapshot: lastSnapshotView }
    })
    currentRefresh = promise
    void promise
      .finally(() => {
        if (currentRefresh === promise) currentRefresh = undefined
        if (inFlight === controller) inFlight = undefined
      })
      .catch(() => undefined)
    return promise
  }

  async function readSettings(): Promise<BalanceSettings> {
    try {
      const parsed = parseSettings(await orca.settings.get())
      lastSettings = parsed
      return parsed
    } catch (error) {
      safeLog(`LLM Balance: settings.get failed: ${describeError(error)}`)
      return lastSettings
    }
  }

  async function executeRefresh(
    myGeneration: number,
    controller: AbortController
  ): Promise<TickResult> {
    try {
      const currentSettings = await readSettings()
      if (isStale(myGeneration, controller)) return { status: 'superseded' }

      // One open/retry attempt per tick; polling continues even if SQLite is broken.
      ensureHistoryDb()

      let loaded: LoadedOpenCodeConfig
      try {
        loaded = await loadOpenCodeConfig({ configPath: currentSettings.configPath })
      } catch (error) {
        if (isStale(myGeneration, controller)) return { status: 'superseded' }
        const message = describeError(error)
        if (message !== lastConfigLogError) {
          lastConfigLogError = message
          safeLog(`LLM Balance: ошибка конфига OpenCode: ${message}`)
        }
        lastConfigPath = extractPathFromMessage(message) ?? lastConfigPath
        const targets = lastTargets
        const outcomes = new Map<string, SourceOutcome>(
          targets.map((target) => [target.sourceId, { ok: false as const, message }])
        )
        const problems = [message, ...lastProblems.filter((item) => item !== message)]
        const view = buildSnapshotView(
          targets,
          outcomes,
          problems,
          currentSettings,
          lastConfigPath
        )
        await updateStatusBarSlots(configErrorSlotPayloads(message), myGeneration)
        if (isStale(myGeneration, controller)) return { status: 'superseded' }
        commitView(view, myGeneration, controller)
        scheduleNext(currentSettings, myGeneration)
        return { status: 'done', snapshot: lastSnapshotView }
      }
      lastConfigLogError = ''
      if (isStale(myGeneration, controller)) return { status: 'superseded' }

      lastConfigPath = loaded.configPath
      const selection = await selectSourceTargets(loaded, currentSettings.sources)
      if (isStale(myGeneration, controller)) return { status: 'superseded' }

      lastTargets = selection.targets
      lastProblems = selection.problems
      const overrides = parseBalanceUrlOverrides(currentSettings.balanceUrls)

      const entries = await Promise.all(
        selection.targets.map(async (target): Promise<[string, SourceOutcome]> => {
          try {
            const snapshot = await pollSourceTarget(target, loaded, overrides, {
              timeoutMs: FETCH_TIMEOUT_MS,
              signal: controller.signal
            })
            return [target.sourceId, { ok: true, snapshot }]
          } catch (error) {
            return [target.sourceId, { ok: false, message: describeError(error) }]
          }
        })
      )

      if (isStale(myGeneration, controller)) return { status: 'superseded' }

      const outcomes = new Map<string, SourceOutcome>(entries)
      const samples: HistorySampleInput[] = []
      for (const target of selection.targets) {
        const outcome = outcomes.get(target.sourceId)
        if (!outcome) continue
        if (outcome.ok) {
          lastGoodBySource.set(target.sourceId, outcome.snapshot)
          lastSourceLogError.delete(target.sourceId)
          samples.push({
            sourceId: target.sourceId,
            adapterId: outcome.snapshot.adapterId,
            providerKey: outcome.snapshot.providerKey,
            title: outcome.snapshot.title || target.title,
            fetchedAt: outcome.snapshot.fetchedAt,
            balance: outcome.snapshot.balance,
            currency: outcome.snapshot.currency,
            budgetLimit: outcome.snapshot.budget?.limit ?? null,
            budgetUsed: outcome.snapshot.budget?.used ?? null
          })
        } else if (!controller.signal.aborted) {
          logSourceErrorOnce(target.sourceId, outcome.message)
        }
      }

      if (samples.length > 0) {
        const db = historyDb ?? ensureHistoryDb()
        if (db) {
          try {
            db.recordSamples(samples, {
              retentionDays: currentSettings.historyRetentionDays,
              maxSamples: currentSettings.historyMaxSamples
            })
            markHistoryOk()
          } catch (error) {
            logHistoryErrorOnce(error)
          }
        }
      }

      if (isStale(myGeneration, controller)) return { status: 'superseded' }

      const view = buildSnapshotView(
        selection.targets,
        outcomes,
        selection.problems,
        currentSettings,
        lastConfigPath
      )
      await updateStatusBarSlots(
        sourceSlotPayloads(selection.targets, outcomes, lastGoodBySource, currentSettings),
        myGeneration
      )
      if (isStale(myGeneration, controller)) return { status: 'superseded' }

      commitView(view, myGeneration, controller)
      scheduleNext(currentSettings, myGeneration)
      return { status: 'done', snapshot: lastSnapshotView }
    } finally {
      if (inFlight === controller) inFlight = undefined
    }
  }

  function commitView(
    view: BalanceSnapshotView,
    myGeneration: number,
    controller: AbortController
  ): void {
    if (isStale(myGeneration, controller)) return
    const nextView: BalanceSnapshotView = {
      ...view,
      refreshing: false,
      historyAvailable: historyDb !== null && historyError === null,
      historyError
    }
    lastSnapshotView = nextView
    try {
      orca.panels.post(SNAPSHOT_EVENT, nextView)
    } catch (error) {
      safeLog(`LLM Balance: не удалось отправить snapshot панели: ${describeError(error)}`)
    }
  }

  function buildSnapshotView(
    targets: readonly SourceTarget[],
    outcomes: ReadonlyMap<string, SourceOutcome>,
    problems: readonly string[],
    settings: BalanceSettings,
    configPath: string
  ): BalanceSnapshotView {
    const nowMs = Date.now()
    const cards: SourceCardView[] = targets.map((target) => {
      const outcome = outcomes.get(target.sourceId)
      const lastGood = lastGoodBySource.get(target.sourceId)
      const formatting = target.adapter.formatting
      const windows = readSpendWindows(historyDb, target.sourceId, nowMs)
      const spend1hText = windows ? formatSpendSummary(windows.spend1h, formatting) : null
      const spend24hText = windows ? formatSpendSummary(windows.spend24h, formatting) : null
      const spend7dText = windows ? formatSpendSummary(windows.spend7d, formatting) : null

      if (outcome?.ok) {
        const snap = outcome.snapshot
        const tone = presentationTone(snap.balance, settings.lowBalanceThreshold)

        const subscription = snap.subscription
          ? {
              tier: snap.subscription.tier,
              expiresAtText: formatDateTime(snap.subscription.expiresAt),
              quotas: Object.entries(snap.subscription.quotas).map(([id, quota]) => ({
                id,
                used: quota.used,
                limit: quota.limit,
                percent:
                  quota.limit !== '0'
                    ? (Number(quota.used) / Number(quota.limit)) * 100
                    : 0,
                window: quota.window ?? null
              }))
            }
          : null

        return {
          sourceId: target.sourceId,
          adapterId: target.adapter.id,
          providerKey: target.providerKey,
          title: snap.title || target.title,
          label: target.label,
          tone,
          statusText: statusBadgeText(tone),
          balanceText: formatAmountText(snap.balance, formatting),
          isStale: false,
          budgetText: snap.budget ? formatBudget(snap.budget, formatting) : null,
          currency: snap.currency,
          sourceUrl: snap.sourceUrl,
          errorMessage: null,
          updatedText: formatDateTime(snap.fetchedAt),
          fetchedAt: snap.fetchedAt,
          spend1hText,
          spend24hText,
          spend7dText,
          subscription
        }
      }

      const message =
        outcome && !outcome.ok ? outcome.message : 'Нет свежих данных об этом источнике.'
      const tone: BridgeTone = 'danger'
      return {
        sourceId: target.sourceId,
        adapterId: target.adapter.id,
        providerKey: target.providerKey,
        title: target.title,
        label: target.label,
        tone,
        statusText: lastGood ? 'Ошибка (старые данные)' : 'Ошибка',
        balanceText: lastGood ? formatAmountText(lastGood.balance, formatting) : '—',
        isStale: lastGood !== undefined,
        budgetText: lastGood?.budget ? formatBudget(lastGood.budget, formatting) : null,
        currency: lastGood?.currency ?? target.adapter.defaultCurrency,
        sourceUrl: lastGood?.sourceUrl ?? '',
        errorMessage: message,
        updatedText: lastGood ? formatDateTime(lastGood.fetchedAt) : '—',
        fetchedAt: lastGood?.fetchedAt ?? null,
        spend1hText,
        spend24hText,
        spend7dText,
        subscription: null
      }
    })

    return {
      generatedAt: nowMs,
      refreshing: false,
      configPath,
      sources: cards,
      problems: [...problems],
      historyAvailable: historyDb !== null && historyError === null,
      historyError
    }
  }

  function readSpendWindows(
    db: HistoryDb | null,
    sourceId: string,
    nowMs: number
  ): SpendWindows | null {
    if (!db) return null
    try {
      const spend1h = db.sumSpendWindow(sourceId, nowMs - HOUR_MS, nowMs, computeSourceSpend)
      const spend24h = db.sumSpendWindow(sourceId, nowMs - DAY_MS, nowMs, computeSourceSpend)
      const spend7d = db.sumSpendWindow(sourceId, nowMs - 7 * DAY_MS, nowMs, computeSourceSpend)
      markHistoryOk()
      return { spend1h, spend24h, spend7d }
    } catch (error) {
      logHistoryErrorOnce(error)
      return null
    }
  }

  async function updateStatusBarSlots(
    payloads: SlotPayload[],
    myGeneration: number
  ): Promise<void> {
    const run = async (): Promise<void> => {
      if (disposed || myGeneration !== generation) return
      for (const payload of payloads) {
        if (disposed || myGeneration !== generation) return
        const key = JSON.stringify(payload)
        if (lastSentSlots.get(payload.id) === key) continue
        try {
          await orca.host.call('statusBar.update', payload)
          lastSentSlots.set(payload.id, key)
        } catch (error) {
          safeLog(`LLM Balance: statusBar.update(${payload.id}) failed: ${describeError(error)}`)
        }
      }
    }
    statusQueue = statusQueue.then(run, run)
    await statusQueue.catch(() => undefined)
  }

  async function refreshForCommand(): Promise<BalanceSnapshotView> {
    for (let attempt = 0; attempt < 10 && !disposed; attempt++) {
      const result = await requestRefresh()
      if (result.status === 'done') return result.snapshot
      if (disposed) break
      if (currentRefresh) {
        const joined = await currentRefresh.catch((): TickResult => ({ status: 'superseded' }))
        if (joined.status === 'done') return joined.snapshot
      }
    }
    return snapshotForPanel()
  }

  async function waitForInitialRefresh(): Promise<void> {
    if (initialRefreshSettled) await initialRefreshSettled
    if (currentRefresh) await currentRefresh.catch(() => undefined)
  }

  function snapshotForPanel(): BalanceSnapshotView {
    return {
      ...lastSnapshotView,
      refreshing: currentRefresh !== undefined,
      historyAvailable: historyDb !== null && historyError === null,
      historyError
    }
  }

  function registerPanelHandlers(): void {
    disposables.push(
      orca.panels.handle('llm-balance.getSnapshot', async () => {
        await waitForInitialRefresh()
        return snapshotForPanel()
      })
    )
    disposables.push(orca.panels.handle('llm-balance.refresh', async () => refreshForCommand()))
    disposables.push(
      orca.panels.handle('llm-balance.history', async (input) => queryHistoryPage(input))
    )
    disposables.push(orca.panels.handle('llm-balance.sources', async () => listSourcesMerged()))
    disposables.push(
      orca.panels.handle('llm-balance.clearHistory', async (input) => {
        const raw = asRecord(input)
        const sourceId = typeof raw?.sourceId === 'string' ? raw.sourceId.trim() : ''
        const db = ensureHistoryDb()
        if (!db) return { deleted: 0 }
        try {
          const deleted = db.clearHistory(sourceId || undefined)
          markHistoryOk()
          return { deleted }
        } catch (error) {
          logHistoryErrorOnce(error)
          return { deleted: 0 }
        }
      })
    )
  }

  function queryHistoryPage(input: unknown): HistoryPageView {
    const raw = asRecord(input)
    const sourceIdRaw = typeof raw?.sourceId === 'string' ? raw.sourceId.trim() : ''
    const limitRaw = typeof raw?.limit === 'number' && Number.isFinite(raw.limit) ? raw.limit : 50
    const offsetRaw = typeof raw?.offset === 'number' && Number.isFinite(raw.offset) ? raw.offset : 0
    const limit = Math.max(1, Math.min(500, Math.trunc(limitRaw)))
    const offset = Math.max(0, Math.trunc(offsetRaw))
    const sourceId = sourceIdRaw && sourceIdRaw !== '*' ? sourceIdRaw : undefined

    const db = ensureHistoryDb()
    if (!db) {
      return {
        entries: [],
        total: 0,
        offset,
        limit,
        hasMore: false,
        error: historyError ?? 'БД истории недоступна.'
      }
    }

    try {
      const page = db.queryHistory({ sourceId, limit, offset }, computeSourceSpend)
      markHistoryOk()
      const entries: HistoryEntryView[] = page.entries.map((row) => {
        const formatting = formattingForSource(row.sourceId)
        const budgetText =
          row.budgetLimit !== null && row.budgetUsed !== null
            ? formatBudget({ limit: row.budgetLimit, used: row.budgetUsed }, formatting)
            : '—'
        return {
          key: `${row.sourceId}@${row.fetchedAt}`,
          sourceId: row.sourceId,
          sourceTitle: row.sourceTitle,
          fetchedAt: row.fetchedAt,
          timeText: formatDateTime(row.fetchedAt),
          balanceText: formatAmountText(row.balance, formatting),
          budgetText,
          spendText: row.spend !== null ? formatAmountText(row.spend, formatting) : '—',
          balance: row.balance,
          currency: row.currency,
          budgetLimit: row.budgetLimit,
          budgetUsed: row.budgetUsed,
          spend: row.spend
        }
      })
      return {
        entries,
        total: page.total,
        offset,
        limit,
        hasMore: offset + entries.length < page.total,
        error: null
      }
    } catch (error) {
      logHistoryErrorOnce(error)
      return {
        entries: [],
        total: 0,
        offset,
        limit,
        hasMore: false,
        error: describeError(error)
      }
    }
  }

  function listSourcesMerged(): HistorySourceItem[] {
    const items = new Map<string, HistorySourceItem>()
    const db = ensureHistoryDb()
    if (db) {
      try {
        for (const stored of db.listSources()) {
          items.set(stored.sourceId, {
            sourceId: stored.sourceId,
            title: stored.title,
            adapterId: stored.adapterId,
            samplesCount: stored.samplesCount
          })
        }
        markHistoryOk()
      } catch (error) {
        logHistoryErrorOnce(error)
      }
    }

    for (const target of lastTargets) {
      if (!items.has(target.sourceId)) {
        items.set(target.sourceId, {
          sourceId: target.sourceId,
          title: target.title,
          adapterId: target.adapter.id,
          samplesCount: 0
        })
      }
    }

    return [...items.values()].sort(
      (a, b) => a.title.localeCompare(b.title, 'ru') || a.sourceId.localeCompare(b.sourceId)
    )
  }

  function start(): void {
    ensureHistoryDb()
    registerPanelHandlers()

    disposables.push(
      orca.settings.onDidChange(() => {
        if (disposed) return
        void requestRefresh().catch((error) => {
          if (!disposed) safeLog(`LLM Balance: сбой обновления по событию настроек: ${describeError(error)}`)
        })
      })
    )

    disposables.push(
      orca.commands.register(REFRESH_COMMAND, async () => {
        const view = await refreshForCommand()
        return commandSummary(view)
      })
    )

    void updateStatusBarSlots(loadingSlotPayloads(), generation).catch(() => undefined)

    const initial = requestRefresh()
    initialRefreshSettled = initial.then(
      () => undefined,
      () => undefined
    )
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    generation++
    clearTimer()
    inFlight?.abort()
    inFlight = undefined
    currentRefresh = undefined
    for (const disposable of disposables.splice(0)) {
      try {
        disposable.dispose()
      } catch {
        // Best-effort cleanup on worker shutdown.
      }
    }
    closeHistoryDb()
  }

  return { start, dispose }
}

function loadingSlotPayloads(): SlotPayload[] {
  return fillSlots([
    {
      text: 'LLM: загрузка…',
      tone: 'neutral',
      tooltip: 'LLM Balance: получение балансов источников…'
    }
  ])
}

function configErrorSlotPayloads(message: string): SlotPayload[] {
  return fillSlots([
    {
      text: 'LLM: ошибка',
      tone: 'danger',
      tooltip: truncateText(
        [
          'LLM Balance: не удалось прочитать конфиг OpenCode.',
          message,
          'Проверьте настройку «OpenCode config path». Клик — повторить.'
        ].join('\n'),
        MAX_TOOLTIP
      )
    }
  ])
}

function sourceSlotPayloads(
  targets: readonly SourceTarget[],
  outcomes: ReadonlyMap<string, SourceOutcome>,
  lastGoodBySource: ReadonlyMap<string, BalanceSnapshot>,
  settings: BalanceSettings
): SlotPayload[] {
  if (targets.length === 0) {
    const p = presentNoSources([])
    return fillSlots([{ text: p.text, tone: p.tone, tooltip: p.tooltip }])
  }

  const items: StatusPresentation[] = targets.slice(0, MAX_SLOTS).map((target) => {
    const outcome = outcomes.get(target.sourceId)
    if (outcome?.ok) {
      return presentBalance(
        outcome.snapshot,
        settings,
        target.label,
        target.adapter.formatting,
        target.title
      )
    }
    const message = outcome && !outcome.ok ? outcome.message : 'Нет данных о балансе.'
    return presentError(
      message,
      lastGoodBySource.get(target.sourceId) ?? null,
      target.label,
      target.adapter.formatting,
      target.title
    )
  })

  if (targets.length > MAX_SLOTS) {
    const extra = targets.length - MAX_SLOTS
    const suffix = `\n… и ещё ${extra} ист. (см. панель LLM Balance)`
    const last = items[items.length - 1]
    last.tooltip = last.tooltip.slice(0, Math.max(0, MAX_TOOLTIP - suffix.length)) + suffix
  }

  return fillSlots(items)
}

function fillSlots(items: readonly StatusPresentation[]): SlotPayload[] {
  const payloads: SlotPayload[] = []
  for (let i = 0; i < MAX_SLOTS; i++) {
    const id = STATUS_BAR_SLOT_IDS[i]
    const item = items[i]
    if (item) {
      payloads.push({
        id,
        icon: STATUS_ICON,
        text: truncateText(item.text.replace(/\s+/g, ' '), 64),
        tone: item.tone,
        tooltip: truncateText(item.tooltip, MAX_TOOLTIP),
        visible: true
      })
    } else {
      payloads.push({ id, visible: false })
    }
  }
  return payloads
}

function formatSpendSummary(summary: SpendWindowSummary, formatting: AmountFormatting): string | null {
  if (summary.spend === null) return null
  return formatAmountText(summary.spend, formatting)
}

function commandSummary(view: BalanceSnapshotView): string {
  if (view.sources.length === 0) {
    if (view.problems.length > 0) {
      return truncateText(`LLM Balance: ${view.problems[0]}`, 180)
    }
    return 'LLM Balance: источники не найдены'
  }
  const okParts: string[] = []
  for (const card of view.sources) {
    if (!card.errorMessage) {
      okParts.push(`${card.label}: ${card.balanceText}`)
    }
  }
  if (okParts.length === 0) {
    const first = view.sources[0]
    return truncateText(`LLM Balance: ошибка (${first.label}: ${first.errorMessage ?? 'нет данных'})`, 180)
  }
  const errors = view.sources.filter((card) => card.errorMessage !== null).length
  const suffix = errors > 0 ? ` · ошибок: ${errors}` : ''
  return truncateText(`${okParts.join('; ')}${suffix}`, 180)
}

function presentationTone(balance: string, lowBalanceThreshold: number): StatusPresentation['tone'] {
  try {
    if (compareDecimal(balance, '0') <= 0) return 'danger'
    if (lowBalanceThreshold > 0 && compareDecimal(balance, String(lowBalanceThreshold)) <= 0) {
      return 'warning'
    }
    return 'success'
  } catch {
    return 'neutral'
  }
}

function extractPathFromMessage(message: string): string | null {
  const match = /(?:не найден:|каталоге)\s+([^\s].*?)(?:\s+нет\s|$)/i.exec(message)
  return match?.[1]?.trim() || null
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const candidate = timer as unknown as { unref?: () => void }
  candidate.unref?.()
}
