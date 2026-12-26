import { assert, test } from 'orca/testing'
import {
  addDecimalStrings,
  compareDecimal,
  decimalFromJson,
  decimalToString,
  formatAmount,
  formatRubAmount,
  JsonNumber,
  normalizeAmount,
  parseDecimal,
  parseLosslessJson,
  RUB_FORMATTING,
  roundDecimal,
  subDecimalStrings
} from './money'

test('normalizes decimal literals without losing precision', () => {
  assert.equal(normalizeAmount('00012.34000'), '12.34')
  assert.equal(normalizeAmount('-0.000'), '0')
  assert.equal(normalizeAmount('1e-7'), '0.0000001')
  assert.equal(normalizeAmount('2.5E+3'), '2500')
  assert.equal(normalizeAmount('287.9877603788'), '287.9877603788')
  assert.equal(normalizeAmount('.5'), '0.5')
  assert.throws(() => parseDecimal('abc'))
  assert.throws(() => parseDecimal(''))
  assert.throws(() => parseDecimal(Number.NaN))
  assert.throws(() => parseDecimal(Number.POSITIVE_INFINITY))
})

test('adds, subtracts and compares decimals exactly', () => {
  assert.equal(addDecimalStrings('0.1', '0.2'), '0.3')
  assert.equal(subDecimalStrings('100.0000000001', '99.9999999999'), '0.0000000002')
  assert.equal(subDecimalStrings('10', '25.5'), '-15.5')
  assert.equal(compareDecimal('10.00', '10'), 0)
  assert.equal(compareDecimal('9.99999999999999999', '10'), -1)
  assert.equal(compareDecimal('10.00000000000000001', '10'), 1)
  assert.equal(decimalToString(roundDecimal(parseDecimal('1.005'), 2, 'half-up')), '1.01')
})

test('supports all rounding modes', () => {
  assert.equal(formatAmount('2.345', { fractionDigits: 2, roundingMode: 'half-up' }), '2,35')
  assert.equal(formatAmount('2.345', { fractionDigits: 2, roundingMode: 'half-even' }), '2,34')
  assert.equal(formatAmount('2.355', { fractionDigits: 2, roundingMode: 'half-even' }), '2,36')
  assert.equal(formatAmount('-2.345', { fractionDigits: 2, roundingMode: 'half-up' }), '-2,35')
  assert.equal(formatAmount('-2.345', { fractionDigits: 2, roundingMode: 'down' }), '-2,34')
  assert.equal(formatAmount('-2.341', { fractionDigits: 2, roundingMode: 'up' }), '-2,35')
  assert.equal(formatAmount('2.341', { fractionDigits: 2, roundingMode: 'down' }), '2,34')
  assert.equal(formatAmount('2.341', { fractionDigits: 2, roundingMode: 'up' }), '2,35')
})

test('formats rubles and symbols exactly like the status bar convention', () => {
  assert.equal(formatRubAmount('287.9877603788'), '287,99 ₽')
  assert.equal(formatRubAmount('1234567.891'), '1 234 567,89 ₽')
  assert.equal(formatRubAmount('0'), '0,00 ₽')
  assert.equal(formatRubAmount('-12.346'), '-12,35 ₽')
  assert.equal(formatRubAmount('-0.001'), '0,00 ₽')
  assert.equal(formatRubAmount('-0.004'), '0,00 ₽')
  assert.equal(formatAmount('12.5', { fractionDigits: 2, roundingMode: 'half-up' }), '12,50')
  assert.equal(formatRubAmount('not-a-number'), '—')
  assert.equal(RUB_FORMATTING.symbol, '₽')
})

test('lossless JSON parser keeps exact numeric literals and rejects invalid JSON', () => {
  const parsed = parseLosslessJson(
    '\uFEFF{"balance":287.98776037881234,"exp":1e-9,"s":"привет \\"мир\\"","arr":[1,true,null,-0.5],"big":900719925474099312345}'
  ) as Record<string, unknown>
  assert.equal(decimalFromJson(parsed.balance), '287.98776037881234')
  assert.equal(decimalFromJson(parsed.exp), '0.000000001')
  assert.equal(decimalFromJson(parsed.big), '900719925474099312345')
  assert.equal(decimalFromJson(parsed.s), undefined)
  const arr = parsed.arr as unknown[]
  assert.ok(arr[0] instanceof JsonNumber)
  assert.equal(arr[1], true)
  assert.equal(arr[2], null)
  assert.equal(decimalFromJson(arr[3]), '-0.5')

  // String numbers and plain numbers are accepted as input too.
  assert.equal(decimalFromJson(' 42.100 '), '42.1')
  assert.equal(decimalFromJson(37.66), '37.66')
  assert.equal(decimalFromJson(''), undefined)
  assert.equal(decimalFromJson(true), undefined)

  assert.throws(() => parseLosslessJson('{"a":1} trailing'))
  assert.throws(() => parseLosslessJson('{"a":01}'))
  assert.throws(() => parseLosslessJson('{"a":+1}'))
  assert.throws(() => parseLosslessJson('{"a":.5}'))
  assert.throws(() => parseLosslessJson('{"a":1,}'))
  assert.throws(() => parseLosslessJson('{"a":"\\x41"}'))
  assert.throws(() => parseLosslessJson(''))
})
