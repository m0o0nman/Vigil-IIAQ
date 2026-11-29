import {it,expect} from 'vitest'
import {randomUUID} from 'node:crypto'
import {Memory,batch} from './fixtures'
import {
  ingest,ownerChange,applyRemoteFan
} from '../src/service'
import {
  parseFanRequest,deliverable,FAN_REQUEST_PATH
} from '../src/fan-mailbox'
import {gatePilotFan} from '../src/pilot-fan'

it('persistent Freshen renews leases beyond one minute',async()=>{
  const db=new Memory()

  await ingest(db,batch(1,5000),5000)

  await ownerChange(
    db,'command',{mode:'freshen'},5000
  )

  for(let i=2;i<=14;i++){

    const t=i*5000

    const reply=gatePilotFan(
      await ingest(db,batch(i,t),t),
      true,true
    )

    expect(reply.mode).toBe('freshen')
    expect(reply.fan_cmd).toBe('on')
    expect(reply.fan_seconds).toBe(10)

    expect(db.view!.command).toEqual({
      mode:'freshen',
      expires:0
    })
  }

  await ownerChange(
    db,'command',{mode:'off'},71000
  )

  const stopped=await ingest(
    db,batch(15,75000),75000
  )

  expect(stopped.fan_cmd).toBe('off')
  expect(stopped.fan_seconds).toBe(0)
})

it('persistent remote Freshen retains bounded delivery',async()=>{
  const cloud=new Memory()
  const local=new Memory()

  await ingest(local,batch(1),1000)

  await ownerChange(
    cloud,'command',{mode:'freshen'},1000
  )

  const r=parseFanRequest(
    cloud.docs[FAN_REQUEST_PATH]
  )!

  expect(r).toMatchObject({
    mode:'freshen',expires:0
  })

  expect(deliverable(r,20000)).toBe(true)
  expect(deliverable(r,31001)).toBe(false)

  expect(
    await applyRemoteFan(local,r,2000)
  ).toBe(true)

  expect(
    await applyRemoteFan(local,r,20000)
  ).toBe(false)

  expect(local.view!.command.expires).toBe(0)
})

it('Auto cancels continuous manual Freshen',async()=>{
  const db=new Memory()

  await ingest(db,batch(1),1000)

  await ownerChange(
    db,'command',{mode:'freshen'},1000
  )

  expect(
    (await ingest(db,batch(2),2000)).fan_cmd
  ).toBe('on')

  await ownerChange(
    db,'command',{mode:'auto'},2500
  )

  const reply=await ingest(db,batch(3),3000)

  expect(reply.mode).toBe('auto')
  expect(reply.fan_cmd).toBe('off')
})

it('persistent Freshen cannot bypass stale CO2 or replay protection',async()=>{
  const db=new Memory()

  await ingest(db,batch(1),1000)

  await ownerChange(
    db,'command',{mode:'freshen'},1000
  )

  const stale=batch(2)

  stale.records[0].scd40={
    ...stale.records[0].scd40,
    valid:false,
    control_fresh:false
  }

  const reply=await ingest(db,stale,2000)

  expect(reply.fan_cmd).toBe('off')
  expect(reply.fan_seconds).toBe(0)

  const replay=await ingest(db,stale,3000)

  expect(replay.fan_cmd).toBe('off')
  expect(replay.fan_seconds).toBe(0)
})

it('legacy temporary Freshen still expires normally',async()=>{
  const db=new Memory()

  await ingest(db,batch(1),1000)

  const accepted=await applyRemoteFan(db,{
    id:randomUUID(),
    mode:'freshen',
    issuedAt:1000,
    expires:11000
  },2000)

  expect(accepted).toBe(true)

  const active=await ingest(db,batch(2),2000)

  expect(active.fan_cmd).toBe('on')
  expect(active.fan_seconds)
    .toBeLessThanOrEqual(9)

  const expired=await ingest(
    db,batch(3,12000),12000
  )

  expect(expired.fan_cmd).toBe('off')
  expect(expired.fan_seconds).toBe(0)
})