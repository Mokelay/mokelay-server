import {expect,it} from 'vitest'
import {createExecutionContext} from 'mokelay-server-core/utils/execution-context'
import {fileJobRetryCapabilities} from '../../server/utils/lark/file-job-retry-capabilities'
const context=()=>createExecutionContext({entrypoint:'internal',operator:{id:'isolated_operator',policy:'platform.jobs.retry'},databaseScope:{operator:'jobs'}})
it('Files retry grants owning-module facts without business writes, secrets or public access',()=>{
 for(const module of ['files','messenger']){const policy=fileJobRetryCapabilities(module,context())!;expect(policy.datasources?.Lark?.write).toEqual([]);expect(policy.blocks).not.toContain('update');expect(policy.blocks).not.toContain('create');expect(policy.blocks).not.toContain('httpRequest')}
 expect(fileJobRetryCapabilities('files',createExecutionContext({entrypoint:'http'}))).toBeUndefined()
 expect(fileJobRetryCapabilities('auth',context())).toBeUndefined()
})
it.each(['principal','service','job','protocol','databaseScope'])('Files retry rejects a mixed %s identity before exposing tables',key=>{
 const mixed:any={...context(),[key]:key==='databaseScope'?{operator:'jobs',tenantId:'1'}:{id:'untrusted'}}
 expect(fileJobRetryCapabilities('files',mixed)).toEqual({blocks:[],modules:[],datasources:{}})
})
