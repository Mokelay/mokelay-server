import { larkCapabilities } from '../../server/utils/lark/application'
import { augmentFilesDomainCapabilities } from '../../server/utils/lark/files-domain-capabilities'
import { fileErrors } from '../../server/utils/lark/file-errors'
const tables=(names:string[])=>names.map(n=>'feishu_admin.'+n)
const own=tables(['stored_object','managed_resource','file_upload','file_reference'])
const scoped=[...own,...tables(['tenant'])]
export function candidateCapabilities(module:string,context?:any):any {
 const policyContext=context?.protocol?.binding==='files.download'?{...context,protocol:undefined}:context
 const base=augmentFilesDomainCapabilities(module,larkCapabilities(module,policyContext))
 const p={...base,errors:{...base.errors,...fileErrors}}
 if(module==='platformjobs')return {...p,blocks:[...new Set([...p.blocks,'read','assert'])]}
 if(module!=='files')return p
 const grant={fragments:['files__object_bound_selection','files__bound_object_read_lock','organization__files_subject_tenant_lock'],blocks:['read','assert','secretCrypto'],datasources:{Lark:{read:scoped,write:scoped,functions:[]}}}
 return {...p,blocks:[...new Set([...p.blocks,'count','secretCrypto','callDbFunction'])],modules:[...new Set([...p.modules,'auth','tasks','calendar','messenger','docs','platformjobs'])],
 datasources:{...p.datasources,Lark:{...p.datasources.Lark,read:[...new Set([...p.datasources.Lark.read,...own])],write:[...new Set([...p.datasources.Lark.write,...own])],functions:[...(p.datasources.Lark.functions??[]),'feishu_admin.resolve_file_object_uploader_owner']}},
 writeScopes:{...p.writeScopes,files__object_read_subject:grant,files__object_uploader_subject:{...grant,fragments:['organization__files_subject_tenant_lock','files__object_draft_rows'],blocks:['read','count','assert','currentTime'],datasources:{Lark:{read:scoped,write:scoped,functions:[]}}}},
 }
}
export const limits={maxItems:5000,maxSteps:250000,maxDepth:48}
