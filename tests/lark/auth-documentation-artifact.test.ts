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

it('LARK-DOC-001: generated OpenAPI and curl commands match live GET, POST and JSON failure semantics', async () => {
  const directory = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace', 'design/auth/tech-doc/api')
  const specification = await readFile(resolve(directory, 'openapi.json'), 'utf8'), commands = await readFile(resolve(directory, 'dsl-calls.sh'), 'utf8')
  const spec = JSON.parse(specification), post = '/api/lark/40a4716c-0fef-5ad0-b1a1-29f9641e4088'
  const operation = spec.paths[post].post
  expect(operation.operationId).toBe('AUTH_FLOW_CANCEL')
  expect(operation.parameters.some((p: { in: string }) => p.in === 'path')).toBe(false)
  expect(operation.requestBody.content['application/json'].schema.required).toContain('flow_id')
  expect(operation.parameters.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(['Idempotency-Key', 'X-CSRF-Token', 'Origin']))
  const run = promisify(execFile), env = { ...process.env, LARK_BASE_URL: base }
  const listed = await run('sh', [resolve(directory, 'dsl-calls.sh'), 'AGREEMENTS_LIST'], { env })
  expect(JSON.parse(listed.stdout)).toEqual({ ok: true, data: { items: [], next_cursor: null } })
  recordLarkEvidence('http', { source: 'generated-curl', operationId: 'AGREEMENTS_LIST', request: { method: 'GET', path: '/api/lark/275a2aeb-3aea-5e07-90a8-1547920fdde2' }, response: { status: 200, body: JSON.parse(listed.stdout) } })
  const generatedBootstrap = await run('sh', [resolve(directory, 'dsl-calls.sh'), 'AUTH_BOOTSTRAP'], { env })
  const generatedBinding = JSON.parse(generatedBootstrap.stdout)
  expect(generatedBinding).toMatchObject({ ok: true, data: { csrf_token: expect.any(String) } })
  expect(generatedBinding.data.available_methods).toEqual(['phone_otp', 'email_otp', 'password', 'qr'])
  recordLarkEvidence('http', { source: 'generated-curl', operationId: 'AUTH_BOOTSTRAP', request: { method: 'GET', path: '/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1' }, response: { status: 200, body: generatedBinding } })
  recordLarkEvidence('documentation', { operationIds: ['AUTH_BOOTSTRAP', 'AGREEMENTS_LIST'], openapiSha256: createHash('sha256').update(specification).digest('hex'), callsSha256: createHash('sha256').update(commands).digest('hex') })
  const bootstrap = await fetch(base + '/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1')
  const binding = await bootstrap.json(), cookie = bootstrap.headers.get('set-cookie')!.split(';')[0]!
  const [browser] = await db.admin`SELECT id FROM feishu_admin.browser_session ORDER BY id DESC LIMIT 1`
  const [flow] = await db.admin`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at)
    VALUES (${browser!.id},'login','/',now()+interval '10 minutes') RETURNING public_id`
  const input = { flow_id: flow!.public_id }
  const credentials = { ...env, LARK_BROWSER_COOKIE: cookie, LARK_CSRF_TOKEN: binding.data.csrf_token, LARK_ORIGIN: base,
    LARK_IDEMPOTENCY_KEY: 'generated-curl-cancel-0001', LARK_REQUEST_JSON: JSON.stringify(input) }
  const cancelled = await run('sh', [resolve(directory, 'dsl-calls.sh'), 'AUTH_FLOW_CANCEL'], { env: credentials })
  expect(JSON.parse(cancelled.stdout)).toEqual({ ok: true, data: { result: 'completed', resource_id: null, next_action: null } })
  recordLarkEvidence('http', { source: 'generated-curl', request: { method: 'POST', path: post, body: input }, response: { status: 200, body: JSON.parse(cancelled.stdout) } })
  try {
    await run('sh', [resolve(directory, 'dsl-calls.sh'), 'AUTH_FLOW_CANCEL'], { env: { ...credentials, LARK_CSRF_TOKEN: 'x'.repeat(43) } })
    throw new Error('Generated command accepted a rejected business request')
  } catch (error) {
    const rejected = error as { code: number, stdout: string }
    expect(rejected.code).toBe(1)
    expect(JSON.parse(rejected.stdout)).toMatchObject({ ok: false, error: { code: 'CSRF_INVALID' } })
    recordLarkEvidence('http', { source: 'generated-curl', request: { method: 'POST', path: post }, response: { status: 200, body: JSON.parse(rejected.stdout) } })
  }
  recordLarkEvidence('documentation', { operationId: operation.operationId, openapiSha256: createHash('sha256').update(specification).digest('hex'), callsSha256: createHash('sha256').update(commands).digest('hex') })
})

it('LARK-DOC-002: generated Auth flow, QR query and account mutation commands execute against packaged Web', async () => {
  const directory = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace', 'design/auth/tech-doc/api')
  const run = promisify(execFile), bootstrap = await fetch(base + '/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1')
  const binding = await bootstrap.json(), cookie = bootstrap.headers.get('set-cookie')!.split(';')[0]!
  const env = { ...process.env, LARK_BASE_URL: base, LARK_BROWSER_COOKIE: cookie, LARK_CSRF_TOKEN: binding.data.csrf_token, LARK_ORIGIN: base }
  async function command(name: string, path: string, extra: Record<string,string>, method = 'POST') {
    const output = await run('sh', [resolve(directory, 'dsl-calls.sh'), name], { env: { ...env, ...extra } })
    const body = JSON.parse(output.stdout); expect(body, output.stdout).toMatchObject({ ok: true })
    recordLarkEvidence('http', { source: 'generated-curl', operationId: name, request: { method, path }, response: { status: 200, body } })
    return body.data
  }
  const flow = await command('AUTH_FLOW_CREATE', '/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f', { LARK_REQUEST_JSON: JSON.stringify({ intent:'login',return_path:'/docs' }), LARK_IDEMPOTENCY_KEY:randomUUID() })
  const [row] = await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${flow.flow_id}`
  const [qr] = await db.admin`INSERT INTO feishu_admin.qr_login_challenge(flow_id,scan_secret_hash,expires_at) VALUES (${row!.id},${randomUUID()},now()+interval '2 minutes') RETURNING public_id`
  const state = await command('QR_STATUS', '/api/lark/87ad4666-38ea-5b4f-a3c1-214520ccba50', { LARK_QUERY_CHALLENGE_ID: qr!.public_id }, 'GET')
  expect(state.status).toBe('issued')
  await command('QR_CANCEL','/api/lark/3876a649-d58a-580b-91b4-e9edf90c7bae',{LARK_REQUEST_JSON:JSON.stringify({challenge_id:qr!.public_id}),LARK_IDEMPOTENCY_KEY:randomUUID()})
  const [tenant] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'packaged auth') RETURNING id`
  const [member] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${tenant!.id},${randomUUID()},'member','active') RETURNING id`
  const [account] = await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${tenant!.id},${member!.id},'active') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${tenant!.id},${account!.id},'password',${randomUUID()},'enabled','fixture-existing-password-proof',now())`
  const secret = randomBytes(32).toString('base64url')
  const [session] = await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at)
    VALUES (${tenant!.id},${member!.id},${account!.id},${row!.browser_session_id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING public_id`
  await command('NOTIFICATION_PREFERENCES','/api/lark/4f599fd3-9759-5389-a8cc-933fd973e07f',{LARK_ACCOUNT_COOKIE:`__Host-auth_${session!.public_id}=${secret}`,LARK_X_ACCOUNT_CONTEXT:session!.public_id,LARK_REQUEST_JSON:JSON.stringify({marketing_enabled:false,expected_version:1}),LARK_IDEMPOTENCY_KEY:randomUUID()})
  const spec = JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8'))
  expect(spec.paths['/api/lark/87ad4666-38ea-5b4f-a3c1-214520ccba50'].get.parameters).toContainEqual(expect.objectContaining({name:'challenge_id',in:'query',required:true}))
  recordLarkEvidence('documentation',{operationIds:['AUTH_FLOW_CREATE','QR_STATUS','QR_CANCEL','NOTIFICATION_PREFERENCES'],openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
})

it('LARK-DOC-003: generated agreement confirmation command preserves body migration and real evidence', async () => {
  const directory = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace', 'design/auth/tech-doc/api')
  const run = promisify(execFile), bootstrap = await fetch(base + '/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1')
  const binding = await bootstrap.json(), cookie = bootstrap.headers.get('set-cookie')!.split(';')[0]!
  const env = { ...process.env, LARK_BASE_URL: base, LARK_BROWSER_COOKIE: cookie, LARK_CSRF_TOKEN: binding.data.csrf_token, LARK_ORIGIN: base }
  const created = await run('sh', [resolve(directory, 'dsl-calls.sh'), 'AUTH_FLOW_CREATE'], { env: { ...env, LARK_IDEMPOTENCY_KEY: randomUUID(), LARK_REQUEST_JSON: JSON.stringify({ intent: 'register', return_path: '/' }) } })
  const flow = JSON.parse(created.stdout).data
  const [agreement] = await db.admin`INSERT INTO feishu_admin.agreement_version(code,version,content_url,content_sha256,published_at) VALUES ('terms',${randomUUID()},'https://legal.example.test/terms',${'a'.repeat(64)},now()) RETURNING public_id`
  const body = { flow_id: flow.flow_id, agreement_ids: [agreement!.public_id], purpose: 'register', accepted: true }
  const output = await run('sh', [resolve(directory, 'dsl-calls.sh'), 'AGREEMENT_CONSENT'], { env: { ...env, LARK_IDEMPOTENCY_KEY: randomUUID(), LARK_REQUEST_JSON: JSON.stringify(body) } })
  const result = JSON.parse(output.stdout); expect(result).toMatchObject({ ok: true, data: { consent_ids: [expect.any(String)] } })
  expect(await db.admin`SELECT public_id FROM feishu_admin.auth_consent WHERE public_id=${result.data.consent_ids[0]}`).toHaveLength(1)
  const path = '/api/lark/901ffddd-3ef1-5d55-8ebb-422a3029d393', spec = JSON.parse(await readFile(resolve(directory, 'openapi.json'), 'utf8'))
  expect(spec.paths[path].post.requestBody.content['application/json'].schema.required).toContain('flow_id')
  recordLarkEvidence('http', { source: 'generated-curl', operationId: 'AGREEMENT_CONSENT', request: { method: 'POST', path, body }, response: { status: 200, body: result } })
  recordLarkEvidence('documentation', { operationIds: ['AGREEMENT_CONSENT'], openapiSha256: createHash('sha256').update(await readFile(resolve(directory, 'openapi.json'))).digest('hex'), callsSha256: createHash('sha256').update(await readFile(resolve(directory, 'dsl-calls.sh'))).digest('hex') })
})


it('LARK-DOC-004: generated OTP commands run through packaged Web and Worker to a real status response', async () => {
  const directory = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace', 'design/auth/tech-doc/api'), run = promisify(execFile)
  let deliveries = 0, otpCode = ''
  const provider = createHttpServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    const payload = JSON.parse(Buffer.concat(chunks).toString()); deliveries++
    expect(payload.message.variables.code).toMatch(/^[0-9]{6}$/); otpCode = payload.message.variables.code
    res.writeHead(202, { 'content-type': 'application/json' }); res.end(JSON.stringify({ accepted: true, message_id: 'artifact-delivery-' + payload.event_key }))
  })
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done))
  const bootstrap = await fetch(base + '/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'), binding = await bootstrap.json(), cookie = bootstrap.headers.get('set-cookie')!.split(';')[0]!
  const env = { ...process.env, LARK_BASE_URL: base, LARK_BROWSER_COOKIE: cookie, LARK_CSRF_TOKEN: binding.data.csrf_token, LARK_ORIGIN: base }
  async function command(name: string, path: string, extra: Record<string,string>, method = 'POST') {
    const response = await run('sh', [resolve(directory, 'dsl-calls.sh'), name], { env: { ...env, ...extra } }), body = JSON.parse(response.stdout)
    expect(body, response.stdout).toMatchObject({ ok: true }); recordLarkEvidence('http', { source: 'generated-curl', operationId: name, request: { method, path }, response: { status: 200, body } }); return body.data
  }
  let worker: ChildProcess | undefined
  try {
    const flow = await command('AUTH_FLOW_CREATE', '/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f', { LARK_REQUEST_JSON: JSON.stringify({ intent: 'login', return_path: '/' }), LARK_IDEMPOTENCY_KEY: randomUUID() })
    const sent = await command('AUTH_OTP_SEND', '/api/lark/0efd61e6-cc56-5985-a2fe-e227995d2404', { LARK_REQUEST_JSON: JSON.stringify({ flow_id: flow.flow_id, identifier: { kind: 'email', value: 'Artifact@example.test' }, purpose: 'login' }), LARK_IDEMPOTENCY_KEY: randomUUID() })
    expect(sent.status).toBe('pending'); expect(deliveries).toBe(0)
    // Bind this command's durable Job before the Worker creates scheduled Jobs.
    const deliveryRows=await db.admin`SELECT d.public_id FROM feishu_admin.auth_delivery d JOIN feishu_admin.auth_challenge c ON c.id=d.challenge_id WHERE c.public_id=${sent.challenge_id}`
    expect(deliveryRows).toHaveLength(1);const delivery=deliveryRows[0]!
    const queuedJobs=await db.admin`SELECT public_id,kind,state,payload FROM feishu_admin.platform_job WHERE kind='auth.delivery' AND payload->>'delivery_id'=${delivery.public_id}`
    expect(queuedJobs).toHaveLength(1);const targetJob=queuedJobs[0]!
    expect(targetJob).toMatchObject({kind:'auth.delivery',state:'pending',payload:{delivery_id:delivery.public_id}})
    const started = await startLarkWorker({ ...process.env, ...artifactAuthEnv, LARK_ASSET_DIR: '', LARK_WORKER_DATABASE_URL: db.workerUrl, LARK_AUTH_DELIVERY_URL: `http://127.0.0.1:${(provider.address() as { port: number }).port}/send` }); worker = started.child
    recordLarkEvidence('worker', { kind: 'auth.delivery', phase: 'startup', startupMs: started.startupMs })
    let job: Record<string, unknown> | undefined
    for (let i = 0; i < 150; i++) { expect(worker.exitCode).toBeNull(); job = (await db.admin`SELECT public_id,kind,state,attempts FROM feishu_admin.platform_job WHERE public_id=${targetJob.public_id}`)[0]; if (job?.state === 'succeeded' || job?.state === 'dead') break; await new Promise(done => setTimeout(done, 100)) }
    expect(job?.state).toBe('succeeded'); expect(deliveries).toBe(1)
    const status = await command('AUTH_OTP_STATUS', '/api/lark/87556647-928f-52fe-a428-acca757618a1', { LARK_QUERY_FLOW_ID: flow.flow_id, LARK_QUERY_CHALLENGE_ID: sent.challenge_id }, 'GET')
    expect(status).toMatchObject({ status: 'sent', sent_at: expect.any(String), masked_destination: 'A***@example.test' })
    const proof = await command('AUTH_OTP_VERIFY', '/api/lark/e0b256de-e8ad-5681-809e-8d3cc3ae5a2b', { LARK_REQUEST_JSON: JSON.stringify({ flow_id: flow.flow_id, challenge_id: sent.challenge_id, code: otpCode }), LARK_IDEMPOTENCY_KEY: randomUUID() })
    expect(proof).toMatchObject({ state: 'channel_verified', next_action: 'CREATE_OR_JOIN', target_account_id: null })
    const accounts = await command('AUTH_ACCOUNTS', '/api/lark/d48bdd3e-6dc0-5ac0-aec3-b81e38333f84', { LARK_QUERY_FLOW_ID: flow.flow_id }, 'GET')
    expect(accounts).toEqual({ accounts: [] })
    expect(job?.public_id).toBe(targetJob.public_id);expect(delivery).toBeDefined()
    await assertArtifactJobData(String(job!.public_id),'auth.delivery','AUTH_OTP_SEND',{delivery_id:delivery!.public_id})
    recordLarkEvidence('worker', { ...job, runtime: 'packaged Web + Worker', producer: 'AUTH_OTP_SEND', statusOperation: 'AUTH_OTP_STATUS', receipts: await db.admin`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt WHERE consumer='auth.delivery'` })
    recordLarkEvidence('documentation', { operationIds: ['AUTH_OTP_SEND','AUTH_OTP_STATUS','AUTH_OTP_VERIFY','AUTH_ACCOUNTS'], openapiSha256: createHash('sha256').update(await readFile(resolve(directory, 'openapi.json'))).digest('hex'), callsSha256: createHash('sha256').update(await readFile(resolve(directory, 'dsl-calls.sh'))).digest('hex') })
  } finally {
    if (worker) await stopLarkProcess(worker)
    provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done()))
  }
}, 75000)

