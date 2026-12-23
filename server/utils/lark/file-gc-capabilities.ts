import type {CapabilityPolicy,ExecutionContext} from 'mokelay-server-core/utils/execution-context'

export const fileGcErrors={
 FILE_GC_OBSOLETE:{statusCode:409,message:'文件回收版本或任务领取已失效。'},
 FILE_GC_RETAINED:{statusCode:409,message:'文件仍受保留锁保护。'},
 FILE_RETENTION_RECHECK_INVALID:{statusCode:409,message:'文件保留复查任务无效。'},
 RESOURCE_NOT_FOUND:{statusCode:404,message:'受管资源不存在或不可访问。'},
 FILE_UNAVAILABLE:{statusCode:404,message:'文件不存在或不可访问。'},
 FILE_NOT_READY:{statusCode:409,message:'文件状态不允许当前操作。'},
 FILE_STORAGE_UNAVAILABLE:{statusCode:503,message:'私有文件存储暂不可用。'},
 FILE_SCAN_OBSOLETE:{statusCode:409,message:'文件状态已改变。'},
 POLICY_UNAVAILABLE:{statusCode:409,message:'配额规则不可用。'},
 VALIDATION:{statusCode:422,message:'文件参数无效。'},
}as const
const tables=(names:string[])=>names.map(name=>'feishu_admin.'+name)
const grants:Record<string,{read:string[],write:string[],functions?:string[]}>= {
 files:{read:tables(['tenant','stored_object','file_upload','managed_resource','file_reference','retention_hold']),write:tables(['stored_object','file_upload','managed_resource'])},
 platformjobs:{read:tables(['platform_job']),write:tables(['platform_job','outbox_event']),functions:['feishu_admin.current_database_time']},
 platformadministration:{read:tables(['stored_object','quota_rule','quota_reservation']),write:tables(['quota_reservation'])},
 messenger:{read:tables(['msg_conversation','msg_upload','msg_media_variant']),write:tables(['msg_upload'])},
 audit:{read:[],write:tables(['audit_event'])},
}
const blocks=['read','list','treeQuery','update','create','upsert','assert','executeFragment','currentTime','randomId','callDbFunction','deleteObject']
/** Pure policy: no credentials, URL, network or database access. The host may
 * merge the internal-preflight catalog with other module catalogs, but an
 * invalid files.gc execution returns an explicit empty policy, never fallback. */
export function fileGcCapabilities(module:string,context:ExecutionContext):CapabilityPolicy|undefined{
 const plainPreflight=context.entrypoint==='internal'&&!context.principal&&!context.job&&!context.service&&!context.staff&&!context.operator&&!context.protocol&&!context.browser&&!context.databaseScope
 // Matches the Core's documented structural Job preflight. It is a catalog
 // context, not an identity: the committing DSL still requires an actual
 // tenant, persisted job/lease/payload and the database clock fence.
 const jobPreflight=context.entrypoint==='worker'&&!context.principal&&context.databaseScope?.worker===true
  &&Object.keys(context.databaseScope).every(key=>key==='worker')&&!context.service&&!context.staff&&!context.operator&&!context.protocol&&!context.browser
  &&context.job?.kind==='files.gc'&&context.job.owner==='preflight'&&context.job.publicId==='00000000-0000-4000-8000-000000000001'&&context.job.token==='00000000-0000-4000-8000-000000000002'
 const preflight=plainPreflight||jobPreflight
 if(!preflight&&context.job?.kind!=='files.gc')return undefined
 const tenant=context.principal?.tenantId
 const allowed=preflight||context.entrypoint==='worker'&&!!tenant&&/^[1-9][0-9]{0,18}$/.test(tenant)
  &&!context.principal?.accountId&&!context.principal?.memberId&&!context.service&&!context.staff&&!context.operator&&!context.protocol&&!context.browser
  &&context.databaseScope?.worker===true&&Object.keys(context.databaseScope).every(key=>key==='worker')
  &&context.job?.workerRole==='default'&&['reserve','prepare','commit'].includes(context.job.phase??'')
 if(!allowed||!grants[module])return{errors:fileGcErrors,blocks:[],modules:[],datasources:{}}
 return{errors:fileGcErrors,blocks,modules:Object.keys(grants),datasources:{Lark:grants[module]!}}
}
