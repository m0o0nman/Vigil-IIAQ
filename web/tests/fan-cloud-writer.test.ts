import {it,expect} from 'vitest'
import {Memory,batch} from './fixtures'
import {ingest,ownerChange} from '../src/service'

const mailbox='system/fan-request'

it('writes persistent Freshen to the remote mailbox',async()=>{
  const db=new Memory()

  await ownerChange(
    db,'command',{mode:'freshen'},1000,'cloud-freshen'
  )

  expect(db.docs[mailbox]).toMatchObject({
    id:expect.any(String),
    mode:'freshen',
    issuedAt:1000,
    expires:0
  })
})

it('retries do not create a new remote command',async()=>{
  const db=new Memory()

  await ownerChange(
    db,'command',{mode:'freshen'},1000,'retry'
  )

  const previous=structuredClone(db.docs[mailbox])

  await ownerChange(
    db,'command',{mode:'freshen'},5000,'retry'
  )

  expect(db.docs[mailbox]).toEqual(previous)
})

it('records remote Off and Auto',async()=>{
  const db=new Memory()

  await ownerChange(
    db,'command',{mode:'off'},1000,'off'
  )

  expect(db.docs[mailbox]).toMatchObject({
    mode:'off',issuedAt:1000,expires:0
  })

  await ownerChange(
    db,'command',{mode:'auto'},2000,'auto'
  )

  expect(db.docs[mailbox]).toMatchObject({
    mode:'auto',issuedAt:2000,expires:0
  })
})

it('keeps Freshen active until the owner selects Off',async()=>{
  const db=new Memory()

  await ingest(db,batch(1,5000),5000)

  await ownerChange(
    db,'command',{mode:'freshen'},5000
  )

  for(let i=2;i<=14;i++){
    const t=i*5000

    const reply=await ingest(db,batch(i,t),t)

    expect(reply.mode).toBe('freshen')
    expect(reply.fan_cmd).toBe('on')
    expect(reply.fan_seconds).toBe(10)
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