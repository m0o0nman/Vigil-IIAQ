import {localPilotCommand} from './local-shadow'
import {createHash,timingSafeEqual} from 'node:crypto'
import {firebaseStore,verify,history,calibrationCsv} from './firebase'
import {telemetryColumns,telemetryCells,csvLine} from './export'
import {ingest,ownerChange,readDemoCalibrationStatus} from './service'
import {check,Failure,object,parseBatch} from './protocol'
import {readAnalytics,readCalibrations} from './readback'
import type {Store} from './store'
const headers={'Cache-Control':'no-store'}
export function json(data:unknown,status=200){
  const body=JSON.stringify(data)
  return new Response(body,{status,headers:{...headers,'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(body))}})
}
function failed(e:unknown){return e instanceof Failure?json({error:e.message},e.status):json({error:'Service unavailable'},503)}
async function body(r:Request){
  if(!r.headers.get('content-type')?.toLowerCase().startsWith('application/json'))throw new Failure(415,'Expected JSON')
  const reader=r.body?.getReader();check(reader)
  const chunks:Uint8Array[]=[];let n=0
  for(;;){const {done,value}=await reader.read();if(done)break
    n+=value.length;if(n>32768){await reader.cancel();throw new Failure(413,'Request too large')}chunks.push(value)}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new Failure(400,'Invalid JSON')}
}
export async function accessRole(r:Request,auth=verify){
  const uid=process.env.VIGIL_OWNER_UID
  if(!uid)throw new Failure(503,'Owner configuration unavailable')
  const token=r.headers.get('authorization')?.match(/^Bearer (\S+)$/)?.[1]
  if(!token)throw new Failure(401,'Authentication required')
  let actual:string
  try{actual=await auth(token)}catch{throw new Failure(401,'Invalid identity')}
  if(actual===uid)return 'owner' as const
  if(actual===process.env.VIGIL_DEMO_UID)return 'demo' as const
  throw new Failure(403,'Authorized account required')
}

export async function owner(r:Request,auth=verify){
  if(await accessRole(r,auth)!=='owner')
    throw new Failure(403,'Owner required')
}
export async function ingestRoute(r:Request,store:Store=firebaseStore,observe?:(batch:import("./protocol").Batch)=>Promise<void>,accept?:(batch:import("./protocol").Batch)=>Promise<Awaited<ReturnType<typeof ingest>>>){
  try{
    const secret=process.env.VIGIL_DEVICE_SECRET
    if(!secret||!process.env.VIGIL_OWNER_UID)throw new Failure(503,'Device configuration unavailable')
    const hash=(v:string)=>createHash('sha256').update(v).digest()
    if(!timingSafeEqual(hash(secret),hash(r.headers.get('x-device-secret')??'')))throw new Failure(401,'Invalid device identity')
    const batch=parseBatch(await body(r))
    if(accept)return json(await accept(batch))
    if(observe){
      try{await observe(batch)}
      catch(e){console.warn('[VIGIL-SHADOW] Failed:',e instanceof Error?e.message:'Unknown error')}
    }
    return json(await ingest(store,batch))
  }catch(e){return failed(e)}
}
export async function ownerRoute(r:Request,action:string,store:Store=firebaseStore,auth=verify){
  try{
    const role=await accessRole(r,auth)
    const query=new URL(r.url).searchParams

    if(role==='demo' && (action!=='status'||r.method!=='GET'))
      throw new Failure(403,'Demo account is read-only')

    if(process.env.VIGIL_LOCAL_PILOT==='1' &&
       !process.env.VERCEL && action!=='status')
      throw new Failure(409,'Owner changes disabled during local pilot')

    if(action==='status' && query.get('view')==='access')
      return json({role})

    if(role==='demo' && query.get('view')!=='history'){
      if(query.has('session'))
        throw new Failure(403,'Owner required')
      return json(await readDemoCalibrationStatus(store))
    }
    if(action==='status' && query.get('view')==='history')return json(await readCalibrations())
    const selected=query.get('session')
    const data=action==='status'?(selected?{session:selected}:{}):await body(r)
    check(data && typeof data==='object' && !Array.isArray(data),'Expected object')
    const keys:Record<string,string>={command:'mode',start:'sensor',abort:'session',rollback:'model version'}
    const key=r.headers.get('idempotency-key')??''
    if(action!=='status'){
      object(data,action==='start' && 'conditions_confirmed' in data?'sensor conditions_confirmed':keys[action]);
      if('conditions_confirmed' in data)check(typeof data.conditions_confirmed==='boolean')
      check(/^[a-zA-Z0-9_-]{1,128}$/.test(key),'Idempotency-Key required')
    }
    return json(await ownerChange(store,action,data,Date.now(),key))
  }catch(e){return failed(e)}
}
export async function exportRoute(r:Request,session:string,auth=verify,analytics=readAnalytics){
  try{
    const role=await accessRole(r,auth)
    if(role==='demo' && (
      r.method!=='GET' ||
      new URL(r.url).searchParams.get('view')!=='analytics'
    ))throw new Failure(403,'Owner required')
    const boot=/^[0-9a-f]{32}$/.test(session)
    check(boot||/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(session),'Invalid session')
    if(new URL(r.url).searchParams.get('view')==='analytics'){
      check(boot,'Device session required')
      return json(await analytics(session))
    }
    async function* telemetry(){
      const data=history(session)
      try{
        const first=await data.next()
        yield telemetryColumns
        if(!first.done)yield telemetryCells(first.value)
        for await(const row of data)yield telemetryCells(row)
      }finally{await data.return(undefined)}
    }
    const iterator=boot?telemetry():calibrationCsv(session)
    const first=await iterator.next()
    const stream=new ReadableStream({
      start(c){if(!first.done)c.enqueue(Buffer.from(csvLine(first.value)))},
      async pull(c){const next=await iterator.next();if(next.done)c.close();else c.enqueue(Buffer.from(csvLine(next.value)))},
      async cancel(){await iterator.return(undefined)}
    })
    return new Response(stream,{headers:{...headers,'Content-Type':'text/csv','Content-Disposition':`attachment; filename="telemetry-${session}.csv"`}})
  }catch(e){return failed(e)}
}

export async function localCommandRoute(
  r: Request,
  auth = verify
) {
  try {
    await owner(r, auth)

    if (
      process.env.VERCEL ||
      process.env.VIGIL_LOCAL_PILOT !== '1' ||
      process.env.VIGIL_LOCAL_AUTO !== '1' ||
      process.env.VIGIL_LOCAL_MANUAL !== '1'
    ) throw new Failure(409,'Local commands disabled')

    const data = await body(r)
    object(data, 'mode')

    check(
      typeof data.mode === 'string' &&
      ['auto','off','freshen'].includes(data.mode),
      'Invalid mode'
    )

    const key = r.headers.get('idempotency-key') ?? ''

    check(
      /^[a-zA-Z0-9_-]{1,128}$/.test(key),
      'Idempotency-Key required'
    )

    return json(await localPilotCommand(data,key))
  } catch(e) {
    return failed(e)
  }
}