import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import{candidateCapabilities as uploadCapabilities,loadApiJson as loadGit,limits}from './files-target-authorization'
export{limits}
const tables=(names:string[])=>names.map(n=>'feishu_admin.'+n)
export function candidateCapabilities(module:string,context?:any):any{
 const p=uploadCapabilities(module,context)
 const fileTables=tables(['stored_object','managed_resource','file_reference'])
 if(module==='tasks'||module==='calendar'){
  const own=tables(module==='tasks'?['task_follower','task_attachment']:['cal_attachment'])
  p.modules=[...new Set([...p.modules,'files'])];p.datasources.Lark.read=[...new Set([...p.datasources.Lark.read,...own])];p.datasources.Lark.write=[...new Set([...p.datasources.Lark.write,...own])]
  const old=module+'__files_subject',proof=module+'__files_read_subject'
  p.readScopes={...p.readScopes,[proof]:{...p.readScopes[old],fragments:[module+'__files_read_subject_policy',...(module==='tasks'?['tasks__files_read_group_plan']:[])],datasources:{Lark:{...p.readScopes[old].datasources.Lark,read:[...p.readScopes[old].datasources.Lark.read,...own]}}}}
  p.writeScopes={...p.writeScopes,[proof]:{...p.writeScopes[old],fragments:['organization__files_subject_tenant_lock',module+'__files_read_locked',module+'__files_read_binding'],datasources:{Lark:{...p.writeScopes[old].datasources.Lark,read:[...p.writeScopes[old].datasources.Lark.read,...own,...fileTables],write:[...p.writeScopes[old].datasources.Lark.write,...own,...fileTables]}}}}
 }
 if(module==='files')p.datasources.Lark.write=[...new Set([...p.datasources.Lark.write,...fileTables])]
 return p
}
export const loadApiJson=loadGit
