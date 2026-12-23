/** Opt-in wire client for validation. Execute the checked-in curl command in
 * place of a request, never retry a business write to collect evidence. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { recordLarkEvidence } from './lark-evidence'

const run = promisify(execFile)
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
type Parameter = {in:string;name:string;required?:boolean}
type Operation = {operationId:string;parameters:Parameter[];'x-mokelay-dsl-uuid':string;
  'x-mokelay-protocol-policy'?:string;'x-mokelay-service-policy'?:string;'x-mokelay-credential-kinds'?:string[]}
type Tls = {cert:string|Buffer;key:string|Buffer;ca:string|Buffer}
const successful = new Set<string>()
async function loadDocs(module: string) {
  const root=resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace','design',module,'tech-doc/api')
  const script=join(root,'dsl-calls.sh')
  const [spec,calls]=await Promise.all([readFile(join(root,'openapi.json')),readFile(script)])
  return { script, paths:JSON.parse(spec.toString()).paths as Record<string,Record<string,Operation>>,
    openapiSha256:hash(spec),callsSha256:hash(calls) }
}
const loaded=new Map<string,ReturnType<typeof loadDocs>>()
function documentedModules() {
  return ['messenger','tasks','calendar','docs'].filter(module=>process.env['LARK_'+module.toUpperCase()+'_DOCUMENTED']==='1')
}
const headerKey=(key:string)=>({
  'x-csrf-token':'LARK_CSRF_TOKEN',origin:'LARK_ORIGIN','idempotency-key':'LARK_IDEMPOTENCY_KEY',
} as Record<string,string>)[key] ?? 'LARK_'+key.replaceAll('-','_').toUpperCase()

export async function documentedRequest(url:URL, init:RequestInit, tls?:Tls, downloadType?:'csv'|'attachment'):Promise<Response|undefined> {
  if (!documentedModules().length || url.hostname!=='127.0.0.1' || !url.port
      || url.protocol!==(tls?'https:':'http:') || !url.pathname.startsWith('/api/lark/')) return
  const docs=await Promise.all(documentedModules().map(module=>{
    if (!loaded.has(module)) loaded.set(module,loadDocs(module))
    return loaded.get(module)!
  }))
  const manifest=docs.find(d=>d.paths[url.pathname])
  if (!manifest) return
  const method=init.method?.toUpperCase()??'GET'
  const api=manifest.paths[url.pathname]?.[method.toLowerCase()]
  if (!api || successful.has(api['x-mokelay-dsl-uuid']) || !api['x-mokelay-dsl-uuid'] || !!api['x-mokelay-service-policy']!==!!tls) return
  const operationId=api.operationId
  const policy=api['x-mokelay-protocol-policy']
  // Explicit downloads only. The generated client deletes any error file.
  // Negative protocol checks need the raw HTTP body and use fetch directly.
  const csv=downloadType==='csv'
  const docsBinary = (operationId === 'docExportDownload' && policy === 'files.download') ||
    (operationId === 'docPublicImage' && policy === 'docs.image')
  const publicDocs = ['docLinkExchange','docPublicRead','docPublicImage'].includes(operationId)
  if (docsBinary && new Headers(init.headers).has('range')) return
  if ((policy==='messenger.members_csv' && !csv) || (policy==='files.download' && !docsBinary && downloadType!=='attachment')) return
  const headers=new Headers(init.headers)
  const params=api.parameters
  const allowed=new Set(['content-type','content-length','authorization','cookie',...params.filter(p=>p.in==='header').map(p=>p.name.toLowerCase())])
  // Browser fixtures include their write-only CSRF headers on reads.
  // GET commands generate only the documented account and Cookie headers.
  if (method==='GET' && headers.has('cookie') && !headers.has('authorization')) {
    allowed.add('x-csrf-token')
    allowed.add('origin')
  }
  if ([...headers.keys()].some(k=>!allowed.has(k))) return
  const env:NodeJS.ProcessEnv={PATH:process.env.PATH,LC_ALL:'C',NO_PROXY:'*',LARK_BASE_URL:url.origin}
  const bearer=headers.get('authorization')
  const cookie=headers.get('cookie')
  const kinds=api['x-mokelay-credential-kinds']??[]
  if (tls) {
    if (bearer || cookie) return
    env.LARK_SERVICE_BASE_URL=url.origin
  } else if (publicDocs) {
    if (bearer) return
    const cookies = cookie?.split(/;\s*/).filter(Boolean) ?? []
    if (operationId !== 'docLinkExchange') {
      const link = cookies.find(v=>v.startsWith('__Host-doc_link='))
      if (!link) return
      env.LARK_DOC_LINK_COOKIE = link
    }
    if (headers.has('x-account-context')) {
      const browser = cookies.find(v=>v.startsWith('__Host-auth_browser='))
      const account = cookies.find(v=>v.startsWith('__Host-auth_'+headers.get('x-account-context')+'='))
      if (!browser || !account || (method==='POST'&&!headers.has('x-csrf-token'))) return
      env.LARK_BROWSER_COOKIE=browser
      env.LARK_ACCOUNT_COOKIE=account
    }
  } else if (bearer) {
    if (!kinds.includes('bearer') || !bearer.startsWith('Bearer ') || cookie ||
        ['origin','x-csrf-token','x-account-context'].some(key=>headers.has(key))) return
    env.LARK_AUTH_MODE='bearer'
    env.LARK_NATIVE_ACCESS_TOKEN=bearer.slice(7)
  } else {
    if (!kinds.includes('cookie') || !cookie || !headers.has('x-account-context')) return
    const cookies=cookie.split(/;\s*/)
    const browser=cookies.find(v=>v.startsWith('__Host-auth_browser='))
    const account=cookies.find(v=>v.startsWith('__Host-auth_'+headers.get('x-account-context')+'='))
    if (!browser || !account || cookies.length!==2) return
    if (method!=='GET' && (!headers.has('origin') || !headers.has('x-csrf-token'))) return
    env.LARK_BROWSER_COOKIE=browser
    env.LARK_ACCOUNT_COOKIE=account
    env.LARK_AUTH_MODE='cookie'
  }
  for (const param of params) {
    if (param.in==='header') {
      const value=headers.get(param.name)
      if (value) env[headerKey(param.name.toLowerCase())]=value
      else if (param.required) return
    } else if (param.in==='query' && param.required && !url.searchParams.has(param.name)) return
  }
  for (const [name,value] of url.searchParams) {
    if (!value || !params.some(p=>p.in==='query' && p.name===name) || url.searchParams.getAll(name).length!==1) return
    env['LARK_QUERY_'+name.toUpperCase()]=value
  }
  let raw:Buffer|undefined, requestBody:unknown
  if (policy==='files.upload') {
    if (!(init.body instanceof Blob) && !(init.body instanceof Uint8Array)) return
    raw=Buffer.from(init.body instanceof Blob?new Uint8Array(await init.body.arrayBuffer()):init.body)
  } else if (method==='POST') {
    if (typeof init.body!=='string' || !headers.get('content-type')?.startsWith('application/json')) return
    try { requestBody=JSON.parse(init.body) } catch {return}
    raw=Buffer.from(init.body)
  } else if (init.body) return
  const temp=await mkdtemp(join(tmpdir(),'lark-documentation-'))
  try {
    const file=async (name:string, bytes:string|Buffer)=>{
      const path=join(temp,name)
      await writeFile(path,bytes,{mode:0o600,flag:'wx'})
      return path
    }
    if (tls) {
      env.LARK_SERVICE_KEY_FILE=await file('key.pem',tls.key)
      env.LARK_SERVICE_CERT_FILE=await file('peer.pem',tls.cert)
      env.LARK_SERVICE_CA_FILE=await file('ca.pem',tls.ca)
    }
    if (raw) env[policy==='files.upload'?'LARK_UPLOAD_FILE':'LARK_REQUEST_FILE']=await file('body',raw)
    env.LARK_RESPONSE_HEADERS=join(temp,'headers')
    const binary=docsBinary || policy==='files.download' || policy==='messenger.members_csv'
    const download=join(temp,'download')
    if (binary) env.LARK_DOWNLOAD_FILE=download
    env.HOME=temp
    let output:string, exit=0
    try {
      output=(await run('/bin/sh',[manifest.script,operationId],{env,maxBuffer:16*1024*1024,timeout:130000})).stdout
    } catch(error) {
      const err=error as {code:number;stdout:string}
      if (err.code!==1 || !err.stdout || binary) throw new Error('Generated client did not return an HTTP response for '+operationId+' (exit '+err.code+')')
      exit=err.code
      output=err.stdout
    }
    const headerText=await readFile(env.LARK_RESPONSE_HEADERS,'utf8')
    const lines=headerText.trim().split(/\r?\n\r?\n/).at(-1)!.split(/\r?\n/)
    const status=Number(lines.shift()?.match(/^HTTP\/\S+ (\d{3})/)?.[1])
    if (!Number.isInteger(status)) throw new Error('Missing curl status for '+operationId)
    const responseHeaders=new Headers()
    for(const line of lines) {
      const colon=line.indexOf(':')
      if(colon>0)responseHeaders.append(line.slice(0,colon),line.slice(colon+1).trim())
    }
    const bytes=binary?await readFile(download):Buffer.from(output)
    const body=binary?(csv?{csvBytes:Buffer.byteLength(bytes.toString().replace(/^\uFEFF/,'')),
      sha256:hash(Buffer.from(bytes.toString().replace(/^\uFEFF/,'')))}:{...(docsBinary?{bytes:bytes.byteLength,sha256:hash(bytes)}:{}),omitted:'Non-JSON response',contentType:responseHeaders.get('content-type')}):JSON.parse(output)
    if (!binary && (body.ok===true)!==(exit===0)) throw new Error('Documented exit status disagrees with JSON envelope for '+operationId)
    if (exit===0 && status>=200 && status<300) successful.add(api['x-mokelay-dsl-uuid'])
    recordLarkEvidence('documentation',{operationId,openapiSha256:manifest.openapiSha256,callsSha256:manifest.callsSha256,
      runtime:'checked-in dsl-calls.sh, real loopback HTTP'+(tls?' with mTLS':'')})
    recordLarkEvidence('http',{operationId,source:'generated-curl',request:{method,path:url.pathname,body:requestBody,
      query:Object.fromEntries(url.searchParams)},response:{status,body}})
    return new Response(new Uint8Array(bytes),{status,headers:responseHeaders})
  } finally {await rm(temp,{recursive:true,force:true})}
}

export const messengerFetch:typeof fetch = async (input,init) => {
  if (documentedModules().length && (typeof input==='string'||input instanceof URL)) {
    const response=await documentedRequest(new URL(String(input)),init??{})
    if (response) return response
  }
  return globalThis.fetch(input,init)
}
