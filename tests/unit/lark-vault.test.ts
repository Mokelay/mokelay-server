import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { approvedAuthProvider, resolveLarkTotp } from '../../server/utils/lark/credentials'
let server:ReturnType<typeof createServer>,base:string,reply:unknown,status=200,seen:any[]=[]
const variables=['LARK_AUTH_VAULT_RESOLVE_URL','LARK_AUTH_VAULT_API_TOKEN'],saved=Object.fromEntries(variables.map(k=>[k,process.env[k]]))
beforeAll(async()=>{server=createServer(async(req,res)=>{const parts:Buffer[]=[];for await(const chunk of req)parts.push(Buffer.from(chunk));seen.push({body:JSON.parse(Buffer.concat(parts).toString()),authorization:req.headers.authorization});res.writeHead(status,{'content-type':'application/json',...(status===302?{location:base}: {})});res.end(JSON.stringify(reply))});await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));base='http://127.0.0.1:'+((server.address() as {port:number}).port);process.env.LARK_AUTH_VAULT_RESOLVE_URL=base;process.env.LARK_AUTH_VAULT_API_TOKEN='controlled-vault-test-token'})
afterAll(async()=>{await new Promise<void>(done=>server.close(()=>done()));for(const key of variables){if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key]}})
it('resolves only a tenant-bound opaque vault reference over a bounded authorized transport',async()=>{
 const reference='vault://lark/auth/totp/'+randomUUID(),secret=randomBytes(20),context=createExecutionContext({databaseScope:{authFlow:'pre_auth',routingTenantId:'13'}})
 status=200;reply={reference,tenant_id:'13',secret_base64:secret.toString('base64')};expect(Buffer.from(await resolveLarkTotp(reference,context))).toEqual(secret)
 expect(seen.at(-1)).toEqual({body:{reference,tenant_id:'13'},authorization:'Bearer controlled-vault-test-token'})
 const count=seen.length;await expect(resolveLarkTotp(reference,createExecutionContext())).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}});await expect(resolveLarkTotp('https://attacker.example/key',context)).rejects.toThrow();expect(seen).toHaveLength(count)
})
it('rejects wrong tenant/reference, invalid bytes, oversized bodies and redirects without leaking provider data',async()=>{
 const reference='vault://lark/auth/totp/'+randomUUID(),secret=randomBytes(20).toString('base64'),context=createExecutionContext({principal:{tenantId:'13'}}),valid={reference,tenant_id:'13',secret_base64:secret}
 for(const invalid of [{...valid,tenant_id:'14'},{...valid,reference:'vault://other'},{...valid,secret_base64:'bad'},{...valid,extra:'unexpected'},{...valid,secret_base64:'A'.repeat(5000)}]){status=200;reply=invalid;await expect(resolveLarkTotp(reference,context)).rejects.toMatchObject({data:{code:'RUNTIME_CONTEXT_INVALID'}})}
 reply=valid;status=302;const count=seen.length;await expect(resolveLarkTotp(reference,context)).rejects.toThrow('TOTP 凭据暂不可用');expect(seen).toHaveLength(count+1)
})
it('requires deployment credentials and secure URLs outside controlled loopback providers',()=>{
 const url=process.env.LARK_AUTH_VAULT_RESOLVE_URL,token=process.env.LARK_AUTH_VAULT_API_TOKEN
 try{for(const value of ['http://vault.example.test','https://user:secret@vault.example.test','https://vault.example.test/#fragment']){process.env.LARK_AUTH_VAULT_RESOLVE_URL=value;expect(()=>approvedAuthProvider(variables[0]!,variables[1]!)).toThrow()};process.env.LARK_AUTH_VAULT_RESOLVE_URL='https://vault.example.test';delete process.env.LARK_AUTH_VAULT_API_TOKEN;expect(()=>approvedAuthProvider(variables[0]!,variables[1]!)).toThrow()}finally{process.env.LARK_AUTH_VAULT_RESOLVE_URL=url;process.env.LARK_AUTH_VAULT_API_TOKEN=token}
})
