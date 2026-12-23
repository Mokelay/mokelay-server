import { expect,it } from 'vitest'
import { createExecutionContext,type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { resolveFilesScanCapabilities } from '../../server/utils/lark/files-scan-capabilities'
const context=(phase:'prepare'|'commit'='commit')=>createExecutionContext({entrypoint:'worker',principal:{tenantId:'1'},databaseScope:{worker:true},job:{kind:'files.scan',workerRole:'default',phase,publicId:'00000000-0000-4000-8000-000000000001',token:'00000000-0000-4000-8000-000000000002',owner:'scan',attempt:1}})
it('isolates scan preparation from writes and commit from external calls; only exact module tables and routing are granted',()=>{
 const prepare=resolveFilesScanCapabilities('files',context('prepare'))!;expect(prepare.blocks).toContain('httpRequest');expect(prepare.datasources.Lark!.write).toEqual([]);expect(prepare.routingFragments).toBeUndefined()
 const commit=resolveFilesScanCapabilities('files',context())!;expect(commit.blocks).not.toContain('httpRequest');expect(commit.datasources.Lark!.write).toEqual(['feishu_admin.stored_object','feishu_admin.file_upload','feishu_admin.managed_resource']);expect(commit.routingFragments).toBeUndefined()
 for(const module of ['contacts','auth','organization','docs','tasks','calendar'])expect(resolveFilesScanCapabilities(module,context())!.blocks).toEqual([])
 expect(resolveFilesScanCapabilities('messenger',context())!.datasources.Lark!.write).toEqual(['feishu_admin.msg_upload'])
 const service=createExecutionContext({entrypoint:'http',service:{id:'scan',authentication:'mtls',binding:'files.scan.result',providers:[]},databaseScope:{service:'mtls'}})
 expect(resolveFilesScanCapabilities('files',service)!.routingFragments).toEqual(['files__scan_route'])
 expect(resolveFilesScanCapabilities('files',{...service,databaseScope:{...service.databaseScope,routingTenantId:'1'}})!.blocks).toContain('read')
})
it('wrong scan role/phase or mixed identity fails closed; unrelated jobs and services receive no extra capability',()=>{
 const c=context()
 for(const bad of [{...c,job:{...c.job!,workerRole:'auth_retention'}},{...c,job:{...c.job!,phase:'identity'}},{...c,databaseScope:{worker:false}},{...c,principal:{tenantId:'1',memberId:'2'}},{...c,browser:{id:'1',publicId:'00000000-0000-4000-8000-000000000003'}},{...c,protocol:{binding:'files.download'}}] as ExecutionContext[])expect(resolveFilesScanCapabilities('files',bad)!.blocks).toEqual([])
 const service=createExecutionContext({entrypoint:'http',service:{id:'scan',authentication:'mtls',binding:'files.scan.result',providers:[]},databaseScope:{service:'mtls'}})
 for(const bad of [{...service,principal:{tenantId:'1'}},{...service,service:{...service.service!,authentication:'forged'}},{...service,databaseScope:{service:'mtls',subject:{tenantId:'1',memberId:'2'}}}] as unknown as ExecutionContext[])expect(resolveFilesScanCapabilities('files',bad)!.blocks).toEqual([])
 expect(resolveFilesScanCapabilities('files')).toBeUndefined();expect(resolveFilesScanCapabilities('files',{...c,job:{...c.job!,kind:'auth.delivery'}})).toBeUndefined();expect(resolveFilesScanCapabilities('files',{...service,service:{...service.service!,binding:'auth.delivery.receipt'}})).toBeUndefined()
})
