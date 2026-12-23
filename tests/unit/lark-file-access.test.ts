import { it } from 'vitest'
import assert from 'node:assert/strict'
import { createHmac,randomBytes,randomUUID } from 'node:crypto'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeSecretCryptoBlock } from 'mokelay-server-core/utils/blocks/secretCrypto'
import { createFileAccessAuthority } from '../../server/utils/lark/file-access'

it('issues per-request scoped object capabilities and rejects identity, release, intent and key substitution', async () => {
const authority=createFileAccessAuthority(randomBytes(32)),traceId=randomUUID(),key='lark/2/objects/'+randomUUID(),cases:string[]=[]
const base={traceId,entrypoint:'http' as const,releaseId:'fixed-v1',principal:{tenantId:'1',memberId:'7',accountId:'8',authVersion:'10'},protocol:{binding:'files.upload'}}
const source=createExecutionContext({...base,databaseScope:{subject:{tenantId:'2',memberId:'9'}}}),outside=createExecutionContext(base)
for(const intent of['read','head','write'] as const){
 const inputs={operation:'hmac',credentialRef:'lark.files.'+intent,data:key}
 const unused=async():Promise<never>=>{throw new Error('Unexpected non-crypto effect')}
 const signed=await executeSecretCryptoBlock({inputs,block:{uuid:'sign',functionName:'secretCrypto',inputs,outputs:['value'],nextBlock:null},executeSql:unused,invokeFragment:unused,processValue:unused,
  resolveCredential:async(reference,operation)=>authority.resolveCredential(reference,operation,'files',source)})
 const mac=signed.value as string,ref='lark.files.'+intent+':2:9:'+mac
 assert.equal(mac,createHmac('sha256',authority.resolveCredential('lark.files.'+intent,'hmac','files',source)).update(key).digest('base64url'))
 assert.ok(ref.length<=128);assert.deepEqual(authority.verifyProviderRef(ref,key,intent,'files',outside),{ownerTenantId:'2',ownerMemberId:'9',objectKey:key,operation:intent});cases.push(intent+' scoped issuance and post-transaction request-bound verification')
 for(const altered of[{...base,traceId:randomUUID()},{...base,releaseId:'another'},{...base,principal:{...base.principal,memberId:'11'}},{...base,principal:{...base.principal,authVersion:'11'}}])assert.throws(()=>authority.verifyProviderRef(ref,key,intent,'files',createExecutionContext(altered)))
 assert.throws(()=>authority.verifyProviderRef(ref,key+'1',intent,'files',outside));assert.throws(()=>authority.verifyProviderRef(ref,key.replace('lark/2/','lark/3/'),intent,'files',outside));assert.throws(()=>authority.verifyProviderRef(ref,key,intent,'contacts',outside));assert.throws(()=>authority.verifyProviderRef(ref,key,intent==='read'?'head':'read','files',outside));cases.push(intent+' rejects another execution, release, actor, epoch, key, owner, module and operation')
 const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-',last=alphabet.indexOf(mac.at(-1)!),noncanonical=mac.slice(0,-1)+alphabet[last+1]
 assert.deepEqual(Buffer.from(noncanonical,'base64url'),Buffer.from(mac,'base64url'));assert.throws(()=>authority.verifyProviderRef(ref.slice(0,-43)+noncanonical,key,intent,'files',outside));cases.push(intent+' rejects noncanonical MAC encoding even if decoded bytes match')
}
assert.throws(()=>authority.resolveCredential('lark.files.read','hmac','files',outside));assert.throws(()=>authority.resolveCredential('lark.files.delete','hmac','files',source));assert.throws(()=>authority.resolveCredential('lark.files.read','encrypt','files',source));cases.push('No unscoped issuance, encryption or public deletion privilege')
assert.throws(()=>authority.resolveCredential('lark.files.write','hmac','files',createExecutionContext({...base,protocol:undefined,databaseScope:source.databaseScope})));cases.push('Upload binding required for byte writes')
assert.throws(()=>authority.resolveCredential('lark.files.read','hmac','files',createExecutionContext({...base,databaseScope:{subject:{tenantId:'1',partition:'tenant'}}})));cases.push('Whole-tenant scope cannot mint file capabilities')
assert.throws(()=>authority.resolveCredential('lark.files.read','hmac','files',createExecutionContext({...base,deadline:1,databaseScope:source.databaseScope})));cases.push('Expired execution cannot mint access')
}, 30000)
