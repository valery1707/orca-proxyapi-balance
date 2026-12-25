/**
 * Minimal JSONC parser: JSON with // and /* comments and trailing commas.
 * Mirrors the JSONC syntax accepted by OpenCode config files.
 */
export function parseJsonc(text: string): unknown {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const withoutComments = stripComments(withoutBom)
  const withoutTrailingCommas = stripTrailingCommas(withoutComments)
  try {
    return JSON.parse(withoutTrailingCommas)
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
}

export function stripComments(text: string): string {
  let result = ''
  let inString = false
  let escaped = false
  let lineComment = false
  let blockComment = false

  for (let index = 0; index < text.length; index++) {
    const current = text[index]
    const next = text[index + 1]

    if (lineComment) {
      if (current === '\n' || current === '\r') {
        lineComment = false
        result += current
      } else {
        result += ' '
      }
      continue
    }

    if (blockComment) {
      if (current === '*' && next === '/') {
        blockComment = false
        result += '  '
        index++
      } else {
        result += current === '\n' || current === '\r' ? current : ' '
      }
      continue
    }

    if (inString) {
      result += current
      if (escaped) {
        escaped = false
      } else if (current === '\\') {
        escaped = true
      } else if (current === '"') {
        inString = false
      }
      continue
    }

    if (current === '"') {
      inString = true
      result += current
      continue
    }

    if (current === '/' && next === '/') {
      lineComment = true
      result += '  '
      index++
      continue
    }

    if (current === '/' && next === '*') {
      blockComment = true
      result += '  '
      index++
      continue
    }

    result += current
  }

  return result
}

export function stripTrailingCommas(text: string): string {
  const chars = text.split('')
  let inString = false
  let escaped = false

  for (let index = 0; index < chars.length; index++) {
    const current = chars[index]

    if (inString) {
      if (escaped) {
        escaped = false
      } else if (current === '\\') {
        escaped = true
      } else if (current === '"') {
        inString = false
      }
      continue
    }

    if (current === '"') {
      inString = true
      continue
    }

    if (current !== ',') continue

    let lookahead = index + 1
    while (lookahead < chars.length && /\s/.test(chars[lookahead])) lookahead++
    if (chars[lookahead] === '}' || chars[lookahead] === ']') chars[index] = ' '
  }

  return chars.join('')
}
