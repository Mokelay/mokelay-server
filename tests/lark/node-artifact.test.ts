import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { hashPassword } from 'mokelay-server-core/utils/password'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { readFile, writeFile, mkdtemp, rm, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { startLarkWorker, stopLarkProcess } from '../helpers/lark-process'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'

const artifactAuthEnv = Object.fromEntries(['LARK_AUTH_SESSION_KEY_B64','LARK_AUTH_CURSOR_KEY_B64','LARK_AUTH_HINT_KEY_B64','LARK_AUTH_IDENTIFIER_KEY_B64','LARK_AUTH_LOOKUP_KEY_B64','LARK_AUTH_OTP_KEY_B64','LARK_AUTH_DELIVERY_KEY_B64','LARK_AUTH_RECOVERY_KEY_B64'].map(key => [key, randomBytes(32).toString('base64')]))
const artifactDeliveries:any[]=[]
const artifactVaultRecords=new Map<string,{tenant:string,secret:Buffer}>()
const artifactVaultTombstones=new Set<string>()
function base32Secret(bytes:Buffer){let bits=0,value=0,out='';for(const byte of bytes){value=(value<<8)|byte;bits+=8;while(bits>=5){bits-=5;out+='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[(value>>>bits)&31]}}return out}
function artifactTotp(secret:Buffer,step:number){const c=Buffer.alloc(8);c.writeBigUInt64BE(BigInt(step));const h=createHmac('sha1',secret).update(c).digest(),offset=h[19]!&15;return((h.readUInt32BE(offset)&0x7fffffff)%1000000).toString().padStart(6,'0')}
// Generate each proof when it is submitted. Reusing a precomputed previous
// step across password verification can become two steps old at a boundary.
const artifactTotpSteps=new WeakMap<Buffer,number>()
async function artifactFreshTotp(secret:Buffer){
 for(;;){
  const now=Date.now(),current=Math.floor(now/30000),step=Math.max(current,(artifactTotpSteps.get(secret)??-1)+1)
  if(step<=current+1){artifactTotpSteps.set(secret,step);return artifactTotp(secret,step)}
  await new Promise(done=>setTimeout(done,(step-1)*30000-now+10))
 }
}
const artifactVault=createHttpServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk)
  const input=JSON.parse(Buffer.concat(chunks).toString())
  if(req.url==='/delivery'&&req.headers.authorization==='Bearer artifact-delivery'){artifactDeliveries.push(input);res.writeHead(202,{'content-type':'application/json'});res.end(JSON.stringify({accepted:true,message_id:'artifact-security-'+input.event_key}));return}
  if(req.url==='/password-screen'&&req.headers.authorization==='Bearer artifact-vault'){
    expect(Object.keys(input).sort()).toEqual(['algorithm','prefix']);expect(input).toMatchObject({algorithm:'sha256',prefix:expect.stringMatching(/^[0-9a-f]{5}$/)})
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({...input,complete:true,catalog_version:'controlled-artifact-catalog',suffixes:[]}));return
  }
  if(req.headers.authorization==='Bearer artifact-vault'&&req.url==='/create'){
    if(artifactVaultTombstones.has(input.reference)||artifactVaultRecords.has(input.reference)||Date.parse(input.expires_at)<=Date.now()){res.writeHead(409);res.end('{}');return}
    const secret=randomBytes(20);artifactVaultRecords.set(input.reference,{tenant:input.tenant_id,secret})
    res.writeHead(201,{'content-type':'application/json'});res.end(JSON.stringify({reference:input.reference,tenant_id:input.tenant_id,created:true,otpauth_uri:`otpauth://totp/Mokelay:${input.account_label}?secret=${base32Secret(secret)}&issuer=Mokelay&algorithm=SHA1&digits=6&period=30`}));return
  }
  if(req.headers.authorization==='Bearer artifact-vault'&&req.url==='/delete'){
    const entry=artifactVaultRecords.get(input.reference);if(entry&&entry.tenant!==input.tenant_id){res.writeHead(403);res.end('{}');return}
    artifactVaultRecords.delete(input.reference);artifactVaultTombstones.add(input.reference);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({reference:input.reference,tenant_id:input.tenant_id,deleted:true}));return
  }
  const entry=artifactVaultRecords.get(input.reference)
  if(!entry||entry.tenant!==input.tenant_id||req.headers.authorization!=='Bearer artifact-vault'){res.writeHead(403);res.end('{}');return}
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({reference:input.reference,tenant_id:entry.tenant,secret_base64:entry.secret.toString('base64')}))
})
let db: Awaited<ReturnType<typeof createLarkTestDatabase>>, child: ChildProcess, base: string, serviceBase: string
async function assertArtifactJobData(jobId:string,kind:string,producer:string,expectedPayload:Record<string,unknown>){
  const [stored]=await db.admin`SELECT public_id,kind,state,payload,lease_owner,lease_token,lease_until,finished_at IS NOT NULL AS finished FROM feishu_admin.platform_job WHERE public_id=${jobId}`
  expect(stored).toMatchObject({public_id:jobId,kind,state:'succeeded',payload:expectedPayload,lease_owner:null,lease_token:null,lease_until:null,finished:true})
  const receipts=await db.admin`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt WHERE consumer=${kind} AND source_event_id LIKE ${jobId+':%'}`
  expect(receipts).toHaveLength(1);expect(receipts[0]!.result_hash).toMatch(/^[a-f0-9]{64}$/)
  recordLarkEvidence('database',{operationId:producer,job:stored,receipts,leaseReleased:true})
}

