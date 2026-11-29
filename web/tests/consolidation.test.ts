import {it,expect,vi,beforeEach,afterEach} from 'vitest'
import {Memory} from './fixtures'
import {ownerRoute,localCommandRoute} from '../src/http'
import {GET as localLive} from '../app/api/local-live/route'

const owner=async()=> 'test-owner'
const demo=async()=> 'test-demo'

function request(path:string){
  return new Request('https://local'+path,{
    method:'POST',
    headers:{
      Authorization:'Bearer synthetic-token',
      'Content-Type':'application/json',
      'Idempotency-Key':'test-consolidation'
    },
    body:JSON.stringify({mode:'freshen'})
  })
}

beforeEach(()=>{
  vi.stubEnv('VIGIL_OWNER_UID','test-owner')
  vi.stubEnv('VIGIL_DEMO_UID','test-demo')
  vi.stubEnv('VIGIL_LOCAL_PILOT','1')
  vi.stubEnv('VIGIL_LOCAL_AUTO','1')
  vi.stubEnv('VIGIL_LOCAL_MANUAL','1')
  vi.stubEnv('VERCEL',undefined)
})

afterEach(()=>{
  vi.unstubAllEnvs()
})

it('demo cannot control the local fan',async()=>{
  const result=await localCommandRoute(
    request('/api/local-command'),demo
  )
  expect(result.status).toBe(403)
})

it('local pilot blocks owner cloud mutations',async()=>{
  const db=new Memory()
  const result=await ownerRoute(
    request('/api/command'),'command',db,owner
  )
  expect(result.status).toBe(409)
  expect(db.docs).toEqual({})
})

it('local command API is disabled on Vercel',async()=>{
  vi.stubEnv('VERCEL','1')
  const result=await localCommandRoute(
    request('/api/local-command'),owner
  )
  expect(result.status).toBe(409)
})

it('local telemetry API is disabled on Vercel',async()=>{
  vi.stubEnv('VERCEL','1')
  vi.stubEnv('VIGIL_SHADOW_DIR','synthetic-path')
  const result=await localLive(
    new Request('https://local/api/local-live')
  )
  expect(result.status).toBe(404)
})
