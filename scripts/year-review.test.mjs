import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decemberKey } from '../src/yearReview/december.ts'

test('only a December open of the current review can dismiss Home', () => {
  const dec = new Date(2026, 11, 1)
  assert.equal(decemberKey('a', 2026, new Date(2026, 3, 8)), null)
  assert.equal(decemberKey('a', 2026, new Date(2026, 10, 30, 23, 59)), null)
  assert.equal(decemberKey('a', 2025, dec), null)
  assert.equal(decemberKey('a', 2026, new Date(2027, 0, 1)), null)
  assert.equal(decemberKey(undefined, 2026, dec), null)
  const key = decemberKey('a', 2026, dec)
  assert.ok(key)
  assert.equal(key, decemberKey('a', 2026, new Date(2026, 11, 31, 23, 59)))
  assert.notEqual(key, decemberKey('b', 2026, dec))
  assert.notEqual(key, decemberKey('a', 2027, new Date(2027, 11, 1)))
})
