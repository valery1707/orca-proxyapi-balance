import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  files,
  Heading,
  KeyValue,
  plugin,
  read,
  Row,
  Select,
  set,
  Stack,
  Tab,
  Table,
  Tabs,
  Text,
  atom,
  type KeyValueItem,
  type PanelContext,
  type TableColumn,
  type TableRow,
  type Tone
} from 'orca'
import type {
  BalanceSnapshotView,
  HistoryEntryView,
  HistoryPageView,
  HistorySourceItem,
  SourceCardView
} from './bridge'

const PAGE_SIZE = 50
const EXPORT_PAGE_SIZE = 500
const MAX_EXPORT_ROWS = 10_000

const snapshotAtom = atom<BalanceSnapshotView | null>(null)
const historyAtom = atom<HistoryPageView | null>(null)
const historySourcesAtom = atom<HistorySourceItem[]>([])
const refreshingAtom = atom(false)
const historyBusyAtom = atom(false)
const actionErrorAtom = atom<string | null>(null)
const noticeAtom = atom<string | null>(null)
const confirmClearAtom = atom(false)
const offsetAtom = atom(0)
const ALL_SOURCES = 'all'

const sourceFilterAtom = atom('llm-balance.sourceFilter', ALL_SOURCES, { persist: 'plugin' })
const tabAtom = atom('llm-balance.tab', 'overview', { persist: 'plugin' })

let historyRequestSeq = 0
let refreshInProgress = false

