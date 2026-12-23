import {randomBytes,randomUUID} from 'node:crypto'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {beforeAll,it,vi,expect} from 'vitest'
import {docsFixture} from '../helpers/docs-fixture'
import {enrollDocumentActor} from '../helpers/docs-step-up'
import {assertLarkApiData,auditedFetch} from '../helpers/lark-evidence'
import {readFileSync} from 'node:fs'
import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'

const password=randomUUID()+'#LowerUpper',identifiers=randomBytes(32)
beforeAll(()=>{
 vi.stubEnv('LARK_AUTH_IDENTIFIER_KEY_B64',identifiers.toString('base64'))
 vi.stubEnv('LARK_AUTH_DELIVERY_KEY_B64',randomBytes(32).toString('base64'))
})
const active=JSON.parse(readFileSync('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
const f=docsFixture(['docPurge','docTransferCreate','docTrash'],{
 entries:active.http.filter(e=>['AUTH_FLOW_CREATE','AUTH_PASSWORD_VERIFY'].includes(e.origin.operationId)),
 internalNames:['auth.flow.route','auth.session.revalidate'],jobs:['jobs/docs.purge.json']
})

it('AC-DOC-STEP-UP-CLIENT: documented commands use current OpenAPI routes against a restricted MySQL application',async()=>{
 const path=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/docs/tech-doc/api/step-up.mjs')
 const {submitDocsCommand}=await import(/* @vite-ignore */pathToFileURL(path).href)
 const {owner,editor,resource_id,spaceId}=await f.seed(),sql=f.database.admin
 const email=await enrollDocumentActor(f,owner,password,identifiers)
 const [browser,account]=owner.cookie.cookie.split('; ')
 const config={LARK_BASE_URL:f.base,LARK_BROWSER_COOKIE:browser,LARK_ACCOUNT_COOKIE:account,LARK_ORIGIN:f.base,
   LARK_LOGIN_EMAIL:email,LARK_PASSWORD:password,LARK_X_ACCOUNT_CONTEXT:owner.context,LARK_CSRF_TOKEN:owner.cookie['x-csrf-token']}
 const recipient=await f.identity(editor)
 const transfer=await submitDocsCommand('docTransferCreate',{...config,LARK_RESOURCE_ID:resource_id,LARK_RESOURCE_VERSION:'1',
    LARK_TO_MEMBER_ID:recipient.member_id,LARK_IDEMPOTENCY_KEY:randomUUID()},auditedFetch)
 const transfers=await sql`SELECT public_id,to_member_id,state FROM feishu_admin.doc_transfer WHERE tenant_id=${owner.t}`
 assertLarkApiData('docTransferCreate','Documented client initiated a recipient-specific transfer',transfers,
   [{public_id:transfer.id,to_member_id:editor.m,state:'pending'}])
 const deleted=await f.resource(owner,{spaceId,title:'用户报告 "二" • 2026'})
 expect(await f.request(owner,'docTrash',{resource_id:deleted.publicId,confirm:true},{ifMatch:'"1"'})).toMatchObject({ok:true})
 const job=await submitDocsCommand('docPurge',{...config,LARK_RESOURCE_ID:deleted.publicId,LARK_RESOURCE_VERSION:'2',
    LARK_CONFIRM_TITLE:deleted.title,LARK_IDEMPOTENCY_KEY:randomUUID()},auditedFetch)
 const cleanup=await sql`SELECT public_id,kind,state FROM feishu_admin.doc_job WHERE resource_id=${deleted.id}`
 assertLarkApiData('docPurge','Unicode confirmation from documented client created exactly one cleanup job',cleanup,
   [{public_id:job.id,kind:'purge',state:'pending'}])
},60000)

