import { readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { larkCapabilities } from '../../server/utils/lark/application'
import { fileErrors } from '../../server/utils/lark/file-errors'
const active = fileURLToPath(new URL('../../server/assets/lark/apis/fragment/', import.meta.url))
const tables = (values: string[]) => values.map(v => 'feishu_admin.' + v)
const errors = {...fileErrors, FILE_UNAVAILABLE: {statusCode:404,message:'文件或目标不可用。'}, EXTERNAL_DISABLED:{statusCode:403,message:'当前外联策略不允许新沟通。'}, EXTERNAL_RELATION_REQUIRED:{statusCode:403,message:'需要已建立的外部联系关系。'}, SPEAK_FORBIDDEN:{statusCode:403,message:'当前群发言权限不足。'}}
const proof = 'messenger__files_subject'
const read = tables(['ct_directory_policy','ct_preferences','ct_visibility_rule','department','member_department','msg_policy','scope_department','scope_group','scope_member','scope_set','user_group','user_group_member','tenant','member','tenant_account'])
const readGrant = {fragments:['organization__files_subject_identity','messenger__files_subject_direct_access','messenger__files_subject_group_access'], blocks:['read','page','treeQuery','assert','executeFragment'], datasources:{Lark:{read,functions:[]}}}
function messengerCapabilities(module: string, context?: any): any {
 const policy=larkCapabilities(module,context)
 const base={...policy,errors:{...policy.errors,...errors}}
 if(module!=='messenger')return base
 return {...base,
  blocks:[...new Set([...policy.blocks,'list'])],
  modules:[...new Set([...policy.modules,'auth','contacts','organization'])],
  readScopes:{...policy.readScopes,[proof]:readGrant},
  writeScopes:{...policy.writeScopes,[proof]:{fragments:['organization__files_subject_tenant_lock'],blocks:['read','assert'],datasources:{Lark:{read:tables(['tenant']),write:tables(['tenant'])}}}},
 }
}

const policyTables=tables(['ct_directory_policy','ct_visibility_rule','department','member_department','scope_department','scope_group','scope_member','scope_set','user_group','user_group_member','member','tenant','task_policy','cal_policy'])
export function candidateCapabilities(module:string,context?:any):any{
 const p=messengerCapabilities(module,context)
 if(module==='messenger')return {...p,writeScopes:{...p.writeScopes,messenger__files_group_owner:{fragments:['organization__files_group_tenant_state'],blocks:['read','assert'],datasources:{Lark:{read:tables(['tenant']),write:tables(['tenant']),functions:[]}}}}}
 if(module!=='tasks'&&module!=='calendar')return p
 const own=module==='tasks'?['task_item','task_list','task_list_item','task_assignment','task_grant','task_policy']:['cal_event','cal_calendar','cal_grant','cal_attendee','cal_policy']
 const read=tables(own),proof=module+'__files_subject',grant=p.datasources.Lark
 return {...p,
  blocks:[...new Set([...p.blocks,'list','aggregate','callDbFunction'])],
  modules:[...new Set([...p.modules,'auth','contacts','organization','messenger'])],
  datasources:{...p.datasources,Lark:{...grant,read:[...new Set([...grant.read,...read])],functions:[...new Set([...(grant.functions||[]),...(module==='tasks'?['feishu_admin.read_task_file_target']:[])])]}},
  readScopes:{...p.readScopes,[proof]:{fragments:[module+'__files_subject_policy',...(module==='tasks'?['tasks__files_group_plan']:[])],blocks:['read','list','page','aggregate','treeQuery','assert','executeFragment'],datasources:{Lark:{read:[...policyTables,...read],functions:[]}}}},
  writeScopes:{...p.writeScopes,[proof]:{fragments:['organization__files_subject_tenant_lock',module+'__files_locked'],blocks:['read','list','aggregate','assert','executeFragment'],datasources:{Lark:{read:[...read,...tables(['tenant'])],write:[...read,...tables(['tenant'])],functions:[]}}}},
 }
}

/** Test overlay only: every graph is loaded from the Git asset, without candidate fallbacks. */
export async function loadApiJson(uuid: string) {return JSON.parse(await readFile(resolve(active,uuid+'.json'),'utf8'))}
export const limits={maxItems:1000,maxSteps:50000,maxDepth:32}
export const messengerLimits={maxItems:5000,maxSteps:250000,maxDepth:32}
