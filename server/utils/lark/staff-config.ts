import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { staffJwtVerifier, type StaffJwtConfiguration } from '../staff-jwt'
import { workforceIntrospector } from '../workforce-introspection'
type StaffEntry=ApplicationRelease['http'][number]

export function larkStaffPolicy(entry:StaffEntry){
 if(entry.auth!=='staff'||entry.module!=='auth'||entry.transport!=='json'||entry.staffPolicy!=='auth.recovery.review')
  throw mokelayError('APPLICATION_RELEASE_INVALID','工作人员身份策略没有获宿主登记。',503)
}
export function larkStaffConfiguration(){
 try{
  const value=JSON.parse(process.env.LARK_STAFF_IDENTITY_JSON??'null') as StaffJwtConfiguration&{allowedOrigins:string[]}
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['issuer','audience','jwks','algorithms','acr','secondFactors','allowedOrigins'].includes(key))
   ||!Array.isArray(value.allowedOrigins)||value.allowedOrigins.length>32||value.allowedOrigins.some(origin=>{
    if(typeof origin!=='string'||origin.includes('*'))return true
    const url=new URL(origin);return url.origin!==origin||url.username||url.password||(url.protocol!=='https:'&&!(url.protocol==='http:'&&['127.0.0.1','[::1]'].includes(url.hostname)))
   }))throw new Error('configuration')
  const verify=staffJwtVerifier(value)
  const introspect=workforceIntrospector({url:process.env.LARK_STAFF_INTROSPECTION_URL??'',authorization:process.env.LARK_STAFF_INTROSPECTION_AUTHORIZATION??''})
  return {verify,introspect,allowedOrigins:Object.freeze([...value.allowedOrigins])}
 }catch{throw mokelayError('APPLICATION_RELEASE_INVALID','工作人员入口缺少有效的独立身份、MFA、实时撤销及来源配置。',503)}
}