it('LARK-DOC-005: generated password and selection commands execute Argon2id and current policy in packaged Web',async()=>{
  const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),run=promisify(execFile)
  const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),cookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
  const env={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:cookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
  async function command(operation:string,path:string,input:unknown){const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operation],{env:{...env,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(input)}});const body=JSON.parse(output.stdout);expect(body,output.stdout).toMatchObject({ok:true});recordLarkEvidence('http',{source:'generated-curl',operationId:operation,request:{method:'POST',path,body:input},response:{status:200,body}});return body.data}
  const flow=await command('AUTH_FLOW_CREATE','/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f',{intent:'login',return_path:'/docs'})
  const[stored]=await db.admin`SELECT id FROM feishu_admin.auth_flow WHERE public_id=${flow.flow_id}`
  const value='artifact-password-'+randomUUID()+'@example.test',password=' Artifact 密码 with spaces ',hash=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+value).digest('base64url')
  const[identifier]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${Buffer.from('fixture')},'lark.auth.identifier') RETURNING id`
  const accounts:string[]=[]
  for(let i=0;i<2;i++){
    const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Password document test') RETURNING id`
    const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Document test','active') RETURNING id`
    const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`;accounts.push(a!.public_id)
    await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${identifier!.id},now(),now(),${stored!.id})`
    await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${hash},now())`
  }
  const proved=await command('AUTH_PASSWORD_VERIFY','/api/lark/f8a2a825-97e4-56e3-a5d7-418f7cfaf5d5',{flow_id:flow.flow_id,identifier:{kind:'email',value},password});expect(proved.next_action).toBe('SELECT_ACCOUNT')
  const selected=await command('AUTH_ACCOUNT_SELECT','/api/lark/0a2335cc-a256-5a4a-a492-511d6cd5ebe9',{flow_id:flow.flow_id,account_id:accounts[1]});expect(selected).toMatchObject({target_account_id:accounts[1],next_action:'COMPLETE'})
  expect(await db.admin`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id IN (SELECT target_account_id FROM feishu_admin.auth_flow_account WHERE flow_id=${stored!.id})`).toHaveLength(0)
  recordLarkEvidence('documentation',{operationIds:['AUTH_PASSWORD_VERIFY','AUTH_ACCOUNT_SELECT'],openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
})

it('LARK-DOC-006: generated MFA command consumes a vault-backed TOTP through packaged Web',async()=>{
  const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),run=promisify(execFile)
  const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),cookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
  const[browser]=await db.admin`SELECT id FROM feishu_admin.browser_session ORDER BY id DESC LIMIT 1`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'MFA document test') RETURNING id`
  const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'MFA document test','active') RETURNING id`
  const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status,mfa_enabled) VALUES (${t!.id},${m!.id},'active',true) RETURNING id,public_id`
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('fixture')},'lark.auth.identifier') RETURNING id`
  const[f]=await db.admin`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at,first_factor_method,first_factor_at,proved_identifier_id,state,next_action) VALUES (${browser!.id},'login','/',now()+interval '10 minutes','password',now(),${i!.id},'channel_verified','SELECT_ACCOUNT') RETURNING id,public_id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${f!.id})`
  await db.admin`INSERT INTO feishu_admin.auth_flow_account(flow_id,target_tenant_id,target_account_id,proof_method,auth_version,verified_at,expires_at) VALUES (${f!.id},${t!.id},${a!.id},'password',1,now(),now()+interval '5 minutes')`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled','fixture-first-proof',now())`
  const reference='vault://lark/auth/totp/'+randomUUID(),secret=randomBytes(20);artifactVaultRecords.set(reference,{tenant:t!.id,secret})
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${t!.id},${a!.id},'totp',${randomUUID()},'enabled',${reference},now())`
  const env={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:cookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
  async function command(operation:string,path:string,input:unknown){const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operation],{env:{...env,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(input)}});const body=JSON.parse(output.stdout);expect(body,output.stdout).toMatchObject({ok:true});recordLarkEvidence('http',{source:'generated-curl',operationId:operation,request:{method:'POST',path,body:input},response:{status:200,body}});return body.data}
  expect(await command('AUTH_ACCOUNT_SELECT','/api/lark/0a2335cc-a256-5a4a-a492-511d6cd5ebe9',{flow_id:f!.public_id,account_id:a!.public_id})).toMatchObject({next_action:'VERIFY_MFA'})
  const step=Math.floor(Date.now()/30000),counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(step));const hash=createHmac('sha1',secret).update(counter).digest(),offset=hash[19]!&15,value=((hash.readUInt32BE(offset)&0x7fffffff)%1000000).toString().padStart(6,'0')
  expect(await command('AUTH_MFA_VERIFY','/api/lark/37fbcb7c-d585-5d9a-9f56-2504f92495af',{flow_id:f!.public_id,method:'totp',value})).toMatchObject({next_action:'COMPLETE'})
  expect((await db.admin`SELECT last_used_step FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${a!.id} AND kind='totp'`)[0]?.last_used_step).toBe(String(step))
  expect(await db.admin`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${a!.id}`).toHaveLength(0)
  recordLarkEvidence('documentation',{operationId:'AUTH_MFA_VERIFY',openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
})

it('LARK-DOC-007: generated initial-password command follows real OTP proof and supports later password verification',async()=>{
  const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),run=promisify(execFile)
  const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),cookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
  const env={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:cookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
  async function command(operation:string,path:string,input:unknown){const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operation],{env:{...env,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(input)}});const body=JSON.parse(output.stdout);expect(body,output.stdout).toMatchObject({ok:true});recordLarkEvidence('http',{source:'generated-curl',operationId:operation,request:{method:'POST',path,body:input},response:{status:200,body}});return body.data}
  const flow=await command('AUTH_FLOW_CREATE','/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f',{intent:'login',return_path:'/'})
  const[f]=await db.admin`SELECT id FROM feishu_admin.auth_flow WHERE public_id=${flow.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Initial password document test') RETURNING id`
  const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Document test','active') RETURNING id`
  const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const value='initial-'+randomUUID()+'@example.test',digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+value).digest('base64url')
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${Buffer.from('fixture')},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${f!.id})`
  const challenge=randomUUID(),code='529183',otpDigest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_OTP_KEY_B64!,'base64')).update(`auth.otp.v1:${challenge}:login:${code}`).digest('base64url')
  await db.admin`INSERT INTO feishu_admin.auth_challenge(public_id,flow_id,identifier_id,purpose,code_digest,key_ref,status,sent_at,resend_after,expires_at) VALUES (${challenge},${f!.id},${i!.id},'login',${otpDigest},'lark.auth.otp','sent',now(),now()+interval '60 seconds',now()+interval '5 minutes')`
  expect(await command('AUTH_OTP_VERIFY','/api/lark/e0b256de-e8ad-5681-809e-8d3cc3ae5a2b',{flow_id:flow.flow_id,challenge_id:challenge,code})).toMatchObject({next_action:'SELECT_ACCOUNT'})
  expect(await command('AUTH_ACCOUNT_SELECT','/api/lark/0a2335cc-a256-5a4a-a492-511d6cd5ebe9',{flow_id:flow.flow_id,account_id:a!.public_id})).toMatchObject({next_action:'SET_PASSWORD'})
  const password='  First document password 👋  '
  expect(await command('PASSWORD_INITIAL','/api/lark/7d9511a8-54ee-55c0-a2fd-4fab8fee3c3a',{flow_id:flow.flow_id,new_password:password})).toMatchObject({next_action:'COMPLETE'})
  const fresh=await command('AUTH_FLOW_CREATE','/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f',{intent:'login',return_path:'/'})
  expect(await command('AUTH_PASSWORD_VERIFY','/api/lark/f8a2a825-97e4-56e3-a5d7-418f7cfaf5d5',{flow_id:fresh.flow_id,identifier:{kind:'email',value},password})).toMatchObject({next_action:'COMPLETE',target_account_id:a!.public_id})
  expect(await db.admin`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${a!.id}`).toHaveLength(0)
  recordLarkEvidence('documentation',{operationId:'PASSWORD_INITIAL',openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
})

it('LARK-DOC-008: generated enrollment commands activate codes and packaged Worker cleans cancelled vault references',async()=>{
  const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),run=promisify(execFile)
  const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),cookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
  const env={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:cookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
  const paths:Record<string,string>={MFA_ENROLL_START:'2325a201-b014-52e2-8f63-375a425ecca6',MFA_ENROLL_CANCEL:'2709b5b3-e1e6-5eb6-9afa-fccff8bf7a42',MFA_ENROLL_CONFIRM:'06c2a9da-61bc-565e-b729-12759c0b55bc',MFA_FLOW_CODES_REGENERATE:'0a603c76-5af7-5185-be31-36062f6c1cd3',MFA_CODES_ACK:'3196b223-4155-5c98-8f98-fbdd33afb972'}
  async function command(operation:string,input:unknown){const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operation],{env:{...env,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(input)}});const body=JSON.parse(output.stdout);expect(body,output.stdout).toMatchObject({ok:true});recordLarkEvidence('http',{source:'generated-curl',operationId:operation,request:{method:'POST',path:'/api/lark/'+paths[operation],body:input},response:{status:200,body}});return body.data}
  const[b]=await db.admin`SELECT id FROM feishu_admin.browser_session ORDER BY id DESC LIMIT 1`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Enrollment document test') RETURNING id`
  const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Document test','active') RETURNING id`
  const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status,mfa_enabled) VALUES (${t!.id},${m!.id},'active',true) RETURNING id,public_id`
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('fixture')},'lark.auth.identifier') RETURNING id`
  const[f]=await db.admin`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at,first_factor_method,first_factor_at,proved_identifier_id,state,next_action,target_account_id,target_tenant_id) VALUES (${b!.id},'login','/',now()+interval '10 minutes','password',now(),${i!.id},'account_selected','ENROLL_MFA',${a!.id},${t!.id}) RETURNING id,public_id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${f!.id})`
  await db.admin`INSERT INTO feishu_admin.auth_flow_account(flow_id,target_tenant_id,target_account_id,proof_method,auth_version,verified_at,expires_at) VALUES (${f!.id},${t!.id},${a!.id},'password',1,now(),now()+interval '5 minutes')`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled','fixture-verified-first-factor',now())`
  await db.admin`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,status,sent_at,resend_after,expires_at,consumed_at) VALUES (${f!.id},${i!.id},'login','fixture','lark.auth.otp','consumed',now(),now()+interval '60 seconds',now()+interval '5 minutes',now())`
  const flow_id=f!.public_id,first=await command('MFA_ENROLL_START',{flow_id});expect(first.otpauth_uri).toContain('otpauth://totp/')
  expect(await command('MFA_ENROLL_CANCEL',{flow_id,enrollment_id:first.enrollment_id})).toMatchObject({result:'completed'})
  const[job]=await db.admin`SELECT public_id FROM feishu_admin.platform_job WHERE kind='auth.vault_cleanup' AND tenant_id=${t!.id} AND available_at<=now() ORDER BY id DESC LIMIT 1`
  const listener=createServer();await new Promise<void>(done=>listener.listen(0,'127.0.0.1',done));const port=(listener.address() as {port:number}).port;await new Promise<void>(done=>listener.close(()=>done()))
  const workerEnv:NodeJS.ProcessEnv={...process.env,NITRO_HOST:'127.0.0.1',NITRO_PORT:String(port),LARK_RUN_ROLE:'worker',LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_AUTH_VAULT_DELETE_URL:`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}/delete`,LARK_AUTH_VAULT_API_TOKEN:'artifact-vault'};delete workerEnv.LARK_ASSET_DIR
  const worker=spawn(process.execPath,['.output/server/index.mjs'],{env:workerEnv,stdio:'ignore'})
  try{
    // Compilation of the whole release is process startup. Preserve the ten
    // second job-completion budget after the actual Worker becomes ready.
    let ready=false;const startupDeadline=Date.now()+45000
    while(Date.now()<startupDeadline){
      if(worker.exitCode!==null)throw new Error('Vault cleanup Worker exited during startup')
      try{if((await fetch(`http://127.0.0.1:${port}/health`)).ok){ready=true;break}}catch{/* Startup only. */}
      await new Promise(done=>setTimeout(done,100))
    }
    expect(ready).toBe(true)
    let state:string|undefined;for(let attempt=0;attempt<100;attempt++){state=(await db.admin`SELECT state FROM feishu_admin.platform_job WHERE public_id=${job!.public_id}`)[0]?.state;if(state==='succeeded'||state==='dead')break;if(worker.exitCode!==null)throw new Error('Vault cleanup Worker exited');await new Promise(done=>setTimeout(done,100))}
    expect(state).toBe('succeeded');expect(artifactVaultRecords.has('vault://lark/auth/totp/'+first.enrollment_id)).toBe(false)
    recordLarkEvidence('worker',{kind:'auth.vault_cleanup',runtime:'packaged Node Worker',jobId:job!.public_id,state})
    recordLarkEvidence('worker',{kind:'auth.vault_cleanup',runtime:'packaged Web + Worker',producer:'MFA_ENROLL_CANCEL',jobId:job!.public_id,state})
    await assertArtifactJobData(String(job!.public_id),'auth.vault_cleanup','MFA_ENROLL_CANCEL',{credential_id:first.enrollment_id})
  }finally{if(worker.exitCode===null){const stopped=new Promise<void>(done=>worker.once('exit',()=>done()));worker.kill('SIGTERM');await stopped}}
  const e=await command('MFA_ENROLL_START',{flow_id}),secret=artifactVaultRecords.get('vault://lark/auth/totp/'+e.enrollment_id)!.secret,step=Math.floor(Date.now()/30000)
  const firstCodes=await command('MFA_ENROLL_CONFIRM',{flow_id,enrollment_id:e.enrollment_id,totp_code:artifactTotp(secret,step)});expect(firstCodes.codes).toHaveLength(10)
  const nextCodes=await command('MFA_FLOW_CODES_REGENERATE',{flow_id,totp_code:artifactTotp(secret,step+1)});expect(nextCodes.codes).toHaveLength(10);expect(nextCodes.batch_id).not.toBe(firstCodes.batch_id)
  expect(await command('MFA_CODES_ACK',{flow_id,batch_id:nextCodes.batch_id,saved:true})).toMatchObject({next_action:'COMPLETE'})
  for(const operationId of Object.keys(paths))recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
},75000)

