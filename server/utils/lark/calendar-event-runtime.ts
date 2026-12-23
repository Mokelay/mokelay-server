import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

import { calendarBookingBinding } from './calendar-collaboration'

const entries=[
  ['6e6a8664-888f-544e-bf6c-e80526a51594','bookingRelease','POST','DELETE','/api/calendar/v1/occurrences/{occurrence_id}/booking'],
  ['f19ed0de-bfe3-522d-bcb0-56f3d2cf764c','eventSearch','GET','GET','/api/calendar/v1/events/search'],
  ['bbdcea43-9a12-5a5f-9df4-9fdea75b9c07','eventGet','GET','GET','/api/calendar/v1/events/{event_id}'],
  ['2b6bd23f-58e5-59d5-899e-0530ea0372cc','bookingWindowGet','GET','GET','/api/calendar/v1/events/{event_id}/bookings'],
  ['7059bc05-16d3-52d5-a892-695848acb7ec','occurrenceList','GET','GET','/api/calendar/v1/occurrences'],
  ['0a0f9d15-cf12-541c-881b-0323477f310b','eventUpdate','POST','PATCH','/api/calendar/v1/events/{event_id}'],
  ['2f9f4c4f-4767-593f-8175-9b10f92e6c5c','changeApply','POST','POST','/api/calendar/v1/change-previews/{preview_id}/apply'],
  ['cf87c40e-572e-5287-a0fd-a6d8858eae4c','eventCreate','POST','POST','/api/calendar/v1/events'],
  ['f50eebcc-d955-53e8-8c9f-a31ac6aae927','eventCancel','POST','POST','/api/calendar/v1/events/{event_id}/cancel'],
  ['91870b1e-54a0-5657-8467-e7c53e78ad1d','changePreview','POST','POST','/api/calendar/v1/events/{event_id}/change-previews'],
  ['a3f16954-8740-5e5b-9daa-6e35c853bbbd','eventCopy','POST','POST','/api/calendar/v1/events/{event_id}/copy'],
  ['3b9cf78c-7c6e-5667-a66b-e1ff9031fa66','eventMove','POST','POST','/api/calendar/v1/events/{event_id}/move'],
  ['3c120d59-b167-558c-8055-e4d655b22ace','organizerTransfer','POST','POST','/api/calendar/v1/events/{event_id}/organizer'],
  ['4bc0e94a-f209-5c67-aa37-f44fa6ba4782','bookingRollForward','POST','POST','/api/calendar/v1/internal/booking-roll-forward'],
  ['c86886fa-637e-5f4e-b218-9c8130f973ae','bookingAttempt','POST','POST','/api/calendar/v1/occurrences/{occurrence_id}/booking'],
] as const

type Entry=ApplicationRelease['http'][number]
function registered(entry:Entry) {
  return entry.module==='calendar' && entry.transport==='json'
    && !entry.protocolPolicy && !entry.accountContext && !entry.routing && !entry.staffPolicy
    && entry.path==='/api/lark/'+entry.uuid && entries.some(([uuid,op,method,original,path])=>
      entry.uuid===uuid && entry.origin.operationId===op && entry.method===method && entry.origin.method===original && entry.origin.path===path)
}

export function isCalendarEventEntry(entry:Entry) {
  return registered(entry)&&entry.origin.operationId!=='bookingRollForward'&&entry.auth==='session'&&!entry.servicePolicy
    && entry.credentialKinds?.length===1 && entry.credentialKinds[0]==='cookie'
}

export function isCalendarBookingEntry(entry:Entry) {
  return registered(entry)&&entry.origin.operationId==='bookingRollForward'&&entry.auth==='service'&&!entry.credentialKinds
    && entry.servicePolicy===calendarBookingBinding
}

const errors={
  EVENT_UNAVAILABLE:{statusCode:404,message:'日程不可访问或不存在。'},
  EVENT_CANCELLED:{statusCode:409,message:'日程已取消。'},
  INVALID_TIME:{statusCode:422,message:'时间、时区或顺序不正确。'},
  INVALID_RECURRENCE:{statusCode:422,message:'重复规则不合法。'},
  LIMIT_EXCEEDED:{statusCode:422,message:'超过允许的数量或大小。'},
  RANGE_TOO_LARGE:{statusCode:422,message:'查询窗口不能超过 93 天。'},
  CONTENT_INVALID:{statusCode:422,message:'内容格式不受支持。'},
  OWNER_TENANT_MISMATCH:{statusCode:409,message:'日程与目标日历所属企业不一致。'},
}
const names=(s:string)=>s.split(' ').map(n=>'feishu_admin.'+n)
const union=(a:readonly string[]=[],b:readonly string[]=[])=>[...new Set([...a,...b])]
const tables=names('cal_calendar cal_room_day_lock cal_event cal_occurrence cal_activity cal_attendee cal_recurrence cal_exception cal_rsvp cal_response_rule cal_booking cal_room_request cal_change_preview cal_notification cal_reminder')
const reads=union(tables,names('cal_attachment cal_grant cal_room cal_room_block cal_preference cal_policy'))
const procedures=names('read_calendar_event_facts read_calendar_attendee_facts read_visible_calendar_events_after read_calendar_occurrence_target read_calendar_preview_target current_database_time')