const HISTORY_COLUMNS: readonly TableColumn[] = [
  { key: 'time', label: 'Время', width: 'md' },
  { key: 'source', label: 'Источник', width: 'md' },
  { key: 'balance', label: 'Баланс', align: 'end', width: 'sm' },
  { key: 'spend', label: 'Расход', align: 'end', width: 'sm' },
  { key: 'budget', label: 'Бюджет (исп./лимит)', width: 'md', hideBelow: 'md' }
]

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('llm-balance.snapshot', (payload) => {
      set(snapshotAtom, payload)
    })
  )

  void (async () => {
    try {
      const snap = await plugin.request('llm-balance.getSnapshot')
      if (!ctx.signal.aborted) set(snapshotAtom, snap)
    } catch (error) {
      if (!ctx.signal.aborted) set(actionErrorAtom, describeError(error))
    }
    await Promise.all([loadHistory(), loadHistorySources()]).catch(() => undefined)
  })().catch(() => undefined)
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const history = read(historyAtom)
  const refreshing = read(refreshingAtom)
  const historyBusy = read(historyBusyAtom)
  const actionError = read(actionErrorAtom)
  const notice = read(noticeAtom)
  const confirmClear = read(confirmClearAtom)
  const tab = read(tabAtom)
  const sourceFilter = read(sourceFilterAtom)
  const offset = read(offsetAtom)

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <Heading>LLM Balance</Heading>
        <Row gap="xs" align="center">
          <Button
            size="sm"
            variant="outline"
            icon="refresh"
            disabled={refreshing}
            tooltip="Запросить балансы у всех источников сейчас"
            onPress={() => void refreshAll()}
          >
            {refreshing ? 'Обновление…' : 'Обновить'}
          </Button>
          <Button
            size="sm"
            variant="outline"
            icon="download"
            tooltip="Сохранить историю по текущему фильтру в CSV (точные суммы)"
            onPress={() => void exportCsv()}
          >
            Экспорт CSV
          </Button>
        </Row>
      </Row>

      <Text muted size="xs">
        {snapshot
          ? `Данные на ${formatLocalDateTime(snapshot.generatedAt)} · Конфиг: ${snapshot.configPath || 'не найден'}`
          : 'Подключение к воркеру плагина…'}
      </Text>

      {actionError ? (
        <Callout tone="danger" title="Ошибка">
          <Text size="sm">{actionError}</Text>
          <Button size="xs" variant="ghost" onPress={() => set(actionErrorAtom, null)}>
            Скрыть ошибку
          </Button>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone="accent" title="Готово">
          <Text size="sm">{notice}</Text>
        </Callout>
      ) : null}

      {snapshot?.historyError ? (
        <Callout tone="warning" title="История SQLite недоступна">
          <Text size="sm">
            Опрос балансов и статус-бар продолжают работать. Причина: {snapshot.historyError}
          </Text>
        </Callout>
      ) : null}

      {snapshot && snapshot.problems.length > 0 ? (
        <Callout tone="warning" title="Замечания к источникам">
          <Stack gap="xs">
            {snapshot.problems.map((problem, index) => (
              <Text key={`problem-${index}`} size="sm">
                {problem}
              </Text>
            ))}
          </Stack>
        </Callout>
      ) : null}

      <Tabs
        label="Разделы LLM Balance"
        value={tab}
        onChange={(value) => {
          set(tabAtom, value)
          if (value === 'history') {
            void Promise.all([loadHistory(), loadHistorySources()]).catch((error) =>
              set(actionErrorAtom, describeError(error))
            )
          }
        }}
      >
        <Tab value="overview" label="Обзор">
          {!snapshot ? (
            <Text muted size="sm">
              Загрузка балансов…
            </Text>
          ) : snapshot.sources.length === 0 ? (
            <Stack gap="sm">
              <EmptyState
                icon="gauge"
                title="Источники баланса не найдены"
                description="Плагин ищет провайдеров proxyapi и routerai в конфиге OpenCode (по ключу или baseURL). Можно явно задать список Sources в настройках плагина."
              />
              <Button variant="outline" size="sm" onPress={() => void refreshAll()}>
                Проверить снова
              </Button>
            </Stack>
          ) : (
            <Stack gap="sm">{snapshot.sources.map((card) => renderSourceCard(card))}</Stack>
          )}
        </Tab>

        <Tab value="history" label="История">
          <Stack gap="sm">
            <Row gap="sm" align="end" wrap>
              <Select
                label="Источник истории"
                value={sourceFilter}
                options={buildFilterOptions(sourceFilter)}
                onChange={(value) => {
                  void selectSourceFilter(value)
                }}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={historyBusy}
                onPress={() => {
                  void Promise.all([loadHistory(), loadHistorySources()]).catch((error) =>
                    set(actionErrorAtom, describeError(error))
                  )
                }}
              >
                {historyBusy ? 'Загрузка…' : 'Обновить историю'}
              </Button>
              <Button
                size="sm"
                variant={confirmClear ? 'solid' : 'outline'}
                tone={confirmClear ? 'danger' : 'neutral'}
                onPress={() => void pressClearHistory()}
              >
                {confirmClear ? 'Подтвердить очистку' : 'Очистить историю'}
              </Button>
              {confirmClear ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onPress={() => set(confirmClearAtom, false)}
                >
                  Отмена
                </Button>
              ) : null}
            </Row>

            {confirmClear ? (
              <Text tone="warning" size="xs">
                {sourceFilter !== ALL_SOURCES
                  ? 'Будет удалена история выбранного источника. Для отмены нажмите «Отмена».'
                  : 'Будет удалена история всех источников. Для отмены нажмите «Отмена».'}
              </Text>
            ) : null}

            {history?.error ? (
              <Callout tone="danger" title="Не удалось прочитать историю">
                <Text size="sm">{history.error}</Text>
              </Callout>
            ) : null}

            <Table
              label="История балансов"
              columns={HISTORY_COLUMNS}
              rows={buildTableRows(history)}
              emptyText="Сохранённых замеров пока нет."
              maxHeight="lg"
            />

            <Row justify="between" align="center" wrap>
              <Text muted size="xs">
                {history
                  ? `Записей на странице: ${history.entries.length} из ${history.total} (смещение ${history.offset})`
                  : 'История ещё не загружена'}
              </Text>
              <Row gap="xs">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={offset === 0 || historyBusy}
                  onPress={() => void changePage(-PAGE_SIZE)}
                >
                  Новее
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!history?.hasMore || historyBusy}
                  onPress={() => void changePage(PAGE_SIZE)}
                >
                  Раньше
                </Button>
              </Row>
            </Row>
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}

