import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './worker'

test('registers the refresh command and initializes the status bar item', async () => {
  const host = mockHost({ settings: {} })
  const mounted = await mountWorker(worker, { host })

  const result = await mounted.command(worker.REFRESH_COMMAND)

  assert.equal(typeof result, 'string')
  assert.ok(host.callsOf('statusBar.update').length >= 1)
  assert.deepEqual(mounted.refusals, [])

  await mounted.deactivate()
})