it('LARK-DOC-009: generated session commands carry issued cookies through refresh, contexts, devices and revoke with packaged cleanup Worker',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),headersDirectory=await mkdtemp(resolve(tmpdir(),'lark-cookie-headers-'))
 let ordinal=0,worker:ChildProcess|undefined
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const [path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any]
  const method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headersPath=resolve(headersDirectory,String(++ordinal)),output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headersPath,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout)
  expect(result,output.stdout).toMatchObject({ok:true});expect((await stat(headersPath)).mode&0o777).toBe(0o600)
  const cookie=(await readFile(headersPath,'utf8')).match(/^set-cookie:\s*([^;\r\n]+)/im)?.[1]
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  return{data:result.data,cookie}
 }
 try{
  const flow=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/docs'}),[f]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${flow.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Session artifact tenant') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Artifact session member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Artifact session password with enough entropy!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2}),digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce)
  cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const ciphertext=Buffer.concat([cipher.update(email),cipher.final()]),encoded=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),ciphertext]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${encoded},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${f!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`
  expect((await command('AUTH_PASSWORD_VERIFY',{flow_id:flow.data.flow_id,identifier:{kind:'email',value:email},password})).data.next_action).toBe('COMPLETE')
  const signed=await command('AUTH_COMPLETE',{flow_id:flow.data.flow_id});expect(signed.cookie).toMatch(/^__Host-auth_[0-9a-f-]{36}=[A-Za-z0-9_-]{43}$/)
  env.LARK_ACCOUNT_COOKIE=signed.cookie;env.LARK_X_ACCOUNT_CONTEXT=signed.data.context_id
  const refreshed=await command('SESSION_REFRESH',{});expect(refreshed.cookie).not.toBe(signed.cookie);env.LARK_ACCOUNT_COOKIE=refreshed.cookie
  expect((await command('SESSION_CONTEXTS')).data.contexts.map((x:any)=>x.context_id)).toEqual([signed.data.context_id])
  expect((await command('DEVICES_LIST')).data.items).toEqual([expect.objectContaining({context_id:signed.data.context_id,state:'active',is_current:true})])
  const[job]=await db.admin`SELECT public_id FROM feishu_admin.platform_job WHERE kind='auth.refresh_cleanup' AND tenant_id=${t!.id}`
  const listener=createServer();await new Promise<void>(done=>listener.listen(0,'127.0.0.1',done));const port=(listener.address() as {port:number}).port;await new Promise<void>(done=>listener.close(()=>done()))
  const providerBase=`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}`
  const workerEnv:NodeJS.ProcessEnv={...process.env,...artifactAuthEnv,NITRO_HOST:'127.0.0.1',NITRO_PORT:String(port),LARK_RUN_ROLE:'worker',LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_AUTH_DELIVERY_URL:providerBase+'/delivery',LARK_AUTH_DELIVERY_API_TOKEN:'artifact-delivery',LARK_AUTH_VAULT_DELETE_URL:providerBase+'/delete',LARK_AUTH_VAULT_API_TOKEN:'artifact-vault'};delete workerEnv.LARK_ASSET_DIR
  worker=(await startLarkWorker(workerEnv)).child
  let state:string|undefined;for(let attempt=0;attempt<160;attempt++){
   state=(await db.admin`SELECT state FROM feishu_admin.platform_job WHERE public_id=${job!.public_id}`)[0]?.state
   if(state==='succeeded'||state==='dead')break;if(worker.exitCode!==null)throw new Error('Session cleanup Worker exited');await new Promise(done=>setTimeout(done,100))
  }
  expect(state).toBe('succeeded');expect((await db.admin`SELECT successor_ciphertext,successor_key_ref FROM feishu_admin.session_refresh_token WHERE session_id=(SELECT id FROM feishu_admin.login_session WHERE public_id=${signed.data.context_id}) AND generation=1`)[0]).toEqual({successor_ciphertext:null,successor_key_ref:null})
  recordLarkEvidence('worker',{kind:'auth.refresh_cleanup',runtime:'packaged Web + Worker',producer:'SESSION_REFRESH',jobId:job!.public_id,state})
  const revoked=await command('SESSION_REVOKE',{scope:'current_account'});expect(revoked.data.result).toBe('completed');expect(revoked.cookie).toBe('__Host-auth_'+signed.data.context_id+'=')
  expect((await command('SESSION_CONTEXTS')).data.contexts).toEqual([])
  recordLarkEvidence('database',{sessions:await db.admin`SELECT public_id,generation,revoked_reason FROM feishu_admin.login_session WHERE tenant_account_id=${a!.id}`,jobs:await db.admin`SELECT kind,state FROM feishu_admin.platform_job WHERE tenant_id=${t!.id}`})
 }finally{
  if(worker&&worker.exitCode===null){const stopped=new Promise<void>(done=>worker!.once('exit',()=>done()));worker.kill('SIGTERM');await stopped}
  await rm(headersDirectory,{recursive:true,force:true})
 }
},90000)

it('LARK-DOC-010: generated security and grant commands change and reset passwords with real OTP and packaged notification Worker',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 const deliveries:any[]=[],provider=createHttpServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;const message=JSON.parse(raw);deliveries.push(message);res.writeHead(202,{'content-type':'application/json'});res.end(JSON.stringify({accepted:true,message_id:'controlled-security-'+message.event_key}))})
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));let worker:ChildProcess|undefined,ordinal=0
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  return{data:result.data,cookie:(await readFile(headerFile,'utf8')).match(/^set-cookie:\s*([^;\r\n]+)/im)?.[1]}
 }
 try{
  const first=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/auth'}),[flow]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Account security docs') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Security docs member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Original document test password!',nextPassword='Changed document test password!',finalPassword='Reset document test password!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${flow!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`
  await command('AUTH_PASSWORD_VERIFY',{flow_id:first.data.flow_id,identifier:{kind:'email',value:email},password});const session=await command('AUTH_COMPLETE',{flow_id:first.data.flow_id});env.LARK_ACCOUNT_COOKIE=session.cookie;env.LARK_X_ACCOUNT_CONTEXT=session.data.context_id
  const overview=await command('ACCOUNT_SECURITY_GET');expect(overview.data).toMatchObject({password_set:true,credential_version:1,notification_preference_version:1,account_id:a!.public_id});expect(overview.data.email_masked).toContain('*')
  const workerEnv:NodeJS.ProcessEnv={...process.env,...artifactAuthEnv,NITRO_HOST:'127.0.0.1',NITRO_PORT:'0',LARK_RUN_ROLE:'worker',LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_AUTH_DELIVERY_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/delivery`,LARK_AUTH_VAULT_DELETE_URL:`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}/delete`,LARK_AUTH_VAULT_API_TOKEN:'artifact-vault'};delete workerEnv.LARK_ASSET_DIR
  worker=(await startLarkWorker(workerEnv)).child
  async function notification(producer:string,number:number){
   let rows:any[]=[];for(let n=0;n<150;n++){expect(worker!.exitCode).toBeNull();rows=await db.admin`SELECT j.public_id,j.state FROM feishu_admin.platform_job j JOIN feishu_admin.auth_delivery d ON d.public_id::text=j.payload->>'delivery_id' WHERE d.target_tenant_id=${t!.id} AND d.kind='password_changed' ORDER BY j.id`;if(rows.length===number&&rows.every(r=>r.state==='succeeded'))break;await new Promise(done=>setTimeout(done,100))}
   expect(rows).toHaveLength(number);expect(rows.every(r=>r.state==='succeeded')).toBe(true);recordLarkEvidence('worker',{kind:'auth.delivery',runtime:'packaged Web + Worker',producer,jobId:rows.at(-1).public_id,state:'succeeded'})
  }
  const stepUp=await command('AUTH_FLOW_CREATE',{intent:'step_up',return_path:'/auth'});await command('AUTH_PASSWORD_VERIFY',{flow_id:stepUp.data.flow_id,identifier:{kind:'email',value:email},password})
  const parameters={current_password:password,new_password:nextPassword,expected_credential_version:1},grant=await command('AUTH_GRANT_CREATE',{flow_id:stepUp.data.flow_id,purpose:'password_change',operation_input:{operation_id:'ACCOUNT_PASSWORD_CHANGE',path_parameters:{},parameters}})
  const changed=await command('ACCOUNT_PASSWORD_CHANGE',{...parameters,proof:{grant_id:grant.data.grant_id,grant_secret:grant.data.grant_secret}});expect(changed.cookie).toBe('__Host-auth_'+session.data.context_id+'=');expect(changed.data.next_action).toBe('ENTER_OTP');await notification('ACCOUNT_PASSWORD_CHANGE',1)
  delete env.LARK_ACCOUNT_COOKIE;delete env.LARK_X_ACCOUNT_CONTEXT
  const resetFlow=await command('AUTH_FLOW_CREATE',{intent:'reset',return_path:'/auth'}),challenge=await command('AUTH_OTP_SEND',{flow_id:resetFlow.data.flow_id,identifier:{kind:'email',value:email},purpose:'reset'})
  let otp:string|undefined;for(let n=0;n<150;n++){otp=deliveries.find(d=>d.message.destination===email&&d.message.template==='otp')?.message.variables.code;if(otp&&(await db.admin`SELECT status FROM feishu_admin.auth_challenge WHERE public_id=${challenge.data.challenge_id}`)[0]?.status==='sent')break;await new Promise(done=>setTimeout(done,100))}
  expect(otp).toMatch(/^[0-9]{6}$/);await command('AUTH_OTP_VERIFY',{flow_id:resetFlow.data.flow_id,challenge_id:challenge.data.challenge_id,code:otp})
  await command('AUTH_ACCOUNT_SELECT',{flow_id:resetFlow.data.flow_id,account_id:a!.public_id})
  const resetParameters={flow_id:resetFlow.data.flow_id,account_id:a!.public_id,new_password:finalPassword},resetGrant=await command('AUTH_GRANT_CREATE',{flow_id:resetFlow.data.flow_id,purpose:'password_reset',operation_input:{operation_id:'PASSWORD_RESET',path_parameters:{},parameters:resetParameters}})
  const reset=await command('PASSWORD_RESET',{...resetParameters,proof:{grant_id:resetGrant.data.grant_id,grant_secret:resetGrant.data.grant_secret}});expect(reset.cookie).toBeUndefined();expect(reset.data.next_action).toBe('ENTER_OTP');await notification('PASSWORD_RESET',2)
  const login=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/docs'});expect((await command('AUTH_PASSWORD_VERIFY',{flow_id:login.data.flow_id,identifier:{kind:'email',value:email},password:finalPassword})).data.next_action).toBe('COMPLETE')
  expect((await db.admin`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${a!.id}`)[0]?.auth_version).toBe('3');expect(await db.admin`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${a!.id} AND revoked_at IS NULL`).toHaveLength(0)
  recordLarkEvidence('database',{credentials:await db.admin`SELECT status,version FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${a!.id} ORDER BY id`,grants:await db.admin`SELECT purpose,consumed_at IS NOT NULL AS consumed FROM feishu_admin.auth_grant WHERE target_account_id=${a!.id} ORDER BY id`})
 }finally{
  if(worker&&worker.exitCode===null){const stopped=new Promise<void>(done=>worker!.once('exit',()=>done()));worker.kill('SIGTERM');await stopped}
  provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));await rm(privateDirectory,{recursive:true,force:true})
 }
},90000)

it('LARK-DOC-011: generated MFA management commands rotate and acknowledge codes then disable MFA with packaged cleanup and notification Workers',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 let worker:ChildProcess|undefined,ordinal=0
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  return{data:result.data,cookie:(await readFile(headerFile,'utf8')).match(/^set-cookie:\s*([^;\r\n]+)/im)?.[1]}
 }
 try{
  const first=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/auth'}),[flow]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'MFA management docs') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'MFA management member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Original document test password!',nextPassword='Changed document test password!',finalPassword='Reset document test password!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${flow!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`
  const secret=randomBytes(20),reference='vault://lark/auth/totp/'+randomUUID();artifactVaultRecords.set(reference,{tenant:t!.id,secret})
  const[c]=await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${t!.id},${a!.id},'totp',${randomUUID()},'enabled',${reference},now()) RETURNING public_id`
  await db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a!.id}`
  let lastStep=0,recoveryCode:string|undefined;async function mfa(flowId:string){if(recoveryCode)return command('AUTH_MFA_VERIFY',{flow_id:flowId,method:'recovery_code',value:recoveryCode});lastStep=Math.max(Math.floor(Date.now()/30000),lastStep+1);return command('AUTH_MFA_VERIFY',{flow_id:flowId,method:'totp',value:artifactTotp(secret,lastStep)})}
  await command('AUTH_PASSWORD_VERIFY',{flow_id:first.data.flow_id,identifier:{kind:'email',value:email},password});await mfa(first.data.flow_id)
  const session=await command('AUTH_COMPLETE',{flow_id:first.data.flow_id});env.LARK_ACCOUNT_COOKIE=session.cookie;env.LARK_X_ACCOUNT_CONTEXT=session.data.context_id
  const providerBase=`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}`,workerEnv:NodeJS.ProcessEnv={...process.env,...artifactAuthEnv,NITRO_HOST:'127.0.0.1',NITRO_PORT:'0',LARK_RUN_ROLE:'worker',LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_AUTH_DELIVERY_URL:providerBase+'/delivery',LARK_AUTH_DELIVERY_API_TOKEN:'artifact-delivery',LARK_AUTH_VAULT_DELETE_URL:providerBase+'/delete',LARK_AUTH_VAULT_API_TOKEN:'artifact-vault'};delete workerEnv.LARK_ASSET_DIR
  worker=(await startLarkWorker(workerEnv)).child
  async function grant(operationId:string){const f=await command('AUTH_FLOW_CREATE',{intent:'step_up',return_path:'/auth'});await command('AUTH_PASSWORD_VERIFY',{flow_id:f.data.flow_id,identifier:{kind:'email',value:email},password});await mfa(f.data.flow_id);const g=await command('AUTH_GRANT_CREATE',{flow_id:f.data.flow_id,purpose:'mfa_manage',operation_input:{operation_id:operationId,path_parameters:{},parameters:{}}});return{proof:{grant_id:g.data.grant_id,grant_secret:g.data.grant_secret}}}
  async function notified(producer:string,number:number){
   let rows:any[]=[];for(let n=0;n<150;n++){expect(worker!.exitCode).toBeNull();rows=await db.admin`SELECT j.public_id,j.state FROM feishu_admin.platform_job j JOIN feishu_admin.auth_delivery d ON d.public_id::text=j.payload->>'delivery_id' WHERE d.target_tenant_id=${t!.id} AND d.kind='mfa_changed' ORDER BY j.id`;if(rows.length===number&&rows.every(r=>r.state==='succeeded'))break;await new Promise(done=>setTimeout(done,100))}
   expect(rows).toHaveLength(number);expect(rows.every(r=>r.state==='succeeded')).toBe(true);recordLarkEvidence('worker',{kind:'auth.delivery',runtime:'packaged Web + Worker',producer,jobId:rows.at(-1).public_id,state:'succeeded'})
  }
  const codes=await command('MFA_CODES_REGENERATE',await grant('MFA_CODES_REGENERATE'));expect(codes.data.codes).toHaveLength(10);expect(codes.data.requires_acknowledgement).toBe(true);await notified('MFA_CODES_REGENERATE',1);recoveryCode=codes.data.codes[0]
  await command('ACCOUNT_CODES_ACK',{batch_id:codes.data.batch_id,saved:true});expect((await db.admin`SELECT recovery_codes_acknowledged_at FROM feishu_admin.tenant_account WHERE id=${a!.id}`)[0]?.recovery_codes_acknowledged_at).toBeInstanceOf(Date)
  const disabled=await command('MFA_DISABLE',await grant('MFA_DISABLE'));expect(disabled.cookie).toBe('__Host-auth_'+session.data.context_id+'=');expect(disabled.data.next_action).toBe('ENTER_OTP');await notified('MFA_DISABLE',2)
  let cleanup:any;for(let n=0;n<150;n++){cleanup=(await db.admin`SELECT public_id,state FROM feishu_admin.platform_job WHERE kind='auth.vault_cleanup' AND payload->>'credential_id'=${c!.public_id}`)[0];if(cleanup?.state==='succeeded')break;expect(worker!.exitCode).toBeNull();await new Promise(done=>setTimeout(done,100))}
  expect(cleanup?.state).toBe('succeeded');expect(artifactVaultRecords.has(reference)).toBe(false);expect(artifactVaultTombstones.has(reference)).toBe(true);recordLarkEvidence('worker',{kind:'auth.vault_cleanup',runtime:'packaged Web + Worker',producer:'MFA_DISABLE',jobId:cleanup.public_id,state:'succeeded'})
  expect((await db.admin`SELECT mfa_enabled,auth_version FROM feishu_admin.tenant_account WHERE id=${a!.id}`)[0]).toEqual({mfa_enabled:false,auth_version:'2'})
  expect(await db.admin`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${a!.id} AND revoked_at IS NULL`).toHaveLength(0)
  recordLarkEvidence('database',{factors:await db.admin`SELECT kind,status FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${a!.id} ORDER BY id`,codes:await db.admin`SELECT batch_id,count(*)::int AS count,bool_and(revoked_at IS NOT NULL) AS revoked FROM feishu_admin.mfa_recovery_code WHERE tenant_account_id=${a!.id} GROUP BY batch_id`})
 }finally{
  if(worker&&worker.exitCode===null){const stopped=new Promise<void>(done=>worker!.once('exit',()=>done()));worker.kill('SIGTERM');await stopped}
  await rm(privateDirectory,{recursive:true,force:true})
 }
},90000)

