import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { assertLarkFileBytes } from '../helpers/lark-file-evidence'
afterEach(() => vi.unstubAllEnvs())
it('records byte, exact version and Range proofs without persisting raw content', () => {
 const directory=mkdtempSync(join(tmpdir(),'lark-file-evidence-'))
 vi.stubEnv('LARK_EVIDENCE_DIR',directory);vi.stubEnv('Lark_DATABASE_URL','mysql://fixture:fixture@localhost/lark_runtime')
 const bytes=Buffer.from('PRIVATE_TEST_FILE_CONTENT\u0000附件'),sha256=createHash('sha256').update(bytes).digest('hex'),committed={size_bytes:String(bytes.length),sha256,version_key:'v1'}
 try{
  assertLarkFileBytes('fileObjectContent','complete response',bytes,committed,{bytes,versionKey:'v1'})
  assertLarkFileBytes('fileObjectContent','selected range',bytes.subarray(2,7),committed,{bytes,versionKey:'v1'},{start:2,end:6})
  const records=readdirSync(directory).map(p=>readFileSync(join(directory,p),'utf8'));expect(records).toHaveLength(2)
  expect(records.join('')).not.toContain('PRIVATE_TEST_FILE_CONTENT');expect(records.join('')).not.toContain(bytes.toString('base64'))
  for(const raw of records){const r=JSON.parse(raw);expect(r.kind).toBe('api-data-assertion');expect(r.value.status).toBe('passed');expect(r.value.actual.objectSha256).toBe(sha256);expect(r.value.actual.versionKey).toBe('v1')}
 }finally{rmSync(directory,{recursive:true,force:true})}
})
it('wrong bytes or committed metadata never create a successful data proof', () => {
 const directory=mkdtempSync(join(tmpdir(),'lark-file-rejection-')),bytes=Buffer.from('actual'),sha256=createHash('sha256').update(bytes).digest('hex'),row={size_bytes:String(bytes.length),sha256,version_key:'v1'}
 vi.stubEnv('LARK_EVIDENCE_DIR',directory);vi.stubEnv('Lark_DATABASE_URL','mysql://fixture:fixture@localhost/lark_runtime')
 try{
  expect(()=>assertLarkFileBytes('fileObjectContent','wrong bytes',Buffer.from('wrong!'),row,{bytes,versionKey:'v1'})).toThrow()
  for(const change of[{size_bytes:'7'},{sha256:'a'.repeat(64)},{version_key:'v2'}])expect(()=>assertLarkFileBytes('fileObjectContent','wrong database row',bytes,{...row,...change},{bytes,versionKey:'v1'})).toThrow()
  expect(()=>assertLarkFileBytes('fileObjectContent','invalid range',bytes,row,{bytes,versionKey:'v1'},{start:0,end:bytes.length})).toThrow()
  vi.stubEnv('Lark_DATABASE_URL','postgres://fixture:fixture@localhost/fixture')
  expect(()=>assertLarkFileBytes('fileObjectContent','not mysql',bytes,row,{bytes,versionKey:'v1'})).toThrow('MySQL API data evidence requires an actual MySQL runtime')
  expect(readdirSync(directory)).toEqual([])
 }finally{rmSync(directory,{recursive:true,force:true})}
})
