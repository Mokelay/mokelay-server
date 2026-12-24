import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const entries=[
 [
  'calendar_room_hierarchy_delete',
  'roomHierarchyDelete',
  'POST'
 ],
 [
  'calendar_room_device_delete',
  'roomDeviceDelete',
  'POST'
 ],
 [
  'calendar_room_hierarchy_list',
  'roomHierarchyList',
  'GET'
 ],
 [
  'calendar_room_device_list',
  'roomDeviceList',
  'GET'
 ],
 [
  'calendar_room_list',
  'roomList',
  'GET'
 ],
 [
  'calendar_room_get',
  'roomGet',
  'GET'
 ],
 [
  'calendar_room_availability',
  'roomAvailability',
  'GET'
 ],
 [
  'calendar_room_hierarchy_update',
  'roomHierarchyUpdate',
  'POST'
 ],
 [
  'calendar_room_update',
  'roomUpdate',
  'POST'
 ],
 [
  'calendar_room_device_update',
  'roomDeviceUpdate',
  'POST'
 ],
 [
  'calendar_room_hierarchy_create',
  'roomHierarchyCreate',
  'POST'
 ],
 [
  'calendar_room_create',
  'roomCreate',
  'POST'
 ],
 [
  'calendar_room_device_create',
  'roomDeviceCreate',
  'POST'
 ],
 [
  'calendar_room_disable_apply',
  'roomDisableApply',
  'POST'
 ],
 [
  'calendar_room_disable_preview',
  'roomDisablePreview',
  'POST'
 ],
 [
  'calendar_free_busy_get',
  'freeBusyGet',
  'POST'
 ],
 [
  'calendar_slot_suggest',
  'slotSuggest',
  'POST'
 ],
 [
  'calendar_booking_approval_decide',
  'bookingApprovalDecide',
  'POST'
 ],
 [
  'calendar_room_admins_set',
  'roomAdminsSet',
  'POST'
 ]
] as const
export function isCalendarRoomEntry(entry:ApplicationRelease['http'][number]) {
  return entry.module==='calendar' && entry.transport==='json' && entry.auth==='session'
    && entry.credentialKinds?.length===1 && entry.credentialKinds[0]==='cookie'
    && !entry.protocolPolicy && !entry.accountContext && !entry.routing && !entry.staffPolicy && !entry.servicePolicy
    && entry.path==='/api/lark/'+entry.uuid && entries.some(([uuid,op,method])=>
      entry.uuid===uuid && entry.origin.operationId===op && entry.method===method)
}

const qualify=(s:string)=>s.split(' ').map(n=>'feishu_admin.'+n)
const extend=(a:readonly string[]=[],b:string[])=>[...new Set([...a,...b])]
export function augmentCalendarRoomCapabilities(module:string,base:CapabilityPolicy,ctx?:ExecutionContext):CapabilityPolicy {
  if(!ctx||ctx.job||ctx.operator||ctx.staff||ctx.protocol||ctx.service
    ||ctx.databaseScope?.authFlow||ctx.databaseScope?.routingTenantId||ctx.databaseScope?.worker||ctx.databaseScope?.service
    ||ctx.databaseScope?.staff||ctx.databaseScope?.operator||!(ctx.entrypoint==='internal'&&!ctx.principal
     ||ctx.entrypoint==='http'&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId))return base
  if(module==='organization')return {...base,errors:{...base.errors,VALIDATION:{statusCode:422,message:'请检查人员和范围。'}}}
  if(module!=='calendar')return base
  const source=base.datasources.Lark
  const tables=qualify('cal_room cal_room_admin cal_room_hierarchy cal_room_device cal_room_block cal_room_day_lock cal_room_request cal_booking cal_occurrence cal_event cal_change_preview cal_notification')
  const busy=qualify('cal_preference cal_response_rule cal_rsvp cal_calendar cal_event cal_occurrence cal_attendee cal_policy')
  const policy=base.readScopes?.calendar__files_read_subject
  const errors={
    ROOM_UNAVAILABLE:{statusCode:404,message:'会议室不可见或不可用。'},
    ROOM_TIMEZONE_IMMUTABLE:{statusCode:409,message:'有预订记录的会议室不可修改时区。'},
    INVALID_TIME:{statusCode:422,message:'请检查所选时段。'},
    RANGE_TOO_LARGE:{statusCode:422,message:'查询窗口超过上限。'},
    EVENT_CANCELLED:{statusCode:409,message:'日程已经取消。'},
    SERVICE_FORBIDDEN:{statusCode:403,message:'服务身份不可用。'},
  }
  return {...base,errors:{...base.errors,...errors},blocks:extend(base.blocks,['treeQuery']),
    datasources:{...base.datasources,Lark:{...source,read:extend(source?.read,extend(tables,busy)),write:extend(source?.write,tables),
        functions:extend(source?.functions,qualify('read_calendar_busy_subject read_calendar_busy_facts'))}},
    readScopes:{...base.readScopes,...(policy?{calendar__busy_policy_actor:{...policy,fragments:['calendar__busy_policy']}}:{}),
      calendar__busy_actor:{
        fragments:['calendar__busy_window'],blocks:['read','callDbFunction','assert','executeFragment'],
        datasources:{Lark:{read:qualify('cal_preference cal_calendar'),functions:qualify('read_calendar_busy_facts')}}
    }}}
}
