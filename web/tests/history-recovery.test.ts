import { beforeEach, afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocalStore } from '../src/checkpoint-store'
import { ingest } from '../src/service'
import { recentRows } from '../ui/state'
import { batch } from './fixtures'

let directory: string

beforeEach(() => {
  directory = mkdtempSync(
    join(tmpdir(), 'vigil-history-')
  )
})

afterEach(() => {
  rmSync(directory, {
    recursive: true, force: true
  })
})

it('restores delayed observations to the graph', async () => {
  const store = new LocalStore(directory)
  const now = Date.now()

  await ingest(store, batch(1), now)

  const delayed = batch(2)
  delayed.command_eligible = false

  await ingest(store, delayed, now+1000)
  await ingest(store, batch(3), now+2000, false)

  expect(store.projection().buffer['2']).toBeUndefined()

  const recovered = store.historyProjection()

  expect(Object.keys(recovered.buffer).sort())
    .toEqual(['1','2','3'])

  expect(recovered.buffer['2'].ppm).toBe(
    delayed.records[0].scd40.co2_ppm
  )
})

it('restores sealed history after restart', async () => {
  const store = new LocalStore(directory)
  const now = Date.now()

  await ingest(store, batch(1,58000), now)

  const delayed = batch(2,59000)
  delayed.command_eligible = false

  await ingest(store, delayed, now+1000)
  await ingest(store, batch(3,60000), now+2000, false)

  const reopened = new LocalStore(directory)

  expect(reopened.historyProjection().buffer['2'])
    .toMatchObject({t:59000, ppm:600})

  expect(reopened.projection().buffer['2'])
    .toBeUndefined()
})

it('does not promote stale telemetry to live status', async () => {
  const store = new LocalStore(directory)
  const now = Date.now()

  await ingest(store, batch(1), now)

  const delayed = batch(2)
  delayed.command_eligible = false

  await ingest(store, delayed, now+20000)

  const before = store.projection()
  const recovered = store.historyProjection()

  expect(recovered.latest?.sample.seq).toBe(1)
  expect(recovered.observed).toBe(before.observed)
  expect(recovered.command).toEqual(before.command)
  expect(recovered.revision).toBe(before.revision)
  expect(recovered.buffer['2']).toBeUndefined()
  expect(store.projection()).toEqual(before)
})

it('preserves genuine missing records as chart gaps', async () => {
  const store = new LocalStore(directory)
  const now = Date.now()

  await ingest(store, batch(1), now)

  const third = batch(3)
  third.dropped_total = 1

  await ingest(store, third, now+2000)

  const view = store.historyProjection()

  expect(view.buffer['2']).toBeUndefined()

  const latest = {
    ...view.latest!,
    boot_id: view.boot!,
    received_at: view.observed,
    decision_reason: view.reason
  }

  const points = recentRows(view.buffer, latest)

  expect(points.some(p => p.ppm === null)).toBe(true)
})