beforeAll(async () => {
  db = await createLarkTestDatabase()
  const listener = createServer()
  await new Promise<void>(done => listener.listen(0, '127.0.0.1', done))
  const port = (listener.address() as { port: number }).port
  await new Promise<void>(done => listener.close(() => done()))
  base = `http://127.0.0.1:${port}`
  const servicePortListener = createServer()
  await new Promise<void>(done => servicePortListener.listen(0, '127.0.0.1', done))
  const servicePort = (servicePortListener.address() as { port: number }).port
  await new Promise<void>(done => servicePortListener.close(() => done()))
  serviceBase = `https://127.0.0.1:${servicePort}`
  await new Promise<void>(done=>artifactVault.listen(0,'127.0.0.1',done))
  const env: NodeJS.ProcessEnv = { ...process.env, ...artifactAuthEnv, LARK_RUN_ROLE: 'web', LARK_PUBLIC_ORIGINS: base, NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port), LARK_AUTH_CSRF_KEY_B64: randomBytes(32).toString('base64'), LARK_AUTH_VAULT_RESOLVE_URL:`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}/resolve`,LARK_AUTH_VAULT_API_TOKEN:'artifact-vault' }
  env.LARK_SERVICE_PORT = String(servicePort)
  env.LARK_AUTH_QR_AUTHORIZE_URL='https://frontend.example.test/auth/qr/authorize'
  const nativePath=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')).http.find((e:any)=>e.origin.operationId==='NATIVE_AUTH_AUTHORIZE').path
  env.LARK_AUTH_NATIVE_AUTHORIZE_URL='https://auth.example.test'+nativePath
  env.LARK_AUTH_NATIVE_CLIENTS=JSON.stringify([{client_id:'mokelay.ios',platform:'ios',redirect_uris:['https://app.example.test/oauth/callback?fixed=1']}])
  env.LARK_AUTH_DELIVERY_URL=`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}/delivery`;env.LARK_AUTH_DELIVERY_API_TOKEN='artifact-delivery'
  env.LARK_AUTH_VAULT_CREATE_URL=`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}/create`
  env.LARK_AUTH_PASSWORD_SCREEN_URL=`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}/password-screen`;env.LARK_AUTH_PASSWORD_SCREEN_API_TOKEN='artifact-vault'
  // Intentionally no source asset override: exercise Nitro's packaged raw asset reader.
  delete env.LARK_ASSET_DIR
  child = spawn(process.execPath, ['.output/server/index.mjs'], { env, stdio: 'ignore' })
  // Release preflight belongs to process startup, outside the unchanged request
  // budget. Parallel suites may need more than ten seconds to compile the assets.
  const startupDeadline = Date.now() + 45_000
  while (Date.now() < startupDeadline) {
    if (child.exitCode !== null) throw new Error('Packaged Node server exited before becoming ready')
    try { if ((await fetch(base + '/health')).ok) return } catch { /* Startup only. */ }
    await new Promise(done => setTimeout(done, 100))
  }
  throw new Error('Packaged Node server did not become ready')
}, 120_000)

