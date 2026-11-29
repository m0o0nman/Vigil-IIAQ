import { beforeEach, afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore } from '../src/checkpoint-store'
import { ingest } from '../src/service'
import { Memory, batch } from './fixtures'

let directory: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'vigil-store-'))
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

it('runs existing inference without Firebase', async () => {
  const local = new LocalStore(directory)
  const now = Date.now()

  const reply = await ingest(local, batch(1), now)

  expect(reply.ack_seq).toBe(1)
  expect(local.projection().latest?.sample.seq).toBe(1)
})

it('matches the existing inference engine', async () => {
  const local = new LocalStore(directory)
  const reference = new Memory()
  const now = Date.now()

  for (let i = 1; i <= 75; i++) {
    await ingest(local, batch(i), now + i * 1000)
    await ingest(reference, batch(i), now + i * 1000)
  }

  expect(local.projection()).toEqual(reference.view)
})

it('recovers committed state after reopening', async () => {
  const local = new LocalStore(directory)
  const now = Date.now()

  await ingest(local, batch(1), now)
  await ingest(local, batch(2), now + 1000)

  const reopened = new LocalStore(directory)

  expect(reopened.projection()).toEqual(local.projection())
})

it('handles overlapping telemetry batches', async () => {
  const local = new LocalStore(directory)
  const now = Date.now()

  await ingest(local, batch(1), now)
  await ingest(local, batch(2), now + 1000)

  const overlap = batch(2)
  overlap.records.push(batch(3).records[0])

  const reply = await ingest(local, overlap, now + 2000)

  expect(reply.ack_seq).toBe(3)
  expect(local.projection().latest?.sample.seq).toBe(3)
})

it('rejects writes when storage is full', async () => {
  const local = new LocalStore(directory, 1)

  await expect(
    ingest(local, batch(1), Date.now())
  ).rejects.toThrow('Local storage limit reached')

  expect(local.projection().latest).toBeNull()
  expect(new LocalStore(directory).projection().latest)
    .toBeNull()
})

it('does not persist aborted transactions', async () => {
  const local = new LocalStore(directory)

  await expect(local.atomic(async tx => {
    tx.put('test/record', { value: 123 })
    throw new Error('Injected failure')
  })).rejects.toThrow('Injected failure')

  const reopened = new LocalStore(directory)

  expect(await reopened.atomic(tx =>
    tx.read('test/record')
  )).toBeNull()
})

it('compacts and preserves historical documents', async () => {
  const local = new LocalStore(directory)

  for (let i = 1; i <= 70; i++) {
    await local.atomic(async tx => {
      tx.put('test/latest', { value: i })
      tx.put('history/' + i, { value: i })
    })
  }

  const reopened = new LocalStore(directory)

  expect(await reopened.atomic(tx =>
    tx.read('test/latest')
  )).toEqual({ value: 70 })

  for (let i = 1; i <= 70; i++) {
    expect(await reopened.atomic(tx =>
      tx.read('history/' + i)
    )).toEqual({ value: i })
  }
})

it('continues within a bounded journal budget', async () => {
  const local = new LocalStore(directory, 12000)

  for (let i = 1; i <= 100; i++) {
    await local.atomic(async tx => {
      tx.put('test/state', {
        value: i,
        padding: 'x'.repeat(500)
      })
    })
  }

  const reopened = new LocalStore(directory, 12000)

  expect(await reopened.atomic(tx =>
    tx.read<{value:number}>('test/state')
  )).toMatchObject({ value: 100 })
})

it('preserves inference across checkpoints and restart', async () => {
  const local = new LocalStore(directory)
  const now = Date.now()

  for (let i = 1; i <= 70; i++)
    await ingest(local, batch(i), now + i * 1000)

  const reopened = new LocalStore(directory)

  expect(reopened.projection()).toEqual(local.projection())

  const reply = await ingest(
    reopened, batch(71), now + 71000
  )

  expect(reply.ack_seq).toBe(71)
  expect(reopened.projection().latest?.sample.seq).toBe(71)
})