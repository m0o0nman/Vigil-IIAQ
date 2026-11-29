import {
  beforeEach, afterEach, expect, it, vi
} from 'vitest'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocalStore } from '../src/checkpoint-store'
import { CloudOutbox } from '../src/cloud-outbox'
import { LocalIngress } from '../src/local-ingress'
import { ingest } from '../src/service'
import { batch, Memory } from './fixtures'
import type { Batch } from '../src/protocol'

let directory: string

beforeEach(() => {
  directory = mkdtempSync(
    join(tmpdir(), 'vigil-ingress-')
  )
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(directory, {
    recursive: true, force: true
  })
})

const ack = async (b: Batch) => ({
  boot_id: b.boot_id,
  ack_seq: b.records.at(-1)!.seq
})

it('acknowledges without waiting for the cloud', async () => {
  const store = new LocalStore(join(directory,'store'))
  const queue = new CloudOutbox(join(directory,'queue'))

  let release!: () => void
  let started!: () => void

  const gate = new Promise<void>(r => { release = r })
  const entered = new Promise<void>(r => { started = r })

  const local = new LocalIngress(
    store, queue, async b => {
      started()
      await gate
      return ack(b)
    }
  )

  local.start()

  try {
    const now = Date.now()

    expect(
      (await local.accept(batch(1), now)).ack_seq
    ).toBe(1)

    await entered

    expect(
      (await local.accept(batch(2), now+1000)).ack_seq
    ).toBe(2)

    expect(local.stats().pending).toBe(2)
    expect(store.projection().latest?.sample.seq).toBe(2)

  } finally {
    release()

    await vi.waitFor(() => {
      expect(local.stats().pending).toBe(0)
    })

    local.stop()
  }
})

it('recovers pending data after restart', async () => {
  const a = join(directory,'store')
  const b = join(directory,'queue')

  const original = new LocalIngress(
    new LocalStore(a), new CloudOutbox(b), ack
  )

  const now = Date.now()

  await original.accept(batch(1), now)
  await original.accept(batch(2), now+1000)

  const store = new LocalStore(a)
  const queue = new CloudOutbox(b)
  const cloud = new Memory()

  const reopened = new LocalIngress(
    store, queue,
    (data, time) => ingest(cloud, data, time)
  )

  expect(reopened.stats().pending).toBe(2)

  reopened.start()

  try {
    await vi.waitFor(() => {
      expect(reopened.stats().pending).toBe(0)
    })

    expect(cloud.view).toEqual(store.projection())
  } finally {
    reopened.stop()
  }
})

it('retries a failed cloud upload', async () => {
  vi.useFakeTimers()

  const store = new LocalStore(join(directory,'store'))
  const queue = new CloudOutbox(join(directory,'queue'))

  let attempts = 0

  const local = new LocalIngress(
    store, queue, async b => {
      if (++attempts === 1)
        throw new Error('Injected cloud outage')

      return ack(b)
    }
  )

  await local.accept(batch(1))

  local.start()

  try {
    await vi.advanceTimersByTimeAsync(0)

    expect(attempts).toBe(1)
    expect(local.stats().pending).toBe(1)

    await vi.advanceTimersByTimeAsync(1000)

    expect(attempts).toBe(2)
    expect(local.stats().pending).toBe(0)
  } finally {
    local.stop()
  }
})

it('does not acknowledge when the outbox is full', async () => {
  const local = new LocalIngress(
    new LocalStore(join(directory,'store')),
    new CloudOutbox(join(directory,'queue'),1),
    ack
  )

  await expect(local.accept(batch(1)))
    .rejects.toThrow('Cloud outbox full')
})

it('does not queue invalid telemetry', async () => {
  const local = new LocalIngress(
    new LocalStore(join(directory,'store')),
    new CloudOutbox(join(directory,'queue')),
    ack
  )

  await expect(local.accept({})).rejects.toThrow()
  expect(local.stats().pending).toBe(0)
})

it('recovers a committed batch after outbox failure', async () => {
  const a = join(directory,'store')
  const b = join(directory,'queue')

  const store = new LocalStore(a)
  const queue = new CloudOutbox(b)
  const local = new LocalIngress(store, queue, ack)

  const now = Date.now()

  vi.spyOn(queue,'enqueue').mockImplementationOnce(() => {
    throw new Error('Injected disk failure')
  })

  await expect(local.accept(batch(1), now))
    .rejects.toThrow('Injected disk failure')

  expect(store.projection().latest?.sample.seq).toBe(1)
  expect(queue.stats().pending).toBe(0)

  // Simulate backend restart without ESP32 retransmission.
  const recoveredStore = new LocalStore(a)
  const recoveredQueue = new CloudOutbox(b)

  const recovered = new LocalIngress(
    recoveredStore, recoveredQueue, ack
  )

  await recovered.recover()

  expect(recovered.stats().pending).toBe(1)

  await recovered.recover()

  expect(recovered.stats().pending).toBe(1)

  await recoveredQueue.flushOne(async (data,time) => {
    expect(time).toBe(now)
    expect(data.records[0].seq).toBe(1)
    return ack(data)
  })

  expect(recovered.stats().pending).toBe(0)

  await recovered.recover()

  expect(recovered.stats().pending).toBe(0)
})

it('does not persist an upload after rejected inference', async () => {
  const store = new LocalStore(join(directory,'store'))
  const queue = new CloudOutbox(join(directory,'queue'))

  const local = new LocalIngress(store, queue, ack)

  await expect(local.accept(batch(5))).rejects.toThrow()

  await local.recover()

  expect(queue.stats().pending).toBe(0)
  expect(store.projection().latest).toBeNull()
})