afterAll(async () => {
  if (child && child.exitCode === null) {
    const stopped = new Promise<void>(done => child.once('exit', () => done()))
    child.kill('SIGTERM'); await stopped
  }
  if (db) await db.close()
  artifactVault.closeAllConnections();await new Promise<void>(done=>artifactVault.close(()=>done()))
})

it('LARK-NODE-001: packaged Web executes the same DSL and bundled dependencies against real PostgreSQL', async () => {
  const response = await fetch(base + '/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1')
  const body = await response.json()
  expect(body, JSON.stringify(body)).toMatchObject({ ok: true, data: { registration_regions: ['CN'] } })
  expect(body.data.csrf_token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(response.headers.get('set-cookie')).toContain('__Host-auth_browser=')
  expect((await db.admin`SELECT count(*)::int AS count FROM feishu_admin.browser_session`)[0]!.count).toBe(1)
  const agreements = await (await fetch(base + '/api/lark/275a2aeb-3aea-5e07-90a8-1547920fdde2')).json()
  expect(agreements).toEqual({ ok: true, data: { items: [], next_cursor: null } })
})

it('LARK-NODE-004: packaged Web authenticates the browser and commits cancellation with audit', async () => {
  const bootstrap = await fetch(base + '/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1')
  const binding = await bootstrap.json(), cookie = bootstrap.headers.get('set-cookie')!.split(';')[0]!
  const [browser] = await db.admin`SELECT id FROM feishu_admin.browser_session ORDER BY id DESC LIMIT 1`
  const [flow] = await db.admin`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at)
    VALUES (${browser!.id},'login','/',now()+interval '10 minutes') RETURNING public_id`
  const response = await fetch(base + '/api/lark/40a4716c-0fef-5ad0-b1a1-29f9641e4088', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: base, 'x-csrf-token': binding.data.csrf_token, 'idempotency-key': 'artifact-cancel-0001' },
    body: JSON.stringify({ flow_id: flow!.public_id }),
  })
  expect(await response.json()).toEqual({ ok: true, data: { result: 'completed', resource_id: null, next_action: null } })
  expect((await db.admin`SELECT state FROM feishu_admin.auth_flow WHERE public_id=${flow!.public_id}`)[0]!.state).toBe('cancelled')
  expect((await db.admin`SELECT event_type,request_id FROM feishu_admin.auth_event WHERE flow_public_id=${flow!.public_id}`)).toEqual([{ event_type: 'flow.cancelled', request_id: response.headers.get('x-request-id') }])
})

it('LARK-NODE-006: enabling service DSL without TLS credentials leaves packaged Web unready', async () => {
  const listener = createServer(); await new Promise<void>(done => listener.listen(0, '127.0.0.1', done))
  const port = (listener.address() as { port: number }).port; await new Promise<void>(done => listener.close(() => done()))
  const env: NodeJS.ProcessEnv = { ...process.env, ...artifactAuthEnv, LARK_RUN_ROLE: 'web', LARK_AUTH_CSRF_KEY_B64: randomBytes(32).toString('base64'), LARK_PUBLIC_ORIGINS: base, NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port) }
  delete env.LARK_ASSET_DIR; delete env.LARK_SERVICE_TLS_KEY
  const invalid = spawn(process.execPath, ['.output/server/index.mjs'], { env, stdio: 'ignore' })
  try {
    let response: Response | undefined, body: any
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      expect(invalid.exitCode).toBeNull()
      try { response = await fetch(`http://127.0.0.1:${port}/health`); body = await response.json(); if (body.state === 'failed') break } catch { /* Socket startup only. */ }
      await new Promise(done => setTimeout(done, 100))
    }
    expect(response?.status).toBe(503); expect(body).toEqual({ ok: false, service: 'mokelay-server', state: 'failed' })
    expect((await fetch(`http://127.0.0.1:${port}/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1`)).status).toBe(503)
    recordLarkEvidence('worker', { role: 'web', fault: 'missing mandatory service TLS credential', readiness: body.state })
  } finally { await stopLarkProcess(invalid) }
}, 60000)
