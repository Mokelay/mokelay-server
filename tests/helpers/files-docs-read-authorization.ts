import { candidateCapabilities as uploadCapabilities, loadApiJson as loadGit, limits } from './files-docs-authorization'
import { candidateCapabilities as boundCapabilities } from './files-bound-read-authorization'
export {limits}
const tables=(names:string[])=>names.map(name=>'feishu_admin.'+name)
const own=tables(['doc_file_binding','doc_version','doc_job']),files=tables(['stored_object','managed_resource','file_reference'])
export function candidateCapabilities(module:string,context?:any):any{
 const p=module==='files'?boundCapabilities(module,context):uploadCapabilities(module,context)
 if(module==='docs'){
  p.modules=[...new Set([...p.modules,'files'])]
  p.datasources.Lark.read=[...new Set([...p.datasources.Lark.read,...own])];p.datasources.Lark.write=[...new Set([...p.datasources.Lark.write,...own])]
  const grant=p.writeScopes.docs__files_owner_subject
  p.writeScopes.docs__files_owner_subject={...grant,fragments:[...grant.fragments,'docs__files_read_binding','docs__files_read_binding_candidate','docs__files_read_lifecycle','docs__files_read_export','docs__files_read_select_binding','files__bound_object_read_lock','files__bound_reference_read_probe'],datasources:{Lark:{...grant.datasources.Lark,read:[...grant.datasources.Lark.read,...own,...files],write:[...grant.datasources.Lark.write,...own,...files]}}}
 }
 return p
}
export const loadApiJson=loadGit