function renderSourceCard(card: SourceCardView) {
  const items: KeyValueItem[] = []
  if (card.subscription) {
    const sub = card.subscription
    items.push({ label: 'Подписка', value: `${sub.tier} (до ${sub.expiresAtText})` })
    for (const quota of sub.quotas) {
      const pct = Math.round(quota.percent)
      const label = quota.id === 'session' ? 'Окно (3ч)' : quota.id === 'week' ? 'Окно (нед)' : `Лимит ${quota.id}`
      items.push({ label, value: `${quota.used} / ${quota.limit} (${pct}%)` })
    }
  }
  if (card.budgetText) items.push({ label: 'Бюджет (исп. / лимит)', value: card.budgetText })
  items.push(
    { label: 'Расход за 1 ч', value: card.spend1hText ?? '—' },
    { label: 'Расход за 24 ч', value: card.spend24hText ?? '—' },
    { label: 'Расход за 7 дней', value: card.spend7dText ?? '—' },
    {
      label: card.isStale ? 'Последнее известное значение от' : 'Обновлено',
      value: card.updatedText
    }
  )
  if (card.sourceUrl) items.push({ label: 'URL баланса', value: card.sourceUrl })

  const badgeTone: Tone = card.isStale ? 'warning' : card.tone

  return (
    <Card key={card.sourceId} title={card.title} description={`${card.label} · ${card.sourceId}`}>
      <Stack gap="xs">
        <Row justify="between" align="center" wrap>
          <Badge tone={badgeTone}>{card.statusText}</Badge>
          <Heading level={3}>{card.balanceText}</Heading>
        </Row>
        {card.errorMessage ? (
          <Text tone="danger" size="sm">
            {card.errorMessage}
          </Text>
        ) : null}
        <KeyValue items={items} />
      </Stack>
    </Card>
  )
}

function buildTableRows(history: HistoryPageView | null): TableRow[] {
  if (!history) return []
  return history.entries.map((entry) => ({
    key: entry.key,
    cells: {
      time: entry.timeText,
      source: entry.sourceTitle,
      balance: entry.balanceText,
      spend: entry.spendText,
      budget: entry.budgetText
    }
  }))
}

function buildFilterOptions(current: string): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [
    { value: ALL_SOURCES, label: 'Все источники' }
  ]
  const known = new Set<string>([ALL_SOURCES])
  for (const source of read(historySourcesAtom)) {
    if (known.has(source.sourceId)) continue
    known.add(source.sourceId)
    options.push({
      value: source.sourceId,
      label: `${source.title} (${source.samplesCount})`
    })
  }
  for (const card of read(snapshotAtom)?.sources ?? []) {
    if (known.has(card.sourceId)) continue
    known.add(card.sourceId)
    options.push({ value: card.sourceId, label: card.title })
  }
  if (current && !known.has(current)) {
    options.push({ value: current, label: current })
  }
  return options
}

function activeFilterSourceId(): string | undefined {
  const raw = read(sourceFilterAtom).trim()
  return raw && raw !== ALL_SOURCES ? raw : undefined
}

async function loadHistory(): Promise<void> {
  const seq = ++historyRequestSeq
  const sourceId = activeFilterSourceId()
  const offset = read(offsetAtom)
  set(historyBusyAtom, true)
  try {
    const page = await plugin.request('llm-balance.history', {
      ...(sourceId ? { sourceId } : {}),
      limit: PAGE_SIZE,
      offset
    })
    if (seq !== historyRequestSeq) return
    set(historyAtom, page)
    if (!page.error && offset > 0 && page.entries.length === 0 && page.total > 0) {
      // The filter's total shrank; step back to the last non-empty page.
      const lastOffset = Math.max(0, (Math.ceil(page.total / PAGE_SIZE) - 1) * PAGE_SIZE)
      set(offsetAtom, lastOffset)
      const retry = await plugin.request('llm-balance.history', {
        ...(sourceId ? { sourceId } : {}),
        limit: PAGE_SIZE,
        offset: lastOffset
      })
      if (seq === historyRequestSeq) set(historyAtom, retry)
    }
  } catch (error) {
    if (seq === historyRequestSeq) set(actionErrorAtom, describeError(error))
  } finally {
    if (seq === historyRequestSeq) set(historyBusyAtom, false)
  }
}

