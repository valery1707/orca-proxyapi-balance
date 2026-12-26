/**
 * Exact decimal arithmetic on `bigint` and lossless JSON number parsing.
 *
 * Money values never pass through IEEE-754 `number`: JSON number literals are
 * kept as strings and converted to canonical plain decimal strings (`12.3400`
 * -> `12.34`), so SQLite stores full provider precision and rounding happens
 * only when formatting for display.
 */

export type RoundingMode = 'half-up' | 'half-even' | 'down' | 'up'

export type AmountFormatting = {
  /** Appended after a space when non-empty, e.g. `₽` -> `1 234,56 ₽`. */
  symbol?: string
  fractionDigits: number
  roundingMode: RoundingMode
}

/** Exact value `units / 10^scale` in canonical form (no trailing fractional zeros, no `-0`). */
export type Decimal = {
  units: bigint
  scale: number
}

export const RUB_FORMATTING: AmountFormatting = {
  symbol: '₽',
  fractionDigits: 2,
  roundingMode: 'half-up'
}

const DECIMAL_RE = /^([+-]?)(?:(\d+)(?:\.(\d+))?|\.(\d+))(?:[eE]([+-]?\d+))?$/
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/
const MAX_EXPONENT = 10_000

const POW10_CACHE: bigint[] = [1n]

function pow10(n: number): bigint {
  if (n < 0 || !Number.isInteger(n)) throw new Error(`Invalid power of ten: ${n}`)
  if (n > MAX_EXPONENT) throw new Error(`Power of ten too large: ${n}`)
  for (let i = POW10_CACHE.length; i <= n; i++) {
    POW10_CACHE[i] = POW10_CACHE[i - 1] * 10n
  }
  return POW10_CACHE[n]
}

export function normalizeDecimal(value: Decimal): Decimal {
  let { units, scale } = value
  if (units === 0n) return { units: 0n, scale: 0 }
  if (scale < 0) {
    units *= pow10(-scale)
    scale = 0
  }
  while (scale > 0 && units % 10n === 0n) {
    units /= 10n
    scale--
  }
  return { units, scale }
}

export function parseDecimal(input: string | number): Decimal {
  const text = typeof input === 'number' ? String(input) : input.trim()
  if (text.length === 0 || text.length > 200) {
    throw new Error(`Некорректное десятичное число: ${text.slice(0, 40)}`)
  }
  const match = DECIMAL_RE.exec(text)
  if (!match) {
    throw new Error(`Некорректное десятичное число: ${text.slice(0, 40)}`)
  }
  const negative = match[1] === '-'
  const integerPart = match[2] ?? ''
  const fractionPart = match[3] ?? match[4] ?? ''
  const exponent = match[5] ? Number(match[5]) : 0
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_EXPONENT) {
    throw new Error(`Слишком большой порядок десятичного числа: ${text.slice(0, 40)}`)
  }

  let units = BigInt(`${integerPart || '0'}${fractionPart}`)
  if (negative) units = -units
  let scale = fractionPart.length - exponent
  if (scale < 0) {
    units *= pow10(-scale)
    scale = 0
  }
  return normalizeDecimal({ units, scale })
}

export function decimalToString(value: Decimal): string {
  const { units, scale } = normalizeDecimal(value)
  const negative = units < 0n
  const abs = (negative ? -units : units).toString()
  if (scale === 0) return negative ? `-${abs}` : abs
  const padded = abs.padStart(scale + 1, '0')
  const intPart = padded.slice(0, -scale)
  const fracPart = padded.slice(-scale)
  return `${negative ? '-' : ''}${intPart}.${fracPart}`
}

/** Normalizes a numeric literal (`"12.3400"`, `"1e2"`, number) to a canonical decimal string. */
export function normalizeAmount(input: string | number): string {
  return decimalToString(parseDecimal(input))
}

function align(a: Decimal, b: Decimal): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale)
  return [a.units * pow10(scale - a.scale), b.units * pow10(scale - b.scale), scale]
}

export function addDecimal(a: Decimal | string, b: Decimal | string): Decimal {
  const da = typeof a === 'string' ? parseDecimal(a) : a
  const db = typeof b === 'string' ? parseDecimal(b) : b
  const [ua, ub, scale] = align(da, db)
  return normalizeDecimal({ units: ua + ub, scale })
}

