import type { BalanceBudget, BalanceSnapshot } from './proxyapi'
import type { BalanceSettings } from './settings'

export type StatusTone = 'neutral' | 'success' | 'warning' | 'danger'

export type StatusPresentation = {
  text: string
  tone: StatusTone
  tooltip: string
}

/** Orca's limits for `statusBar.update`. */
export const MAX_STATUS_TEXT = 64
export const MAX_TOOLTIP = 256

/**
 * Formats an amount as Russian rubles with two decimals, a comma separator and
 * space-grouped thousands: `1 234,56 ₽`.
 */
export function formatRub(amount: number): string {
  if (!Number.isFinite(amount)) return '—'
  const rounded = Math.round(amount * 100) / 100
  if (!Number.isFinite(rounded)) return '—'
  const negative = rounded < 0
  const fixed = Math.abs(rounded).toFixed(2)
  const [integerPart, fractionPart] = fixed.split('.')
  const grouped = integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
  return `${negative ? '-' : ''}${grouped},${fractionPart} ₽`
}

/** Local wall-clock time as `HH:MM:SS`. */
export function formatClockTime(timestampMs: number): string {
  const date = new Date(timestampMs)
  if (Number.isNaN(date.getTime())) return '—'
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** Local date and time as `DD.MM.YYYY HH:MM:SS`. */
export function formatDateTime(timestampMs: number): string {
  const date = new Date(timestampMs)
  if (Number.isNaN(date.getTime())) return '—'
  return `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)}.${date.getFullYear()} ${formatClockTime(timestampMs)}`
}

export function formatBudget(budget: BalanceBudget): string {
  return `${formatRub(budget.used)} / ${formatRub(budget.limit)}`
}

export function truncateText(text: string, maxLength: number): string {
  if (maxLength <= 0) return ''
  if (text.length <= maxLength) return text
  if (maxLength === 1) return '…'
  return `${text.slice(0, maxLength - 1)}…`
}

export function toneForBalance(balance: number, lowBalanceThreshold: number): StatusTone {
  if (balance <= 0) return 'danger'
  if (lowBalanceThreshold > 0 && balance <= lowBalanceThreshold) return 'warning'
  return 'success'
}

export function presentBalance(
  snapshot: BalanceSnapshot,
  settings: Pick<BalanceSettings, 'lowBalanceThreshold'>
): StatusPresentation {
  const amount = formatRub(snapshot.balance)
  const lines = [`ProxyAPI: ${amount}`]
  if (snapshot.budget) {
    lines.push(`Бюджет: ${formatBudget(snapshot.budget)}`)
  }
  lines.push(`Обновлено: ${formatDateTime(snapshot.fetchedAt)}`)
  lines.push(`Источник: ${snapshot.sourceUrl}`)

  return {
    text: truncateText(`ProxyAPI: ${amount}`, MAX_STATUS_TEXT),
    tone: toneForBalance(snapshot.balance, settings.lowBalanceThreshold),
    tooltip: truncateText(lines.join('\n'), MAX_TOOLTIP)
  }
}

export function presentError(
  message: string,
  lastSnapshot?: BalanceSnapshot | null
): StatusPresentation {
  const lines = ['Не удалось получить баланс ProxyAPI.', message]
  if (lastSnapshot) {
    lines.push(
      `Последний известный баланс: ${formatRub(lastSnapshot.balance)} (${formatDateTime(lastSnapshot.fetchedAt)})`
    )
  }

  return {
    text: 'ProxyAPI: ошибка',
    tone: 'danger',
    tooltip: truncateText(lines.join('\n'), MAX_TOOLTIP)
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}
