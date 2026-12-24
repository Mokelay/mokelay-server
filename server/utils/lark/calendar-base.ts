import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const entries=[
  ['calendar_context_get','contextGet','GET'],
  ['calendar_context_ensure','contextEnsure','POST'],
  ['calendar_preference_get','preferenceGet','GET'],
  ['calendar_preference_update','preferenceUpdate','POST'],
  ['calendar_create','calendarCreate','POST'],
  ['calendar_update','calendarUpdate','POST'],
  ['calendar_archive','calendarArchive','POST'],
  ['calendar_restore','calendarRestore','POST'],
  ['calendar_list','calendarList','GET'],
  ['calendar_discover','calendarDiscover','GET'],
  ['calendar_grant_list','grantList','GET'],
  ['calendar_grant_upsert','grantUpsert','POST'],
  ['calendar_grant_revoke','grantRevoke','POST'],
  ['calendar_owner_transfer','ownerTransfer','POST'],
  ['calendar_audit_list','auditList','GET'],
  ['calendar_policy_get','policyGet','GET'],
  ['calendar_policy_update','policyUpdate','POST'],
  ['calendar_attendee_add','attendeeAdd','POST'],
  ['calendar_attendee_remove','attendeeRemove','POST'],
  ['calendar_attendee_leave','attendeeLeave','POST'],
  ['calendar_rsvp_set','rsvpSet','POST'],
  ['calendar_candidate_list','candidateList','GET'],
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
