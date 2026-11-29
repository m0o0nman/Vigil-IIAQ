import {
  it, expect, vi, beforeEach, afterEach
} from 'vitest'

import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {Memory,batch} from './fixtures'
import {LocalStore} from '../src/checkpoint-store'
import {LocalIngress} from '../src/local-ingress'
import {CloudOutbox} from '../src/cloud-outbox'
import {ownerRoute} from '../src/http'
import {gatePilotFan} from '../src/pilot-fan'
import {FAN_REQUEST_PATH} from '../src/fan-mailbox'

let directory: string
let now: number

beforeEach(()=>{
  directory=mkdtempSync(
    join(tmpdir(),'vigil-hybrid-')
  )

  now=1000000

  vi.spyOn(Date,'now').mockImplementation(()=>now)

  vi.stubEnv('VIGIL_OWNER_UID','integration-owner')
  vi.stubEnv('VIGIL_LOCAL_PILOT','0')
})

afterEach(()=>{
  vi.restoreAllMocks()
  vi.unstubAllEnvs()

  rmSync(directory,{
    recursive:true,
    force:true
  })
})

function request(mode:string,key:string,token=true){
  return new Request('https://local/api/command',{
    method:'POST',
    headers:{
      'Content-Type':'application/json',
      'Idempotency-Key':key,
      ...(token?{Authorization:'Bearer test-token'}:{})
    },
    body:JSON.stringify({mode})
  })
}

const owner=async()=> 'integration-owner'

function setup(){
  const store=new LocalStore(join(directory,'store'))

  const queue=new CloudOutbox(join(directory,'queue'))

  const local=new LocalIngress(
    store,queue,async b=>({
      boot_id:b.boot_id,
      ack_seq:b.records.at(-1)!.seq
    })
  )

  return {store,queue,local}
}

it('authenticated cloud Freshen reaches physical reply path',async()=>{
  const cloud=new Memory()
  const {local,store}=setup()

  await local.accept(batch(1),now)

  const response=await ownerRoute(
    request('freshen','freshen-1'),
    'command',cloud,owner
  )

  expect(response.status).toBe(200)

  const mailbox=cloud.docs[FAN_REQUEST_PATH]

  now+=2000

  expect(
    await local.remoteCommand(mailbox)
  ).toBe(true)

  now+=2000

  const reply=gatePilotFan(
    await local.accept(batch(2),now),
    true,true
  )

  expect(reply.mode).toBe('freshen')
  expect(reply.fan_cmd).toBe('on')
  expect(reply.fan_seconds).toBeGreaterThan(0)
  expect(reply.fan_seconds).toBe(10)

  expect(store.projection().command.expires)
    .toBe(0)
})

it('remote Off and Auto override earlier Freshen',async()=>{
  const cloud=new Memory()
  const {local,store}=setup()

  await local.accept(batch(1),now)

  await ownerRoute(
    request('freshen','freshen-2'),
    'command',cloud,owner
  )

  await local.remoteCommand(
    cloud.docs[FAN_REQUEST_PATH]
  )

  now+=1000

  await ownerRoute(
    request('off','off-1'),
    'command',cloud,owner
  )

  expect(await local.remoteCommand(
    cloud.docs[FAN_REQUEST_PATH]
  )).toBe(true)

  const off=gatePilotFan(
    await local.accept(batch(2),now),
    true,true
  )

  expect(off.fan_cmd).toBe('off')
  expect(off.fan_seconds).toBe(0)

  now+=1000

  await ownerRoute(
    request('auto','auto-1'),
    'command',cloud,owner
  )

  expect(await local.remoteCommand(
    cloud.docs[FAN_REQUEST_PATH]
  )).toBe(true)

  expect(store.projection().command.mode)
    .toBe('auto')
})

it('rejects unauthorized cloud commands',async()=>{
  const cloud=new Memory()

  const anonymous=await ownerRoute(
    request('freshen','unauth-1',false),
    'command',cloud,owner
  )

  expect(anonymous.status).toBe(401)

  const forbidden=await ownerRoute(
    request('freshen','unauth-2'),
    'command',cloud,async()=> 'another-user'
  )

  expect(forbidden.status).toBe(403)

  expect(cloud.docs[FAN_REQUEST_PATH])
    .toBeUndefined()
})

it('remote command identity survives persistent restart',async()=>{
  const cloud=new Memory()
  const {local}=setup()

  await local.accept(batch(1),now)

  await ownerRoute(
    request('freshen','restart-1'),
    'command',cloud,owner
  )

  const mailbox=cloud.docs[FAN_REQUEST_PATH]

  expect(
    await local.remoteCommand(mailbox)
  ).toBe(true)

  const reopened=setup()

  now+=2000

  expect(
    await reopened.local.remoteCommand(mailbox)
  ).toBe(false)

  expect(reopened.store.projection().command.expires)
    .toBe(0)

  now+=10000

  const reply=gatePilotFan(
    await reopened.local.accept(batch(2,13000),now),
    true,true
  )

  expect(reply.fan_cmd).toBe('on')
  expect(reply.fan_seconds).toBe(10)

  await reopened.local.command(
    {mode:'off'},'restart-off'
  )

  now+=1000

  const stopped=gatePilotFan(
    await reopened.local.accept(batch(3,14000),now),
    true,true
  )

  expect(stopped.fan_cmd).toBe('off')
  expect(stopped.fan_seconds).toBe(0)
})

it('local automatic control works without cloud delivery',async()=>{
  const {local,queue}=setup()

  const first=batch(1)

  first.records[0].scd40.co2_ppm=1050

  await local.accept(first,now)

  now+=1000

  const next=batch(2)

  next.records[0].scd40.co2_ppm=1050

  const reply=gatePilotFan(
    await local.accept(next,now),
    true,true
  )

  expect(reply.mode).toBe('auto')
  expect(reply.fan_cmd).toBe('on')
  expect(reply.fan_seconds).toBe(10)

  // No cloud worker was started.
  // Both uploads remain queued.
  expect(queue.stats().pending).toBe(2)
})