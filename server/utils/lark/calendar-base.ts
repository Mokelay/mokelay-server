import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const entries=[
  ['6cef93a4-714c-5e57-9563-5235446b7779','contextGet','GET'],
  ['d90b61af-8613-5ef1-a682-79346ce118b6','contextEnsure','POST'],
  ['4c6efcf2-c2a5-57fe-83b1-22d5add89cfc','preferenceGet','GET'],
  ['d6615efe-3a79-5a65-98ac-f7d319c6f2da','preferenceUpdate','POST'],
  ['ca542dab-de78-5d12-99cb-def54617f785','calendarCreate','POST'],
  ['e0b03140-8508-5fa5-ada6-82c2e5a5e62f','calendarUpdate','POST'],
  ['36a40798-3df6-5b26-b6f2-1365bbae500e','calendarArchive','POST'],
  ['5bfaa65f-5749-5674-ae80-42f0d3272ae5','calendarRestore','POST'],
  ['c0653712-4f9a-537b-8010-a9861863453d','calendarList','GET'],
  ['4ca57840-fb36-5f3c-b197-031259acff16','calendarDiscover','GET'],
  ['5bf8c8ae-fdb6-5bd0-8f51-882437e3b442','grantList','GET'],
  ['9678e8df-4276-5e02-88ce-4fdbbe580049','grantUpsert','POST'],
  ['252193b3-94b7-5906-8c7a-42c2a0a593c0','grantRevoke','POST'],
  ['dc812dd4-e5f6-50a9-9681-c8a112111899','ownerTransfer','POST'],
  ['8350852b-53d5-5ce4-ab55-889387ba20fb','auditList','GET'],
  ['f1d61ff8-c1d8-577e-a4f1-fd5d6c8ef966','policyGet','GET'],
  ['128f88f9-e4db-5d3c-9aa2-2312ae567f88','policyUpdate','POST'],
  ['18827183-ea74-53c6-9560-c9aed7cb9008','attendeeAdd','POST'],
  ['fbc0bf15-c3b8-54cf-af74-82e5dfbea9d6','attendeeRemove','POST'],
  ['ffde09b6-3690-5cd5-9b47-25e5054a07df','attendeeLeave','POST'],
  ['55ef607f-3f2f-5fc9-8c19-db835b390c49','rsvpSet','POST'],
  ['88c88e76-c17d-5ed8-b7c0-7fccb04796dc','candidateList','GET'],
] as const

export function isCalendarBaseEntry(entry:ApplicationRelease['http'][number]) {
  return entry.module==='calendar' && entry.transport==='json' && entry.auth==='session'
    && entry.credentialKinds?.length===1 && entry.credentialKinds[0]==='cookie'
    && !entry.protocolPolicy && !entry.accountContext && !entry.routing && !entry.staffPolicy && !entry.servicePolicy
    && entry.path==='/api/lark/'+entry.uuid && entries.some(([uuid,op,method])=>
      entry.uuid===uuid && entry.origin.operationId===op && entry.method===method)
}

const errors={
  CALENDAR_UNAVAILABLE:{statusCode:404,message:'日历不可访问。'},
  VALIDATION:{statusCode:422,message:'请检查输入字段。'},
  SESSION_REVOKED:{statusCode:401,message:'会话已失效。'},
  FORBIDDEN:{statusCode:403,message:'当前操作未获授权。'},
  PRIMARY_CALENDAR_REQUIRED:{statusCode:409,message:'主日历不支持此操作。'},
  PREVIEW_STALE:{statusCode:409,message:'预览失效，请重新确认。'},
  MFA_REQUIRED:{statusCode:403,message:'需要重新验证管理员身份。'},
  INVALID_ORGANIZER:{statusCode:422,message:'请选择有效的日历所有者。'},
  EXTERNAL_RELATION_REQUIRED:{statusCode:403,message:'新增外部协作需要有效联系人关系。'},
  EXTERNAL_DISABLED:{statusCode:403,message:'当前策略不允许外部协作。'},
  IDEMPOTENCY_CONFLICT:{statusCode:409,message:'请求内容与此前的幂等键不一致。'},
  VERSION_CONFLICT:{statusCode:409,message:'目标已被修改。'},
  CURSOR_STALE:{statusCode:409,message:'查询条件或授权已变化。'},
}
const qualify=(s:string)=>s.split(' ').map(n=>'feishu_admin.'+n)
const extend=(a:readonly string[]=[],b:string[])=>[...new Set([...a,...b])]
export function augmentCalendarBaseCapabilities(module:string,base:CapabilityPolicy,ctx?:ExecutionContext):CapabilityPolicy {
  if(module!=='calendar'||!ctx||ctx.job||ctx.operator||ctx.staff||ctx.protocol||ctx.service
    ||ctx.databaseScope?.authFlow||ctx.databaseScope?.routingTenantId||ctx.databaseScope?.worker||ctx.databaseScope?.service
    ||ctx.databaseScope?.staff||ctx.databaseScope?.operator||!(ctx.entrypoint==='internal'&&!ctx.principal
     ||ctx.entrypoint==='http'&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId))return base
  const source=base.datasources.Lark,policy=base.readScopes?.calendar__files_read_subject
  const tables=qualify('cal_idempotency cal_policy cal_preference cal_change_preview cal_response_rule cal_rsvp')
  const owned=qualify('cal_calendar cal_grant cal_activity cal_occurrence cal_event cal_notification cal_booking cal_room cal_room_request cal_attendee cal_reminder cal_change_preview')
  const procedures=qualify('current_database_time read_calendar_facts read_visible_calendars_after read_calendar_grant_facts read_calendar_grant_target read_calendar_visible_grants read_calendar_audit_facts')
  return {...base,errors:{...base.errors,...errors},modules:extend(base.modules,['auth','organization','contacts','calendar']),
    blocks:extend(base.blocks,['secretCrypto','list','delete','callDbFunction','count','aggregate']),
    datasources:{...base.datasources,Lark:{...source,read:extend(source?.read,tables),write:extend(source?.write,tables),
      functions:extend(source?.functions,procedures)}},
    readScopes:{...base.readScopes,...(policy?{
      calendar__caller:{...policy,fragments:['calendar__files_read_subject_policy']},
      calendar__recipient:{...policy,fragments:['calendar__files_read_subject_policy']},
      calendar__subject:{...policy,fragments:['calendar__files_read_subject_policy']}}:{})},
    writeScopes:{...base.writeScopes,calendar__subject:{
      fragments:['calendar__locked_row','calendar__update_owned','calendar__grant_owned','calendar__transfer_owned','calendar__revoke_owned','calendar__archive_owned','calendar__restore_owned'],
      blocks:['read','list','count','assert','randomId','executeFragment','create','update','upsert','delete','callDbFunction'],
      datasources:{Lark:{read:owned,write:extend(owned,qualify('audit_event outbox_event')),functions:qualify('current_database_time')}}
    }}}
}
