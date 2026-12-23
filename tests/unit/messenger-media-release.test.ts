import { expect, it } from 'vitest'
import { loadApplicationRelease, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { resolveMessengerMediaCapabilities } from '../../server/utils/lark/messenger-media-capabilities'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'
import { larkCapabilities } from '../../server/utils/lark/application'
const uuid='a592492e-8091-53c0-b01a-8b7becd693ae'
export const entry={uuid,module:'messenger',method:'POST',path:'/api/lark/'+uuid,transport:'json',auth:'service',servicePolicy:'messenger.media.result',origin:{method:'POST',path:'/api/messenger/v1/internal/uploads/{upload_id}/media-result',operationId:'mediaResult'}} as ApplicationRelease['http'][number]
it('compiles the real Git media Worker and mTLS endpoint with complete owning-module dependencies and fixed contract',async()=>{
 const candidate=await larkCandidateRelease([entry],{[uuid]:'apis/messenger_media_result.json'},'media-private',['jobs/messenger.media.json'],['contracts/messenger/db-media-owner.json'])
 const release=await loadApplicationRelease(candidate.manifest,candidate.readAsset,{limits:{maxSteps:300000,maxItems:5000,maxDepth:48},resolveCapabilities:larkCapabilities})
 expect(release.releaseId).toBe('media-private')
})
it('grants no writes in preparation and denies unrelated/mixed special roles',()=>{
 const job={publicId:'10000000-0000-4000-8000-000000000001',token:'10000000-0000-4000-8000-000000000002',owner:'media',kind:'messenger.media',workerRole:'default',phase:'prepare' as const,attempt:1},context=createExecutionContext({entrypoint:'worker',principal:{tenantId:'1'},databaseScope:{worker:true},job})
 for(const module of ['messenger','files','platformjobs'])expect(resolveMessengerMediaCapabilities(module,context)?.datasources.Lark.write).toEqual([])
 for(const patch of [{entrypoint:'http' as const},{principal:{tenantId:'1',memberId:'2'}},{job:{...job,phase:'identity' as const}},{job:{...job,workerRole:'auth_retention'}}])expect(resolveMessengerMediaCapabilities('files',{...context,...patch})?.blocks).toEqual([])
 expect(resolveMessengerMediaCapabilities('files',{...context,job:{...job,kind:'files.scan'}})).toBeUndefined()
})
