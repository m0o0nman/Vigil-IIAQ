import {it,expect} from 'vitest'
import {randomUUID} from 'node:crypto'
import {Memory,batch} from './fixtures'
import {ingest,ownerChange,applyRemoteFan} from '../src/service'
import {
  FAN_REQUEST_PATH,
  parseFanRequest,
  deliverable,
  type FanRequest
} from '../src/fan-mailbox'

const request = (
  mode: FanRequest['mode'],
  issuedAt = 1000
): FanRequest => ({
  id:randomUUID(),
  mode,
  issuedAt,
  expires:mode==='freshen'?issuedAt+10000:0
})

it('records authenticated owner commands in mailbox',async()=>{
  const db=new Memory()

  await ownerChange(
    db,'command',{mode:'freshen'},1000,'remote-a'
  )

  const r=parseFanRequest(db.docs[FAN_REQUEST_PATH])

  expect(r).toMatchObject({
    mode:'freshen',
    issuedAt:1000,
    expires:0
  })
})

it('owner retry does not generate or renew a command',async()=>{
  const db=new Memory()

  await ownerChange(
    db,'command',{mode:'freshen'},1000,'retry-a'
  )

  const first=structuredClone(
    db.docs[FAN_REQUEST_PATH]
  )

  await ownerChange(
    db,'command',{mode:'freshen'},5000,'retry-a'
  )

  expect(db.docs[FAN_REQUEST_PATH]).toEqual(first)
})

it('remote freshen preserves original absolute expiry',async()=>{
  const db=new Memory()

  await ingest(db,batch(1),1000)

  const r=request('freshen',1000)

  expect(await applyRemoteFan(db,r,3000)).toBe(true)

  expect(db.view!.command).toEqual({
    mode:'freshen',expires:11000
  })

  const reply=await ingest(db,batch(2,4000),4000)

  expect(reply.fan_cmd).toBe('on')
  expect(reply.fan_seconds).toBeGreaterThan(0)
  expect(reply.fan_seconds).toBeLessThanOrEqual(7)
})

it('remote duplicate cannot renew lease after restart',async()=>{
  const db=new Memory()

  await ingest(db,batch(1),1000)

  const r=request('freshen')

  await applyRemoteFan(db,r,2000)

  const restarted=new Memory()
  restarted.docs=structuredClone(db.docs)

  expect(
    await applyRemoteFan(restarted,r,5000)
  ).toBe(false)

  expect(
    restarted.docs[FAN_REQUEST_PATH]
  ).toEqual(r)
})

it('rejects expired and nearly expired remote freshen',async()=>{
  const db=new Memory()
  await ingest(db,batch(1),1000)

  const r=request('freshen')

  expect(await applyRemoteFan(db,r,10500)).toBe(false)
  expect(await applyRemoteFan(db,r,11000)).toBe(false)
  expect(await applyRemoteFan(db,r,12000)).toBe(false)
})

it('rejects stale and future remote requests',()=>{
  expect(deliverable(request('off'),31001)).toBe(false)
  expect(deliverable(request('auto',2000),1000)).toBe(false)
})

it('rejects malformed mode, identity and expiry',()=>{
  const r=request('freshen')

  expect(parseFanRequest({...r,mode:'invalid'})).toBeNull()
  expect(parseFanRequest({...r,id:'bad'})).toBeNull()
  expect(parseFanRequest({...r,expires:999999})).toBeNull()
  expect(parseFanRequest({...r,issuedAt:NaN})).toBeNull()
})

it('newer local command wins over older cloud request',async()=>{
  const db=new Memory()

  await ingest(db,batch(1),1000)

  await ownerChange(
    db,'command',{mode:'off'},3000
  )

  expect(
    await applyRemoteFan(
      db,request('freshen',2000),4000
    )
  ).toBe(false)

  expect(db.view!.command.mode).toBe('off')
})

it('newer remote auto and off reach local controller',async()=>{
  const db=new Memory()

  await ingest(db,batch(1),1000)

  expect(
    await applyRemoteFan(db,request('off',2000),2001)
  ).toBe(true)

  expect(db.view!.command.mode).toBe('off')

  expect(
    await applyRemoteFan(db,request('auto',3000),3001)
  ).toBe(true)

  expect(db.view!.command.mode).toBe('auto')
})

it('remote freshen remains subject to stale CO2 protection',async()=>{
  const db=new Memory()

  await ingest(db,batch(1),1000)

  await applyRemoteFan(
    db,request('freshen',1000),2000
  )

  const stale=batch(2,3000)

  stale.records[0].scd40={
    ...stale.records[0].scd40,
    valid:false,
    control_fresh:false
  }

  const reply=await ingest(db,stale,3000)

  expect(reply.fan_cmd).toBe('off')
  expect(reply.fan_seconds).toBe(0)
})

it('does not alter model configuration or calibration',async()=>{
  const db=new Memory()

  await ingest(db,batch(1),1000)

  const models=Object.fromEntries(
    Object.entries(db.docs)
      .filter(([key])=>key.startsWith('models/'))
  )

  const before=structuredClone(models)

  await applyRemoteFan(
    db,request('freshen',1000),2000
  )

  for(const [key,value] of Object.entries(before))
    expect(db.docs[key]).toEqual(value)
})