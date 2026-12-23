import { expect,it } from 'vitest'
import { createExecutionContext,type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { resolveMessengerListSnapshotCapabilities } from '../../server/utils/lark/messenger-list-snapshot-capabilities'
const worker=createExecutionContext({entrypoint:'worker',databaseScope:{worker:true},job:{kind:'messenger.list_snapshot_gc',publicId:'job',owner:'worker',token:'claim',phase:'commit',attempt:1,workerRole:'default'}})
it('cleanup only reads/deletes its expired technical tables and never acquires business or caller identity authority',()=>{
 const own=resolveMessengerListSnapshotCapabilities('messenger',worker)!;expect(own.datasources.Lark?.read).toEqual(['feishu_admin.msg_list_snapshot','feishu_admin.msg_list_snapshot_item']);expect(own.datasources.Lark?.write).toEqual(own.datasources.Lark?.read);expect(own.blocks).toContain('delete');expect(own.blocks).not.toContain('create');expect(own.blocks).not.toContain('update');expect(own.blocks).not.toContain('upsert')
 expect(resolveMessengerListSnapshotCapabilities('platformjobs',worker)!.datasources.Lark?.write).toEqual(['feishu_admin.platform_job']);expect(resolveMessengerListSnapshotCapabilities('auth',worker)!.blocks).toEqual([])
})
it('wrong phase/role/principal/scope is denied and unrelated entries receive no cleanup augmentation',()=>{
 const variants:ExecutionContext[]=[{...worker,entrypoint:'http'},{...worker,job:{...worker.job!,phase:'prepare'}},{...worker,job:{...worker.job!,workerRole:'notifications'}},{...worker,principal:{tenantId:'1'}},{...worker,databaseScope:{worker:true,tenantId:'1'} as any},{...worker,protocol:{binding:'files.download'}}]
 for(const context of variants)expect(resolveMessengerListSnapshotCapabilities('messenger',context)!.blocks).toEqual([])
 expect(resolveMessengerListSnapshotCapabilities('messenger',createExecutionContext({entrypoint:'http'}))).toBeUndefined();expect(resolveMessengerListSnapshotCapabilities('messenger',{...worker,job:{...worker.job!,kind:'messenger.media'}})).toBeUndefined()
})