export function augmentCalendarEventCapabilities(module:string,base:CapabilityPolicy,ctx?:ExecutionContext):CapabilityPolicy {
  if(!['calendar','platformjobs'].includes(module)||!ctx||ctx.job||ctx.operator||ctx.staff||ctx.protocol||ctx.service
    ||ctx.databaseScope?.authFlow||ctx.databaseScope?.routingTenantId||ctx.databaseScope?.worker||ctx.databaseScope?.service
    ||ctx.databaseScope?.staff||ctx.databaseScope?.operator||!(ctx.entrypoint==='internal'&&!ctx.principal
      ||ctx.entrypoint==='http'&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId))return base
  if(module==='platformjobs')return {...base,blocks:union(base.blocks,['upsert','randomId']),datasources:{...base.datasources,Lark:{...base.datasources.Lark,write:union(base.datasources.Lark?.write,names('platform_job'))}}}
  const source=base.datasources.Lark,policy=base.readScopes?.calendar__files_read_subject
  const current=base.writeScopes?.calendar__event_subject
  const data=current?.datasources.Lark
  return {...base,errors:{...base.errors,...errors},
    blocks:union(base.blocks,['list','callDbFunction','aggregate','count']),
    datasources:{...base.datasources,Lark:{...source,read:union(source?.read,reads),write:union(source?.write,tables),
      functions:union(source?.functions,procedures)}},
    readScopes:{...base.readScopes,...(policy?{
      calendar__event_caller:{...policy,fragments:['calendar__event_policy']},
      calendar__event_subject:{...policy,fragments:['calendar__event_policy','calendar__event_flags']},
    }:{})},
    writeScopes:{...base.writeScopes,calendar__event_subject:{
      fragments:union(current?.fragments,['calendar__attendees_owned','calendar__respond_owned','calendar__remove_owned','calendar__event_locked','calendar__occurrence_locked','calendar__event_projection','calendar__booking_window','calendar__event_write_update','calendar__event_write_move','calendar__event_write_cancel','calendar__event_copy_files','calendar__event_window_rows','calendar__event_preview_save','calendar__event_preview_get','calendar__event_preview_apply']),
      blocks:union(current?.blocks,['read','list','page','treeQuery','assert','executeFragment','create','update','upsert','delete','count','aggregate','randomId','callDbFunction']),
      datasources:{Lark:{read:union(data?.read,union(reads,names('member tenant scope_set scope_department scope_member scope_group department member_department user_group user_group_member'))),write:union(data?.write,union(tables,names('audit_event outbox_event cal_room tenant member'))),
        functions:union(data?.functions,names('current_database_time'))}}
    }}}
}


const denied:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
export function resolveCalendarBookingCapabilities(module:string,ctx?:ExecutionContext):CapabilityPolicy|undefined {
  if(!ctx||ctx.service?.binding!==calendarBookingBinding&&ctx.job?.kind!=='calendar.booking')return
  const scope=ctx.databaseScope
  if(ctx.staff||ctx.operator||ctx.protocol||ctx.browser||scope?.staff||scope?.operator||scope?.authFlow||scope?.subject)return denied
  const reads=['read','assert','executeFragment','callDbFunction']
  const grant=(modules:string[],blocks:string[],read:string,write?:string):CapabilityPolicy=>({
    modules,blocks,errors:{...errors,SESSION_REVOKED:{statusCode:401,message:'会话已失效。'},POLICY_UNAVAILABLE:{statusCode:403,message:'无法校验成员范围。'},ROOM_UNAVAILABLE:{statusCode:404,message:'会议室不存在或已停用。'},
       SERVICE_FORBIDDEN:{statusCode:403,message:'调用方无权执行续订。'},VERSION_CONFLICT:{statusCode:409,message:'资源已更新。'},
       IDEMPOTENCY_CONFLICT:{statusCode:409,message:'同一键不能用于不同续订请求。'},
       TIMEZONE_DATA_UNAVAILABLE:{statusCode:409,message:'时区数据不可用。'},FORBIDDEN:{statusCode:403,message:'无权限。'},
       VALIDATION:{statusCode:422,message:'请检查输入字段。'}},
    datasources:{Lark:{read:names(read),write:write?names(write):[],functions:names('current_database_time')}}})
  if(ctx.service){
    if(ctx.entrypoint!=='http'||ctx.service.authentication!=='mtls'||ctx.job||ctx.principal||scope?.service!=='mtls'||scope.worker)return denied
    if(module==='platformjobs')return grant([],['upsert','randomId'],'platform_job','platform_job')
    if(module==='calendar')return grant(['calendar','organization','platformjobs'],[...reads,'list','upsert','create','update','randomId'],
      'cal_calendar cal_room cal_room_request cal_occurrence cal_booking cal_room_block cal_event cal_recurrence cal_job_run cal_room_day_lock cal_inbox',
      'cal_room cal_room_request cal_booking cal_occurrence cal_job_run cal_notification cal_room_day_lock cal_inbox')
    if(module==='organization')return grant(['organization'],[...reads,'page','list','treeQuery'],
      'member tenant scope_set scope_group scope_department scope_member member_department user_group_member user_group department','tenant member')
    return denied
  }
  if(ctx.entrypoint!=='worker'||!ctx.job||(ctx.job.workerRole??'default')!=='default'||scope?.service||scope?.routingTenantId
     ||!scope?.worker||ctx.principal?.memberId||ctx.principal?.accountId||!['prepare','commit'].includes(ctx.job.phase??''))return denied
  if(module==='platformjobs')return grant([],reads,'platform_job')
  if(module==='calendar')return grant(['calendar','platformjobs'],ctx.job.phase==='prepare'?[...reads,'httpRequest']:reads,'cal_room cal_job_run')
  return denied
}

