import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

// Global queue reconciliation only; runtime identity/lease is rechecked by the owning DSL.
// Undefined/internal identity-free contexts are structural release preflight, never HTTP authority.
const kind='files.candidate_sweep'
const errors={FILE_CANDIDATE_SWEEP_INVALID:{statusCode:409,message:'候选清理周期或持久队列记录无效。'}}
export function fileCandidateSweepCapabilities(module:string,context?:ExecutionContext):CapabilityPolicy{
 const preflight=!context||context.entrypoint==='internal'&&!context.job&&!context.principal&&!context.service&&!context.staff&&!context.operator&&!context.protocol
 const worker=context?.entrypoint==='worker'&&context.databaseScope?.worker===true&&Object.keys(context.databaseScope).every(key=>key==='worker')&&!context.principal&&!context.browser&&!context.service&&!context.staff&&!context.operator&&!context.protocol&&context.job?.kind===kind&&context.job.phase==='commit'&&(context.job.workerRole??'default')==='default'
 if(module!=='platformjobs'||!preflight&&!worker)return{errors,blocks:[],modules:[],datasources:{}}
 return{errors,blocks:['read','list','upsert','randomId','assert','executeFragment','callDbFunction'],modules:['platformjobs'],datasources:{Lark:{read:['feishu_admin.platform_job'],write:['feishu_admin.platform_job'],functions:['feishu_admin.current_database_time']}}}
}
