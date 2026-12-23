import { candidateCapabilities as previousCapabilities, loadApiJson as previousLoad } from './files-target-authorization'
const tables=(names:string[])=>names.map(name=>'feishu_admin.'+name)
const docs=tables(['doc_resource','doc_space','doc_acl','doc_space_member','doc_policy','doc_share_link','doc_link_session'])
const proof='docs__files_owner_subject'
export function candidateCapabilities(module:string,context?:any):any{
 const p=previousCapabilities(module,context)
 p.errors={...p.errors,FILE_UNAVAILABLE:{statusCode:404,message:'目标不可用。'},VERSION_CONFLICT:{statusCode:409,message:'权限版本发生变化。'},POLICY_UNAVAILABLE:{statusCode:503,message:'策略不可用。'}}
 if(module==='docs'){
  p.modules=[...new Set([...p.modules,'auth','organization','messenger','contacts'])]
  p.blocks=[...new Set([...p.blocks,'read','page','treeQuery','callDbFunction','currentTime','readCookie','executeFragment','assert'])]
  p.datasources.Lark.read=[...new Set([...p.datasources.Lark.read,...docs])]
  p.datasources.Lark.write=[...new Set([...p.datasources.Lark.write,...tables(['doc_space','doc_resource'])])]
  p.datasources.Lark.functions=[...new Set([...(p.datasources.Lark.functions||[]),'feishu_admin.resolve_doc_resource_route'])]
  p.readScopes={...p.readScopes,[proof]:{fragments:['docs__files_plan','docs__files_active_node','docs__files_cut','docs__files_eligible_node','docs__files_link_rank','docs__files_role_rank'],blocks:['read','page','treeQuery','assert','executeFragment','currentTime'],datasources:{Lark:{read:docs,functions:[]}}}}
  p.writeScopes={...p.writeScopes,[proof]:{fragments:['organization__files_subject_tenant_lock','docs__files_snapshot','docs__files_active_node','docs__files_cut','docs__files_eligible_node','docs__files_lock_node'],blocks:['read','page','treeQuery','assert','executeFragment','currentTime'],datasources:{Lark:{read:[...docs,...tables(['tenant'])],write:tables(['doc_space','doc_resource','tenant']),functions:[]}}}}
 }
 return p
}
export const loadApiJson=previousLoad
export const limits={maxItems:1002,maxSteps:100000,maxDepth:40}
