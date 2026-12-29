import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { loadOpenCodeConfig } from './opencode-config'
import {
  findAdapterForProvider,
  getAdapterById,
  lookupBalanceUrlOverride,
  parseBalanceUrlOverrides,
  parseSourceSelectors,
  pollSourceTarget,
  selectSourceTargets
} from './sources'

test('parses source selectors and skips comments and blank lines', () => {
  const selectors = parseSourceSelectors('\n# comment\nproxyapi\n  routerai:routerai  \nproxyapi:corp\n')
  assert.deepEqual(
    selectors.map((s) => ({ adapterId: s.adapterId, providerKey: s.providerKey })),
    [
      { adapterId: undefined, providerKey: 'proxyapi' },
      { adapterId: 'routerai', providerKey: 'routerai' },
      { adapterId: 'proxyapi', providerKey: 'corp' }
    ]
  )
  assert.equal(getAdapterById('ProxyAPI')?.id, 'proxyapi')
  assert.equal(getAdapterById('ROUTERAI')?.id, 'routerai')
  assert.equal(getAdapterById('unknown'), undefined)
})

test('parses balance URL overrides and gives sourceId priority over providerKey', () => {
  const map = parseBalanceUrlOverrides(
    [
      '# overrides',
      'proxyapi = https://a.example/balance',
      'proxyapi:proxyapi = https://b.example/balance',
      'invalid-line',
      '= https://empty-key.example'
    ].join('\n')
  )
  assert.equal(
    lookupBalanceUrlOverride(map, { sourceId: 'proxyapi:proxyapi', providerKey: 'proxyapi' }),
    'https://b.example/balance'
  )
  assert.equal(
    lookupBalanceUrlOverride(map, { sourceId: 'proxyapi:corp', providerKey: 'proxyapi' }),
    'https://a.example/balance'
  )
  assert.equal(
    lookupBalanceUrlOverride(map, { sourceId: 'routerai:routerai', providerKey: 'routerai' }),
    undefined
  )
})

test('matches adapters by id or hostname', () => {
  assert.equal(findAdapterForProvider('proxyapi')?.id, 'proxyapi')
  assert.equal(findAdapterForProvider('my-proxy', 'https://api.proxyapi.ru/v1')?.id, 'proxyapi')
  assert.equal(findAdapterForProvider('my-router', 'https://routerai.ru/api/v1')?.id, 'routerai')
  assert.equal(findAdapterForProvider('openai', 'https://api.openai.com/v1'), undefined)
})

test('selects sources explicitly and auto-discovers from OpenCode JSONC config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'llm-sources-'))
  try {
    const configPath = join(dir, 'opencode.jsonc')
    await writeFile(
      configPath,
      `{
        // OpenCode config comment
        "providers": {
          "proxyapi": {
            "title": "Основной ProxyAPI",
            "settings": { "baseURL": "https://api.proxyapi.ru/v1", "apiKey": "key-proxy" },
          },
          "routerai": {
            "settings": { "baseURL": "https://routerai.ru/api/v1", "apiKey": "key-router" },
          },
          "corp-proxy": {
            "name": "Корпоративный прокси",
            "settings": { "baseURL": "https://api.proxyapi.ru/v1", "apiKey": "key-corp" },
          },
          "openai": {
            "settings": { "baseURL": "https://api.openai.com/v1", "apiKey": "key-openai" },
          },
        },
      }`,
      'utf8'
    )
    const loaded = await loadOpenCodeConfig({ configPath })

    const auto = await selectSourceTargets(loaded, '')
    assert.deepEqual(
      auto.targets.map((t) => t.sourceId).sort(),
      ['proxyapi:corp-proxy', 'proxyapi:proxyapi', 'routerai:routerai']
    )
    assert.deepEqual(auto.problems, [])
    const corp = auto.targets.find((t) => t.providerKey === 'corp-proxy')
    assert.equal(corp?.label, 'corp-proxy')
    assert.equal(corp?.title, 'Корпоративный прокси')
    const canonical = auto.targets.find((t) => t.sourceId === 'proxyapi:proxyapi')
    assert.equal(canonical?.label, 'ProxyAPI')
    assert.equal(canonical?.title, 'Основной ProxyAPI')

    const explicit = await selectSourceTargets(
      loaded,
      [
        'proxyapi:corp-proxy',
        'proxyapi:corp-proxy',
        'routerai',
        'proxyapi:ghost',
        'unknownadapter:foo',
        'unmatched-provider'
      ].join('\n')
    )
    assert.deepEqual(
      explicit.targets.map((t) => t.sourceId),
      ['proxyapi:corp-proxy', 'routerai:routerai', 'proxyapi:ghost']
    )
    assert.equal(explicit.problems.length, 2)
    assert.match(explicit.problems[0], /unknownadapter/)
    assert.match(explicit.problems[1], /unmatched-provider/)

    // Polling a missing explicit provider fails per-source before any HTTP request.
    const ghost = explicit.targets.find((t) => t.sourceId === 'proxyapi:ghost')
    assert.ok(ghost)
    await assert.rejects(
      () => pollSourceTarget(ghost, loaded, new Map(), { fetchImpl: async () => { throw new Error('must not fetch') } }),
      /ghost/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