export function subDecimal(a: Decimal | string, b: Decimal | string): Decimal {
  const da = typeof a === 'string' ? parseDecimal(a) : a
  const db = typeof b === 'string' ? parseDecimal(b) : b
  const [ua, ub, scale] = align(da, db)
  return normalizeDecimal({ units: ua - ub, scale })
}

export function addDecimalStrings(a: string, b: string): string {
  return decimalToString(addDecimal(a, b))
}

export function subDecimalStrings(a: string, b: string): string {
  return decimalToString(subDecimal(a, b))
}

export function compareDecimal(a: string | Decimal, b: string | Decimal): number {
  const da = typeof a === 'string' ? parseDecimal(a) : a
  const db = typeof b === 'string' ? parseDecimal(b) : b
  const [ua, ub] = align(da, db)
  return ua < ub ? -1 : ua > ub ? 1 : 0
}

export function roundDecimal(
  value: Decimal,
  fractionDigits: number,
  mode: RoundingMode
): Decimal {
  const digits = Math.max(0, Math.trunc(fractionDigits))
  const d = normalizeDecimal(value)
  if (d.scale <= digits) {
    return normalizeDecimal({ units: d.units * pow10(digits - d.scale), scale: digits })
  }
  const divisor = pow10(d.scale - digits)
  const quotient = d.units / divisor
  const remainder = d.units % divisor
  const absRemainder = remainder < 0n ? -remainder : remainder

  let increment = false
  switch (mode) {
    case 'half-up':
      increment = absRemainder * 2n >= divisor
      break
    case 'half-even':
      increment = absRemainder * 2n > divisor || (absRemainder * 2n === divisor && quotient % 2n !== 0n)
      break
    case 'down':
      increment = false
      break
    case 'up':
      increment = absRemainder !== 0n
      break
  }

  const step = quotient < 0n ? -1n : 1n
  const rounded = increment ? quotient + step : quotient
  return normalizeDecimal({ units: rounded, scale: digits })
}

/** Formats a decimal as `1 234,56 ₽` (comma decimal mark, space-grouped thousands). */
export function formatAmount(value: string | Decimal, formatting: AmountFormatting): string {
  let parsed: Decimal
  try {
    parsed = typeof value === 'string' ? parseDecimal(value) : value
  } catch {
    return '—'
  }
  const digits = Math.max(0, Math.min(20, Math.trunc(formatting.fractionDigits)))
  const rounded = roundDecimal(parsed, digits, formatting.roundingMode)
  const scaledUnits = rounded.units * pow10(digits - rounded.scale)
  const negative = scaledUnits < 0n
  const abs = (negative ? -scaledUnits : scaledUnits).toString()

  let body: string
  if (digits === 0) {
    body = groupThousands(abs)
  } else {
    const padded = abs.padStart(digits + 1, '0')
    body = `${groupThousands(padded.slice(0, -digits))},${padded.slice(-digits)}`
  }
  const symbol = formatting.symbol ? ` ${formatting.symbol}` : ''
  return `${negative ? '-' : ''}${body}${symbol}`
}

export function formatRubAmount(value: string): string {
  return formatAmount(value, RUB_FORMATTING)
}

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
}

/** Wrapper for JSON numbers so their exact literal survives parsing. */
export class JsonNumber {
  readonly literal: string

  constructor(literal: string) {
    this.literal = literal
  }
}

/**
 * Parses strict JSON (RFC 8259) into objects/arrays/strings/booleans/null and
 * `JsonNumber` wrappers instead of IEEE-754 numbers.
 */
export function parseLosslessJson(text: string): unknown {
  return new LosslessJsonParser(text).parse()
}

/** Extracts a canonical decimal string from a `JsonNumber`, numeric string or finite `number`. */
export function decimalFromJson(value: unknown): string | undefined {
  try {
    if (value instanceof JsonNumber) return decimalToString(parseDecimal(value.literal))
    if (typeof value === 'string' && value.trim() !== '') return normalizeAmount(value)
    if (typeof value === 'number' && Number.isFinite(value)) return normalizeAmount(value)
  } catch {
    return undefined
  }
  return undefined
}

