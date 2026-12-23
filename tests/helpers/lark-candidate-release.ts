import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assetDigest, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'

/** Read real Git assets and their complete dependency closure. Candidate
 * releases stay in memory and never replace the accepted release manifest. */
export async function larkCandidateRelease(entries: ApplicationRelease['http'], endpointPaths:Record<string,string>, releaseId:string, jobPaths:readonly string[] = [], extraContractPaths:readonly string[] = [], extraInternalNames:readonly string[] = [], websocketPaths:readonly string[] = [], extraInternal:NonNullable<ApplicationRelease['internal']> = []) {
 const root=resolve('server/assets/lark'),active=JSON.parse(await readFile(resolve(root,'manifest.json'),'utf8')) as ApplicationRelease
 const internal=active.internal!.filter(i=>['auth.browser.identity','auth.session.route','auth.session.identity','auth.native.route','auth.native.identity',...extraInternalNames].includes(i.name))
 for(const item of extraInternal)if(!internal.some(existing=>existing.name===item.name))internal.push(item)
 const paths=new Map(active.assets.filter(a=>a.uuid).map(a=>[a.uuid!,a.path]));for(const[id,path]of Object.entries(endpointPaths))paths.set(id,path)
 const files:Record<string,string>={},definitions=new Map<string,any>(),pending=[...entries.map(e=>e.uuid),...internal.map(i=>i.fragmentUuid)]
 const jobAssets:any[]=[],contractPaths=new Set<string>(extraContractPaths)
 for(const path of websocketPaths){
  if(!/^ws\/[a-zA-Z0-9_.-]+\.json$/.test(path))throw new Error('Invalid candidate socket path')
  const text=await readFile(resolve(root,path),'utf8'),ws=JSON.parse(text)
  files[path]=text;jobAssets.push({path,kind:'websocket',module:ws.module,sha256:assetDigest(text)})
  pending.push(ws.authenticateFragment)
  for(const frame of ws.frames){if(frame.fragmentUuid)pending.push(frame.fragmentUuid);contractPaths.add(frame.contract)}
 }
 for(const path of jobPaths){
  if(!/^jobs\/[a-zA-Z0-9_.-]+\.json$/.test(path))throw new Error('Invalid candidate job path')
  const text=await readFile(resolve(root,path),'utf8'),job=JSON.parse(text);files[path]=text;jobAssets.push({path,kind:'job',module:job.module,sha256:assetDigest(text)})
  for(const key of ['fragmentUuid','identityFragmentUuid','prepareFragmentUuid','reserveFragmentUuid'])if(job[key])pending.push(job[key])
  if(job.tenantRouting?.fragmentUuid)pending.push(job.tenantRouting.fragmentUuid)
  contractPaths.add(job.inputContract);if(job.receipt?.contract)contractPaths.add(job.receipt.contract)
 }
 function dependencies(value:unknown){if(!value||typeof value!=='object')return;for(const[k,v]of Object.entries(value)){if(k==='fragmentUuid'&&typeof v==='string')pending.push(v);else dependencies(v)}}
 while(pending.length){const id=pending.pop()!;if(definitions.has(id))continue;const path=paths.get(id)??'apis/fragment/'+id+'.json',text=await readFile(resolve(root,path),'utf8'),value=JSON.parse(text);if(value.uuid!==id)throw new Error('Candidate identity mismatch');files[path]=text;paths.set(id,path);definitions.set(id,value);dependencies(value)}
 const assets=[...definitions].map(([uuid,value])=>({path:paths.get(uuid)!,kind:value.fragment?'fragment':'endpoint',uuid,module:value.module,sha256:assetDigest(files[paths.get(uuid)!]!)}))
 assets.push(...jobAssets)
 for(const path of contractPaths){
  if(!/^contracts\/[a-zA-Z0-9_./-]+\.json$/.test(path)||path.split('/').includes('..'))throw new Error('Invalid candidate contract path')
  const text=await readFile(resolve(root,path),'utf8');files[path]=text;assets.push({path,kind:'contract',module:path.split('/')[1],sha256:assetDigest(text)} as any)
 }
 const manifest={schemaVersion:1,application:'lark',releaseId,status:'published',http:entries,internal,assets} as ApplicationRelease
 files['manifest.json']=JSON.stringify(manifest)
 return{manifest,readAsset:async(path:string)=>{if(!Object.hasOwn(files,path))throw new Error('Unregistered candidate asset '+path);return files[path]!}}
}
