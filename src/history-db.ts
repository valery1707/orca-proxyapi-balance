import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addDecimalStrings, compareDecimal } from './money'

export const SCHEMA_VERSION = 1
const DAY_MS = 86_400_000

export type HistorySampleInput = {
  sourceId: string
  adapterId: string
  providerKey: string
  title: string
  fetchedAt: number
  balance: string
  currency: string
  budgetLimit?: string | null
  budgetUsed?: string | null
}

export type SpendSample = {
  balance: string
  currency: string
  budgetLimit: string | null
  budgetUsed: string | null
}

/** Returns a non-negative decimal spend string for an interval, or `null` when not comparable. */
export type SpendCalculator = (prev: SpendSample, curr: SpendSample) => string | null

/** Resolves spend per row by `sourceId`, so mixed-source pages use each adapter's rule. */
export type SourceSpendCalculator = (
  sourceId: string,
  prev: SpendSample,
  curr: SpendSample
) => string | null

export type HistoryRetention = {
  retentionDays: number
  maxSamples: number
}

export type HistoryQueryRow = {
  sourceId: string
  sourceTitle: string
  fetchedAt: number
  balance: string
  currency: string
  budgetLimit: string | null
  budgetUsed: string | null
  spend: string | null
}

export type HistoryQueryResult = {
  entries: HistoryQueryRow[]
  total: number
}

export type SpendWindowSummary = {
  spend: string | null
  currency: string | null
  samples: number
}

export type StoredSourceInfo = {
  sourceId: string
  adapterId: string
  providerKey: string
  title: string
  samplesCount: number
  lastFetchedAt: number | null
}

type SampleDbRow = {
  source_id: string
  source_title?: string
  fetched_at: number
  balance: string
  currency: string
  budget_limit: string | null
  budget_used: string | null
  prev_balance: string | null
  prev_currency: string | null
  prev_budget_limit: string | null
  prev_budget_used: string | null
}

type Statement = ReturnType<DatabaseSync['prepare']>

export type OpenHistoryDbOptions = {
  /** Explicit SQLite file path or `:memory:`; overrides path derivation. */
  filePath?: string
  env?: Record<string, string | undefined>
  moduleUrl?: string
  pluginRoot?: string
  manifestPublisher?: string
  manifestId?: string
}

export function resolveHistoryDbPath(options: OpenHistoryDbOptions = {}): string {
  if (options.filePath) return options.filePath
  const env = options.env ?? process.env
  const userData = env.ORCA_USER_DATA_PATH?.trim()
  if (!userData) return ':memory:'

  const moduleUrl = options.moduleUrl ?? import.meta.url
  const pluginRoot = options.pluginRoot ?? findPluginRoot(dirname(fileURLToPath(moduleUrl)))
  let manifestId = options.manifestId ?? 'llm-balance'
  let publisher = options.manifestPublisher

  if (pluginRoot && (options.manifestId === undefined || options.manifestPublisher === undefined)) {
    try {
      const raw = JSON.parse(readFileSync(join(pluginRoot, 'orca-plugin.json'), 'utf8')) as Record<
        string,
        unknown
      >
      if (options.manifestId === undefined && typeof raw.id === 'string' && raw.id) manifestId = raw.id
      if (publisher === undefined && typeof raw.publisher === 'string' && raw.publisher.trim()) {
        publisher = raw.publisher.trim()
      }
    } catch {
      // Fallback manifest metadata is enough for a safe folder name.
    }
  }

  let pluginKey = ''
  if (pluginRoot) {
    const pluginsDir = join(resolve(userData), 'plugins')
    const rel = relative(pluginsDir, resolve(pluginRoot))
    if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      const first = rel.split(sep)[0]
      if (first && first !== '.' && first !== '..' && !/[\\/]/.test(first)) pluginKey = first
    }
  }
  if (!pluginKey) pluginKey = `${publisher || 'local'}.${manifestId}`

  return join(resolve(userData), 'plugins-data', pluginKey, 'history.sqlite')
}

export function openHistoryDb(options: OpenHistoryDbOptions = {}): HistoryDb {
  return new HistoryDb(resolveHistoryDbPath(options))
}

