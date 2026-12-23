import{readFile}from'node:fs/promises';import{resolve}from'node:path'
import{candidateCapabilities as readCapabilities,loadApiJson as loadGit,limits}from'./files-bound-read-authorization'
export{limits}
const tables=(names:string[])=>names.map(n=>'feishu_admin.'+n)
export function candidateCapabilities(module:string,context?:any):any{
 const p=readCapabilities(module,context)
 if(module==='messenger'){
  p.blocks=[...new Set([...p.blocks,'list','count'])];p.modules=[...new Set([...p.modules,'files','auth','organization'])]
  p.datasources.Lark.read=[...new Set([...p.datasources.Lark.read,...tables(['msg_hidden','msg_policy','msg_message','msg_attachment','msg_upload'])])]
  p.datasources.Lark.write=[...new Set([...p.datasources.Lark.write,...tables(['msg_message','msg_attachment','msg_upload'])])]
  p.readScopes={...p.readScopes,messenger__files_read_subject:{fragments:['messenger__files_read_retention'],blocks:['read'],datasources:{Lark:{read:tables(['msg_policy']),functions:[]}}}}
  const own=tables(['tenant','msg_message','msg_attachment','msg_upload','stored_object','managed_resource','file_reference'])
  p.writeScopes={...p.writeScopes,messenger__files_read_subject:{fragments:['organization__files_subject_tenant_lock','messenger__files_read_binding'],blocks:['read','list','assert','executeFragment'],datasources:{Lark:{read:own,write:own,functions:[]}}}}
 }
 return p
}
export const loadApiJson=loadGit
