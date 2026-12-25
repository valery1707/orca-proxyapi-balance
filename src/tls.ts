import tls from 'node:tls'

type CaCertificateType = 'default' | 'system' | 'bundled' | 'extra'

type TlsWithCaStore = typeof tls & {
  getCACertificates?: (type: CaCertificateType) => string[]
  setDefaultCACertificates?: (certificates: readonly string[]) => void
}

let applied = false

/**
 * Node's bundled CA list does not include OS-trusted roots, so `fetch` fails
 * with UNABLE_TO_GET_ISSUER_CERT_LOCALLY behind a corporate proxy or a custom
 * CA. Node 24 exposes `tls.getCACertificates('system')` and
 * `tls.setDefaultCACertificates()`; merge the system roots into the defaults
 * once. Older runtimes without these APIs are left untouched.
 */
export function trustSystemCertificates(): boolean {
  if (applied) return true
  const api = tls as TlsWithCaStore
  if (
    typeof api.getCACertificates !== 'function' ||
    typeof api.setDefaultCACertificates !== 'function'
  ) {
    return false
  }
  try {
    const defaults = api.getCACertificates('default')
    const system = api.getCACertificates('system')
    if (system.length === 0) return false
    api.setDefaultCACertificates([...defaults, ...system])
    applied = true
    return true
  } catch {
    return false
  }
}
