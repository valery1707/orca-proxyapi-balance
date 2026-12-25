import { assert, test } from 'orca/testing'
import { parseJsonc } from './jsonc'

test('parses comments and trailing commas outside strings', () => {
  const value = parseJsonc(`{
    // line comment
    "url": "https://example.test/a//b",
    /* block comment */
    "list": [1, 2, 3,],
    "text": "a /* not a comment */ and \\"quoted\\"",
  }`)

  assert.deepEqual(value, {
    url: 'https://example.test/a//b',
    list: [1, 2, 3],
    text: 'a /* not a comment */ and "quoted"'
  })
})

test('parses a UTF-8 BOM and rejects invalid JSON', () => {
  assert.deepEqual(parseJsonc('\ufeff{"ok": true}'), { ok: true })
  assert.throws(() => parseJsonc('{ "broken": }'))
})