class LosslessJsonParser {
  private pos = 0
  private readonly text: string

  constructor(text: string) {
    this.text = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  }

  parse(): unknown {
    this.skipWhitespace()
    const value = this.parseValue(0)
    this.skipWhitespace()
    if (this.pos !== this.text.length) this.fail('лишние символы после JSON-значения')
    return value
  }

  private parseValue(depth: number): unknown {
    if (depth > 128) this.fail('слишком большая вложенность JSON')
    this.skipWhitespace()
    const ch = this.text[this.pos]
    if (ch === undefined) this.fail('неожиданный конец JSON')
    if (ch === '{') return this.parseObject(depth)
    if (ch === '[') return this.parseArray(depth)
    if (ch === '"') return this.parseString()
    if (ch === 't') return this.parseLiteral('true', true)
    if (ch === 'f') return this.parseLiteral('false', false)
    if (ch === 'n') return this.parseLiteral('null', null)
    return this.parseNumber()
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.pos++ // '{'
    const result: Record<string, unknown> = {}
    this.skipWhitespace()
    if (this.text[this.pos] === '}') {
      this.pos++
      return result
    }
    for (;;) {
      this.skipWhitespace()
      if (this.text[this.pos] !== '"') this.fail('ожидался ключ объекта')
      const key = this.parseString()
      this.skipWhitespace()
      if (this.text[this.pos] !== ':') this.fail('ожидался символ «:»')
      this.pos++
      const value = this.parseValue(depth + 1)
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true
      })
      this.skipWhitespace()
      const next = this.text[this.pos]
      if (next === '}') {
        this.pos++
        return result
      }
      if (next !== ',') this.fail('ожидалась «,» или «}» в объекте')
      this.pos++
    }
  }

  private parseArray(depth: number): unknown[] {
    this.pos++ // '['
    const result: unknown[] = []
    this.skipWhitespace()
    if (this.text[this.pos] === ']') {
      this.pos++
      return result
    }
    for (;;) {
      result.push(this.parseValue(depth + 1))
      this.skipWhitespace()
      const next = this.text[this.pos]
      if (next === ']') {
        this.pos++
        return result
      }
      if (next !== ',') this.fail('ожидалась «,» или «]» в массиве')
      this.pos++
    }
  }

  private parseString(): string {
    const start = this.pos
    this.pos++ // opening quote
    while (this.pos < this.text.length) {
      const code = this.text.charCodeAt(this.pos)
      if (code === 0x22) {
        this.pos++
        return JSON.parse(this.text.slice(start, this.pos)) as string
      }
      if (code < 0x20) this.fail('неэкранированный управляющий символ в строке')
      if (code === 0x5c) {
        this.pos++
        const esc = this.text[this.pos]
        if (esc === undefined) this.fail('незавершённая escape-последовательность')
        if (esc === 'u') {
          const hex = this.text.slice(this.pos + 1, this.pos + 5)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('некорректная escape-последовательность \\u')
          this.pos += 5
        } else if ('"\\/bfnrt'.includes(esc)) {
          this.pos++
        } else {
          this.fail('недопустимый символ после «\\»')
        }
      } else {
        this.pos++
      }
    }
    this.fail('незавершённая строка JSON')
  }

  private parseNumber(): JsonNumber {
    const match = JSON_NUMBER_RE.exec(this.text.slice(this.pos))
    if (!match) this.fail('неожиданный токен JSON')
    const after = this.text[this.pos + match[0].length]
    if (after !== undefined && !' \t\n\r,]}'.includes(after)) {
      this.fail('некорректный формат числа в JSON')
    }
    this.pos += match[0].length
    return new JsonNumber(match[0])
  }

  private parseLiteral(word: string, value: unknown): unknown {
    if (this.text.startsWith(word, this.pos)) {
      this.pos += word.length
      return value
    }
    this.fail(`ожидался литерал ${word}`)
  }

  private skipWhitespace(): void {
    while (this.pos < this.text.length) {
      const c = this.text.charCodeAt(this.pos)
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.pos++
      else break
    }
  }

  private fail(message: string): never {
    throw new Error(`${message} (позиция ${this.pos})`)
  }
}