async function loadHistorySources(): Promise<void> {
  try {
    const sources = await plugin.request('llm-balance.sources')
    set(historySourcesAtom, sources)
  } catch {
    // Source suggestions are best-effort; cards still provide filter options.
  }
}

async function refreshAll(): Promise<void> {
  if (refreshInProgress) return
  refreshInProgress = true
  set(refreshingAtom, true)
  set(actionErrorAtom, null)
  try {
    const snap = await plugin.request('llm-balance.refresh')
    set(snapshotAtom, snap)
    await Promise.all([loadHistory(), loadHistorySources()])
  } catch (error) {
    set(actionErrorAtom, describeError(error))
  } finally {
    refreshInProgress = false
    set(refreshingAtom, false)
  }
}

async function selectSourceFilter(value: string): Promise<void> {
  set(sourceFilterAtom, value)
  set(offsetAtom, 0)
  set(confirmClearAtom, false)
  await loadHistory()
}

async function changePage(delta: number): Promise<void> {
  const next = Math.max(0, read(offsetAtom) + delta)
  set(offsetAtom, next)
  await loadHistory()
}

async function pressClearHistory(): Promise<void> {
  if (!read(confirmClearAtom)) {
    set(confirmClearAtom, true)
    return
  }
  set(confirmClearAtom, false)
  const sourceId = activeFilterSourceId()
  try {
    const result = await plugin.request('llm-balance.clearHistory', sourceId ? { sourceId } : {})
    set(offsetAtom, 0)
    await Promise.all([loadHistory(), loadHistorySources()])
    setActionNotice(`История очищена. Удалено источников: ${result.deleted}.`)
  } catch (error) {
    set(actionErrorAtom, describeError(error))
  }
}

function setActionNotice(text: string): void {
  set(actionErrorAtom, null)
  set(noticeAtom, text)
}

async function exportCsv(): Promise<void> {
  const sourceId = activeFilterSourceId()
  set(actionErrorAtom, null)
  try {
    const rows: HistoryEntryView[] = []
    let offset = 0
    let failed: string | null = null

    while (rows.length < MAX_EXPORT_ROWS) {
      const page = await plugin.request('llm-balance.history', {
        ...(sourceId ? { sourceId } : {}),
        limit: EXPORT_PAGE_SIZE,
        offset
      })
      if (page.error) {
        failed = page.error
        break
      }
      rows.push(...page.entries)
      if (!page.hasMore || page.entries.length === 0) break
      offset += page.entries.length
    }

    if (failed && rows.length === 0) {
      set(actionErrorAtom, failed)
      return
    }

    const csv = buildCsv(rows)
    const result = await files.saveAs({
      suggestedName: csvFileName(),
      mimeType: 'text/csv;charset=utf-8',
      data: csv
    })
    if (result.status === 'saved') {
      setActionNotice(`Экспортировано строк: ${rows.length}.`)
    } else {
      set(noticeAtom, 'Экспорт CSV отменён.')
    }
  } catch (error) {
    set(actionErrorAtom, describeError(error))
  }
}

function buildCsv(rows: readonly HistoryEntryView[]): string {
  const header = [
    'Источник',
    'ID источника',
    'Время (мс)',
    'Дата и время',
    'Баланс (точно)',
    'Валюта',
    'Лимит бюджета',
    'Использовано бюджета',
    'Расход за интервал (точно)'
  ]
  const lines = [header.map(csvCell).join(';')]
  for (const row of rows) {
    lines.push(
      [
        row.sourceTitle,
        row.sourceId,
        String(row.fetchedAt),
        row.timeText,
        row.balance,
        row.currency,
        row.budgetLimit ?? '',
        row.budgetUsed ?? '',
        row.spend ?? ''
      ]
        .map(csvCell)
        .join(';')
    )
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`
}

function csvCell(value: string): string {
  if (/[";\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`
  return value
}

function csvFileName(): string {
  const now = new Date()
  const stamp = [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate())
  ].join('') + `-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
  return `llm-balance-history-${stamp}.csv`
}

function formatLocalDateTime(timestampMs: number): string {
  const date = new Date(timestampMs)
  if (Number.isNaN(date.getTime())) return '—'
  return (
    `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)}.${date.getFullYear()} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  )
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
