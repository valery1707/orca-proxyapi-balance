import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { parseJsonc } from './jsonc'

export type OpenCodeConfigErrorCode =
  | 'config_not_found'
  | 'config_unreadable'
  | 'config_invalid'
  | 'provider_not_found'
  | 'base_url_missing'
  | 'base_url_invalid'
  | 'api_key_missing'

export class OpenCodeConfigError extends Error {
  readonly code: OpenCodeConfigErrorCode

  constructor(code: OpenCodeConfigErrorCode, message: string) {
    super(message)
    this.name = 'OpenCodeConfigError'
    this.code = code
  }
}

export type ResolveOpenCodeConfigOptions = {
  /** Path to opencode.json(c). Empty or omitted means auto-discover the global config. */
  configPath?: string
  /** Provider key under `providers`; defaults to `proxyapi`. */
  providerId?: string
  /** Environment used for `{env:...}` and default paths; defaults to process.env. */
  env?: Record<string, string | undefined>
  /** Home directory used for `~/` and default paths; defaults to the current user's home. */
  homeDir?: string
}

export type ResolvedOpenCodeProvider = {
  configPath: string
  configDir: string
  providerId: string
  baseURL: string
  apiKey: string
}

type SubstituteContext = {
  configDir: string
  env: Record<string, string | undefined>
  homeDir: string
  fileCache?: Map<string, Promise<string | null>>
}

export type LoadedOpenCodeConfig = {
  configPath: string
  configDir: string
  /** Raw provider objects under `providers` (empty object when absent). */
  providers: Record<string, unknown>
  env: Record<string, string | undefined>
  homeDir: string
  fileCache: Map<string, Promise<string | null>>
}

type SubstituteResult = {
  value: string
  missing: string[]
}

const CONFIG_FILENAMES = ['opencode.jsonc', 'opencode.json'] as const
const SUBSTITUTION_RE = /\{file:((?:\{env:[^}]+\}|[^}])+)\}|\{env:([^}]+)\}/g

export async function loadOpenCodeConfig(
  options: ResolveOpenCodeConfigOptions = {}
): Promise<LoadedOpenCodeConfig> {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? resolveHomeDir(env)
  const configPath = await findConfigFile(options.configPath, env, homeDir)
  const configDir = dirname(configPath)
  const text = await readConfigText(configPath)

  let root: unknown
  try {
    root = parseJsonc(text)
  } catch (error) {
    throw new OpenCodeConfigError(
      'config_invalid',
      `Ошибка разбора ${basename(configPath)}: ${errorMessage(error)}`
    )
  }

  const rootRecord = asRecord(root)
  if (!rootRecord) {
    throw new OpenCodeConfigError('config_invalid', `Конфиг ${configPath} должен быть JSON-объектом.`)
  }

  return {
    configPath,
    configDir,
    providers: asRecord(rootRecord.providers) ?? {},
    env,
    homeDir,
    fileCache: new Map()
  }
}

export async function resolveOpenCodeProviderConfig(
  options: ResolveOpenCodeConfigOptions = {}
): Promise<ResolvedOpenCodeProvider> {
  const loaded = await loadOpenCodeConfig(options)
  const providerId = options.providerId?.trim() || 'proxyapi'
  return resolveOpenCodeProviderFromLoaded(loaded, providerId)
}

/** Resolves only `settings.baseURL` (useful for adapter matching before checking keys). */
export async function resolveOpenCodeBaseUrl(
  loaded: LoadedOpenCodeConfig,
  providerId: string
): Promise<string> {
  const provider = asRecord(loaded.providers[providerId])
  if (!provider) {
    throw new OpenCodeConfigError(
      'provider_not_found',
      `В конфиге OpenCode нет провайдера «${providerId}» (providers.${providerId}).`
    )
  }
  const settings = mergedProviderSettings(provider)
  const context = substituteContext(loaded)

  const baseURLRaw = settings.baseURL
  if (typeof baseURLRaw !== 'string' || baseURLRaw.trim() === '') {
    throw new OpenCodeConfigError(
      'base_url_missing',
      `У провайдера «${providerId}» не задан settings.baseURL.`
    )
  }
  const baseURLSubstituted = await substituteConfigValue(baseURLRaw, context, loaded.fileCache)
  const baseURL = baseURLSubstituted.value.trim()
  if (baseURL === '') {
    throw new OpenCodeConfigError(
      'base_url_invalid',
      `Базовый URL провайдера «${providerId}» пуст: ${describeMissing(baseURLSubstituted.missing)}.`
    )
  }
  if (!isValidUrl(baseURL)) {
    throw new OpenCodeConfigError(
      'base_url_invalid',
      `Некорректный settings.baseURL у провайдера «${providerId}»: ${baseURL}`
    )
  }
  return baseURL
}

