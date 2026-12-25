import { assert, test } from 'orca/testing'
import {
  formatBudget,
  formatClockTime,
  formatDateTime,
  formatRub,
  MAX_STATUS_TEXT,
  MAX_TOOLTIP,
  presentBalance,
  presentError,
  toneForBalance,
  truncateText
} from './format'
import type { BalanceSnapshot } from './proxyapi'

const fetchedAt = new Date(2026, 0, 2, 3, 4, 5).getTime()

const snapshot: BalanceSnapshot = {
  balance: 287.9877603788,
  budget: { limit: 1000, used: 712.0122396212 },
  fetchedAt,
  sourceUrl: 'https://api.proxyapi.ru/proxyapi/balance'
}

test('formats ruble amounts with two decimals and grouped thousands', () => {
  assert.equal(formatRub(287.9877603788), '287,99 ₽')
  assert.equal(formatRub(1234567.891), '1 234 567,89 ₽')
  assert.equal(formatRub(0), '0,00 ₽')
  assert.equal(formatRub(-12.346), '-12,35 ₽')
  assert.equal(formatRub(-0.001), '0,00 ₽')
  assert.equal(formatRub(Number.NaN), '—')
  assert.equal(formatRub(Number.POSITIVE_INFINITY), '—')
  assert.equal(formatBudget({ limit: 1000, used: 712.0122396212 }), '712,01 ₽ / 1 000,00 ₽')
})

test('formats local time and date time', () => {
  assert.equal(formatClockTime(fetchedAt), '03:04:05')
  assert.equal(formatDateTime(fetchedAt), '02.01.2026 03:04:05')
  assert.equal(formatClockTime(Number.NaN), '—')
  assert.equal(formatDateTime(Number.NaN), '—')
})

test('truncates text to a maximum length with an ellipsis', () => {
  assert.equal(truncateText('short', 10), 'short')
  assert.equal(truncateText('abcdefghij', 5), 'abcd…')
  assert.equal(truncateText('abcdefghij', 1), '…')
  assert.equal(truncateText('abcdefghij', 0), '')
})

test('chooses tones for depleted, low and normal balances', () => {
  assert.equal(toneForBalance(0, 100), 'danger')
  assert.equal(toneForBalance(-5, 0), 'danger')
  assert.equal(toneForBalance(100, 100), 'warning')
  assert.equal(toneForBalance(50, 100), 'warning')
  assert.equal(toneForBalance(100.01, 100), 'success')
  assert.equal(toneForBalance(5, 0), 'success')
})

test('presents a successful balance with budget, time and source in the tooltip', () => {
  const presentation = presentBalance(snapshot, { lowBalanceThreshold: 100 })
  assert.equal(presentation.text, 'ProxyAPI: 287,99 ₽')
  assert.equal(presentation.tone, 'success')
  assert.equal(
    presentation.tooltip,
    [
      'ProxyAPI: 287,99 ₽',
      'Бюджет: 712,01 ₽ / 1 000,00 ₽',
      'Обновлено: 02.01.2026 03:04:05',
      'Источник: https://api.proxyapi.ru/proxyapi/balance'
    ].join('\n')
  )

  const withoutBudget = presentBalance(
    { ...snapshot, budget: undefined, balance: 50 },
    { lowBalanceThreshold: 100 }
  )
  assert.equal(withoutBudget.tone, 'warning')
  assert.ok(!withoutBudget.tooltip.includes('Бюджет'))
})

test('keeps status text and tooltips within Orca limits', () => {
  const longSource: BalanceSnapshot = {
    ...snapshot,
    sourceUrl: `https://example.test/${'a'.repeat(500)}`
  }
  const presentation = presentBalance(longSource, { lowBalanceThreshold: 100 })
  assert.ok(presentation.text.length <= MAX_STATUS_TEXT)
  assert.ok(presentation.tooltip.length <= MAX_TOOLTIP)
  assert.ok(presentation.tooltip.endsWith('…'))

  const error = presentError('x'.repeat(500))
  assert.ok(error.tooltip.length <= MAX_TOOLTIP)
  assert.ok(error.tooltip.endsWith('…'))
})

test('presents errors and keeps the last known balance when available', () => {
  const plain = presentError('HTTP 502: upstream failed')
  assert.equal(plain.text, 'ProxyAPI: ошибка')
  assert.equal(plain.tone, 'danger')
  assert.equal(
    plain.tooltip,
    'Не удалось получить баланс ProxyAPI.\nHTTP 502: upstream failed'
  )

  const withLast = presentError('HTTP 401', snapshot)
  assert.equal(
    withLast.tooltip,
    [
      'Не удалось получить баланс ProxyAPI.',
      'HTTP 401',
      'Последний известный баланс: 287,99 ₽ (02.01.2026 03:04:05)'
    ].join('\n')
  )
})
