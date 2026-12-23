import {createCipheriv,createHmac,randomBytes,randomUUID} from 'node:crypto'
import {hashPassword} from 'mokelay-server-core/utils/password'
import type {docsFixture,DocsActor} from './docs-fixture'

export async function enrollDocumentActor(f:ReturnType<typeof docsFixture>,a:DocsActor,password:string,identifiers:Buffer){
 const verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
 const sql=f.database.admin,lookup=Buffer.from(process.env.LARK_AUTH_LOOKUP_KEY_B64!,'base64')
 const email=randomUUID()+'@example.test',digest=createHmac('sha256',lookup).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url')
 const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',identifiers,iv)
 cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest))
 const data=Buffer.concat([cipher.update(email),cipher.final()])
 const ciphertext=Buffer.from('v1.'+Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url'))
 await sql`UPDATE feishu_admin.tenant_account_credential SET verifier=${verifier} WHERE tenant_account_id=${a.a} AND kind='password'`
 const [identifier]=await sql`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref)
 VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
 const [seed]=await sql`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at)
 VALUES (${a.browserId},'login','/',now()+interval '5 minutes') RETURNING id`
 await sql`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id)
 VALUES (${a.t},${a.a},${identifier!.id},now(),now(),${seed!.id})`
 return email
}
