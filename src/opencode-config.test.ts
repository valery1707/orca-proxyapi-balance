import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  expandHome,
  OpenCodeConfigError,
  resolveOpenCodeProviderConfig
} from './opencode-config'

async function withTempDir(action: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'proxyapi-balance-'))
  try {
    await action(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function writeConfig(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, content, 'utf8')
}

async function expectConfigError(
  action: () => Promise<unknown>,
  code: OpenCodeConfigError['code'],
  pattern?: RegExp
): Promise<OpenCodeConfigError> {
  try {
    await action()
    assert.fail(`expected OpenCodeConfigError(${code})`)
  } catch (error) {
    assert.ok(error instanceof OpenCodeConfigError, `expected OpenCodeConfigError, got ${String(error)}`)
    assert.equal(error.code, code)
    if (pattern) assert.match(error.message, pattern)
    return error
  }
}

test('reads baseURL and apiKey from a JSONC config with comments and trailing commas', async () => {
  await withTempDir(async (directory) => {
    const file = join(directory, 'opencode.json')
    await writeConfig(
      file,
      `{
        // OpenCode provider configuration
        "providers": {
          "proxyapi": {
            "name": "ProxyAPI",
            "settings": {
              "baseURL": "https://api.proxyapi.ru/v1", /* endpoint */
              "apiKey": "sk-direct",
            },
          },
        },
      }`
    )

    const resolved = await resolveOpenCodeProviderConfig({
      configPath: file,
      env: {},
      homeDir: directory
    })

    assert.equal(resolved.configPath, file)
    assert.equal(resolved.configDir, directory)
    assert.equal(resolved.providerId, 'proxyapi')
    assert.equal(resolved.baseURL, 'https://api.proxyapi.ru/v1')
    assert.equal(resolved.apiKey, 'sk-direct')
  })
})

test('substitutes {env:...} and {file:...} like OpenCode', async () => {
  await withTempDir(async (directory) => {
    const configDir = join(directory, 'config', 'opencode')
    const file = join(configDir, 'opencode.jsonc')
    await writeConfig(join(configDir, 'secrets', 'key.txt'), '  sk-from-relative-file\n')
    await writeConfig(join(directory, '.secrets', 'home-key.txt'), 'sk-from-home-file\n')
    await writeConfig(
      file,
      `{
        "providers": {
          "proxyapi": {
            "settings": {
              "baseURL": "{env:PROXYAPI_BASE_URL}",
              "apiKey": "{file:{env:KEY_FILE}}"
            }
          }
        }
      }`
    )

    const resolved = await resolveOpenCodeProviderConfig({
      configPath: file,
      env: {
        PROXYAPI_BASE_URL: 'https://api.proxyapi.ru/v1',
        KEY_FILE: 'secrets/key.txt'
      },
      homeDir: directory
    })
    assert.equal(resolved.baseURL, 'https://api.proxyapi.ru/v1')
    assert.equal(resolved.apiKey, 'sk-from-relative-file')

    await writeConfig(
      file,
      `{
        "providers": {
          "proxyapi": {
            "settings": {
              "baseURL": "https://api.proxyapi.ru/v1",
              "apiKey": "{file:~/.secrets/home-key.txt}"
            }
          }
        }
      }`
    )
    const fromHome = await resolveOpenCodeProviderConfig({
      configPath: file,
      env: {},
      homeDir: directory
    })
    assert.equal(fromHome.apiKey, 'sk-from-home-file')
  })
})

test('reports a missing env variable with a {file:...} recommendation', async () => {
  await withTempDir(async (directory) => {
    const file = join(directory, 'opencode.json')
    await writeConfig(
      file,
      JSON.stringify({
        providers: {
          proxyapi: {
            settings: {
              baseURL: 'https://api.proxyapi.ru/v1',
              apiKey: '{env:PROXYAPI_API_KEY}'
            }
          }
        }
      })
    )

    await expectConfigError(
      () => resolveOpenCodeProviderConfig({ configPath: file, env: {}, homeDir: directory }),
      'api_key_missing',
      /PROXYAPI_API_KEY.*\{file:/
    )
  })
})

test('reports a missing secret file', async () => {
  await withTempDir(async (directory) => {
    const file = join(directory, 'opencode.json')
    await writeConfig(
      file,
      JSON.stringify({
        providers: {
          proxyapi: {
            settings: {
              baseURL: 'https://api.proxyapi.ru/v1',
              apiKey: '{file:missing-key.txt}'
            }
          }
        }
      })
    )

    await expectConfigError(
      () => resolveOpenCodeProviderConfig({ configPath: file, env: {}, homeDir: directory }),
      'api_key_missing',
      /missing-key\.txt/
    )
  })
})

test('falls back to providers.<id>.env and supports the legacy options shape', async () => {
  await withTempDir(async (directory) => {
    const file = join(directory, 'opencode.json')
    await writeConfig(
      file,
      JSON.stringify({
        providers: {
          proxyapi: {
            env: ['PROXYAPI_API_KEY'],
            options: {
              baseURL: 'https://api.proxyapi.ru/v1'
            }
          }
        }
      })
    )

    const resolved = await resolveOpenCodeProviderConfig({
      configPath: file,
      env: { PROXYAPI_API_KEY: 'sk-from-env-list' },
      homeDir: directory
    })
    assert.equal(resolved.baseURL, 'https://api.proxyapi.ru/v1')
    assert.equal(resolved.apiKey, 'sk-from-env-list')
  })
})

test('discovers the global config from OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME or ~/.config/opencode', async () => {
  await withTempDir(async (directory) => {
    const home = join(directory, 'home')
    const globalConfig = join(home, '.config', 'opencode', 'opencode.json')
    await writeConfig(
      globalConfig,
      JSON.stringify({
        providers: {
          proxyapi: {
            settings: { baseURL: 'https://api.proxyapi.ru/v1', apiKey: 'sk-global' }
          }
        }
      })
    )

    const fromHome = await resolveOpenCodeProviderConfig({ env: {}, homeDir: home })
    assert.equal(fromHome.configPath, globalConfig)
    assert.equal(fromHome.apiKey, 'sk-global')

    const xdg = join(directory, 'xdg')
    const xdgConfig = join(xdg, 'opencode', 'opencode.jsonc')
    await writeConfig(
      xdgConfig,
      `{
        "providers": {
          "proxyapi": {
            "settings": { "baseURL": "https://api.proxyapi.ru/v1", "apiKey": "sk-xdg" }
          }
        }
      }`
    )
    const fromXdg = await resolveOpenCodeProviderConfig({
      env: { XDG_CONFIG_HOME: xdg },
      homeDir: home
    })
    assert.equal(fromXdg.configPath, xdgConfig)
    assert.equal(fromXdg.apiKey, 'sk-xdg')

    const customDir = join(directory, 'custom-opencode')
    const customConfig = join(customDir, 'opencode.json')
    await writeConfig(
      customConfig,
      JSON.stringify({
        providers: {
          proxyapi: {
            settings: { baseURL: 'https://api.proxyapi.ru/v1', apiKey: 'sk-custom' }
          }
        }
      })
    )
    const fromCustom = await resolveOpenCodeProviderConfig({
      env: { OPENCODE_CONFIG_DIR: customDir, XDG_CONFIG_HOME: xdg },
      homeDir: home
    })
    assert.equal(fromCustom.configPath, customConfig)
    assert.equal(fromCustom.apiKey, 'sk-custom')
  })
})

test('reports missing config, provider, baseURL and invalid JSON', async () => {
  await withTempDir(async (directory) => {
    const missing = join(directory, 'missing.json')
    await expectConfigError(
      () => resolveOpenCodeProviderConfig({ configPath: missing, env: {}, homeDir: directory }),
      'config_not_found',
      /missing\.json/
    )

    const file = join(directory, 'opencode.json')
    await writeConfig(file, '{ "providers": {} }')
    await expectConfigError(
      () => resolveOpenCodeProviderConfig({ configPath: file, env: {}, homeDir: directory }),
      'provider_not_found',
      /proxyapi/
    )

    await writeConfig(file, JSON.stringify({ providers: { proxyapi: { settings: { apiKey: 'sk' } } } }))
    await expectConfigError(
      () => resolveOpenCodeProviderConfig({ configPath: file, env: {}, homeDir: directory }),
      'base_url_missing',
      /baseURL/
    )

    await writeConfig(file, JSON.stringify({ providers: { proxyapi: { settings: { baseURL: 'not a url', apiKey: 'sk' } } } }))
    await expectConfigError(
      () => resolveOpenCodeProviderConfig({ configPath: file, env: {}, homeDir: directory }),
      'base_url_invalid',
      /baseURL/
    )

    await writeConfig(file, '{ broken')
    await expectConfigError(
      () => resolveOpenCodeProviderConfig({ configPath: file, env: {}, homeDir: directory }),
      'config_invalid',
      /opencode\.json/
    )
  })
})

test('expands home paths', () => {
  assert.equal(expandHome('~', '/home/user'), '/home/user')
  assert.equal(expandHome('~/secrets/key', '/home/user'), join('/home/user', 'secrets/key'))
  assert.equal(expandHome('/absolute/key', '/home/user'), '/absolute/key')
})
