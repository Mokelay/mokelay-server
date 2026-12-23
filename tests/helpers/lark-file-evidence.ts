import { createHash } from 'node:crypto'
import { expect } from 'vitest'
import { assertLarkApiData } from './lark-evidence'

/** Compare actual transport/storage bytes to the fixture and committed MySQL
 * metadata. Evidence contains only sizes, hashes, version and range; raw file
 * contents are never serialized into the browsable execution report. */
export function assertLarkFileBytes(operationId: string, check: string, actual: Uint8Array,
  committed: { size_bytes: string | number; sha256: string; version_key: string | null },
  expected: { bytes: Uint8Array; versionKey: string | null }, range?: { start: number; end: number }) {
  if (range && (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start || range.end >= expected.bytes.byteLength)) throw new Error('Invalid expected byte range')
  const selected = range ? expected.bytes.subarray(range.start, range.end + 1) : expected.bytes
  // Equality is checked before recording a hash so an incorrect payload cannot
  // pass merely because a test accidentally reused the same expected digest.
  expect(Buffer.from(actual), operationId + ': ' + check).toEqual(Buffer.from(selected))
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  assertLarkApiData(operationId, check, {
    bytes: actual.byteLength, sha256: digest(actual), objectBytes: String(committed.size_bytes),
    objectSha256: committed.sha256, versionKey: committed.version_key, range: range ?? null,
  }, {
    bytes: selected.byteLength, sha256: digest(selected), objectBytes: String(expected.bytes.byteLength),
    objectSha256: digest(expected.bytes), versionKey: expected.versionKey, range: range ?? null,
  })
}