export async function resolveOpenCodeProviderFromLoaded(
  loaded: LoadedOpenCodeConfig,
  providerId: string
): Promise<ResolvedOpenCodeProvider> {
  const provider = asRecord(loaded.providers[providerId])
  if (!provider) {
    throw new OpenCodeConfigError(
      'provider_not_found',
      `В конфиге OpenCode нет провайдера «${providerId}» (providers.${providerId}).`
    )
  }

  const baseURL = await resolveOpenCodeBaseUrl(loaded, providerId)
  const settings = mergedProviderSettings(provider)
  const context = substituteContext(loaded)

  let apiKey = ''
  let missing: string[] = []
  const apiKeyRaw = settings.apiKey
  if (typeof apiKeyRaw === 'string') {
    const substituted = await substituteConfigValue(apiKeyRaw, context, loaded.fileCache)
    apiKey = substituted.value.trim()
    missing = substituted.missing
  }

  if (apiKey === '' && Array.isArray(provider.env)) {
    for (const name of provider.env) {
      if (typeof name !== 'string' || name.trim() === '') continue
      const value = loaded.env[name]
      if (typeof value === 'string' && value.trim() !== '') {
        apiKey = value.trim()
        missing = []
        break
      }
    }
  }

  if (apiKey === '') {
    throw new OpenCodeConfigError('api_key_missing', apiKeyMissingMessage(providerId, missing))
  }

  return { configPath: loaded.configPath, configDir: loaded.configDir, providerId, baseURL, apiKey }
}

export function providerDisplayTitle(provider: unknown, fallback: string): string {
  const record = asRecord(provider)
  if (record) {
    for (const key of ['title', 'name']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
  }
  return fallback
}

function mergedProviderSettings(provider: Record<string, unknown>): Record<string, unknown> {
  // V2 stores connection fields under `settings`; fall back to the legacy `options` shape.
  return {
    ...(asRecord(provider.options) ?? {}),
    ...(asRecord(provider.settings) ?? {})
  }
}

function substituteContext(loaded: LoadedOpenCodeConfig): SubstituteContext {
  return {
    configDir: loaded.configDir,
    env: loaded.env,
    homeDir: loaded.homeDir,
    fileCache: loaded.fileCache
  }
}

export function resolveHomeDir(env: Record<string, string | undefined> = process.env): string {
  if (process.platform === 'win32') {
    if (env.USERPROFILE) return env.USERPROFILE
    if (env.HOME) return env.HOME
    const appData = env.APPDATA || env.LOCALAPPDATA
    if (appData) return dirname(dirname(appData))
  } else if (env.HOME) {
    return env.HOME
  }
  return homedir()
}

export function expandHome(input: string, homeDir: string): string {
  if (input === '~') return homeDir
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homeDir, input.slice(2))
  return input
}

export async function substituteConfigValue(
  input: string,
  context: SubstituteContext,
  fileCache?: Map<string, Promise<string | null>>
): Promise<SubstituteResult> {
  if (!input.includes('{env:') && !input.includes('{file:')) {
    return { value: input, missing: [] }
  }

  const missing = new Set<string>()
  let output = ''
  let cursor = 0

  for (const match of input.matchAll(SUBSTITUTION_RE)) {
    const index = match.index ?? 0
    output += input.slice(cursor, index)

    if (match[2] !== undefined) {
      const name = match[2]
      const value = context.env[name]
      if (value === undefined || value === '') missing.add(`env:${name}`)
      output += value ?? ''
    } else {
      let fileExpression = match[1]
      fileExpression = fileExpression.replace(/\{env:([^}]+)\}/g, (_, name: string) => {
        const value = context.env[name]
        if (value === undefined || value === '') missing.add(`env:${name}`)
        return value ?? ''
      })

      if (fileExpression.trim() === '') {
        missing.add('file:')
      } else {
        const filePath = resolveFromConfigDir(fileExpression, context.configDir, context.homeDir)
        let pending = (fileCache ?? context.fileCache)?.get(filePath)
        if (!pending) {
          pending = readFile(filePath, 'utf8').catch(() => null)
          ;(fileCache ?? context.fileCache)?.set(filePath, pending)
        }
        const content = await pending
        if (content !== null) {
          output += content.trim()
        } else {
          missing.add(`file:${fileExpression}`)
        }
      }
    }

    cursor = index + match[0].length
  }

  output += input.slice(cursor)
  return { value: output, missing: [...missing] }
}

