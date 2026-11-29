import {it,expect,vi,beforeEach,afterEach} from 'vitest'
import {Memory,batch} from './fixtures'
import {ownerRoute,exportRoute} from '../src/http'
import {ingest,ownerChange} from '../src/service'

beforeEach(()=>{
  vi.stubEnv('VIGIL_OWNER_UID','test-owner')
  vi.stubEnv('VIGIL_DEMO_UID','test-demo')
})

afterEach(()=>{
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const demo=async()=> 'test-demo'
const owner=async()=> 'test-owner'
const other=async()=> 'unapproved-user'

function req(path:string,data?:object){
  return new Request('https://local'+path,{
    headers:{
      Authorization:'Bearer synthetic-token',
      'Content-Type':'application/json',
      'Idempotency-Key':'demo-test'
    },
    ...(data?{method:'POST',body:JSON.stringify(data)}:{})
  })
}

it('recognizes owner and demo as distinct authorized roles',async()=>{
  const db=new Memory()
  const path='/api/calibrate/status?view=access'

  expect(await (await ownerRoute(
    req(path),'status',db,owner
  )).json()).toEqual({role:'owner'})

  expect(await (await ownerRoute(
    req(path),'status',db,demo
  )).json()).toEqual({role:'demo'})
})

it('rejects unapproved and anonymous accounts',async()=>{
  const db=new Memory()
  const path='/api/calibrate/status?view=access'

  expect((await ownerRoute(
    req(path),'status',db,other
  )).status).toBe(403)

  expect((await ownerRoute(
    new Request('https://local'+path),
    'status',db,demo
  )).status).toBe(401)
})

it('demo cannot issue any production mutation',async()=>{
  const db=new Memory()

  for(const action of ['command','start','abort','rollback']){
    expect((await ownerRoute(
      req('/api/'+action,{}),action,db,demo
    )).status).toBe(403)
  }

  expect(db.docs).toEqual({})
})

it('reading calibration does not reject or change a stale session',async()=>{
  const db=new Memory()

  await ingest(db,batch(1),1000)

  await ownerChange(
    db,'start',
    {sensor:'sharp',conditions_confirmed:true},
    1001
  )

  const before=structuredClone(db.docs)
  const publish=vi.spyOn(db,'publish')

  vi.spyOn(Date,'now').mockReturnValue(60000)

  const result=await ownerRoute(
    req('/api/calibrate/status'),
    'status',db,demo
  )

  expect(result.status).toBe(200)
  expect(db.docs).toEqual(before)
  expect(publish).not.toHaveBeenCalled()
})

it('demo cannot export raw CSV but can read analytics',async()=>{
  const boot='00112233445566778899aabbccddeeff'

  const analytics=vi.fn().mockResolvedValue({
    rows:[],metrics:{},versions:'synthetic'
  })

  expect((await exportRoute(
    req('/api/export/'+boot),boot,demo,analytics
  )).status).toBe(403)

  expect((await exportRoute(
    req('/api/export/'+boot+'?view=analytics'),
    boot,demo,analytics
  )).status).toBe(200)

  expect(analytics).toHaveBeenCalledTimes(1)
})