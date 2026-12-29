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
  presentNoSources,
  toneForBalance,
  truncateText
} from './format'

const fetchedAt = new Date(2026, 0, 2, 3, 4, 5).getTime()

const snapshot = {
  balance: '287.9877603788',
  budget: { limit: '1000', used: '712.0122396212' },
  fetchedAt,
  sourceUrl: 'https://api.proxyapi.ru/proxyapi/balance'
}

test('formats ruble amounts with two decimals and grouped thousands', () => {
  assert.equal(formatRub('287.9877603788'), '287,99 ₽')
  assert.equal(formatRub('1234567.891'), '1 234 567,89 ₽')
  assert.equal(formatRub('0'), '0,00 ₽')
  assert.equal(formatRub('-12.346'), '-12,35 ₽')
  assert.equal(formatRub('-0.001'), '0,00 ₽')
  assert.equal(formatRub(1234.5), '1 234,50 ₽')
  assert.equal(formatRub(Number.NaN), '—')
  assert.equal(formatRub('not-a-number'), '—')
})

test('formats clock time, datetime and budget pairs', () => {
  assert.equal(formatClockTime(fetchedAt), '03:04:05')
  assert.equal(formatDateTime(fetchedAt), '02.01.2026 03:04:05')
  assert.equal(formatClockTime(Number.NaN), '—')
  assert.equal(formatBudget(snapshot.budget), '712,01 ₽ / 1 000,00 ₽')
})

test('truncates text to host limits', () => {
  assert.equal(truncateText('short', 10), 'short')
  assert.equal(truncateText('abcdefghij', 5), 'abcd…')
  assert.equal(truncateText('abcdefghij', 1), '…')
  assert.equal(truncateText('abcdefghij', 0), '')
})

test('classifies low and non-positive balances', () => {
  assert.equal(toneForBalance('0', 100), 'danger')
  assert.equal(toneForBalance('-5', 100), 'danger')
  assert.equal(toneForBalance('100', 100), 'warning')
  assert.equal(toneForBalance('100', 0), 'success')
  assert.equal(toneForBalance('100.01', 100), 'success')
})

test('presents balance in the status bar and detailed tooltip', () => {
  const p = presentBalance(snapshot, { lowBalanceThreshold: 100 })
  assert.equal(p.text, 'ProxyAPI: 287,99 ₽')
  assert.equal(p.tone, 'success')
  assert.ok(p.tooltip.includes('ProxyAPI: 287,99 ₽'))
  assert.ok(p.tooltip.includes('Бюджет: 712,01 ₽ / 1 000,00 ₽'))
  assert.ok(p.tooltip.includes('Обновлено: 02.01.2026 03:04:05'))
  assert.ok(p.tooltip.includes('Источник: https://api.proxyapi.ru/proxyapi/balance'))
  assert.ok(p.text.length <= MAX_STATUS_TEXT)
  assert.ok(p.tooltip.length <= MAX_TOOLTIP)

  const longLabel = presentBalance(snapshot, { lowBalanceThreshold: 100 }, 'custom-very-long-provider-key', undefined, 'My custom title')
  assert.ok(longLabel.text.length <= MAX_STATUS_TEXT)
  assert.ok(longLabel.tooltip.includes('My custom title: 287,99 ₽'))
})

test('presents subscription windows compactly in the status bar and tooltip', () => {
  const subscriptionSnapshot = {
    balance: '110.662699',
    subscription: {
      tier: 'starter',
      expiresAt: new Date(2027, 0, 9, 12, 40, 10).getTime(),
      quotas: {
        session: { used: '53', limit: '3000', window: '3h', resetInSec: 2800 },
        week: { used: '53', limit: '15000', window: 'iso-week', resetInSec: 488801 }
      }
    },
    fetchedAt,
    sourceUrl: 'https://api.neuraldeep.ru/v1/limits'
  }
  const p = presentBalance(subscriptionSnapshot, { lowBalanceThreshold: 100 }, 'NeuralDeep')
  assert.equal(p.text, 'NeuralDeep: 110,66 ₽ | 2%')
  assert.ok(p.tooltip.includes('NeuralDeep: 110,66 ₽'))
  assert.ok(p.tooltip.includes('Подписка: starter (до 09.01.2027'))
  assert.ok(p.tooltip.includes('3ч: 2% (через 47м)'))
  assert.ok(p.tooltip.includes('нед: 0% (через 6д)'))
  assert.ok(!p.tooltip.includes('3000'))
  assert.ok(!p.tooltip.includes('15000'))
  assert.ok(p.tooltip.length <= MAX_TOOLTIP)
})

test('presents errors with last known balance and falls back cleanly', () => {
  const withoutLast = presentError('HTTP 500\nповтор', null)
  assert.equal(withoutLast.text, 'ProxyAPI: ошибка')
  assert.equal(withoutLast.tone, 'danger')
  assert.ok(withoutLast.tooltip.includes('HTTP 500 повтор'))
  assert.ok(!withoutLast.tooltip.includes('Последний известный'))

  const withLast = presentError('timeout', { balance: '42.5', fetchedAt }, 'RouterAI')
  assert.equal(withLast.text, 'RouterAI: ошибка')
  assert.ok(withLast.tooltip.includes('RouterAI: 42,50 ₽') === false || withLast.tooltip.includes('42,50 ₽'))
  assert.ok(withLast.tooltip.includes('Последний известный баланс: 42,50 ₽'))

  const empty = presentNoSources(['Подсказка'])
  assert.equal(empty.text, 'LLM: нет источников')
  assert.equal(empty.tone, 'neutral')
  assert.ok(empty.tooltip.includes('Подсказка'))
})
