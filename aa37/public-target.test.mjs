import test from 'node:test'
import assert from 'node:assert/strict'
import { requirePairedTarget } from './work/connector-v3/dist/src/host/paired-queue.js'

test('the public build never trusts a preselected test thread', () => {
  for (const thread of ['', '00000000-0000-0000-0000-000000000000']) {
    assert.throws(() => requirePairedTarget({thread, origin:{kind:'desktop'},textMode:'plain'},
      null, false), /target unavailable/)
  }
})