it('LARK-DOC-012: generated flow-resume query reports current proof and terminal state without creating a session',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 let ordinal=0
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  return{data:result.data,cookie:(await readFile(headerFile,'utf8')).match(/^set-cookie:\s*([^;\r\n]+)/im)?.[1]}
 }
 try{
  const first=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/auth'}),[flow]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'MFA management docs') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'MFA management member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Original document test password!',nextPassword='Changed document test password!',finalPassword='Reset document test password!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${flow!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`
  const initial=await command('AUTH_FLOW_GET',undefined,{LARK_QUERY_FLOW_ID:first.data.flow_id});expect(initial.data).toMatchObject({flow_id:first.data.flow_id,target_account_id:null})
  await command('AUTH_PASSWORD_VERIFY',{flow_id:first.data.flow_id,identifier:{kind:'email',value:email},password})
  const before=await db.admin`SELECT state,next_action,row_version FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`,resumed=await command('AUTH_FLOW_GET',undefined,{LARK_QUERY_FLOW_ID:first.data.flow_id});expect(resumed.data).toMatchObject({next_action:'COMPLETE',target_account_id:a!.public_id});expect(resumed.cookie).toBeUndefined()
  expect(await db.admin`SELECT state,next_action,row_version FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`).toEqual(before)
  await command('AUTH_FLOW_CANCEL',{flow_id:first.data.flow_id});expect((await command('AUTH_FLOW_GET',undefined,{LARK_QUERY_FLOW_ID:first.data.flow_id})).data.state).toBe('cancelled')
  expect(await db.admin`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${a!.id}`).toHaveLength(0)
  recordLarkEvidence('database',{flow:await db.admin`SELECT public_id,state,next_action,row_version FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`})
 }finally{await rm(privateDirectory,{recursive:true,force:true})}
},90000)

it('LARK-DOC-013: generated binding command preserves actor proof, renews cookies and delivers old-channel notice through packaged Worker',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 let ordinal=0,worker:ChildProcess|undefined
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  const cookies=[...(await readFile(headerFile,'utf8')).matchAll(/^set-cookie:\s*([^;\r\n]+)/gim)].map(m=>m[1]!);return{data:result.data,cookie:cookies[0],cookies}
 }
 try{
  const first=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/auth'}),[flow]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'MFA management docs') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'MFA management member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Original document test password!',nextPassword='Changed document test password!',finalPassword='Reset document test password!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${flow!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`
  await command('AUTH_PASSWORD_VERIFY',{flow_id:first.data.flow_id,identifier:{kind:'email',value:email},password})
  const session=await command('AUTH_COMPLETE',{flow_id:first.data.flow_id});env.LARK_ACCOUNT_COOKIE=session.cookie;env.LARK_X_ACCOUNT_CONTEXT=session.data.context_id
  const providerBase=`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}`,workerEnv:NodeJS.ProcessEnv={...process.env,...artifactAuthEnv,NITRO_HOST:'127.0.0.1',NITRO_PORT:'0',LARK_RUN_ROLE:'worker',LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_AUTH_DELIVERY_URL:providerBase+'/delivery',LARK_AUTH_DELIVERY_API_TOKEN:'artifact-delivery'};delete workerEnv.LARK_ASSET_DIR
  worker=(await startLarkWorker(workerEnv)).child
  const next=await command('AUTH_FLOW_CREATE',{intent:'change_binding',return_path:'/auth'});await command('AUTH_PASSWORD_VERIFY',{flow_id:next.data.flow_id,identifier:{kind:'email',value:email},password})
  const newEmail=randomUUID()+'@example.test',sent=await command('AUTH_OTP_SEND',{flow_id:next.data.flow_id,identifier:{kind:'email',value:newEmail},purpose:'change_binding'})
  let otp:any;for(let n=0;n<150;n++){expect(worker.exitCode).toBeNull();otp=artifactDeliveries.find(d=>d.message?.variables?.code&&JSON.stringify(d).includes(newEmail));if(otp)break;await new Promise(done=>setTimeout(done,100))}
  expect(otp?.message.variables.code).toMatch(/^[0-9]{6}$/)
  await command('AUTH_OTP_VERIFY',{flow_id:next.data.flow_id,challenge_id:sent.data.challenge_id,code:otp.message.variables.code})
  const parameters={flow_id:next.data.flow_id,new_identifier:{kind:'email',value:newEmail},new_challenge_id:sent.data.challenge_id,sync_member_contact:false},g=await command('AUTH_GRANT_CREATE',{flow_id:next.data.flow_id,purpose:'binding_change',operation_input:{operation_id:'BINDING_CHANGE',path_parameters:{},parameters}})
  const changed=await command('BINDING_CHANGE',{...parameters,proof:{grant_id:g.data.grant_id,grant_secret:g.data.grant_secret}});expect(changed.data.account_id).toBe(a!.public_id);expect(changed.data.context_id).not.toBe(session.data.context_id);expect(changed.cookies).toHaveLength(2);expect(changed.cookies[0]).toBe('__Host-auth_'+session.data.context_id+'=');expect(changed.cookies[1]).toMatch(new RegExp('^__Host-auth_'+changed.data.context_id+'=[A-Za-z0-9_-]{43}$'))
  env.LARK_ACCOUNT_COOKIE=changed.cookies[1];env.LARK_X_ACCOUNT_CONTEXT=changed.data.context_id;const overview=await command('ACCOUNT_SECURITY_GET');expect(overview.data.email_masked).toEqual(expect.any(String))
  let notice:any;for(let n=0;n<150;n++){expect(worker.exitCode).toBeNull();notice=(await db.admin`SELECT j.public_id,j.state,d.event_key AS delivery_event_key FROM feishu_admin.platform_job j JOIN feishu_admin.auth_delivery d ON d.public_id::text=j.payload->>'delivery_id' WHERE d.target_tenant_id=${t!.id} AND d.kind='binding_changed'`)[0];if(notice?.state==='succeeded')break;await new Promise(done=>setTimeout(done,100))}
  expect(notice?.state).toBe('succeeded');const delivered=artifactDeliveries.find(d=>d.event_key===notice.delivery_event_key);expect(JSON.stringify(delivered)).toContain(email);expect(JSON.stringify(delivered)).not.toContain(newEmail)
  recordLarkEvidence('worker',{kind:'auth.delivery',runtime:'packaged Web + Worker',producer:'BINDING_CHANGE',jobId:notice.public_id,state:'succeeded'})
  expect((await db.admin`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${a!.id}`)[0]?.auth_version).toBe('2');expect(await db.admin`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${a!.id} AND revoked_at IS NULL`).toHaveLength(1)
  recordLarkEvidence('database',{sessions:await db.admin`SELECT public_id,auth_version,revoked_reason FROM feishu_admin.login_session WHERE tenant_account_id=${a!.id} ORDER BY id`,bindings:await db.admin`SELECT identifier_id,revoked_at FROM feishu_admin.tenant_account_identifier WHERE tenant_account_id=${a!.id} ORDER BY id`})
 }finally{if(worker&&worker.exitCode===null){const stopped=new Promise<void>(done=>worker!.once('exit',()=>done()));worker.kill('SIGTERM');await stopped}await rm(privateDirectory,{recursive:true,force:true})}
},90000)

