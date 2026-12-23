import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { initializeTransactionContext } from 'mokelay-server-core/utils/db'
import type { ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import type { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
export const mediaStorageFragments=['files__media_reserve','files__media_load','files__media_locked','files__media_commit','files__media_reject','files__media_source_lock','files__media_source_read','files__media_candidate_create','files__media_candidate_load','files__media_candidate_read','files__media_candidate_commit','files__media_candidate_reject','files__media_variant_type','files__media_finish','platformjobs__media_file_claim','platformjobs__media_file_candidate_create','platformjobs__media_file_candidate_lock','platformjobs__media_file_candidate_read','platformadministration__media_file_settle','platformadministration__media_quota_reserve','platformadministration__media_quota_reserve_period','platformadministration__media_quota_hold']
export async function mediaStorageLoad(id:string){return JSON.parse(await readFile(resolve('server/assets/lark/apis/fragment',id+'.json'),'utf8'))}
const table=(v:string[])=>v.map(n=>'feishu_admin.'+n)
const grants={
 files:{read:table(['stored_object','file_upload','managed_resource']),write:table(['stored_object','file_upload','managed_resource']),functions:['feishu_admin.current_database_time']},
 platformjobs:{read:table(['platform_job']),write:table(['platform_job'])},
 platformadministration:{read:table(['quota_rule','quota_reservation','stored_object','managed_resource','file_upload','file_reference','member']),write:table(['quota_rule','quota_reservation'])},
 organization:{read:table(['tenant','member','scope_set','scope_department','scope_group','scope_member','member_department','department','user_group','user_group_member']),write:table(['tenant'])},
}
const errors=Object.fromEntries(['FILE_SCAN_OBSOLETE','FILE_UNAVAILABLE','POLICY_UNAVAILABLE','QUOTA_EXCEEDED','QUOTA_RULE_AMBIGUOUS','FILE_LIMIT_EXCEEDED','VERSION_CONFLICT','UPLOAD_EXPIRED','VALIDATION','MEMBER_NOT_FOUND','TENANT_NOT_FOUND','ACCOUNT_RESTRICTED','ACCOUNT_OUTSIDE_PROOF','FILE_NOT_READY','IDEMPOTENCY_CONFLICT'].map(code=>[code,{statusCode:409,message:code}]))
export function mediaStorageRuntime(worker:MysqlWorkerDatabase,context:ExecutionContext,extra:Partial<OrchestrationHandlerOptions>={}):OrchestrationHandlerOptions&{context:ExecutionContext}{
 return {context,loadApiJson:mediaStorageLoad,limits:{maxItems:1000,maxSteps:20000,maxDepth:40},resolveCapabilities:module=>({errors,blocks:['read','list','page','count','aggregate','treeQuery','create','update','assert','executeFragment','randomId','callDbFunction'],modules:['files','platformjobs','platformadministration','organization'],datasources:{Lark:grants[module as keyof typeof grants]??{read:[],write:[]}}}),executeSql:async()=>{throw Error('Media SQL must use a shared transaction')},executeTransaction:async(_datasource,run,options)=>worker.transaction(async tx=>{tx.context=options?.context??context;await initializeTransactionContext(tx.execute,{...options,rls:true,context:tx.context},'Lark');return run(tx.execute)}),...extra}
}
