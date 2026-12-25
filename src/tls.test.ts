import * as tls from 'node:tls'
import { assert, test } from 'orca/testing'
import { trustSystemCertificates } from './tls'

test('trustSystemCertificates is idempotent and reports whether the runtime supports it', () => {
  const api = tls as typeof tls & {
    getCACertificates?: (type: 'default' | 'system' | 'bundled' | 'extra') => string[]
    setDefaultCACertificates?: (certificates: readonly string[]) => void
  }
  const supported =
    typeof api.getCACertificates === 'function' &&
    typeof api.setDefaultCACertificates === 'function' &&
    api.getCACertificates('system').length > 0

  const first = trustSystemCertificates()
  assert.equal(first, supported)
  assert.equal(trustSystemCertificates(), first)

  if (supported) {
    const certificates = api.getCACertificates?.('default') ?? []
    assert.ok(certificates.length > 0)
  }
})
