import type {CapabilityPolicy, ExecutionContext} from 'mokelay-server-core/utils/execution-context'

/** Read-only owning-module facts for the existing independently authenticated
 * operator. Database RLS additionally restricts rows to registered dead Jobs;
 * this policy never turns a job's tenant_id into a tenant-wide principal. */
export function fileJobRetryCapabilities(module:string,context:ExecutionContext):CapabilityPolicy|undefined {
 if(!context.operator||!['files','messenger'].includes(module))return undefined
 const denied={blocks:[],modules:[],datasources:{}}
 if(context.entrypoint!=='internal'||context.operator.policy!=='platform.jobs.retry'||context.databaseScope?.operator!=='jobs'
  ||Object.keys(context.databaseScope).some(key=>key!=='operator')||context.principal||context.browser||context.service||context.staff||context.job||context.protocol)return denied
 const errors={
  JOB_RETRY_DOMAIN_STATE:{statusCode:409,message:'当前业务状态不允许恢复此任务。'},
  JOB_RETRY_EXPIRED:{statusCode:410,message:'原始业务请求已过期。'},
 }
 if(module==='files')return{errors,blocks:['read','assert','executeFragment','callDbFunction'],modules:['files','messenger'],datasources:{Lark:{read:['feishu_admin.tenant','feishu_admin.stored_object','feishu_admin.file_upload','feishu_admin.managed_resource'],write:[],functions:['feishu_admin.current_database_time']}}}
 return{errors,blocks:['read','assert'],modules:['messenger'],datasources:{Lark:{read:['feishu_admin.msg_conversation','feishu_admin.msg_upload'],write:[]}}}
}