async function findConfigFile(
  configuredPath: string | undefined,
  env: Record<string, string | undefined>,
  homeDir: string
): Promise<string> {
  const explicit = configuredPath?.trim()
  if (explicit) {
    const resolved = resolve(expandHome(explicit, homeDir))
    let info
    try {
      info = await stat(resolved)
    } catch (error) {
      if (isNotFound(error)) {
        throw new OpenCodeConfigError('config_not_found', `Файл конфига OpenCode не найден: ${resolved}`)
      }
      throw new OpenCodeConfigError(
        'config_unreadable',
        `Не удалось открыть конфиг OpenCode ${resolved}: ${errorMessage(error)}`
      )
    }

    if (info.isDirectory()) {
      for (const name of CONFIG_FILENAMES) {
        const candidate = join(resolved, name)
        if (await isFile(candidate)) return candidate
      }
      throw new OpenCodeConfigError(
        'config_not_found',
        `В каталоге ${resolved} нет opencode.json или opencode.jsonc.`
      )
    }

    return resolved
  }

  for (const directory of configDirectories(env, homeDir)) {
    for (const name of CONFIG_FILENAMES) {
      const candidate = join(directory, name)
      if (await isFile(candidate)) return candidate
    }
  }

  throw new OpenCodeConfigError(
    'config_not_found',
    'Не найден глобальный конфиг OpenCode. Проверьте настройку «OpenCode config path» или создайте ~/.config/opencode/opencode.json.'
  )
}

function configDirectories(
  env: Record<string, string | undefined>,
  homeDir: string
): string[] {
  const directories: string[] = []
  const add = (directory: string | undefined): void => {
    if (!directory) return
    const resolved = resolve(expandHome(directory, homeDir))
    if (!directories.includes(resolved)) directories.push(resolved)
  }

  add(env.OPENCODE_CONFIG_DIR)
  if (env.XDG_CONFIG_HOME) add(join(expandHome(env.XDG_CONFIG_HOME, homeDir), 'opencode'))
  add(join(homeDir, '.config', 'opencode'))
  return directories
}

async function readConfigText(configPath: string): Promise<string> {
  try {
    return await readFile(configPath, 'utf8')
  } catch (error) {
    throw new OpenCodeConfigError(
      'config_unreadable',
      `Не удалось прочитать конфиг OpenCode ${configPath}: ${errorMessage(error)}`
    )
  }
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile()
  } catch {
    return false
  }
}

function resolveFromConfigDir(input: string, configDir: string, homeDir: string): string {
  const expanded = expandHome(input.trim(), homeDir)
  return isAbsolute(expanded) ? expanded : resolve(configDir, expanded)
}

function apiKeyMissingMessage(providerId: string, missing: string[]): string {
  const envNames = missing.filter((item) => item.startsWith('env:')).map((item) => item.slice(4))
  const files = missing.filter((item) => item.startsWith('file:')).map((item) => item.slice(5))

  if (envNames.length > 0 || files.length > 0) {
    const reasons: string[] = []
    if (envNames.length > 0) {
      reasons.push(
        `не задана переменная окружения ${envNames.join(', ')} (или она недоступна worker'у Orca)`
      )
    }
    if (files.length > 0) {
      reasons.push(`не удалось прочитать файл ${files.join(', ')}`)
    }
    return `Ключ провайдера «${providerId}» пуст: ${reasons.join('; ')}. Укажите ключ в файле через {file:~/.secrets/${providerId}-key} в opencode.json(c).`
  }

  return `У провайдера «${providerId}» не задан settings.apiKey (или переменные из providers.${providerId}.env).`
}

function describeMissing(missing: string[]): string {
  if (missing.length === 0) return 'значение не задано'
  return missing
    .map((item) => {
      if (item.startsWith('env:')) return `не задана переменная окружения ${item.slice(4)}`
      if (item.startsWith('file:')) return `не удалось прочитать файл ${item.slice(5)}`
      return item
    })
    .join('; ')
}

function isValidUrl(value: string): boolean {
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
