import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { candidateCapabilities as prior, loadApiJson as priorLoad, limits } from './files-create-authorization'
const tables=(names:string[])=>names.map(n=>'feishu_admin.'+n)
export function candidateCapabilities(module:string,context?:ExecutionContext):CapabilityPolicy{
 const base=prior(module,context?.protocol?.binding==='files.upload'?{...context,protocol:undefined}:context);const p={...base,datasources:{...base.datasources}}
 if(module==='files'){
  p.blocks=[...new Set([...p.blocks!,'putObject','secretCrypto'])]
  p.readScopes={...p.readScopes,files__upload_subject:{fragments:['files__upload_write_context'],blocks:['read','assert','executeFragment'],datasources:{Lark:{read:tables(['file_upload']),functions:[]}}}}
  p.writeScopes={...p.writeScopes,files__upload_subject:{fragments:['files__upload_write_reserve','files__upload_write_commit','files__upload_write_grant','files__upload_write_finish_scoped','platformadministration__file_quota_cancel'],blocks:['executeFragment','assert','read','page','aggregate','treeQuery','create','update','randomId','callDbFunction'],datasources:{Lark:{read:tables(['stored_object','managed_resource','file_upload','file_reference','quota_rule','quota_reservation','tenant','member','department','member_department','scope_set','scope_member','scope_group','scope_department','user_group','user_group_member','msg_conversation','msg_participant','msg_upload','platform_job']),write:tables(['tenant','msg_conversation','msg_participant','stored_object','managed_resource','file_upload','quota_rule','quota_reservation','msg_upload','platform_job']),functions:['feishu_admin.current_database_time']}}}}
 }

 if(module==='files'){
  const union=(left:readonly string[]=[],right:readonly string[]=[])=>[...new Set([...left,...right])]
  const oldRead=base.readScopes?.files__upload_subject,nextRead=p.readScopes!.files__upload_subject!
  if(oldRead){
   const left=oldRead.datasources.Lark!,right=nextRead.datasources.Lark!
   p.readScopes={...p.readScopes,files__upload_subject:{...oldRead,...nextRead,fragments:union(oldRead.fragments,nextRead.fragments),blocks:union(oldRead.blocks,nextRead.blocks),datasources:{...oldRead.datasources,...nextRead.datasources,Lark:{...left,...right,read:union(left.read,right.read),functions:union(left.functions,right.functions)}}}}
  }
  const oldWrite=base.writeScopes?.files__upload_subject,nextWrite=p.writeScopes!.files__upload_subject!
  if(oldWrite){
   const left=oldWrite.datasources.Lark!,right=nextWrite.datasources.Lark!
   p.writeScopes={...p.writeScopes,files__upload_subject:{...oldWrite,...nextWrite,fragments:union(oldWrite.fragments,nextWrite.fragments),blocks:union(oldWrite.blocks,nextWrite.blocks),datasources:{...oldWrite.datasources,...nextWrite.datasources,Lark:{...left,...right,read:union(left.read,right.read),write:union(left.write,right.write),functions:union(left.functions,right.functions),writeFunctions:union(left.writeFunctions,right.writeFunctions)}}}}
  }
 }

 if(module==='platformjobs'){
  p.blocks=[...new Set([...p.blocks!,'read','create','randomId'])]
  const ds=p.datasources!.Lark!;p.datasources!.Lark={...ds,read:[...new Set([...(ds.read??[]),...tables(['platform_job'])])]}
 }
 return p
}
export const loadApiJson=priorLoad
export { limits }
