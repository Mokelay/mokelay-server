import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const entries=[
 [
  'e17e24d9-4649-58b3-accf-7a191a2cff71',
  'roomHierarchyDelete',
  'POST'
 ],
 [
  'c2668f72-e4d4-506a-8a32-c7d4fa673bab',
  'roomDeviceDelete',
  'POST'
 ],
 [
  '2a15f579-0e93-50d3-8d42-8cd31f81ce64',
  'roomHierarchyList',
  'GET'
 ],
 [
  '3bfbbe2a-a987-5cea-82ae-ad186a280f74',
  'roomDeviceList',
  'GET'
 ],
 [
  'f8e8543a-ca48-5989-994f-8ef405e397eb',
  'roomList',
  'GET'
 ],
 [
  '058f6b91-58f1-58d9-b440-790560264955',
  'roomGet',
  'GET'
 ],
 [
  '72a11846-0087-57a1-9319-bff19505b5f6',
  'roomAvailability',
  'GET'
 ],
 [
  'ad3aa4e8-f2dd-5caf-a853-a961864d168b',
  'roomHierarchyUpdate',
  'POST'
 ],
 [
  '8b389ec7-e31e-5a30-bb2e-6732c3ad179e',
  'roomUpdate',
  'POST'
 ],
 [
  '2d10489e-6a0f-57a8-af89-2765986d4848',
  'roomDeviceUpdate',
  'POST'
 ],
 [
  '7f53e753-2aeb-5039-a10c-5bc75fc5c85a',
  'roomHierarchyCreate',
  'POST'
 ],
 [
  '9dc7dff0-d7a1-5cb4-97b3-50af0c650e29',
  'roomCreate',
  'POST'
 ],
 [
  'a1868ced-e374-5fc5-a23a-571ebced81e4',
  'roomDeviceCreate',
  'POST'
 ],
 [
  'f601ea7b-2487-552e-9935-23f021cc0373',
  'roomDisableApply',
  'POST'
 ],
 [
  'ced85917-c032-5d9c-9b07-aed11162022f',
  'roomDisablePreview',
  'POST'
 ],
 [
  '3d7c8be8-bafa-5dd3-85cd-890130b0dfcc',
  'freeBusyGet',
  'POST'
 ],
 [
  '6067f3a6-3540-530a-8180-79ec2ac77252',
  'slotSuggest',
  'POST'
 ],
 [
  '9b735c5c-ca32-5de9-b0b6-ba94c5e65f45',
  'bookingApprovalDecide',
  'POST'
 ],
 [
  'b7100e9b-4642-5055-909c-357198ef2009',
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
