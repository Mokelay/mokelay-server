import { expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { resolveFileRetentionRecheckCapabilities as resolve, augmentFileRetentionRecheckEnqueueCapabilities as augment } from '../../server/utils/lark/file-retention-recheck-capabilities'
const job = { publicId:'10000000-0000-4000-8000-000000000001',token:'10000000-0000-4000-8000-000000000002',owner:'test',kind:'files.retention_recheck',phase:'commit' as const,workerRole:'default',attempt:1 }
const good = createExecutionContext({entrypoint:'worker',principal:{tenantId:'1'},databaseScope:{worker:true},job})
it('retention recheck grants only owning queue writes and denies mixed identity, phase, role, missing tenant and unrelated modules',()=>{
 expect(resolve('files',good)?.datasources.Lark.write).toEqual([])
 expect(resolve('platformjobs',good)?.datasources.Lark.write).toEqual(['feishu_admin.platform_job'])
 expect(resolve('messenger',good)?.blocks).toEqual([])
 for(const c of [{...good,principal:undefined},{...good,principal:{tenantId:'1',memberId:'2'}},{...good,entrypoint:'http' as const},{...good,job:{...job,phase:'prepare' as const}},{...good,job:{...job,workerRole:'auth_retention'}},{...good,databaseScope:{worker:true,authFlow:'pre_auth' as const}}])expect(resolve('files',c)?.blocks).toEqual([])
 expect(resolve('files',createExecutionContext({...good,job:{...job,kind:'files.scan'}}))).toBeUndefined()
 // Core's non-executing release compiler uses a synthetic Worker context.
 expect(resolve('files',createExecutionContext({...good,principal:undefined,job:{...job,owner:'preflight'}}))?.blocks).toContain('read')
})
it('enqueue policy merge preserves existing grants immutably without adding Files writes or widening other modules',()=>{
 const base=Object.freeze({blocks:Object.freeze(['create']),modules:Object.freeze(['audit']),datasources:Object.freeze({Lark:Object.freeze({read:Object.freeze(['feishu_admin.audit_event']),write:Object.freeze(['feishu_admin.audit_event'])})})})
 expect(augment('files',base).datasources.Lark).toMatchObject({read:['feishu_admin.audit_event','feishu_admin.managed_resource'],write:['feishu_admin.audit_event']})
 expect(augment('platformjobs',base).modules).toEqual(['audit','files','platformjobs'])
 expect(augment('auth',base)).toBe(base)
 expect(base.blocks).toEqual(['create'])
})