it('LARK-DOC-014: generated administrator calls use real password and TOTP, register a verified recovery administrator and restrict only the selected account',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 let ordinal=0
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  const cookies=[...(await readFile(headerFile,'utf8')).matchAll(/^set-cookie:\s*([^;\r\n]+)/gim)].map(m=>m[1]!);return{data:result.data,cookie:cookies[0],cookies}
 }
 try{
  const first=await command('AUTH_FLOW_CREATE',{intent:'admin',return_path:'/admin'}),[flow]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Administration docs') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Administration member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Original document test password!',nextPassword='Changed document test password!',finalPassword='Reset document test password!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${flow!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`
  const[scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${t!.id},'Administration docs','all') RETURNING id`,[role]=await db.admin`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${t!.id},${randomUUID()},'Security administrator') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.admin_assignment(tenant_id,member_id,role_id) VALUES (${t!.id},${m!.id},${role!.id})`
  await db.admin`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${t!.id},${role!.id},id,${scope!.id} FROM feishu_admin.permission WHERE code IN ('auth.policy.read','auth.recovery_admin.manage','auth.account.restrict')`
  const secret=randomBytes(20),reference='vault://lark/auth/totp/'+randomUUID();artifactVaultRecords.set(reference,{tenant:t!.id,secret})
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${t!.id},${a!.id},'totp',${randomUUID()},'enabled',${reference},now()-interval '1 minute')`
  await db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a!.id}`
  await command('AUTH_PASSWORD_VERIFY',{flow_id:first.data.flow_id,identifier:{kind:'email',value:email},password})
  await command('AUTH_MFA_VERIFY',{flow_id:first.data.flow_id,method:'totp',value:await artifactFreshTotp(secret)})
  const session=await command('AUTH_COMPLETE',{flow_id:first.data.flow_id});expect(session.data.auth_level).toBe('admin_mfa');env.LARK_ACCOUNT_COOKIE=session.cookie;env.LARK_X_ACCOUNT_CONTEXT=session.data.context_id
  const effective=await command('ADMIN_EFFECTIVE_POLICY',undefined,{LARK_QUERY_ACCOUNT_ID:a!.public_id});expect(effective.data).toMatchObject({account_id:a!.public_id,matched_version_ids:[]})
  expect((await command('ADMIN_RECOVERY_ADMINS')).data).toEqual({account_ids:[],accounts:[]})
  async function grant(operationId:string,purpose:string,parameters:unknown,path_parameters:unknown={}){const f=await command('AUTH_FLOW_CREATE',{intent:'step_up',return_path:'/admin'});await command('AUTH_PASSWORD_VERIFY',{flow_id:f.data.flow_id,identifier:{kind:'email',value:email},password});await command('AUTH_MFA_VERIFY',{flow_id:f.data.flow_id,method:'totp',value:await artifactFreshTotp(secret)});const g=await command('AUTH_GRANT_CREATE',{flow_id:f.data.flow_id,purpose,operation_input:{operation_id:operationId,path_parameters,parameters}});return{grant_id:g.data.grant_id,grant_secret:g.data.grant_secret}}
  const registration={account_id:a!.public_id,verification_flow_id:first.data.flow_id},proof=await grant('ADMIN_RECOVERY_ADMIN_REGISTER','recovery_admin_manage',registration)
  expect((await command('ADMIN_RECOVERY_ADMIN_REGISTER',{...registration,proof})).data).toMatchObject({result:'completed',resource_id:a!.public_id})
  expect((await command('ADMIN_RECOVERY_ADMINS')).data).toEqual({account_ids:[a!.public_id],accounts:[{account_id:a!.public_id,usable:true,reason_code:null}]})
  const[targetMember]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Restriction target','active') RETURNING id`,[target]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${targetMember!.id},'active') RETURNING id,public_id`
  const parameters={action:'lock',reason:'Documented administrative restriction',expected_version:1},restrictionProof=await grant('ADMIN_ACCOUNT_RESTRICT','account_restrict',parameters,{account_id:target!.public_id})
  expect((await command('ADMIN_ACCOUNT_RESTRICT',{account_id:target!.public_id,...parameters,proof:restrictionProof})).data).toMatchObject({result:'completed',resource_id:target!.public_id})
  expect((await db.admin`SELECT status,auth_version FROM feishu_admin.tenant_account WHERE id=${target!.id}`)[0]).toEqual({status:'locked',auth_version:'2'})
  const audit=await db.admin`SELECT actor_member_id,action,object_key FROM feishu_admin.audit_event WHERE tenant_id=${t!.id} ORDER BY id`;expect(audit.filter(r=>!['auth.mfa.verified','auth.session.revoked'].includes(r.action)).map(r=>r.action)).toEqual(['auth.recovery_admin.registered','auth.account.restricted']);expect(audit.some(r=>r.action==='auth.mfa.verified')).toBe(true);recordLarkEvidence('database',{audit})
 }finally{await rm(privateDirectory,{recursive:true,force:true})}
},90000)

it('LARK-DOC-015: generated registration calls create a tenant through packaged Web and Worker and finish password and TOTP onboarding',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 let ordinal=0,worker:ChildProcess|undefined
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  const cookies=[...(await readFile(headerFile,'utf8')).matchAll(/^set-cookie:\s*([^;\r\n]+)/gim)].map(m=>m[1]!);return{data:result.data,cookie:cookies[0],cookies}
 }
 try{
  for(const code of ['terms','privacy'])await db.admin`INSERT INTO feishu_admin.agreement_version(code,version,content_url,content_sha256,published_at) VALUES (${code},${randomUUID()},'https://legal.example.test/onboarding',${'a'.repeat(64)},now())`
  const agreements=await db.admin`SELECT public_id FROM (SELECT public_id,code,ROW_NUMBER() OVER(PARTITION BY code ORDER BY published_at DESC,id DESC) AS position FROM feishu_admin.agreement_version WHERE locale='zh-CN' AND code IN ('terms','privacy') AND published_at<=now()) AS current_agreements WHERE position=1 ORDER BY code`
  const first=await command('AUTH_FLOW_CREATE',{intent:'register',return_path:'/admin'}),consent=await command('AGREEMENT_CONSENT',{flow_id:first.data.flow_id,purpose:'register',accepted:true,agreement_ids:agreements.map(r=>r.public_id)})
  const providerBase=`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}`,workerEnv:NodeJS.ProcessEnv={...process.env,...artifactAuthEnv,NITRO_HOST:'127.0.0.1',NITRO_PORT:'0',LARK_RUN_ROLE:'worker',LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_AUTH_DELIVERY_URL:providerBase+'/delivery',LARK_AUTH_DELIVERY_API_TOKEN:'artifact-delivery'};delete workerEnv.LARK_ASSET_DIR
  worker=(await startLarkWorker(workerEnv)).child
  const phone='+86139'+Math.floor(Math.random()*1e8).toString().padStart(8,'0'),sent=await command('AUTH_OTP_SEND',{flow_id:first.data.flow_id,identifier:{kind:'phone',value:phone},purpose:'register',consent_ids:consent.data.consent_ids})
  let otp:any;for(let n=0;n<150;n++){expect(worker.exitCode).toBeNull();otp=artifactDeliveries.find(d=>d.message?.variables?.code&&JSON.stringify(d).includes(phone));if(otp)break;await new Promise(done=>setTimeout(done,100))}
  expect(otp?.message.variables.code).toMatch(/^[0-9]{6}$/)
  await command('AUTH_OTP_VERIFY',{flow_id:first.data.flow_id,challenge_id:sent.data.challenge_id,code:otp.message.variables.code})
  const created=await command('ONBOARDING_TENANT_CREATE',{flow_id:first.data.flow_id,tenant_name:'文档注册企业',owner_name:'文档创建人',consent_ids:consent.data.consent_ids})
  expect(created.data.flow.next_action).toBe('SET_PASSWORD');expect(created.cookies).toHaveLength(0)
  const password='Document registration initial password!';expect((await command('PASSWORD_INITIAL',{flow_id:first.data.flow_id,new_password:password})).data.next_action).toBe('ENROLL_MFA')
  const enrollment=await command('MFA_ENROLL_START',{flow_id:first.data.flow_id}),secret=artifactVaultRecords.get('vault://lark/auth/totp/'+enrollment.data.enrollment_id)!.secret,step=Math.floor(Date.now()/30000)
  const confirmed=await command('MFA_ENROLL_CONFIRM',{flow_id:first.data.flow_id,enrollment_id:enrollment.data.enrollment_id,totp_code:artifactTotp(secret,step)})
  expect(confirmed.data.codes).toHaveLength(10);expect(confirmed.cookies).toHaveLength(0)
  await command('MFA_CODES_ACK',{flow_id:first.data.flow_id,batch_id:confirmed.data.batch_id,saved:true})
  const session=await command('AUTH_COMPLETE',{flow_id:first.data.flow_id});expect(session.data).toMatchObject({account_id:created.data.account_id,tenant_id:created.data.tenant_id,auth_level:'mfa'})
  env.LARK_ACCOUNT_COOKIE=session.cookie;env.LARK_X_ACCOUNT_CONTEXT=session.data.context_id;await command('ACCOUNT_SECURITY_GET')
  const [tenant]=await db.admin`SELECT id FROM feishu_admin.tenant WHERE public_id=${created.data.tenant_id}`
  expect(await db.admin`SELECT id FROM feishu_admin.tenant_owner WHERE tenant_id=${tenant!.id}`).toHaveLength(1)
  expect(await db.admin`SELECT id FROM feishu_admin.account_consent WHERE tenant_id=${tenant!.id}`).toHaveLength(2)
  const [job]=await db.admin`SELECT j.public_id,j.state FROM feishu_admin.platform_job j JOIN feishu_admin.auth_delivery d ON d.public_id::text=j.payload->>'delivery_id' JOIN feishu_admin.auth_challenge c ON c.id=d.challenge_id WHERE c.public_id=${sent.data.challenge_id}`
  expect(job!.state).toBe('succeeded');recordLarkEvidence('worker',{kind:'auth.delivery',runtime:'packaged Web + Worker',producer:'registration OTP',jobId:job!.public_id,state:'succeeded'})
  recordLarkEvidence('database',{tenant:await db.admin`SELECT public_id,name FROM feishu_admin.tenant WHERE id=${tenant!.id}`,consents:await db.admin`SELECT purpose,agreement_version_id FROM feishu_admin.account_consent WHERE tenant_id=${tenant!.id}`})
 }finally{if(worker&&worker.exitCode===null){const stopped=new Promise<void>(done=>worker!.once('exit',()=>done()));worker.kill('SIGTERM');await stopped}await rm(privateDirectory,{recursive:true,force:true})}
},90000)

it('LARK-DOC-016: generated invitation calls use packaged Web and Worker for scoped creation, approval, verified joining and revocation',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 let ordinal=0,worker:ChildProcess|undefined
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  const cookies=[...(await readFile(headerFile,'utf8')).matchAll(/^set-cookie:\s*([^;\r\n]+)/gim)].map(m=>m[1]!);return{data:result.data,cookie:cookies[0],cookies}
 }
 try{
  const first=await command('AUTH_FLOW_CREATE',{intent:'admin',return_path:'/admin'}),[flow]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Administration docs') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Administration member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Original document test password!',nextPassword='Changed document test password!',finalPassword='Reset document test password!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${flow!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`
  const[scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${t!.id},'Administration docs','all') RETURNING id`,[role]=await db.admin`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${t!.id},${randomUUID()},'Security administrator') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.admin_assignment(tenant_id,member_id,role_id) VALUES (${t!.id},${m!.id},${role!.id})`
  await db.admin`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${t!.id},${role!.id},id,${scope!.id} FROM feishu_admin.permission WHERE code IN ('auth.invitation.manage','auth.invitation.review')`
  const secret=randomBytes(20),reference='vault://lark/auth/totp/'+randomUUID();artifactVaultRecords.set(reference,{tenant:t!.id,secret})
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${t!.id},${a!.id},'totp',${randomUUID()},'enabled',${reference},now()-interval '1 minute')`
  await db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a!.id}`
  await command('AUTH_PASSWORD_VERIFY',{flow_id:first.data.flow_id,identifier:{kind:'email',value:email},password})
  await command('AUTH_MFA_VERIFY',{flow_id:first.data.flow_id,method:'totp',value:await artifactFreshTotp(secret)})
  const session=await command('AUTH_COMPLETE',{flow_id:first.data.flow_id});expect(session.data.auth_level).toBe('admin_mfa');env.LARK_ACCOUNT_COOKIE=session.cookie;env.LARK_X_ACCOUNT_CONTEXT=session.data.context_id

  const invitation=await command('ADMIN_INVITATION_CREATE',{kind:'general',approval_required:true,max_uses:1}),invitationId=invitation.data.invitation.invitation_id
  expect((await command('ADMIN_INVITATION_LIST')).data.items.map((i:any)=>i.invitation_id)).toContain(invitationId)
  const adminEnv={...env},fresh=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),freshBody=await fresh.json();env.LARK_BROWSER_COOKIE=fresh.headers.get('set-cookie')!.split(';')[0]!;env.LARK_CSRF_TOKEN=freshBody.data.csrf_token;delete env.LARK_ACCOUNT_COOKIE;delete env.LARK_X_ACCOUNT_CONTEXT
  expect((await command('INVITATION_PREVIEW',{invitation_secret:invitation.data.invitation_secret})).data.invitation_id).toBe(invitationId)
  for(const code of ['terms','privacy'])await db.admin`INSERT INTO feishu_admin.agreement_version(code,version,content_url,content_sha256,published_at) VALUES (${code},${randomUUID()},'https://legal.example.test/join',${'a'.repeat(64)},now())`
  const agreements=await db.admin`SELECT public_id FROM (SELECT public_id,code,ROW_NUMBER() OVER(PARTITION BY code ORDER BY published_at DESC,id DESC) AS position FROM feishu_admin.agreement_version WHERE locale='zh-CN' AND code IN ('terms','privacy') AND published_at<=now()) AS current_agreements WHERE position=1 ORDER BY code`,joinFlow=await command('AUTH_FLOW_CREATE',{intent:'join',return_path:'/admin'}),consent=await command('AGREEMENT_CONSENT',{flow_id:joinFlow.data.flow_id,purpose:'join',accepted:true,agreement_ids:agreements.map(r=>r.public_id)})
  const providerBase=`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}`,workerEnv:NodeJS.ProcessEnv={...process.env,...artifactAuthEnv,NITRO_HOST:'127.0.0.1',NITRO_PORT:'0',LARK_RUN_ROLE:'worker',LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_AUTH_DELIVERY_URL:providerBase+'/delivery',LARK_AUTH_DELIVERY_API_TOKEN:'artifact-delivery'};delete workerEnv.LARK_ASSET_DIR;worker=(await startLarkWorker(workerEnv)).child
  const phone='+86137'+Math.floor(Math.random()*1e8).toString().padStart(8,'0'),sent=await command('AUTH_OTP_SEND',{flow_id:joinFlow.data.flow_id,identifier:{kind:'phone',value:phone},purpose:'join',consent_ids:consent.data.consent_ids});let otp:any
  for(let n=0;n<150;n++){expect(worker.exitCode).toBeNull();otp=artifactDeliveries.find(d=>d.message?.variables?.code&&JSON.stringify(d).includes(phone));if(otp)break;await new Promise(done=>setTimeout(done,100))};expect(otp?.message.variables.code).toMatch(/^[0-9]{6}$/);await command('AUTH_OTP_VERIFY',{flow_id:joinFlow.data.flow_id,challenge_id:sent.data.challenge_id,code:otp.message.variables.code})
  const joinBody={flow_id:joinFlow.data.flow_id,invitation_id:invitationId,invitation_secret:invitation.data.invitation_secret,display_name:'文档加入人',consent_ids:consent.data.consent_ids},pending=await command('INVITATION_JOIN',joinBody);expect(pending.data.status).toBe('pending_review');expect(pending.cookies).toHaveLength(0)
  expect((await command('JOIN_STATUS',undefined,{LARK_QUERY_FLOW_ID:joinFlow.data.flow_id,LARK_QUERY_REQUEST_ID:pending.data.request_id})).data.status).toBe('pending_review')
  const applicantEnv={...env};Object.assign(env,adminEnv)
  expect((await command('ADMIN_JOIN_LIST',undefined,{LARK_QUERY_STATUS:'pending_review'})).data.items.map((r:any)=>r.request_id)).toContain(pending.data.request_id)
  expect((await command('ADMIN_JOIN_DECIDE',{request_id:pending.data.request_id,decision:'approve',expected_version:pending.data.row_version,public_reason:'文档审批通过'})).data).toMatchObject({status:'approved',next_action:'CREATE_OR_JOIN',account_id:null})
  Object.assign(env,applicantEnv);delete env.LARK_ACCOUNT_COOKIE;delete env.LARK_X_ACCOUNT_CONTEXT
  const joined=await command('INVITATION_JOIN',joinBody);expect(joined.data).toMatchObject({status:'fulfilled',next_action:'SET_PASSWORD'});expect(joined.cookies).toHaveLength(0)
  Object.assign(env,adminEnv);const [current]=await db.admin`SELECT row_version FROM feishu_admin.member_invitation WHERE public_id=${invitationId}`;expect((await command('ADMIN_INVITATION_REVOKE',{invitation_id:invitationId,expected_version:Number(current!.row_version)})).data.result).toBe('completed')
  expect(await db.admin`SELECT id FROM feishu_admin.invitation_redemption WHERE tenant_id=${t!.id}`).toHaveLength(1)
  const [job]=await db.admin`SELECT j.public_id,j.state FROM feishu_admin.platform_job j JOIN feishu_admin.auth_delivery d ON d.public_id::text=j.payload->>'delivery_id' JOIN feishu_admin.auth_challenge c ON c.id=d.challenge_id WHERE c.public_id=${sent.data.challenge_id}`;expect(job!.state).toBe('succeeded');recordLarkEvidence('worker',{kind:'auth.delivery',producer:'invitation join OTP',runtime:'packaged Web + Worker',jobId:job!.public_id,state:job!.state});recordLarkEvidence('database',{invitation:await db.admin`SELECT public_id,status,used_count FROM feishu_admin.member_invitation WHERE public_id=${invitationId}`,requests:await db.admin`SELECT public_id,status FROM feishu_admin.member_join_request WHERE tenant_id=${t!.id}`})
 }finally{if(worker&&worker.exitCode===null){const stopped=new Promise<void>(done=>worker!.once('exit',()=>done()));worker.kill('SIGTERM');await stopped}await rm(privateDirectory,{recursive:true,force:true})}
},90000)

it('LARK-DOC-017: generated QR calls bind the original browser, reuse one authorized account and complete through packaged Web and Worker',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 let ordinal=0,worker:ChildProcess|undefined
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  const cookies=[...(await readFile(headerFile,'utf8')).matchAll(/^set-cookie:\s*([^;\r\n]+)/gim)].map(m=>m[1]!);return{data:result.data,cookie:cookies[0],cookies}
 }
 try{
  const first=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/docs'}),[flow]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Administration docs') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Administration member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Original document test password!',nextPassword='Changed document test password!',finalPassword='Reset document test password!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${flow!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`

  await command('AUTH_PASSWORD_VERIFY',{flow_id:first.data.flow_id,identifier:{kind:'email',value:email},password})
  const source=await command('AUTH_COMPLETE',{flow_id:first.data.flow_id});env.LARK_ACCOUNT_COOKIE=source.cookie;env.LARK_X_ACCOUNT_CONTEXT=source.data.context_id
  const sourceEnv={...env},fresh=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),freshBody=await fresh.json();env.LARK_BROWSER_COOKIE=fresh.headers.get('set-cookie')!.split(';')[0]!;env.LARK_CSRF_TOKEN=freshBody.data.csrf_token;delete env.LARK_ACCOUNT_COOKIE;delete env.LARK_X_ACCOUNT_CONTEXT
  const target=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/docs'}),created=await command('QR_CREATE',{flow_id:target.data.flow_id}),scanSecret=new URL(created.data.scan_payload).hash.slice(1),challenge=created.data.challenge.challenge_id,targetEnv={...env}
  expect(created.cookies).toHaveLength(0);expect((await command('QR_STATUS',undefined,{LARK_QUERY_CHALLENGE_ID:challenge})).data.status).toBe('issued')
  Object.assign(env,sourceEnv);expect((await command('QR_SCAN',{scan_secret:scanSecret})).data.account.account_id).toBe(a!.public_id)
  const approved=await command('QR_APPROVE',{challenge_id:challenge,scan_secret:scanSecret,account_id:a!.public_id,confirmed:true});expect(approved.data.status).toBe('approved');expect(approved.cookies).toHaveLength(0)
  Object.assign(env,targetEnv);delete env.LARK_ACCOUNT_COOKIE;delete env.LARK_X_ACCOUNT_CONTEXT
  const consumed=await command('QR_CONSUME',{challenge_id:challenge});expect(consumed.data.next_action).toBe('COMPLETE');expect(consumed.cookies).toHaveLength(0)
  const session=await command('AUTH_COMPLETE',{flow_id:target.data.flow_id});expect(session.data).toMatchObject({account_id:a!.public_id,auth_level:'single'});expect(session.cookie).toMatch(/^__Host-auth_/)
  const again=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/'}),second=await command('QR_CREATE',{flow_id:again.data.flow_id});Object.assign(env,sourceEnv)
  expect((await command('QR_REJECT',{challenge_id:second.data.challenge.challenge_id,scan_secret:new URL(second.data.scan_payload).hash.slice(1)})).data.status).toBe('cancelled')
  Object.assign(env,targetEnv);delete env.LARK_ACCOUNT_COOKIE;delete env.LARK_X_ACCOUNT_CONTEXT;expect((await command('QR_STATUS',undefined,{LARK_QUERY_CHALLENGE_ID:second.data.challenge.challenge_id})).data.status).toBe('cancelled')
  const third=await command('QR_CREATE',{flow_id:again.data.flow_id});expect((await command('QR_CANCEL',{challenge_id:third.data.challenge.challenge_id})).data.result).toBe('completed')
  const providerBase=`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}`,workerEnv:NodeJS.ProcessEnv={...process.env,...artifactAuthEnv,NITRO_HOST:'127.0.0.1',NITRO_PORT:'0',LARK_RUN_ROLE:'worker',LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_AUTH_DELIVERY_URL:providerBase+'/delivery',LARK_AUTH_DELIVERY_API_TOKEN:'artifact-delivery'};delete workerEnv.LARK_ASSET_DIR;worker=(await startLarkWorker(workerEnv)).child
  for(let n=0;n<150;n++){expect(worker.exitCode).toBeNull();if(artifactDeliveries.some(d=>d.message?.variables?.context_id===session.data.context_id))break;await new Promise(done=>setTimeout(done,100))}
  expect(artifactDeliveries.some(d=>d.message?.variables?.context_id===session.data.context_id)).toBe(true)
  // Delivery event keys are module-owned; assert the persisted consumer result by recipient.
  let records:any[]=[];for(let n=0;n<100;n++){records=await db.admin`SELECT j.public_id,j.state FROM feishu_admin.platform_job j JOIN feishu_admin.auth_delivery d ON d.public_id::text=j.payload->>'delivery_id' WHERE d.target_account_id=${a!.id} AND d.kind='new_device'`;if(records.length&&records.every(r=>r.state==='succeeded'))break;await new Promise(done=>setTimeout(done,100))};expect(records.length).toBeGreaterThan(0);expect(records.every(r=>r.state==='succeeded')).toBe(true)
  recordLarkEvidence('worker',{kind:'auth.delivery',producer:'QR new device security notice',runtime:'packaged Web + Worker',state:'succeeded',records})
  recordLarkEvidence('database',{challenge:await db.admin`SELECT public_id,status FROM feishu_admin.qr_login_challenge WHERE public_id=${challenge}`,session:await db.admin`SELECT public_id,auth_method,auth_level FROM feishu_admin.login_session WHERE public_id=${session.data.context_id}`})
 }finally{if(worker&&worker.exitCode===null){const stopped=new Promise<void>(done=>worker!.once('exit',()=>done()));worker.kill('SIGTERM');await stopped}await rm(privateDirectory,{recursive:true,force:true})}
},90000)

