import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  formatClockTime,
  formatRub,
  presentBalance,
  presentError,
  type StatusPresentation,
  type StatusTone
} from './format'
import { appendSample, HISTORY_KEY, parseHistory, sampleFromSnapshot } from './history'
import { resolveOpenCodeProviderConfig } from './opencode-config'
import { fetchBalance, type BalanceSnapshot } from './proxyapi'
import { parseSettings, refreshIntervalMs, type BalanceSettings } from './settings'

export const STATUS_BAR_ID = 'balance'
export const REFRESH_COMMAND = 'proxyapi-balance.refresh'

const STATUS_ICON = 'gauge' as const
const FETCH_TIMEOUT_MS = 10_000

type RefreshResult =
  | { status: 'ok'; snapshot: BalanceSnapshot; settings: BalanceSettings }
  | { status: 'error'; message: string; settings: BalanceSettings }
  | { status: 'superseded' }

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
  let currentRefresh: Promise<RefreshResult> | undefined
  let lastSnapshot: BalanceSnapshot | null = null
  let lastLoggedError = ''
  let lastLoggedStorageError = ''
  let lastSent: StatusPresentation | undefined
  let historyQueue: Promise<void> = Promise.resolve()

  async function updateStatus(presentation: StatusPresentation): Promise<void> {
    if (disposed) return
    if (
      lastSent &&
      lastSent.text === presentation.text &&
      lastSent.tone === presentation.tone &&
      lastSent.tooltip === presentation.tooltip
    ) {
      return
    }
    lastSent = presentation
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: presentation.text,
        icon: STATUS_ICON,
        tone: presentation.tone as StatusTone,
        tooltip: presentation.tooltip,
        visible: true
      })
    } catch (error) {
      orca.log(`statusBar.update failed: ${describeError(error)}`)
    }
  }

  function logErrorOnce(message: string): void {
    if (message === lastLoggedError) return
    lastLoggedError = message
    orca.log(`ProxyAPI balance error: ${message}`)
  }

  function logStorageErrorOnce(message: string): void {
    if (message === lastLoggedStorageError) return
    lastLoggedStorageError = message
    orca.log(message)
  }

  function recordHistory(snapshot: BalanceSnapshot): Promise<void> {
    const run = async (): Promise<void> => {
      if (disposed) return
      try {
        const stored = await orca.storage.get(HISTORY_KEY)
        if (disposed) return
        const current = parseHistory(stored)
        const next = appendSample(current, sampleFromSnapshot(snapshot))
        if (next === current) return
        await orca.storage.set(HISTORY_KEY, next as unknown as JsonValue)
      } catch (error) {
        logStorageErrorOnce(`history update failed: ${describeError(error)}`)
      }
    }
    const queued = historyQueue.then(run, run)
    historyQueue = queued
    return queued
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
      void requestRefresh()
    }, refreshIntervalMs(currentSettings))
    unrefTimer(timer)
  }

  function requestRefresh(): Promise<RefreshResult> {
    clearTimer()
    const myGeneration = ++generation
    inFlight?.abort()
    const controller = new AbortController()
    inFlight = controller

    const promise = executeRefresh(myGeneration, controller)
    currentRefresh = promise
    void promise.then(() => {
      if (currentRefresh === promise) currentRefresh = undefined
    })
    return promise
  }

  async function executeRefresh(
    myGeneration: number,
    controller: AbortController
  ): Promise<RefreshResult> {
    try {
      let currentSettings: BalanceSettings
      try {
        currentSettings = parseSettings(await orca.settings.get())
      } catch (error) {
        orca.log(`settings.get failed: ${describeError(error)}`)
        currentSettings = parseSettings({})
      }

      if (disposed || myGeneration !== generation) return { status: 'superseded' }

      let result: RefreshResult
      try {
        const config = await resolveOpenCodeProviderConfig({
          configPath: currentSettings.configPath,
          providerId: currentSettings.providerId
        })
        if (disposed || myGeneration !== generation) return { status: 'superseded' }

        const snapshot = await fetchBalance({
          baseURL: config.baseURL,
          apiKey: config.apiKey,
          balanceUrl: currentSettings.balanceUrl || undefined,
          timeoutMs: FETCH_TIMEOUT_MS,
          signal: controller.signal
        })
        result = { status: 'ok', snapshot, settings: currentSettings }
      } catch (error) {
        if (disposed || myGeneration !== generation) return { status: 'superseded' }
        result = { status: 'error', message: describeError(error), settings: currentSettings }
      }

      if (result.status === 'ok') {
        lastSnapshot = result.snapshot
        lastLoggedError = ''
        await updateStatus(presentBalance(result.snapshot, result.settings))
      } else {
        logErrorOnce(result.message)
        await updateStatus(presentError(result.message, lastSnapshot))
      }

      if (disposed || myGeneration !== generation) return { status: 'superseded' }

      if (result.status === 'ok') {
        await recordHistory(result.snapshot)
        if (disposed || myGeneration !== generation) return { status: 'superseded' }
      }

      scheduleNext(result.settings, myGeneration)
      return result
    } finally {
      if (inFlight === controller) inFlight = undefined
    }
  }

  async function refreshForCommand(): Promise<RefreshResult> {
    let result = await requestRefresh()
    while (result.status === 'superseded') {
      result = await (currentRefresh ?? requestRefresh())
    }
    return result
  }

  function start(): void {
    const settingsSubscription = orca.settings.onDidChange(() => {
      if (disposed) return
      void requestRefresh()
    })
    disposables.push(settingsSubscription)

    const commandSubscription = orca.commands.register(REFRESH_COMMAND, async () => {
      const result = await refreshForCommand()
      return commandResult(result)
    })
    disposables.push(commandSubscription)

    void updateStatus({
      text: 'ProxyAPI: …',
      tone: 'neutral',
      tooltip: 'ProxyAPI: ожидание данных о балансе'
    })
    void requestRefresh()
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
        // The worker is shutting down; nothing useful to do with a failing dispose.
      }
    }
  }

  return { start, dispose }
}

function commandResult(result: RefreshResult): string {
  if (result.status === 'ok') {
    return `ProxyAPI: ${formatRub(result.snapshot.balance)} (обновлено в ${formatClockTime(result.snapshot.fetchedAt)})`
  }
  if (result.status === 'error') {
    return `ProxyAPI: ошибка — ${result.message}`
  }
  return 'ProxyAPI: обновление отменено'
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const candidate = timer as unknown as { unref?: () => void }
  candidate.unref?.()
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
