import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { recordLarkEvidence } from '../helpers/lark-evidence'

it('records WS evidence while redacting one-use tickets, HMACs and URL credentials without hiding public row assertions',()=>{
 const directory=mkdtempSync(join(tmpdir(),'lark-ws-redaction-')),previous=process.env.LARK_EVIDENCE_DIR
 process.env.LARK_EVIDENCE_DIR=directory
 try{
  recordLarkEvidence('websocket',{frame:{type:'authenticate',payload:{ticket:'SYNTHETIC_TICKET',device_id:'public-device'}},url:'wss://user:SYNTHETIC_PASSWORD@socket.example.test/ws?ticket=SYNTHETIC_QUERY&fixed=1#SYNTHETIC_FRAGMENT',tickets:[{public_id:'public-row',ticket_hash:'SYNTHETIC_HMAC',consumed_at:null,row_version:'1'}],receipt:{ticket_id:'public-row'}})
  const raw=readFileSync(join(directory,readdirSync(directory)[0]!),'utf8'),stored=JSON.parse(raw)
  expect(stored.kind).toBe('websocket');expect(raw).not.toContain('SYNTHETIC_')
  expect(stored.value.frame.payload).toEqual({ticket:'[REDACTED]',device_id:'public-device'})
  expect(stored.value.tickets).toEqual([{public_id:'public-row',ticket_hash:'[REDACTED]',consumed_at:null,row_version:'1'}])
  expect(stored.value.receipt.ticket_id).toBe('public-row');expect(new URL(stored.value.url).searchParams.get('fixed')).toBe('1')
 }finally{if(previous===undefined)delete process.env.LARK_EVIDENCE_DIR;else process.env.LARK_EVIDENCE_DIR=previous;rmSync(directory,{recursive:true,force:true})}
})

it('redacts authentication secrets and QR payloads before persisting nested evidence, while retaining business error codes',()=>{
 const directory=mkdtempSync(join(tmpdir(),'lark-evidence-redaction-')),previous=process.env.LARK_EVIDENCE_DIR
 process.env.LARK_EVIDENCE_DIR=directory
 try{
  recordLarkEvidence('http',{request:{body:{password:'SYNTHETIC_PASSWORD',step_up_grant:'SYNTHETIC_ORGANIZATION_GRANT',invitation_secret:'SYNTHETIC_INVITE',code_verifier:'SYNTHETIC_PKCE',code:'123456'}},response:{body:{data:{otpauth_uri:'otpauth://totp/test?secret=SYNTHETIC_SEED',scan_payload:'https://example.test/qr#SYNTHETIC_QR',codes:['SYNTHETIC_RECOVERY'],requires_acknowledgement:true},error:{code:'INVITATION_UNAVAILABLE',message:'Unavailable'}}}})
  const records=readdirSync(directory);expect(records).toHaveLength(1);const raw=readFileSync(join(directory,records[0]!),'utf8'),stored=JSON.parse(raw)
  expect(stored.testFile).toMatch(/tests\/unit\/lark-evidence\.test\.ts$/)
  expect(raw).not.toContain('SYNTHETIC_');expect(raw).not.toContain('123456')
  expect(stored.value.response.body.data).toMatchObject({otpauth_uri:'[REDACTED]',scan_payload:'[REDACTED]',codes:'[REDACTED]'})
  expect(stored.value.response.body.error).toEqual({code:'INVITATION_UNAVAILABLE',message:'Unavailable'})
 }finally{if(previous===undefined)delete process.env.LARK_EVIDENCE_DIR;else process.env.LARK_EVIDENCE_DIR=previous;rmSync(directory,{recursive:true,force:true})}
})

it('removes opaque authorization codes and URL credentials without erasing persisted flow and job states',()=>{
 const directory=mkdtempSync(join(tmpdir(),'lark-native-redaction-')),previous=process.env.LARK_EVIDENCE_DIR
 process.env.LARK_EVIDENCE_DIR=directory
 try{
  recordLarkEvidence('http',{request:{body:{client_id:'native-client',state:'sensitiveState',code_challenge:'sensitiveChallenge',code:'nac_sensitiveCode'}},response:{headers:{location:'https://app.example.test/callback?code=nac_sensitiveUrl&state=sensitiveState&fixed=1#sensitiveFragment'},body:{redirect_uri:'https://app.example.test/callback?c%6fde=sensitiveEncoded',error:{code:'TOKEN_REUSE_DETECTED'}}},database:{state:'account_selected'},worker:{state:'succeeded'}})
  const raw=readFileSync(join(directory,readdirSync(directory)[0]!),'utf8'),stored=JSON.parse(raw)
  expect(raw).not.toContain('sensitive');expect(raw).toContain('fixed=1')
  expect(stored.value.database.state).toBe('account_selected');expect(stored.value.worker.state).toBe('succeeded')
  expect(stored.value.response.body.error.code).toBe('TOKEN_REUSE_DETECTED')
 }finally{if(previous===undefined)delete process.env.LARK_EVIDENCE_DIR;else process.env.LARK_EVIDENCE_DIR=previous;rmSync(directory,{recursive:true,force:true})}
})

it('keeps SQL and Worker receipt proofs identical while removing lease UUIDs only from receipt keys',()=>{
 const directory=mkdtempSync(join(tmpdir(),'lark-receipt-redaction-')),previous=process.env.LARK_EVIDENCE_DIR
 process.env.LARK_EVIDENCE_DIR=directory
 try{
  const public_id='c3fd3118-dbe8-4fb3-a693-8bc4bcf7133c'
  const lease='9f789562-e7fd-4bd0-a326-e9bceb291d19',nextLease='6a4a9e41-a179-44b2-92ba-de9da8ba8baa'
  const receipt={public_id,source_event_id:public_id+':'+lease,kind:'docs.import',state:'succeeded'}
  recordLarkEvidence('worker',{receipt})
  recordLarkEvidence('api-data-assertion',{actual:[receipt],expected:[receipt]})
  recordLarkEvidence('database',{receipt_event_id:receipt.source_event_id,attempts:[{source_event_id:public_id+':'+nextLease}],
    origin:{source_event_id:'docs.import:'+public_id+':1'},event_key:public_id+':'+public_id})
  const raw=readdirSync(directory).map(name=>readFileSync(join(directory,name),'utf8'))
  expect(raw).toHaveLength(3)
  expect(raw.join('')).not.toContain(lease)
  expect(raw.join('')).not.toContain(nextLease)
  const stored=Object.fromEntries(raw.map(text=>{const item=JSON.parse(text);return [item.kind,item.value]}))
  const key=stored.worker.receipt.source_event_id
  expect(key).toMatch(new RegExp('^'+public_id+':sha256:[a-f0-9]{64}$'))
  expect(stored['api-data-assertion']).toEqual({actual:[stored.worker.receipt],expected:[stored.worker.receipt]})
  expect(stored.database.receipt_event_id).toBe(key)
  expect(stored.database.attempts[0].source_event_id).not.toBe(key)
  expect(stored.database.origin.source_event_id).toBe('docs.import:'+public_id+':1')
  expect(stored.database.event_key).toBe(public_id+':'+public_id)
 }finally{if(previous===undefined)delete process.env.LARK_EVIDENCE_DIR;else process.env.LARK_EVIDENCE_DIR=previous;rmSync(directory,{recursive:true,force:true})}
})