function findPluginRoot(startDir: string): string | undefined {
  let current = startDir
  for (let i = 0; i < 32; i++) {
    if (existsSync(join(current, 'orca-plugin.json'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

export class HistoryDb {
  private readonly db: DatabaseSync
  private readonly stmts: Record<string, Statement> = {}
  private closed = false

  constructor(filePath: string) {
    if (filePath !== ':memory:') {
      mkdirSync(dirname(filePath), { recursive: true })
    }
    this.db = new DatabaseSync(filePath)
    try {
      this.db.exec('PRAGMA foreign_keys = ON')
      if (filePath !== ':memory:') {
        this.db.exec('PRAGMA journal_mode = WAL')
        this.db.exec('PRAGMA synchronous = NORMAL')
      }
      this.db.exec('PRAGMA busy_timeout = 5000')
      this.migrate()
      this.prepareStatements()
    } catch (error) {
      this.db.close()
      this.closed = true
      throw error
    }
  }

  private migrate(): void {
    const versionRow = this.db.prepare('PRAGMA user_version').get() as
      | { user_version?: number }
      | undefined
    const version = Number(versionRow?.user_version ?? 0)
    if (version === SCHEMA_VERSION) return
    if (version > SCHEMA_VERSION) {
      throw new Error(
        `БД истории имеет неподдерживаемую версию схемы ${version} (ожидается ${SCHEMA_VERSION}).`
      )
    }

    this.db.exec('BEGIN')
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS sources (
          id TEXT PRIMARY KEY,
          adapter_id TEXT NOT NULL,
          provider_key TEXT NOT NULL,
          title TEXT NOT NULL,
          UNIQUE (adapter_id, provider_key)
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS balance_samples (
          source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
          fetched_at INTEGER NOT NULL,
          balance TEXT NOT NULL,
          currency TEXT NOT NULL,
          budget_limit TEXT,
          budget_used TEXT,
          PRIMARY KEY (source_id, fetched_at)
        ) WITHOUT ROWID;

        CREATE INDEX IF NOT EXISTS balance_samples_by_time ON balance_samples(fetched_at);
      `)
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Connection is about to be closed by the caller.
      }
      throw error
    }
  }

  private prepareStatements(): void {
    this.stmts.upsertSource = this.db.prepare(
      `INSERT INTO sources (id, adapter_id, provider_key, title)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         adapter_id = excluded.adapter_id,
         provider_key = excluded.provider_key,
         title = excluded.title`
    )
    this.stmts.upsertSample = this.db.prepare(
      `INSERT INTO balance_samples (source_id, fetched_at, balance, currency, budget_limit, budget_used)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, fetched_at) DO UPDATE SET
         balance = excluded.balance,
         currency = excluded.currency,
         budget_limit = excluded.budget_limit,
         budget_used = excluded.budget_used`
    )
    this.stmts.maxAt = this.db.prepare(
      'SELECT MAX(fetched_at) AS max_at FROM balance_samples WHERE source_id = ?'
    )
    this.stmts.deleteOlder = this.db.prepare(
      'DELETE FROM balance_samples WHERE source_id = ? AND fetched_at < ?'
    )
    this.stmts.deleteBeyondCount = this.db.prepare(
      `DELETE FROM balance_samples
       WHERE source_id = ? AND fetched_at < (
         SELECT fetched_at FROM balance_samples WHERE source_id = ?
         ORDER BY fetched_at DESC LIMIT 1 OFFSET ?
       )`
    )
    this.stmts.countAll = this.db.prepare('SELECT COUNT(*) AS total FROM balance_samples')
    this.stmts.countOne = this.db.prepare(
      'SELECT COUNT(*) AS total FROM balance_samples WHERE source_id = ?'
    )
    this.stmts.pageAll = this.db.prepare(
      buildPageSql('')
    )
    this.stmts.pageOne = this.db.prepare(
      buildPageSql('WHERE b.source_id = ?')
    )
    this.stmts.window = this.db.prepare(`
      WITH ordered AS (
        SELECT fetched_at, balance, currency, budget_limit, budget_used,
               LAG(balance) OVER (ORDER BY fetched_at) AS prev_balance,
               LAG(currency) OVER (ORDER BY fetched_at) AS prev_currency,
               LAG(budget_limit) OVER (ORDER BY fetched_at) AS prev_budget_limit,
               LAG(budget_used) OVER (ORDER BY fetched_at) AS prev_budget_used
        FROM balance_samples
        WHERE source_id = ?
      )
      SELECT fetched_at, balance, currency, budget_limit, budget_used,
             prev_balance, prev_currency, prev_budget_limit, prev_budget_used
      FROM ordered
      WHERE fetched_at >= ? AND fetched_at <= ?
      ORDER BY fetched_at ASC
    `)
    this.stmts.listSources = this.db.prepare(
      `SELECT s.id, s.adapter_id, s.provider_key, s.title,
              COUNT(b.fetched_at) AS samples_count,
              MAX(b.fetched_at) AS last_fetched_at
       FROM sources s
       LEFT JOIN balance_samples b ON b.source_id = s.id
       GROUP BY s.id
       ORDER BY s.adapter_id ASC, s.title ASC, s.id ASC`
    )
    this.stmts.deleteSource = this.db.prepare('DELETE FROM sources WHERE id = ?')
    this.stmts.deleteAllSources = this.db.prepare('DELETE FROM sources')
  }

  /** Inserts or replaces samples of one tick and applies per-source retention atomically. */
  recordSamples(inputs: HistorySampleInput[], retention: HistoryRetention): void {
    this.ensureOpen()
    if (inputs.length === 0) return

    const maxSamples = Math.max(1, Math.trunc(retention.maxSamples))
    const retentionDays = Math.max(0, Math.trunc(retention.retentionDays))

    this.db.exec('BEGIN')
    try {
      const touched = new Set<string>()
      for (const item of inputs) {
        this.stmts.upsertSource.run(item.sourceId, item.adapterId, item.providerKey, item.title)
        this.stmts.upsertSample.run(
          item.sourceId,
          Math.round(item.fetchedAt),
          item.balance,
          item.currency,
          item.budgetLimit ?? null,
          item.budgetUsed ?? null
        )
        touched.add(item.sourceId)
      }

      for (const sourceId of touched) {
        this.stmts.deleteBeyondCount.run(sourceId, sourceId, maxSamples - 1)
        if (retentionDays > 0) {
          const row = this.stmts.maxAt.get(sourceId) as { max_at?: number | null } | undefined
          const maxAt = row?.max_at == null ? null : Number(row.max_at)
          if (maxAt !== null && Number.isFinite(maxAt)) {
            this.stmts.deleteOlder.run(sourceId, maxAt - retentionDays * DAY_MS)
          }
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Best-effort rollback before reporting the write error.
      }
      throw error
    }
  }

  /**
   * Reads one page of history (newest first). Adjacent predecessors are chosen
   * per source in SQL via `LAG` over the full series *before* pagination, so
   * spend on a page boundary is never lost.
   */
  queryHistory(
    options: { sourceId?: string; limit: number; offset: number },
    computeSpend: SourceSpendCalculator
  ): HistoryQueryResult {
    this.ensureOpen()
    const sourceId = options.sourceId?.trim() || undefined
    const limit = Math.max(1, Math.min(10_000, Math.trunc(options.limit) || 50))
    const offset = Math.max(0, Math.trunc(options.offset) || 0)

    const countRow = (
      sourceId ? this.stmts.countOne.get(sourceId) : this.stmts.countAll.get()
    ) as { total?: number } | undefined
    const total = Number(countRow?.total ?? 0)

    const rawRows = (
      sourceId
        ? this.stmts.pageOne.all(sourceId, limit, offset)
        : this.stmts.pageAll.all(limit, offset)
    ) as unknown as SampleDbRow[]

    const entries = rawRows.map((raw): HistoryQueryRow => {
      const row: SampleDbRow = { ...raw }
      return {
        sourceId: row.source_id,
        sourceTitle: row.source_title ?? row.source_id,
        fetchedAt: Number(row.fetched_at),
        balance: row.balance,
        currency: row.currency,
        budgetLimit: row.budget_limit,
        budgetUsed: row.budget_used,
        spend: computeRowSpend(row, row.source_id, computeSpend)
      }
    })

    return { entries, total }
  }

  /** Sums exact interval spends inside `[fromMs, toMs]` for a single source. */
  sumSpendWindow(
    sourceId: string,
    fromMs: number,
    toMs: number,
    computeSpend: SourceSpendCalculator
  ): SpendWindowSummary {
    this.ensureOpen()
    const rows = this.stmts.window.all(
      sourceId,
      Math.round(fromMs),
      Math.round(toMs)
    ) as unknown as SampleDbRow[]
    if (rows.length === 0) {
      return { spend: null, currency: null, samples: 0 }
    }

    let total: string | null = null
    let currency: string | null = rows[rows.length - 1].currency
    for (const raw of rows) {
      const row: SampleDbRow = { ...raw }
      currency = row.currency
      const spend = computeRowSpend(row, sourceId, computeSpend)
      if (spend !== null) {
        total = total === null ? spend : addDecimalStrings(total, spend)
      }
    }

    return {
      spend: total ?? '0',
      currency,
      samples: rows.length
    }
  }

  listSources(): StoredSourceInfo[] {
    this.ensureOpen()
    const rows = this.stmts.listSources.all() as unknown as Array<Record<string, unknown>>
    return rows.map((raw) => {
      const row = { ...raw } as Record<string, unknown>
      return {
        sourceId: String(row.id),
        adapterId: String(row.adapter_id),
        providerKey: String(row.provider_key),
        title: String(row.title),
        samplesCount: Number(row.samples_count ?? 0),
        lastFetchedAt: row.last_fetched_at == null ? null : Number(row.last_fetched_at)
      }
    })
  }

  /** Deletes stored sources (their samples cascade). Omit `sourceId` to clear everything. */
  clearHistory(sourceId?: string): number {
    this.ensureOpen()
    if (sourceId && sourceId.trim()) {
      const info = this.stmts.deleteSource.run(sourceId.trim())
      return Number(info.changes)
    }
    const info = this.stmts.deleteAllSources.run()
    return Number(info.changes)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('БД истории закрыта.')
  }
}

function buildPageSql(whereSql: string): string {
  return `
    WITH ordered AS (
      SELECT b.source_id, s.title AS source_title, b.fetched_at, b.balance, b.currency,
             b.budget_limit, b.budget_used,
             LAG(b.balance) OVER (PARTITION BY b.source_id ORDER BY b.fetched_at) AS prev_balance,
             LAG(b.currency) OVER (PARTITION BY b.source_id ORDER BY b.fetched_at) AS prev_currency,
             LAG(b.budget_limit) OVER (PARTITION BY b.source_id ORDER BY b.fetched_at) AS prev_budget_limit,
             LAG(b.budget_used) OVER (PARTITION BY b.source_id ORDER BY b.fetched_at) AS prev_budget_used
      FROM balance_samples b
      JOIN sources s ON s.id = b.source_id
      ${whereSql}
    )
    SELECT * FROM ordered
    ORDER BY fetched_at DESC, source_id ASC
    LIMIT ? OFFSET ?
  `
}

function computeRowSpend(
  row: SampleDbRow,
  sourceId: string,
  computeSpend: SourceSpendCalculator
): string | null {
  if (row.prev_balance === null || row.prev_currency === null) return null
  if (row.prev_currency !== row.currency) return null
  try {
    const spend = computeSpend(
      sourceId,
      {
        balance: row.prev_balance,
        currency: row.prev_currency,
        budgetLimit: row.prev_budget_limit,
        budgetUsed: row.prev_budget_used
      },
      {
        balance: row.balance,
        currency: row.currency,
        budgetLimit: row.budget_limit,
        budgetUsed: row.budget_used
      }
    )
    if (spend === null) return null
    return compareDecimal(spend, '0') < 0 ? '0' : spend
  } catch {
    return null
  }
}