it('LARK-DOC-018: generated Native calls execute PKCE, Bearer, phone QR, rotation and revocation through packaged Web and Worker',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 let ordinal=0,worker:ChildProcess|undefined
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  const cookies=[...(await readFile(headerFile,'utf8')).matchAll(/^set-cookie:\s*([^;\r\n]+)/gim)].map(m=>m[1]!);return{data:result.data,cookie:cookies[0],cookies}
 }
 try{
  const first=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/docs'}),[flow]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Administration docs') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Administration member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Original document test password!',nextPassword='Changed document test password!',finalPassword='Reset document test password!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${flow!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`

  await command('AUTH_PASSWORD_VERIFY',{flow_id:first.data.flow_id,identifier:{kind:'email',value:email},password})
  const source=await command('AUTH_COMPLETE',{flow_id:first.data.flow_id});env.LARK_ACCOUNT_COOKIE=source.cookie;env.LARK_X_ACCOUNT_CONTEXT=source.data.context_id

  const codeVerifier=randomBytes(32).toString('base64url'),state='文档状态 &=# '+randomUUID(),redirect='https://app.example.test/oauth/callback?fixed=1'
  const started=await command('NATIVE_AUTH_START',{client_id:'mokelay.ios',platform:'ios',device_id:randomUUID(),redirect_uri:redirect,code_challenge:createHash('sha256').update(codeVerifier).digest('base64url'),code_challenge_method:'S256',state})
  expect(started.cookies).toHaveLength(0);const requestId=started.data.request_id
  expect((await command('NATIVE_AUTH_AUTHORIZE',undefined,{LARK_QUERY_REQUEST_ID:requestId})).data.next_action).toBe('approve')
  const approved=await command('NATIVE_AUTH_APPROVE',{request_id:requestId,confirmed:true}),location=new URL(approved.data.redirect_uri);expect(location.searchParams.get('state')).toBe(state);expect(location.searchParams.get('fixed')).toBe('1');expect(approved.cookies).toHaveLength(0)
  const token=await command('NATIVE_TOKEN',{grant_type:'authorization_code',client_id:'mokelay.ios',code:location.searchParams.get('code'),code_verifier:codeVerifier,redirect_uri:redirect});expect(token.cookies).toHaveLength(0)
  // Leave Cookie variables populated deliberately: generated Bearer calls must
  // choose a single credential and cannot mix browser selectors or CSRF headers.
  env.LARK_NATIVE_ACCESS_TOKEN=token.data.access_token;env.LARK_AUTH_MODE='bearer'
  expect((await command('NATIVE_SESSION_GET')).data.context_id).toBe(token.data.context_id)
  expect((await command('DEVICES_LIST')).data).toHaveProperty('items')
  const sourceEnv={...env},fresh=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),freshBody=await fresh.json();env.LARK_BROWSER_COOKIE=fresh.headers.get('set-cookie')!.split(';')[0]!;env.LARK_CSRF_TOKEN=freshBody.data.csrf_token;delete env.LARK_ACCOUNT_COOKIE;delete env.LARK_X_ACCOUNT_CONTEXT
  const target=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/docs'}),created=await command('QR_CREATE',{flow_id:target.data.flow_id}),scanSecret=new URL(created.data.scan_payload).hash.slice(1),challenge=created.data.challenge.challenge_id,targetEnv={...env}
  Object.assign(env,sourceEnv);expect((await command('QR_SCAN',{scan_secret:scanSecret})).data.account.account_id).toBe(a!.public_id)
  expect((await command('QR_APPROVE',{challenge_id:challenge,scan_secret:scanSecret,account_id:a!.public_id,confirmed:true})).data.status).toBe('approved')
  Object.assign(env,targetEnv);delete env.LARK_ACCOUNT_COOKIE;delete env.LARK_X_ACCOUNT_CONTEXT
  expect((await command('QR_CONSUME',{challenge_id:challenge})).data.next_action).toBe('COMPLETE')
  const targetSession=await command('AUTH_COMPLETE',{flow_id:target.data.flow_id});expect(targetSession.data.account_id).toBe(a!.public_id);expect(targetSession.cookie).toMatch(/^__Host-auth_/)
  const again=await command('AUTH_FLOW_CREATE',{intent:'login',return_path:'/'}),second=await command('QR_CREATE',{flow_id:again.data.flow_id})
  Object.assign(env,sourceEnv);expect((await command('QR_REJECT',{challenge_id:second.data.challenge.challenge_id,scan_secret:new URL(second.data.scan_payload).hash.slice(1)})).data.status).toBe('cancelled')
  const next=await command('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:token.data.refresh_token});expect(next.data.refresh_token).not.toBe(token.data.refresh_token);env.LARK_NATIVE_ACCESS_TOKEN=next.data.access_token
  expect((await command('NATIVE_SESSION_GET')).data.context_id).toBe(token.data.context_id)
  expect((await command('NATIVE_SESSION_REVOKE',{})).data).toEqual({completed:true,context_id:token.data.context_id})
  const revoked=await fetch(base+Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId==='NATIVE_SESSION_GET'))![0],{headers:{authorization:'Bearer '+next.data.access_token}});expect(await revoked.json()).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
  const[native]=await db.admin`SELECT id,client_kind,browser_session_id,revoked_reason FROM feishu_admin.login_session WHERE public_id=${token.data.context_id}`;expect(native).toMatchObject({client_kind:'ios',browser_session_id:null,revoked_reason:'native_logout'})
  expect(await db.admin`SELECT id FROM feishu_admin.native_access_token WHERE session_id=${native!.id} AND revoked_at IS NULL`).toHaveLength(0)
  expect(await db.admin`SELECT event_key FROM feishu_admin.outbox_event WHERE aggregate_key=${token.data.context_id} AND event_type='auth.session.revoked'`).toHaveLength(1)
  const providerBase=`http://127.0.0.1:${(artifactVault.address() as {port:number}).port}`,workerEnv:NodeJS.ProcessEnv={...process.env,...artifactAuthEnv,NITRO_HOST:'127.0.0.1',NITRO_PORT:'0',LARK_RUN_ROLE:'worker',LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_AUTH_DELIVERY_URL:providerBase+'/delivery',LARK_AUTH_DELIVERY_API_TOKEN:'artifact-delivery'};delete workerEnv.LARK_ASSET_DIR;worker=(await startLarkWorker(workerEnv)).child
  let records:any[]=[];for(let n=0;n<200;n++){expect(worker.exitCode).toBeNull();records=await db.admin`SELECT j.public_id,j.state FROM feishu_admin.platform_job j JOIN feishu_admin.auth_delivery d ON d.public_id::text=j.payload->>'delivery_id' WHERE d.target_account_id=${a!.id} AND d.kind='new_device'`;if(records.length&&records.every(r=>r.state==='succeeded'))break;await new Promise(done=>setTimeout(done,100))}
  expect(records.length).toBeGreaterThan(0);expect(records.every(r=>r.state==='succeeded')).toBe(true);expect(artifactDeliveries.some(d=>d.message?.variables?.context_id===token.data.context_id)).toBe(true)
  recordLarkEvidence('worker',{kind:'auth.delivery',producer:'NATIVE_TOKEN',runtime:'packaged Web + Worker',state:'succeeded',records})
  recordLarkEvidence('database',{native,request:await db.admin`SELECT public_id,consumed_at,issued_session_id FROM feishu_admin.native_auth_request WHERE public_id=${requestId}`,outbox:await db.admin`SELECT event_type,payload FROM feishu_admin.outbox_event WHERE aggregate_key=${token.data.context_id}`})
 }finally{if(worker&&worker.exitCode===null){const stopped=new Promise<void>(done=>worker!.once('exit',()=>done()));worker.kill('SIGTERM');await stopped}await rm(privateDirectory,{recursive:true,force:true})}
},90000)

