// Contract between src/worker.ts and src/panel.tsx. Types only: safe to import from both.
export {}

export type BridgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type SourceCardView = {
  sourceId: string
  adapterId: string
  providerKey: string
  title: string
  label: string
  tone: BridgeTone
  statusText: string
  /** Formatted current balance, or the last known balance when `isStale` is true. */
  balanceText: string
  isStale: boolean
  budgetText: string | null
  currency: string
  sourceUrl: string
  errorMessage: string | null
  updatedText: string
  fetchedAt: number | null
  spend1hText: string | null
  spend24hText: string | null
  spend7dText: string | null
  subscription: {
    tier: string
    expiresAtText: string
    quotas: Array<{
      id: string
      used: string
      limit: string
      percent: number
      window: string | null
    }>
  } | null
}

export type BalanceSnapshotView = {
  generatedAt: number
  refreshing: boolean
  /** Resolved OpenCode config path, when known. Never contains API keys. */
  configPath: string
  sources: SourceCardView[]
  problems: string[]
  historyAvailable: boolean
  historyError: string | null
}

export type HistoryEntryView = {
  key: string
  sourceId: string
  sourceTitle: string
  fetchedAt: number
  timeText: string
  balanceText: string
  budgetText: string
  spendText: string
  /** Exact unrounded decimal strings (used for CSV export and precision audit). */
  balance: string
  currency: string
  budgetLimit: string | null
  budgetUsed: string | null
  spend: string | null
}

export type HistoryPageView = {
  entries: HistoryEntryView[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
  error: string | null
}

export type HistorySourceItem = {
  sourceId: string
  title: string
  adapterId: string
  samplesCount: number
}

declare module 'orca' {
  interface PluginRequests {
    'llm-balance.getSnapshot': { output: BalanceSnapshotView }
    'llm-balance.refresh': { output: BalanceSnapshotView }
    'llm-balance.history': {
      input: { sourceId?: string; limit?: number; offset?: number }
      output: HistoryPageView
    }
    'llm-balance.sources': { output: HistorySourceItem[] }
    'llm-balance.clearHistory': {
      input: { sourceId?: string }
      output: { deleted: number }
    }
  }
  interface PluginPanelEvents {
    'llm-balance.snapshot': BalanceSnapshotView
  }
}
