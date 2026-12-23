import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { beforeAll,vi } from 'vitest'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { larkCandidateRelease } from './lark-candidate-release'
import { realtimeFixture, type RealtimeTestActor } from './messenger-realtime-fixture'
import { auditedFetch, recordTestRelease } from './lark-evidence'

export type CalendarActor=RealtimeTestActor
type Entry=ApplicationRelease['http'][number]
type CandidateOptions={entries?:ApplicationRelease['http'], extraContracts?:string[], jobs?:string[],internalNames?:string[]}
type Operation={module:string,operationId:string,canonicalOperation:string,reservedDslUuid:string,targetAssetFile:string,target:{method:'GET'|'POST',path:string}}
export const calendarErrorMap={
  SESSION_EXPIRED:'SESSION_REVOKED',UNAUTHENTICATED:'SESSION_REVOKED',TENANT_FROZEN:'FORBIDDEN',
  BLOCK_DUPLICATE_RECORD:'VERSION_CONFLICT',PROCESSOR_VALIDATION_FAILED:'VALIDATION',INVALID_ARGUMENT:'VALIDATION',
  REQUEST_INVALID_BODY:'VALIDATION',REQUEST_PARAMETER_MISSING:'VALIDATION',FRAGMENT_PARAMETER_MISSING:'VALIDATION',
}
export async function calendarRelease(operationIds:readonly string[],options:CandidateOptions={}) {
  if(process.env.LARK_CALENDAR_RELEASE) {
    const readAsset=(path:string)=>readFile('server/assets/lark/'+path,'utf8')
    const bytes=await readAsset('manifest.json')
    const manifest=JSON.parse(bytes) as ApplicationRelease
    if(manifest.releaseId!==process.env.LARK_CALENDAR_RELEASE)throw new Error('Calendar release ID mismatch')
    recordTestRelease(manifest.releaseId,createHash('sha256').update(bytes).digest('hex'))
    return {manifest,readAsset}
  }
  const path=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/platform/dsl/operation-manifest.json')
  const {operations}=JSON.parse(await readFile(path,'utf8')) as {operations:Operation[]}
  const paths:Record<string,string>={}
  const entries:ApplicationRelease['http']=operationIds.map(operationId=>{
    const op=operations.find(x=>x.module==='calendar'&&x.operationId===operationId)
    if(!op)throw new Error('Unknown Calendar operation '+operationId)
    const uuid=op.reservedDslUuid
    paths[uuid]=op.targetAssetFile.replace(/^server\/assets\/lark\//,'')
    const [method,original]=op.canonicalOperation.split(' ')
    return options.entries?.find(x=>x.uuid===uuid)??{uuid,module:'calendar',...op.target,transport:'json',credentialKinds:['cookie'],
      auth:'session',errorMap:calendarErrorMap,origin:{method:method as Entry['origin']['method'],path:original!,operationId}}
  })
  for(const entry of options.entries??[])if(!entries.some(e=>e.uuid===entry.uuid))entries.push(entry)
  return larkCandidateRelease(entries,paths,'calendar-candidate',options.jobs,options.extraContracts,options.internalNames)
}
export function calendarFixture(operationIds:readonly string[],options:CandidateOptions={}) {
  beforeAll(()=>{vi.stubEnv('LARK_CALENDAR_CURSOR_KEY_B64',randomBytes(32).toString('base64'))})
  const f=realtimeFixture(false,false,()=>calendarRelease(operationIds,options))
  const request=async(actor:CalendarActor,operationId:string,body:Record<string,unknown>={},requestOptions:{
    key?:string,ifMatch?:string,headers?:Record<string,string>}={})=>{
    const e=f.release.manifest.http.find(x=>x.module==='calendar'&&x.origin.operationId===operationId)
    if(!e)throw new Error('Missing Calendar candidate '+operationId)
    const url=new URL(e.path,f.base)
    const headers:Record<string,string>={...actor.cookie}
    if(e.method==='GET'){
      for(const [k,v] of Object.entries(body))if(v!==undefined)url.searchParams.set(k,String(v))
    }else{
      headers['Content-Type']='application/json'
      if (!['freeBusyGet','slotSuggest'].includes(operationId)) headers['Idempotency-Key']=requestOptions.key??randomUUID()
      if (requestOptions.ifMatch!==undefined)headers['If-Match']=requestOptions.ifMatch
    }
    const res=await auditedFetch(url,{method:e.method,headers:{...headers,...requestOptions.headers},
      ...(e.method==='GET'?{}:{body:JSON.stringify(body)})})
    if(res.status!==200)throw new Error('Expected Mokelay JSON wrapper for '+operationId+' status='+res.status)
    return res.json()
  }
  return Object.assign(f,{request})
}
