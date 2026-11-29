import { expect, it } from 'vitest'
import { batch } from './fixtures'
import { parseBatch } from '../src/protocol'

it('accepts twenty records within the request budget', () => {
  const b = batch()
  b.records = Array.from({length:20}, (_,i) =>
    batch(i+1).records[0]
  )
  expect(Buffer.byteLength(JSON.stringify(b))).toBeLessThan(32768)
  expect(parseBatch(b).records.length).toBe(20)
  b.records.push(batch(21).records[0])
  expect(() => parseBatch(b)).toThrow()
})
