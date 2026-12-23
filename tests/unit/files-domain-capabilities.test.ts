import { expect,it } from 'vitest'
import type { CapabilityPolicy } from 'mokelay-server-core/utils/execution-context'
import { augmentFilesDomainCapabilities } from '../../server/utils/lark/files-domain-capabilities'
function freeze<T>(v:T):T{if(v&&typeof v==='object'){Object.freeze(v);for(const x of Object.values(v))freeze(x)}return v}
it('preserves frozen host grants, makes an immutable augmentation and does not widen unrelated modules',()=>{
 const base=freeze<CapabilityPolicy>({blocks:['read'],modules:['custom'],errors:{CUSTOM:{message:'Existing',statusCode:400}},datasources:{Legacy:{read:['legacy'],write:[],rls:false}},readScopes:{custom:{fragments:['custom_read'],blocks:['read'],datasources:{Legacy:{read:['legacy']}}}}})
 for(const module of ['tasks','calendar','messenger','docs']){
  const p=augmentFilesDomainCapabilities(module,base);expect(p.errors!.CUSTOM).toEqual(base.errors!.CUSTOM);expect(p.blocks).toContain('read');expect(p.modules).toContain('custom');expect(p.datasources.Legacy).toMatchObject({read:['legacy'],write:[],rls:false});expect(p.readScopes!.custom).toEqual(base.readScopes!.custom)
  expect(p).not.toBe(base);expect(base.datasources.Lark).toBeUndefined()
 }
 expect(augmentFilesDomainCapabilities('auth',base)).toBe(base);expect(augmentFilesDomainCapabilities('files',base)).toBe(base)
})
it('keeps ordinary writes within module ownership and limits cross-domain access to pinned scoped closures',()=>{
 const base:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
 for(const [module,prefix]of [['tasks','task_'],['calendar','cal_'],['messenger','msg_'],['docs','doc_']]){
  const p=augmentFilesDomainCapabilities(module!,base)
  for(const table of p.datasources.Lark!.write)expect(table.startsWith('feishu_admin.'+prefix)).toBe(true)
  expect(p.datasources.Lark!.read).not.toContain('feishu_admin.stored_object')
  for(const scope of Object.values(p.writeScopes!)){expect(scope.partition).toBeUndefined();expect(scope.fragments.length).toBeGreaterThan(0);expect(scope.blocks).not.toContain('httpRequest');expect(scope.blocks).not.toContain('secretCrypto');expect(scope.datasources.Lark!.writeFunctions??[]).toEqual([])}
 }
 expect(augmentFilesDomainCapabilities('calendar',base).datasources.Lark!.functions).toEqual([])
 expect(augmentFilesDomainCapabilities('tasks',base).datasources.Lark!.functions).toEqual(['feishu_admin.read_task_file_target'])
 expect(augmentFilesDomainCapabilities('docs',base).datasources.Lark!.functions).toEqual(['feishu_admin.resolve_doc_resource_route'])
})
