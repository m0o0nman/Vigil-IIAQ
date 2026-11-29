import { expect, it } from 'vitest'
import { ingest } from '../src/service'
import { batch, Memory } from './fixtures'

it('backfills delayed records after fresh telemetry resumes', async () => {
  const db = new Memory()

  await ingest(db,batch(1),1000)

  const delayed = batch(2)
  delayed.command_eligible = false

  await ingest(db,delayed,2000)

  expect(db.view!.latest!.sample.seq).toBe(1)

  await ingest(db,batch(3),3000)

  expect(Object.keys(db.view!.buffer).sort())
    .toEqual(['1','2','3'])

  expect(db.view!.latest!.sample.seq).toBe(3)
})

it('recovers history across a sealed minute boundary', async () => {
  const db = new Memory()

  await ingest(db,batch(1,58000),58000)

  const delayed = batch(2,59000)
  delayed.command_eligible = false

  await ingest(db,delayed,59000)
  await ingest(db,batch(3,60000),60000)

  expect(db.view!.buffer['2'])
    .toMatchObject({t:59000,ppm:600})
})

it('does not invent genuinely missing observations', async () => {
  const db = new Memory()

  await ingest(db,batch(1),1000)

  const third = batch(3)
  third.dropped_total = 1

  await ingest(db,third,3000)

  expect(db.view!.buffer['2']).toBeUndefined()
  expect(db.view!.latest!.sample.seq).toBe(3)
})