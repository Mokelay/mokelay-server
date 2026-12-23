import{createServer}from'node:http'
import{randomUUID}from'node:crypto'
import{afterAll,beforeAll,beforeEach,expect,it}from'vitest'
import{createExecutionContext}from'mokelay-server-core/utils/execution-context'
import{createFileGcObjectRemover}from'../../server/utils/lark/file-gc-storage'
import{larkObjectStorageConfiguration}from'../../server/utils/lark/object-storage'
const key='lark/17/objects/'+randomUUID(),other=key+'-not-authorized'
let url:string,mode='ok',requests:{method:string,key:string|null}[]=[],versions:{id:string,marker?:boolean}[]=[],deleted:string[]=[],unversioned=false
const xml=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const server=createServer(async(req,res)=>{
 const u=new URL(req.url!,'http://127.0.0.1'),objectKey=decodeURIComponent(u.pathname.replace(/^\/private-files\//,''));requests.push({method:req.method!,key:u.searchParams.get('prefix')??objectKey})
 if(mode==='delay'){setTimeout(()=>res.writeHead(503).end(),200).unref();return}
 if(req.method==='GET'&&u.searchParams.has('versions')){
  if(mode==='unsupported'){res.writeHead(501,{'content-type':'application/xml'}).end('<Error><Code>NotImplemented</Code><Message>secret-provider-details</Message></Error>');return}
  const start=u.searchParams.has('version-id-marker')?versions.findIndex(v=>v.id===u.searchParams.get('version-id-marker'))+1:0,limit=Number(u.searchParams.get('max-keys')??100),rows=versions.slice(start,start+limit),truncated=start+rows.length<versions.length,last=rows.at(-1)
  const extras=mode==='other-key'?'<Version><Key>'+xml(other)+'</Key><VersionId>other-version</VersionId></Version>':''
  res.writeHead(200,{'content-type':'application/xml'}).end('<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>'+truncated+'</IsTruncated>'+rows.map(v=>'<'+(v.marker?'DeleteMarker':'Version')+'><Key>'+xml(key)+'</Key><VersionId>'+xml(v.id)+'</VersionId></'+(v.marker?'DeleteMarker':'Version')+'>').join('')+extras+(truncated?'<NextKeyMarker>'+xml(key)+'</NextKeyMarker><NextVersionIdMarker>'+last!.id+'</NextVersionIdMarker>':'')+'</ListVersionsResult>');return
 }
 if(req.method==='POST'&&u.searchParams.has('delete')){
  const chunks=[];for await(const c of req)chunks.push(Buffer.from(c));const body=Buffer.concat(chunks).toString();let failed=''
  for(const match of body.matchAll(/<Object>(.*?)<\/Object>/gs)){const k=match[1]!.match(/<Key>(.*?)<\/Key>/s)![1]!,id=match[1]!.match(/<VersionId>(.*?)<\/VersionId>/s)![1]!
   if(k!==key){res.writeHead(403).end();return}if(mode==='partial'&&id==='v-2'){failed='<Error><Key>'+xml(k)+'</Key><VersionId>'+id+'</VersionId><Code>AccessDenied</Code></Error>';continue}
   versions=versions.filter(v=>v.id!==id);deleted.push(id)
  }
  res.writeHead(200,{'content-type':'application/xml'}).end('<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'+failed+'</DeleteResult>');return
 }
 if(req.method==='DELETE'){
  const id=u.searchParams.get('versionId');if(id){versions=versions.filter(v=>v.id!==id);deleted.push(id)}else if(unversioned){versions=[];deleted.push('unversioned')}else{versions.push({id:'new-marker',marker:true});res.setHeader('x-amz-delete-marker','true')}
  res.writeHead(204).end();return
 }
 if(req.method==='HEAD'){res.writeHead(versions.length?200:404).end();return}
 res.writeHead(400).end()
})
beforeAll(async()=>{await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));url='http://127.0.0.1:'+(server.address()as any).port})
beforeEach(()=>{mode='ok';requests=[];deleted=[];unversioned=false;versions=[]})
afterAll(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))})
const context=()=>createExecutionContext({entrypoint:'worker',principal:{tenantId:'17'},databaseScope:{worker:true},job:{kind:'files.gc',phase:'prepare',workerRole:'default',owner:'gc-test',publicId:randomUUID(),token:randomUUID(),attempt:1}})
const configuration=()=>({endpoint:url,region:'us-east-1',bucket:'private-files',accessKeyId:'test-key',secretAccessKey:'test-secret'})
const target=(version?:string,declaredUnversioned=false)=>createFileGcObjectRemover(()=>({...configuration(),...(declaredUnversioned?{versioning:'unversioned' as const}:{})}))('lark.files.gc:private-files',key,version,'files',context())
it('FILES-GC-STORAGE-001: paginated unknown-version candidate removes exact key versions and markers, then proves empty',async()=>{versions=Array.from({length:205},(_,i)=>({id:'v-'+i,marker:i%3===0}));await(await target()).remove(new AbortController().signal);expect(versions).toEqual([]);expect(new Set(deleted).size).toBe(205);expect(requests.filter(r=>r.method==='GET')).toHaveLength(4);expect(requests.filter(r=>r.method==='POST')).toHaveLength(3);expect(requests.some(r=>r.method==='DELETE')).toBe(false);expect(requests.every(r=>r.method==='POST'||r.key===key)).toBe(true)})
it('FILES-GC-STORAGE-002: exceeding 1000-version budget makes bounded progress and retries; never claims physical completion early',async()=>{versions=Array.from({length:1001},(_,i)=>({id:'v-'+i}));await expect((await target()).remove(new AbortController().signal)).rejects.toMatchObject({code:'OBJECT_UNAVAILABLE'});expect(deleted).toHaveLength(1000);expect(versions).toEqual([{id:'v-1000'}]);await(await target()).remove(new AbortController().signal);expect(versions).toEqual([])})
it('FILES-GC-STORAGE-003: provider partialErrors reject success, preserve failed versions and recover on repeat',async()=>{versions=[{id:'v-1'},{id:'v-2'},{id:'marker',marker:true}];mode='partial';await expect((await target()).remove(new AbortController().signal)).rejects.toMatchObject({code:'OBJECT_UNAVAILABLE'});expect(versions).toEqual([{id:'v-2'}]);mode='ok';await(await target()).remove(new AbortController().signal);expect(versions).toEqual([])})
it('FILES-GC-STORAGE-004: a prefix response never grants authority to delete another key',async()=>{versions=[{id:'v-1'}];mode='other-key';await(await target()).remove(new AbortController().signal);expect(deleted).toEqual(['v-1']);expect(deleted).not.toContain('other-version');expect(versions).toEqual([])})
it('FILES-GC-STORAGE-005: unsupported listing is a safe failure, with no fallback DELETE or provider detail disclosure',async()=>{versions=[{id:'v-1'}];mode='unsupported';let error:any;try{await(await target()).remove(new AbortController().signal)}catch(e){error=e}expect(error.code).toBe('OBJECT_UNAVAILABLE');expect(error.message).not.toContain('secret-provider-details');expect(deleted).toEqual([]);expect(requests.map(r=>r.method)).toEqual(['GET'])})
it('FILES-GC-STORAGE-006: explicit unversioned profile requires DELETE without marker plus HEAD absence',async()=>{unversioned=true;versions=[{id:'null'}];await(await target(undefined,true)).remove(new AbortController().signal);expect(versions).toEqual([]);expect(requests.map(r=>r.method)).toEqual(['DELETE','HEAD'])})
it('FILES-GC-STORAGE-007: mislabeled versioned bucket cannot turn a delete marker 204 into physical completion',async()=>{versions=[{id:'v-1'}];await expect((await target(undefined,true)).remove(new AbortController().signal)).rejects.toMatchObject({code:'OBJECT_UNAVAILABLE'});expect(versions).toEqual([{id:'v-1'},{id:'new-marker',marker:true}]);expect(deleted).toEqual([])})
it('FILES-GC-STORAGE-008: ordinary known-version removal is exact and leaves all other versions untouched',async()=>{versions=[{id:'old'},{id:'approved'},{id:'marker',marker:true}];await(await target('approved')).remove(new AbortController().signal);expect(versions).toEqual([{id:'old'},{id:'marker',marker:true}]);expect(deleted).toEqual(['approved']);expect(requests.map(r=>r.method)).toEqual(['DELETE'])})
it('FILES-GC-STORAGE-009: cancellation near the network budget rejects completion without launching further deletes',async()=>{versions=[{id:'v-1'}];mode='delay';const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),20);try{await expect((await target()).remove(abort.signal)).rejects.toMatchObject({code:'OBJECT_UNAVAILABLE'});expect(versions).toEqual([{id:'v-1'}]);expect(deleted).toEqual([])}finally{clearTimeout(timer)}})
it('FILES-GC-STORAGE-010: host config accepts only an explicit unversioned declaration and defaults to enumeration',()=>{const before=process.env.LARK_FILES_S3_CONFIG;try{process.env.LARK_FILES_S3_CONFIG=JSON.stringify(configuration());expect(larkObjectStorageConfiguration().versioning).toBeUndefined();process.env.LARK_FILES_S3_CONFIG=JSON.stringify({...configuration(),versioning:'unversioned'});expect(larkObjectStorageConfiguration().versioning).toBe('unversioned');for(const value of ['auto','disabled',false,null]){process.env.LARK_FILES_S3_CONFIG=JSON.stringify({...configuration(),versioning:value});expect(()=>larkObjectStorageConfiguration()).toThrow()}}finally{if(before===undefined)delete process.env.LARK_FILES_S3_CONFIG;else process.env.LARK_FILES_S3_CONFIG=before}})
