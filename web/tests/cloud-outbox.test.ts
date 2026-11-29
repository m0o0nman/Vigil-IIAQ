import { beforeEach, afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CloudOutbox } from '../src/cloud-outbox'
import { batch } from './fixtures'
import type { Batch } from '../src/protocol'

let directory: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'vigil-outbox-'))
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

const ack = async (b: Batch) => ({
  boot_id: b.boot_id,
  ack_seq: b.records.at(-1)!.seq
})

it('persists pending telemetry across restart', () => {
  const q = new CloudOutbox(directory)

  q.enqueue(batch(1))
  q.enqueue(batch(2))

  expect(new CloudOutbox(directory).stats().pending).toBe(2)
})

it('retains telemetry when Firebase fails', async () => {
  const q = new CloudOutbox(directory)
  q.enqueue(batch(1))

  await expect(q.flushOne(async () => {
    throw new Error('Cloud unavailable')
  })).rejects.toThrow('Cloud unavailable')

  expect(q.stats().pending).toBe(1)

  const reopened = new CloudOutbox(directory)
  expect(await reopened.flushOne(ack)).toBe(true)
  expect(reopened.stats().pending).toBe(0)
})

it('preserves FIFO order and original receipt time', async () => {
  const q = new CloudOutbox(directory)
  const received: number[][] = []

  q.enqueue(batch(1), 1000)
  q.enqueue(batch(2), 2000)

  const send = async (b: Batch, t: number) => {
    received.push([b.records[0].seq, t])
    return ack(b)
  }

  await q.flushOne(send)
  await q.flushOne(send)

  expect(received).toEqual([[1,1000],[2,2000]])
})

it('deduplicates identical pending batches', () => {
  const q = new CloudOutbox(directory)

  q.enqueue(batch(1))
  q.enqueue(batch(1))

  expect(q.stats().pending).toBe(1)
})

it('retains data after an invalid acknowledgement', async () => {
  const q = new CloudOutbox(directory)
  q.enqueue(batch(1))

  await expect(q.flushOne(async b => ({
    boot_id: b.boot_id, ack_seq: 999
  }))).rejects.toThrow('Invalid cloud acknowledgement')

  expect(q.stats().pending).toBe(1)
})

it('accepts new data while a cloud upload is pending', async () => {
  const q = new CloudOutbox(directory)
  q.enqueue(batch(1))

  let release!: () => void

  const gate = new Promise<void>(resolve => {
    release = resolve
  })

  const upload = q.flushOne(async b => {
    await gate
    return ack(b)
  })

  q.enqueue(batch(2))

  expect(q.stats().pending).toBe(2)
  expect(await q.flushOne(ack)).toBe(false)

  release()
  await upload

  expect(q.stats().pending).toBe(1)
  await q.flushOne(ack)
  expect(q.stats().pending).toBe(0)
})

it('rejects writes exceeding storage capacity', () => {
  const q = new CloudOutbox(directory, 1)

  expect(() => q.enqueue(batch(1)))
    .toThrow('Cloud outbox full')

  expect(q.stats().pending).toBe(0)
})
