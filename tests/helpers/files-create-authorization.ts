import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { candidateCapabilities as prior, loadApiJson } from './files-docs-authorization'
import { fileErrors } from '../../server/utils/lark/file-errors'
import { fileScanErrors } from '../../server/utils/lark/file-scanner'
const tables=(names:string[])=>names.map(n=>'feishu_admin.'+n)
const files=tables(['managed_resource','stored_object','file_upload','file_reference'])
const quota=tables(['tenant','member','department','member_department','scope_set','scope_member','scope_group','scope_department','user_group','user_group_member','quota_rule','quota_reservation'])
const messenger=tables(['msg_conversation','msg_participant','msg_upload'])
const errors={...fileErrors,...fileScanErrors,...Object.fromEntries(['QUOTA_RULE_AMBIGUOUS','QUOTA_EXCEEDED'].map(code=>[code,{statusCode:409,message:code}]))}
/** Explicit candidate host policy. Public acceptance requires promoting and
 * reviewing this policy with the complete Files release, not only this suite. */
export function candidateCapabilities(module:string,context?:ExecutionContext):CapabilityPolicy{
 const base=prior(module,context) as CapabilityPolicy
 const p={...base,errors:{...base.errors,...errors},datasources:{...base.datasources}}
 if(module==='files'){
  p.blocks=[...new Set([...p.blocks!,'read','page','executeFragment','assert','create','update','randomId','currentTime','callDbFunction','secretCrypto','httpRequest'])]
  p.modules=[...new Set([...p.modules!,'auth','organization','messenger','tasks','calendar','docs','platformadministration','audit','platformjobs'])]
  p.datasources!.Lark={read:files,write:files,functions:['feishu_admin.resolve_file_upload_owner','feishu_admin.current_database_time'],writeFunctions:['feishu_admin.lock_file_upload_tenant']}
  p.writeScopes={...p.writeScopes,files__target_subject:{fragments:['files__upload_create_scoped'],blocks:['executeFragment','assert','read','page','aggregate','treeQuery','create','update','currentTime','randomId','callDbFunction'],datasources:{Lark:{read:[...files,...quota,...messenger],write:[...files,...quota,...messenger,...tables(['audit_event','outbox_event','platform_job'])],functions:['feishu_admin.current_database_time']}}}}
  p.readScopes={...p.readScopes,files__upload_subject:{fragments:['files__upload_write_context'],blocks:['read','assert'],datasources:{Lark:{read:files}}}}
  p.writeScopes={...p.writeScopes,files__upload_subject:{fragments:['files__upload_cancel_scoped','files__upload_get_scoped','files__upload_complete_prepare_scoped','files__upload_complete_commit_scoped'],blocks:['executeFragment','assert','read','page','create','update','randomId','callDbFunction','secretCrypto'],datasources:{Lark:{read:[...files,...quota,...messenger],write:[...files,...quota,...messenger,...tables(['audit_event','outbox_event','platform_job'])],functions:['feishu_admin.current_database_time']}}}}
 }
 if(module==='platformadministration'){
  p.modules=[...new Set([...p.modules!,'files'])]
  p.blocks=[...new Set([...p.blocks!,'treeQuery'])];p.datasources!.Lark={read:[...files,...quota],write:tables(['quota_rule','quota_reservation'])}
 }
 if(module==='messenger'){
  p.modules=[...new Set([...p.modules!,'files'])];const ds=p.datasources!.Lark!;p.datasources.Lark={...ds,read:[...new Set([...ds.read!,...messenger])],write:[...new Set([...ds.write!,...messenger])],functions:[...new Set([...(ds.functions??[]),'feishu_admin.current_database_time'])]}
 }
 if(module==='audit'||module==='platformjobs'){
  p.blocks=[...new Set([...p.blocks!,'create'])]
  const ds=p.datasources.Lark!;p.datasources.Lark={...ds,write:[...new Set([...(ds?.write??[]),...tables(module==='audit'?['audit_event']:['platform_job','outbox_event'])])]}
 }
 return p
}
export { loadApiJson }
export const limits={maxItems:5000,maxSteps:300000,maxDepth:48}
