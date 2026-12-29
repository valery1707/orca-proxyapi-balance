import {
  compareDecimal,
  formatAmount,
  parseDecimal,
  RUB_FORMATTING,
  type AmountFormatting
} from './money'
import type { SourceBalanceData } from './adapter'

export type StatusTone = 'neutral' | 'success' | 'warning' | 'danger'

export type StatusPresentation = {
  text: string
  tone: StatusTone
  tooltip: string
}

export type BudgetAmounts = {
  limit: string
  used: string
}

/** Orca's limits for `statusBar.update`. */
export const MAX_STATUS_TEXT = 64
export const MAX_TOOLTIP = 256

export function formatAmountText(value: string, formatting: AmountFormatting = RUB_FORMATTING): string {
  return formatAmount(value, formatting)
}

/**
 * Formats an amount as Russian rubles with two decimals, a comma separator and
 * space-grouped thousands: `1 234,56 ₽`.
 */
export function formatRub(amount: string | number): string {
  if (typeof amount === 'number' && !Number.isFinite(amount)) return '—'
  try {
    return formatAmount(typeof amount === 'number' ? String(amount) : amount, RUB_FORMATTING)
  } catch {
    return '—'
  }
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

export function formatBudget(
  budget: BudgetAmounts,
  formatting: AmountFormatting = RUB_FORMATTING
): string {
  return `${formatAmount(budget.used, formatting)} / ${formatAmount(budget.limit, formatting)}`
}

export function truncateText(text: string, maxLength: number): string {
  if (maxLength <= 0) return ''
  if (text.length <= maxLength) return text
  if (maxLength === 1) return '…'
  return `${text.slice(0, maxLength - 1)}…`
}

export function toneForBalance(
  balance: string | number,
  lowBalanceThreshold: number
): StatusTone {
  try {
    const value = parseDecimal(typeof balance === 'number' ? String(balance) : balance)
    if (compareDecimal(value, '0') <= 0) return 'danger'
    if (lowBalanceThreshold > 0 && compareDecimal(value, String(lowBalanceThreshold)) <= 0) {
      return 'warning'
    }
    return 'success'
  } catch {
    return 'neutral'
  }
}

export function statusBadgeText(tone: StatusTone): string {
  switch (tone) {
    case 'success':
      return 'Норма'
    case 'warning':
      return 'Низкий баланс'
    case 'danger':
      return 'Внимание'
    default:
      return 'Баланс'
  }
}

export function formatRelativeTime(seconds: number | undefined): string {
  if (seconds === undefined || seconds <= 0) return 'сейчас'
  if (seconds < 60) return `${Math.round(seconds)}с`
  if (seconds < 3600) return `${Math.round(seconds / 60)}м`
  if (seconds < 86400) return `${Math.round(seconds / 3600)}ч`
  return `${Math.round(seconds / 86400)}д`
}

export function presentBalance(
  snapshot: {
    balance: string
    budget?: BudgetAmounts
    subscription?: SourceBalanceData['subscription']
    fetchedAt: number
    sourceUrl: string
  },
  settings: Pick<BalanceSettingsLike, 'lowBalanceThreshold'>,
  label = 'ProxyAPI',
  formatting: AmountFormatting = RUB_FORMATTING,
  title = label,
  extraTooltipLines: readonly string[] = []
): StatusPresentation {
  const amount = formatAmount(snapshot.balance, formatting)

  let mainText = `${label}: ${amount}`

  const lines = [`${title}: ${amount}`]

  if (snapshot.subscription) {
    const sub = snapshot.subscription
    lines.push(`Подписка: ${sub.tier} (до ${formatDateTime(sub.expiresAt)})`)

    const session = sub.quotas.session
    if (session) {
      const pct = session.limit !== '0' ? Math.round((Number(session.used) / Number(session.limit)) * 100) : 0
      mainText += ` | ${pct}%`
      lines.push(`3ч: ${pct}% (через ${formatRelativeTime(session.resetInSec)})`)
    }

    const week = sub.quotas.week
    if (week) {
      const pct = week.limit !== '0' ? Math.round((Number(week.used) / Number(week.limit)) * 100) : 0
      lines.push(`нед: ${pct}% (через ${formatRelativeTime(week.resetInSec)})`)
    }
  }

  if (snapshot.budget) {
    lines.push(`Бюджет: ${formatBudget(snapshot.budget, formatting)}`)
  }
  for (const extra of extraTooltipLines) {
    lines.push(extra)
  }
  lines.push(`Обновлено: ${formatDateTime(snapshot.fetchedAt)}`)
  lines.push(`Источник: ${snapshot.sourceUrl}`)

  return {
    text: truncateText(mainText, MAX_STATUS_TEXT),
    tone: toneForBalance(snapshot.balance, settings.lowBalanceThreshold),
    tooltip: truncateText(lines.join('\n'), MAX_TOOLTIP)
  }
}

export type BalanceSettingsLike = {
  lowBalanceThreshold: number
}

export function presentError(
  message: string,
  lastSnapshot?: { balance: string; fetchedAt: number } | null,
  label = 'ProxyAPI',
  formatting: AmountFormatting = RUB_FORMATTING,
  title = label
): StatusPresentation {
  const compactMessage = truncateText(message.replace(/\s+/g, ' ').trim(), 120)
  const lines = [`Не удалось получить баланс (${title}).`, compactMessage || 'Неизвестная ошибка']
  if (lastSnapshot) {
    lines.push(
      `Последний известный баланс: ${formatAmount(lastSnapshot.balance, formatting)} (${formatDateTime(lastSnapshot.fetchedAt)})`
    )
  }

  return {
    text: truncateText(`${label}: ошибка`, MAX_STATUS_TEXT),
    tone: 'danger',
    tooltip: truncateText(lines.join('\n'), MAX_TOOLTIP)
  }
}

export function presentNoSources(details: readonly string[] = []): StatusPresentation {
  const lines = [
    'LLM Balance: источники не найдены.',
    ...details,
    'Проверьте провайдеров в конфиге OpenCode или список «Sources» в настройках плагина. Клик — обновить.'
  ]
  return {
    text: 'LLM: нет источников',
    tone: 'neutral',
    tooltip: truncateText(lines.join('\n'), MAX_TOOLTIP)
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}