it('LARK-DOC-019: generated policy calls create, update, preview and publish a real version through packaged Web',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 let ordinal=0
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  const cookies=[...(await readFile(headerFile,'utf8')).matchAll(/^set-cookie:\s*([^;\r\n]+)/gim)].map(m=>m[1]!);return{data:result.data,cookie:cookies[0],cookies}
 }
 try{
  const first=await command('AUTH_FLOW_CREATE',{intent:'admin',return_path:'/admin'}),[flow]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Administration docs') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Administration member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Original document test password!',nextPassword='Changed document test password!',finalPassword='Reset document test password!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${flow!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`
  const[scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${t!.id},'Administration docs','all') RETURNING id`,[role]=await db.admin`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${t!.id},${randomUUID()},'Security administrator') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.admin_assignment(tenant_id,member_id,role_id) VALUES (${t!.id},${m!.id},${role!.id})`
  await db.admin`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${t!.id},${role!.id},id,${scope!.id} FROM feishu_admin.permission WHERE code IN ('auth.policy.read','auth.policy.write','auth.policy.publish')`
  const secret=randomBytes(20),reference='vault://lark/auth/totp/'+randomUUID();artifactVaultRecords.set(reference,{tenant:t!.id,secret})
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${t!.id},${a!.id},'totp',${randomUUID()},'enabled',${reference},now()-interval '1 minute')`
  await db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a!.id}`
  await command('AUTH_PASSWORD_VERIFY',{flow_id:first.data.flow_id,identifier:{kind:'email',value:email},password})
  await command('AUTH_MFA_VERIFY',{flow_id:first.data.flow_id,method:'totp',value:await artifactFreshTotp(secret)})
  const session=await command('AUTH_COMPLETE',{flow_id:first.data.flow_id});expect(session.data.auth_level).toBe('admin_mfa');env.LARK_ACCOUNT_COOKIE=session.cookie;env.LARK_X_ACCOUNT_CONTEXT=session.data.context_id
  async function grant(operationId:string,purpose:string,parameters:unknown,path_parameters:unknown={}){const f=await command('AUTH_FLOW_CREATE',{intent:'step_up',return_path:'/admin'});await command('AUTH_PASSWORD_VERIFY',{flow_id:f.data.flow_id,identifier:{kind:'email',value:email},password});await command('AUTH_MFA_VERIFY',{flow_id:f.data.flow_id,method:'totp',value:await artifactFreshTotp(secret)});const g=await command('AUTH_GRANT_CREATE',{flow_id:f.data.flow_id,purpose,operation_input:{operation_id:operationId,path_parameters,parameters}});return{grant_id:g.data.grant_id,grant_secret:g.data.grant_secret}}

  await db.admin`INSERT INTO feishu_admin.auth_recovery_admin(tenant_id,tenant_account_id,last_verified_at,registered_by_id) VALUES (${t!.id},${a!.id},now(),${m!.id})`
  const rules={allowed_methods:['password','phone_otp','email_otp','sso','qr'],member_mfa:'optional',web_absolute_seconds:43200,web_idle_seconds:1800,remember_absolute_seconds:2592000,remember_idle_seconds:604800,admin_absolute_seconds:28800,admin_idle_seconds:1800,max_browser_sessions:5,sso_only:false,identity_provider_id:null},bindings=[{subject_kind:'tenant',subject_ids:[],include_descendants:false}]
  const[policy]=await db.admin`INSERT INTO feishu_admin.security_policy(tenant_id,code,name,kind,status) VALUES (${t!.id},${randomUUID()},'Documented policy','login','draft') RETURNING id,public_id`,[version]=await db.admin`INSERT INTO feishu_admin.security_policy_version(tenant_id,policy_id,version,rules,rules_hash,authoring_bindings) VALUES (${t!.id},${policy!.id},1,${db.admin.json(rules)},${'0'.repeat(64)},${db.admin.json(bindings)}) RETURNING id,public_id`
  await db.admin`INSERT INTO feishu_admin.policy_binding(tenant_id,policy_version_id,subject_scope_id,auth_subject_kind,effective_from) VALUES (${t!.id},${version!.id},${scope!.id},'tenant',now()-interval '1 second')`;await db.admin`UPDATE feishu_admin.security_policy_version SET published_at=now(),published_by_id=${m!.id} WHERE id=${version!.id}`;await db.admin`UPDATE feishu_admin.security_policy SET active_version_id=${version!.id},status='enabled' WHERE id=${policy!.id}`
  expect((await command('ADMIN_POLICY_LIST')).data.items).toMatchObject([{policy_id:policy!.public_id,status:'published'}])
  const draft=(await command('ADMIN_POLICY_DRAFT',{policy_id:policy!.public_id,base_version_id:version!.public_id,rules,bindings})).data
  const updated=(await command('ADMIN_POLICY_UPDATE',{policy_id:draft.policy_id,version_id:draft.version_id,expected_version:draft.row_version,rules:{...rules,web_idle_seconds:600},bindings})).data
  expect(updated).toMatchObject({status:'draft',row_version:2})
  const preview=(await command('ADMIN_POLICY_PREVIEW',{policy_id:updated.policy_id,version_id:updated.version_id,expected_version:updated.row_version})).data;expect(preview).toMatchObject({publishable:true,affected_accounts:1,revoked_sessions:0,conflicts:[]})
  const parameters={expected_version:updated.row_version,preview_id:preview.preview_id},path_parameters={policy_id:updated.policy_id,version_id:updated.version_id},proof=await grant('ADMIN_POLICY_PUBLISH','policy_publish',parameters,path_parameters)
  const published=(await command('ADMIN_POLICY_PUBLISH',{...path_parameters,...parameters,proof})).data;expect(published).toMatchObject({version_id:updated.version_id,status:'published',row_version:3})
  const audit=await db.admin`SELECT action,object_key,changes FROM feishu_admin.audit_event WHERE tenant_id=${t!.id} ORDER BY id`,events=await db.admin`SELECT event_type,aggregate_key,payload FROM feishu_admin.outbox_event WHERE tenant_id=${t!.id} ORDER BY id`;expect(audit.filter(r=>r.action!=='auth.mfa.verified').map(r=>r.action)).toEqual(['auth.policy.drafted','auth.policy.updated','auth.policy.published']);expect(audit.filter(r=>r.action==='auth.mfa.verified')).toHaveLength(2);expect(events).toMatchObject([{event_type:'auth.policy.published',aggregate_key:policy!.public_id}]);recordLarkEvidence('database',{audit,events})
 }finally{await rm(privateDirectory,{recursive:true,force:true})}
},90000)

it('LARK-DOC-020: generated audit query reads real login and factor projections with request-bound filtering',async()=>{
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),run=promisify(execFile),privateDirectory=await mkdtemp(resolve(tmpdir(),'lark-security-doc-'))
 let ordinal=0
 const bootstrap=await fetch(base+'/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'),binding=await bootstrap.json(),browserCookie=bootstrap.headers.get('set-cookie')!.split(';')[0]!
 const env:NodeJS.ProcessEnv={...process.env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:browserCookie,LARK_CSRF_TOKEN:binding.data.csrf_token,LARK_ORIGIN:base}
 async function command(operationId:string,body?:unknown,extra:Record<string,string>={}){
  const[path,methods]=Object.entries(spec.paths).find(([,v])=>Object.values(v as object).some((o:any)=>o.operationId===operationId))! as [string,any],method=Object.keys(methods).find(k=>methods[k].operationId===operationId)!,headerFile=resolve(privateDirectory,String(++ordinal))
  const output=await run('sh',[resolve(directory,'dsl-calls.sh'),operationId],{env:{...env,LARK_RESPONSE_HEADERS:headerFile,LARK_IDEMPOTENCY_KEY:randomUUID(),...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)}),...extra}}),result=JSON.parse(output.stdout);expect(result,output.stdout).toMatchObject({ok:true})
  recordLarkEvidence('http',{source:'generated-curl',operationId,request:{method:method.toUpperCase(),path},response:{status:200,body:result}})
  recordLarkEvidence('documentation',{operationId,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
  const cookies=[...(await readFile(headerFile,'utf8')).matchAll(/^set-cookie:\s*([^;\r\n]+)/gim)].map(m=>m[1]!);return{data:result.data,cookie:cookies[0],cookies}
 }
 try{
  const first=await command('AUTH_FLOW_CREATE',{intent:'admin',return_path:'/admin'}),[flow]=await db.admin`SELECT id,browser_session_id FROM feishu_admin.auth_flow WHERE public_id=${first.data.flow_id}`
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Administration docs') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Administration member','active') RETURNING id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id,public_id`
  const email=randomUUID()+'@example.test',password='Original document test password!',nextPassword='Changed document test password!',finalPassword='Reset document test password!',verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
  const digest=createHmac('sha256',Buffer.from(artifactAuthEnv.LARK_AUTH_LOOKUP_KEY_B64!,'base64')).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(artifactAuthEnv.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const[i]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${ciphertext},'lark.auth.identifier') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${t!.id},${a!.id},${i!.id},now(),now(),${flow!.id})`
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${t!.id},${a!.id},'password',${randomUUID()},'enabled',${verifier},now())`
  const[scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${t!.id},'Administration docs','all') RETURNING id`,[role]=await db.admin`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${t!.id},${randomUUID()},'Security administrator') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.admin_assignment(tenant_id,member_id,role_id) VALUES (${t!.id},${m!.id},${role!.id})`
  await db.admin`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${t!.id},${role!.id},id,${scope!.id} FROM feishu_admin.permission WHERE code='auth.audit.read'`
  const secret=randomBytes(20),reference='vault://lark/auth/totp/'+randomUUID();artifactVaultRecords.set(reference,{tenant:t!.id,secret})
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${t!.id},${a!.id},'totp',${randomUUID()},'enabled',${reference},now()-interval '1 minute')`
  await db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a!.id}`
  await command('AUTH_PASSWORD_VERIFY',{flow_id:first.data.flow_id,identifier:{kind:'email',value:email},password})
  await command('AUTH_MFA_VERIFY',{flow_id:first.data.flow_id,method:'totp',value:await artifactFreshTotp(secret)})
  const session=await command('AUTH_COMPLETE',{flow_id:first.data.flow_id});expect(session.data.auth_level).toBe('admin_mfa');env.LARK_ACCOUNT_COOKIE=session.cookie;env.LARK_X_ACCOUNT_CONTEXT=session.data.context_id
  const[factor]=await db.admin`SELECT public_id,request_id FROM feishu_admin.audit_event WHERE tenant_id=${t!.id} AND action='auth.mfa.verified' ORDER BY id DESC LIMIT 1`,[login]=await db.admin`SELECT public_id,request_id FROM feishu_admin.login_event WHERE tenant_id=${t!.id} AND tenant_account_id=${a!.id} ORDER BY id DESC LIMIT 1`
  const events=(await command('ADMIN_AUDIT_LIST',undefined,{LARK_QUERY_LIMIT:'100'})).data
  expect(events.items.map((x:any)=>x.event_id)).toEqual(expect.arrayContaining([factor!.public_id,login!.public_id]));expect(events.items.every((x:any)=>x.account_id===a!.public_id)).toBe(true)
  const filtered=(await command('ADMIN_AUDIT_LIST',undefined,{LARK_QUERY_REQUEST_ID:factor!.request_id,LARK_QUERY_LIMIT:'1'})).data;expect(filtered).toMatchObject({items:[{event_id:factor!.public_id,event_type:'auth.mfa.verified',account_id:a!.public_id}],next_cursor:null});expect(JSON.stringify(filtered)).not.toMatch(/secret_ref|ciphertext|normalized_hmac|password_hash/)
  recordLarkEvidence('database',{factor,login})
 }finally{await rm(privateDirectory,{recursive:true,force:true})}
},60000)

it('LARK-DOC-021: generated delivery service commands use packaged mTLS Web and Worker with durable receipts', async () => {
  const directory = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace', 'design/auth/tech-doc/api')
  const spec = JSON.parse(await readFile(resolve(directory, 'openapi.json'), 'utf8')), run = promisify(execFile)
  const privateDirectory = await mkdtemp(resolve(tmpdir(), 'lark-delivery-doc-'))
  let worker: ChildProcess | undefined
  try {
    for (const [name, data] of Object.entries({ 'client.crt': db.service.certs.delivery.cert, 'client.key': db.service.certs.delivery.key, 'ca.crt': db.service.certs.ca })) await writeFile(resolve(privateDirectory, name), data, { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, LARK_BASE_URL: base, LARK_SERVICE_BASE_URL: serviceBase,
      LARK_SERVICE_CERT_FILE: resolve(privateDirectory, 'client.crt'), LARK_SERVICE_KEY_FILE: resolve(privateDirectory, 'client.key'), LARK_SERVICE_CA_FILE: resolve(privateDirectory, 'ca.crt') }
    async function command(operationId: string, body: unknown, key = randomUUID()) {
      const [path, methods] = Object.entries(spec.paths).find(([, value]) => (value as any).post?.operationId === operationId)! as [string, any]
      expect(methods.post.security).toEqual([{ ServiceMTLS: [] }]); expect(methods.post['x-mokelay-base-url-env']).toBe('LARK_SERVICE_BASE_URL')
      const raw = JSON.stringify(body), signature = db.service.headers(path, raw)
      const result = await run('sh', [resolve(directory, 'dsl-calls.sh'), operationId], { env: { ...env, LARK_IDEMPOTENCY_KEY: key, LARK_REQUEST_JSON: raw,
        LARK_X_PROVIDER_TIMESTAMP: signature['x-provider-timestamp'], LARK_X_PROVIDER_SIGNATURE: signature['x-provider-signature'] } })
      const response = JSON.parse(result.stdout); expect(response, result.stdout).toMatchObject({ ok: true })
      recordLarkEvidence('http', { source: 'generated-curl', transport: 'mtls', operationId, request: { method: 'POST', path, body }, response: { status: 200, body: response } })
      recordLarkEvidence('documentation', { operationId, openapiSha256: createHash('sha256').update(await readFile(resolve(directory, 'openapi.json'))).digest('hex'), callsSha256: createHash('sha256').update(await readFile(resolve(directory, 'dsl-calls.sh'))).digest('hex') })
      return response
    }
    const [identifier] = await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('test-only-recipient')},'test') RETURNING id`
    const event = randomUUID(), nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(artifactAuthEnv.LARK_AUTH_DELIVERY_KEY_B64!, 'base64'), nonce)
    cipher.setAAD(Buffer.from('auth.delivery.v1:' + event))
    const message = { channel: 'email', destination: 'notice@example.test', template: 'password_changed', variables: { occurred_at: new Date().toISOString() } }
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(message)), cipher.final()]), payload = Buffer.from('v1.' + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url'))
    const [delivery] = await db.admin`INSERT INTO feishu_admin.auth_delivery(event_key,recipient_id,kind,payload_ciphertext,key_ref,status,provider,attempts,available_at,expires_at)
      VALUES (${event},${identifier!.id},'password_changed',${payload},'lark.auth.delivery','failed','controlled-test',1,now(),now()+interval '1 hour') RETURNING id,public_id,row_version`
    const body = { delivery_id: delivery!.public_id, expected_version: Number(delivery!.row_version), reason: 'Controlled provider recovered' }, idem = randomUUID()
    const first = await command('DELIVERY_RETRY', body, idem); expect(await command('DELIVERY_RETRY', body, idem)).toEqual(first)
    const started = await startLarkWorker({ ...process.env, ...artifactAuthEnv, LARK_WORKER_DATABASE_URL: db.workerUrl,
      LARK_AUTH_DELIVERY_URL: `http://127.0.0.1:${(artifactVault.address() as { port: number }).port}/delivery`, LARK_AUTH_DELIVERY_API_TOKEN: 'artifact-delivery' })
    worker = started.child
    let stored: any
    for (let n = 0; n < 150; n++) {
      expect(worker.exitCode).toBeNull(); stored = (await db.admin`SELECT * FROM feishu_admin.auth_delivery WHERE id=${delivery!.id}`)[0]
      if (stored.status === 'accepted') break
      await new Promise(done => setTimeout(done, 100))
    }
    expect(stored).toMatchObject({ status: 'accepted', attempts: 2, dispatch_version: '2', provider_message_id: 'artifact-security-' + event })
    expect(stored.payload_ciphertext).not.toBeNull()
    const receipt = { provider: 'controlled-test', event_id: randomUUID(), message_id: stored.provider_message_id, event_time: new Date().toISOString(), outcome: 'delivered' }
    const settled = await command('DELIVERY_RECEIPT', receipt); expect(await command('DELIVERY_RECEIPT', receipt)).toEqual(settled)
    expect((await db.admin`SELECT status,payload_ciphertext,key_ref FROM feishu_admin.auth_delivery WHERE id=${delivery!.id}`)[0]).toEqual({ status: 'delivered', payload_ciphertext: null, key_ref: null })
    expect(await db.admin`SELECT id FROM feishu_admin.auth_delivery_receipt WHERE delivery_id=${delivery!.id}`).toHaveLength(1)
    expect(artifactDeliveries.filter(row => row.event_key === event)).toHaveLength(1)
    recordLarkEvidence('worker', { kind: 'auth.delivery', runtime: 'packaged Node Worker', event, startupMs: started.startupMs, received: artifactDeliveries.filter(row => row.event_key === event).length })
    recordLarkEvidence('database', { jobs: await db.admin`SELECT kind,state,payload,max_attempts,attempts FROM feishu_admin.platform_job WHERE source_event_id=${event}`, receipts: await db.admin`SELECT provider,event_id,outcome FROM feishu_admin.auth_delivery_receipt WHERE delivery_id=${delivery!.id}` })
  } finally { if (worker) await stopLarkProcess(worker); await rm(privateDirectory, { recursive: true, force: true }) }
}, 75000)

