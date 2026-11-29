import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalInbox } from '../src/local-inbox'
import { batch } from './fixtures'

let directory: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'vigil-inbox-'))
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

it('stores and retrieves valid telemetry', () => {
  const inbox = new LocalInbox(directory)
  const entry = inbox.enqueue(batch(1))

  expect(inbox.pending()).toHaveLength(1)
  expect(inbox.read(entry.id).batch.records[0].seq).toBe(1)
})

it('preserves data after reopening the inbox', () => {
  new LocalInbox(directory).enqueue(batch(2))

  const reopened = new LocalInbox(directory)
  expect(reopened.pending()[0].batch.records[0].seq).toBe(2)
})

it('deduplicates identical batch retries', () => {
  const inbox = new LocalInbox(directory)

  const first = inbox.enqueue(batch(3))
  const second = inbox.enqueue(batch(3))

  expect(first.id).toBe(second.id)
  expect(inbox.pending()).toHaveLength(1)
})

it('rejects invalid telemetry', () => {
  const inbox = new LocalInbox(directory)

  expect(() => inbox.enqueue({})).toThrow()
  expect(inbox.pending()).toHaveLength(0)
})

it('ignores incomplete temporary writes', () => {
  writeFileSync(join(directory, 'interrupted.tmp'), '{')

  expect(new LocalInbox(directory).pending()).toHaveLength(0)
})

it('detects corrupted stored telemetry', () => {
  const inbox = new LocalInbox(directory)
  const entry = inbox.enqueue(batch(4))

  writeFileSync(join(directory, entry.id + '.json'), '{}')

  expect(() => inbox.read(entry.id)).toThrow()
})
