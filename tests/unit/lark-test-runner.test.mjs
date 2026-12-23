import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { partitionAcceptanceFiles } from '../../scripts/lark-test-dependencies.mjs'
import { testInputRevision, runAcceptanceMatrix, releaseEnvironment, completeSlice, parseRunnerArgs, planLarkTests, prepareBuild, reportDestination, buildInputRevision, treeDigest, summarizeFixtureMetrics, operationBindingDigest } from '../../scripts/test-lark.mjs'

const temporary = []
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
async function directory() { const path = await mkdtemp(join(tmpdir(), 'lark-runner-test-')); temporary.push(path); return path }
function catalog() {
  return {
    dialect: 'mysql', availableTests: ['tests/lark/contacts-one.test.ts', 'tests/lark/contacts-two.test.ts', 'tests/lark/auth-shared.test.ts', 'tests/lark/job-store.test.ts', 'tests/lark/worker-dsl.test.ts', 'tests/lark/node-worker-artifact.test.ts', 'tests/lark-mysql/isolation.test.ts'],
    inventory: { operations: [{ module: 'contacts', operationId: 'contactOne', canonicalOperation: 'POST /original', reservedDslUuid: 'fixed' }] },
    manifest: { http: [{ module: 'contacts', uuid: 'fixed', origin: { method: 'POST', path: '/original', operationId: 'contactOne' } }], assets: [{ kind: 'job', path: 'jobs/contacts.sync.json', module: 'contacts' }] },
    acceptance: {
      operations: { 'POST /original': { testFiles: ['tests/lark/contacts-one.test.ts'], requiredTests: ['writes exact rows', 'rejects another tenant'] } },
      jobs: { 'contacts.sync': { definition: 'jobs/contacts.sync.json', producerOperationIds: ['contactOne'], testFiles: ['tests/lark/contacts-two.test.ts'], requiredTests: ['commits receipt'], lifecycle: { testFiles: ['tests/lark/auth-shared.test.ts'], requiredTests: ['old lease denied'] } } },
      internal: { 'platform.retry': { testFiles: ['tests/lark/auth-shared.test.ts'], requiredTests: ['private retry'] } },
    },
  }
}

describe('complete test file selection and acceptance boundaries', () => {
  it('separates development selectors from full module acceptance and rejects name filtering or escaping paths', () => {
    expect(parseRunnerArgs(['--module=contacts'])).toMatchObject({ mode: 'acceptance', module: 'contacts' })
    expect(parseRunnerArgs(['--test=tests/lark/contacts-one.test.ts', '--operation=contactOne', '--plan'])).toMatchObject({ mode: 'development', plan: true })
    expect(parseRunnerArgs(['--test=tests/lark/files/upload.test.ts'])).toMatchObject({ mode: 'development', tests: ['tests/lark/files/upload.test.ts'] })
    for (const args of [['--module=contacts', '--operation=contactOne'], ['--module=contacts', '--test=tests/lark/contacts-one.test.ts'], ['--testNamePattern=success'], ['--test=tests/lark/../../outside.test.ts'], ['--test=tests/lark'], ['--module=unknown'], ['--operation=']]) expect(() => parseRunnerArgs(args)).toThrow()
  })
  it('selects whole API, produced Job and terminal/recovery files without reducing data assertions', () => {
    const plan = planLarkTests(parseRunnerArgs(['--operation=contactOne']), catalog())
    expect(plan).toMatchObject({ mode: 'development', acceptanceEligible: false, modules: [] })
    expect(plan.testPaths).toEqual(['tests/lark/auth-shared.test.ts', 'tests/lark/contacts-one.test.ts', 'tests/lark/contacts-two.test.ts'])
    expect(plan.requiredTests).toEqual(['commits receipt', 'old lease denied', 'rejects another tenant', 'writes exact rows'])
    expect(plan.reasons['tests/lark/contacts-two.test.ts']).toEqual(['produced-job:contacts.sync'])
  })
  it('preserves all module tests, shared Worker/MySQL coverage and internal commands for acceptance', () => {
    const data = catalog(), plan = planLarkTests(parseRunnerArgs(['--module=contacts']), data)
    expect(plan.acceptanceEligible).toBe(true)
    expect(plan.modules).toEqual(['contacts'])
    expect(plan.testPaths).toEqual([...data.availableTests].sort())
    expect(plan.requiredTests).toContain('private retry')
  })
  it('fails closed for unknown, ambiguous, missing fixed bindings and deleted required files', () => {
    expect(() => planLarkTests(parseRunnerArgs(['--operation=unknown']), catalog())).toThrow('Unknown')
    const duplicate = catalog(); duplicate.inventory.operations.push(duplicate.inventory.operations[0])
    expect(() => planLarkTests(parseRunnerArgs(['--operation=contactOne']), duplicate)).toThrow('ambiguous')
    const changed = catalog(); changed.manifest.http[0].uuid = 'new'
    expect(() => planLarkTests(parseRunnerArgs(['--operation=contactOne']), changed)).toThrow('fixed binding')
    const missing = catalog(); missing.availableTests = missing.availableTests.filter(path => !path.includes('auth-shared'))
    expect(() => planLarkTests(parseRunnerArgs(['--operation=contactOne']), missing)).toThrow('Missing')
  })
  it('cannot place a development report at the module acceptance path', () => {
    const root = '/example/server', plan = planLarkTests(parseRunnerArgs(['--test=tests/lark/contacts-one.test.ts']), catalog())
    expect(reportDestination(root, plan, 'run-1')).toBe('/example/server/artifacts/lark-development/run-1')
    expect(reportDestination(root, { mode: 'acceptance' }, 'run-1')).toBe('/example/server/artifacts')
  })
  it('reports fixture setup costs separately without treating metrics as case/data evidence', () => {
    expect(summarizeFixtureMetrics([{ baseline: { mode: 'built', setupMs: 6000 }, totalSetupMs: 7500 },
      { baseline: { mode: 'reused', setupMs: 200 }, totalSetupMs: 1500 }, { baseline: { mode: 'fresh', setupMs: 5500 }, totalSetupMs: 7000 }]))
      .toEqual({ count: 3, baselineModes: { built: 1, reused: 1, fresh: 1 }, totalSetupMs: 16000, baselineSetupMs: 11700 })
  })
})

describe('pinned Node build reuse', () => {
  async function fixture() {
    const root = await directory(), cachePath = join(root, 'artifacts/cache.json')
    await mkdir(join(root, '.output'), { recursive: true })
    let calls = 0, inputs = { schema: 1, source: 'original' }
    const options = { root, cachePath, revision: async () => inputs, runBuild: async () => { calls++; await writeFile(join(root, '.output/index.mjs'), 'build-' + calls); return 0 } }
    return { options, calls: () => calls, change: value => { inputs = value } }
  }
  it('reuses only matching input and actual artifact digests', async () => {
    const f = await fixture()
    expect((await prepareBuild(f.options)).reused).toBe(false)
    expect((await prepareBuild(f.options)).reused).toBe(true)
    expect(f.calls()).toBe(1)
    await writeFile(join(f.options.root, '.output/index.mjs'), 'tampered')
    expect((await prepareBuild(f.options)).reused).toBe(false)
    expect(f.calls()).toBe(2)
    f.change({ schema: 1, source: 'changed' })
    expect((await prepareBuild(f.options)).reused).toBe(false)
    expect(f.calls()).toBe(3)
  })
  it('rejects builds whose inputs change during compilation and never caches failed builds', async () => {
    const f = await fixture()
    await expect(prepareBuild({ ...f.options, runBuild: async () => 1 })).rejects.toThrow('build failed')
    await expect(readFile(f.options.cachePath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(prepareBuild({ ...f.options, runBuild: async () => { const result = await f.options.runBuild(); f.change({ source: 'raced' }); return result } })).rejects.toThrow('changed during')
    await expect(readFile(f.options.cachePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('a malformed cache or explicit rebuild cannot reuse an old artifact', async () => {
    const f = await fixture(); await prepareBuild(f.options)
    expect((await prepareBuild({ ...f.options, rebuild: true })).reused).toBe(false)
    await writeFile(f.options.cachePath, 'not json')
    expect((await prepareBuild(f.options)).reused).toBe(false)
    expect(f.calls()).toBe(3)
  })
  it('refuses an artifact symlink outside the recorded output', async () => {
    const f = await fixture(); await prepareBuild(f.options)
    await writeFile(join(f.options.root, 'outside'), 'not pinned')
    await symlink('../outside', join(f.options.root, '.output/leak'))
    await expect(treeDigest(join(f.options.root, '.output'))).rejects.toThrow('escapes')
  })
  it('fingerprints actual local package bytes, nested dependency versions, configs, source and private environment digests', async () => {
    const root = await directory()
    const put = async (path, value) => { const filename = join(root, path); await mkdir(join(filename, '..'), { recursive: true }); await writeFile(filename, value) }
    await put('server/assets/lark/manifest.json', '{"releaseId":"v1"}')
    await put('node_modules/mokelay-server-core/package.json', '{"name":"mokelay-server-core","version":"same"}')
    await put('node_modules/mokelay-server-core/dist/index.js', 'original core')
    await put('node_modules/library/package.json', '{"name":"library","version":"1"}')
    await put('node_modules/library/node_modules/nested/package.json', '{"name":"nested","version":"1"}')
    await put('nitro.config.ts', 'original config')
    await put('package-lock.json', '{}')
    await put('.env', 'PRIVATE_TEST_PASSWORD=never-print-this')
    const env = { NODE_ENV: 'production', NITRO_PRIVATE_KEY: 'never-print-this-either' }
    const first = await buildInputRevision(root, env)
    expect(first.dependencies.packageCount).toBe(3)
    expect(JSON.stringify(first)).not.toContain('never-print-this')
    for (const [path, changed] of [['node_modules/mokelay-server-core/dist/index.js', 'new core'], ['node_modules/library/node_modules/nested/package.json', '{"name":"nested","version":"2"}'], ['nitro.config.ts', 'new config'], ['server/assets/lark/manifest.json', '{"releaseId":"v2"}'], ['package-lock.json', '{"changed":true}']]) {
      const previous = await buildInputRevision(root, env); await put(path, changed)
      expect(await buildInputRevision(root, env)).not.toEqual(previous)
    }
    const previous = await buildInputRevision(root, env)
    expect((await buildInputRevision(root, { ...env, NITRO_PRIVATE_KEY: 'rotated' })).environmentSha256).not.toBe(previous.environmentSha256)
  })
})

describe('explicit module acceptance dependency catalog', () => {
  function classified() {
    const data = catalog()
    data.availableTests.push('tests/lark-mysql/unrelated-history.test.ts', 'tests/unit/messenger-media-provider.test.ts')
    data.dependencyMetadata = {
      schemaVersion: 1,
      moduleProfiles: { contacts: { groups: ['runtime'], operations: [], jobs: [], internal: ['platform.retry'] } },
      groups: { runtime: { dependsOn: [] } },
      tests: Object.fromEntries(data.availableTests.map(path => [path, { owners: path.includes('contacts-') ? ['contacts'] : ['other'], groups: path.includes('job-store') || path.includes('worker-') || path.includes('isolation') ? ['runtime'] : [] }])),
      jobs: { 'jobs/contacts.sync.json': { module: 'contacts' } }, internal: { 'platform.retry': { module: 'platformjobs' } },
    }
    return data
  }
  it('keeps every own API, job, lifecycle assertion and required infrastructure while excluding unrelated whole modules', () => {
    const data = classified(), plan = planLarkTests(parseRunnerArgs(['--module=contacts']), data)
    expect(plan.dependencySelection.strategy).toBe('explicit-dependencies')
    expect(plan.testPaths).not.toContain('tests/lark-mysql/unrelated-history.test.ts')
    expect(plan.testPaths).toContain('tests/lark/auth-shared.test.ts')
    expect(plan.testPaths).toContain('tests/lark-mysql/isolation.test.ts')
    expect(plan.requiredTests).toEqual(['commits receipt', 'old lease denied', 'private retry', 'rejects another tenant', 'writes exact rows'])
    expect(plan.modules).toEqual(['contacts'])
  })
  it('requires a cross-owner Job plus its real service operation without claiming the other module accepted', () => {
    const data = classified(); data.manifest.assets.push({ kind:'job',path:'jobs/messenger.media.json',module:'messenger' })
    data.dependencyMetadata.jobs['jobs/messenger.media.json']={module:'messenger'}
    data.dependencyMetadata.moduleProfiles.contacts.jobs=['jobs/messenger.media.json']
    data.dependencyMetadata.moduleProfiles.contacts.operations=['mediaResult']
    data.acceptance.jobs['messenger.media']={definition:'jobs/messenger.media.json',testFiles:['tests/unit/messenger-media-provider.test.ts'],requiredTests:['media timeout rejected']}
    data.inventory.operations.push({module:'messenger',operationId:'mediaResult',canonicalOperation:'POST /media',reservedDslUuid:'media-fixed'})
    data.manifest.http.push({module:'messenger',uuid:'media-fixed',origin:{method:'POST',path:'/media'}})
    data.acceptance.operations['POST /media']={testFiles:['tests/unit/messenger-media-provider.test.ts'],requiredTests:['mTLS result validates rows']}
    const plan=planLarkTests(parseRunnerArgs(['--module=contacts']),data)
    expect(plan.modules).toEqual(['contacts']);expect(plan.requiredTests).toContain('mTLS result validates rows');expect(plan.requiredTests).toContain('media timeout rejected')
    expect(plan.reasons['tests/unit/messenger-media-provider.test.ts']).toContain('dependency-job:messenger.media')
  })
  it.each(['test','job','internal','cycle','malformed'])('catalog drift (%s) reverts to conservative coverage with a visible reason', mode=>{
    const data=classified()
    if(mode==='test')data.availableTests.push('tests/lark-mysql/new-security.test.ts')
    if(mode==='job')data.manifest.assets.push({kind:'job',path:'jobs/new.json',module:'auth'})
    if(mode==='internal')data.manifest.internal=[{name:'new.privileged'}]
    if(mode==='cycle')data.dependencyMetadata.groups.runtime.dependsOn=['runtime']
    if(mode==='malformed')data.dependencyMetadata.tests[data.availableTests[0]].owners=null
    const plan=planLarkTests(parseRunnerArgs(['--module=contacts']),data)
    expect(plan.dependencySelection.strategy).toBe('legacy-conservative');expect(plan.dependencySelection.fallbackReasons).not.toEqual([]);expect(plan.testPaths).toContain('tests/lark-mysql/unrelated-history.test.ts');expect(plan.testPaths).toContain('tests/unit/messenger-media-provider.test.ts')
  })
  it('cannot waive missing profile dependencies, deleted required files, missing job cases or unimplemented operations',()=>{
    let data=classified();data.dependencyMetadata.moduleProfiles.contacts.jobs=['jobs/missing.json'];expect(()=>planLarkTests(parseRunnerArgs(['--module=contacts']),data)).toThrow('absent from the release')
    data=classified();data.dependencyMetadata.moduleProfiles.contacts.operations=['notImplemented'];expect(()=>planLarkTests(parseRunnerArgs(['--module=contacts']),data)).toThrow('dependency operationId')
    data=classified();data.availableTests=data.availableTests.filter(p=>!p.includes('isolation'));expect(()=>planLarkTests(parseRunnerArgs(['--module=contacts']),data)).toThrow('Missing required dependency test')
    data=classified();delete data.acceptance.jobs['contacts.sync'];expect(()=>planLarkTests(parseRunnerArgs(['--module=contacts']),data)).toThrow('Job lacks a unique acceptance binding')
  })
  it('takes full unit file selectors without test-name filtering and pins catalog identity in the plan',()=>{
    expect(parseRunnerArgs(['--test=tests/unit/messenger-media-provider.test.ts']).mode).toBe('development')
    const data=classified(), before=planLarkTests(parseRunnerArgs(['--module=contacts']),data);data.dependencyMetadata.notes=['Reviewed dependency explanation'];const after=planLarkTests(parseRunnerArgs(['--module=contacts']),data);expect(before.dependencySelection.metadataSha256).not.toBe(after.dependencySelection.metadataSha256)
  })
})

it('pins fixed operation identity while allowing acceptance status/counters to be recorded',()=>{
 const inventory={operations:[{module:'files',operationId:'upload',canonicalOperation:'POST /上传',reservedDslUuid:'fixed',implementation:{status:'pending'}}]};const before=operationBindingDigest(inventory);inventory.operations[0].implementation.status='verified';inventory.implementedCount=1;expect(operationBindingDigest(inventory)).toBe(before);inventory.operations[0].reservedDslUuid='changed';expect(operationBindingDigest(inventory)).not.toBe(before)
})
it('conservative catalog fallback cannot silently drop a declared dependency Job',()=>{
 const data=catalog();data.dependencyMetadata={schemaVersion:1,moduleProfiles:{contacts:{groups:[],operations:[],jobs:['jobs/required-media.json'],internal:[]}},groups:{},tests:{},jobs:{},internal:{}};expect(()=>planLarkTests(parseRunnerArgs(['--module=contacts']),data)).toThrow('Required dependency Job is absent')
})

it('packaged host and Auth documentation entrypoints retain identical isolated setup and stable case ownership',async()=>{
  const host=await readFile('tests/lark/node-artifact.test.ts','utf8'),auth=await readFile('tests/lark/auth-documentation-artifact.test.ts','utf8')
  const prefix=text=>text.slice(0,text.indexOf("\nit('LARK-"))
  expect(prefix(host)).not.toBe('');expect(prefix(host)).toBe(prefix(auth))
  const cases=text=>[...text.matchAll(/^it\('(LARK-(?:NODE|DOC)-[0-9]+):/gm)].map(match=>match[1])
  expect(cases(host)).toEqual(['LARK-NODE-001','LARK-NODE-004','LARK-NODE-006'])
  expect(cases(auth)).toEqual(Array.from({length:21},(_,index)=>'LARK-DOC-'+String(index+1).padStart(3,'0')))
  for(const text of [host,auth])expect(text.match(/^it\(/gm)?.length).toBe(cases(text).length)
  expect(host+auth).not.toMatch(/(?:import|from)[^\n]*lark-node-artifact/)
})

describe('complete, resumable MySQL acceptance', () => {
  const args = ['--matrix', '--resume']
  it('includes all complete files, HTTP, Job recovery and internal cases, with the release clients enabled', () => {
    const data = catalog(), plan = planLarkTests(parseRunnerArgs(args), data)
    expect(plan.modules).toEqual([])
    expect(plan.testPaths).toEqual([...data.availableTests].sort())
    expect(plan.requiredTests).toEqual(['commits receipt','old lease denied','private retry','rejects another tenant','writes exact rows'])
    expect(releaseEnvironment(plan,'release-v1',{})).toMatchObject({LARK_TASKS_DOCUMENTED:'1', LARK_MESSENGER_RELEASE:'release-v1',
      LARK_DOCS_PRODUCERS:'1',LARK_DOCS_PACKAGED:'1',LARK_CALENDAR_RELEASE:'release-v1'})
    expect(releaseEnvironment({mode:'development'},'release-v1')).toEqual({})
    expect(() => releaseEnvironment(plan,'release-v1',{LARK_ALERT_CANDIDATE:'1'})).toThrow('candidate')
    for (const mixed of [['--resume'],[...args,'--module=auth'],[...args,'--operation=contactOne'],[...args,'--test=tests/lark/contacts-one.test.ts']])
      expect(() => parseRunnerArgs(mixed)).toThrow()
    expect(() => planLarkTests(parseRunnerArgs(args), {...data, dialect:'postgres'})).toThrow('MySQL')
  })
  it('permits preview of missing bindings but refuses to execute a partial registry', () => {
    const data = catalog()
    data.acceptance.jobs = {}
    data.acceptance.operations = {}
    const plan = planLarkTests(parseRunnerArgs([...args,'--plan']), data)
    expect(plan.dependencySelection.missing).toEqual(['POST /original','jobs/contacts.sync.json'])
    expect(() => planLarkTests(parseRunnerArgs(args), data)).toThrow('Incomplete acceptance')
  })
  it('matches a duplicate operation to the producer Job owner, never to a different owner', () => {
    const data = catalog()
    data.inventory.operations.push({module:'calendar', operationId:'contactOne', canonicalOperation:'POST /other',reservedDslUuid:'other'})
    data.manifest.http.push({module:'calendar',uuid:'other',origin:{method:'POST',path:'/other',operationId:'contactOne'}})
    data.acceptance.operations['POST /other'] = {testFiles:['tests/lark/auth-shared.test.ts']}
    expect(() => planLarkTests(parseRunnerArgs(['--operation=contactOne']), data)).toThrow('ambiguous')
    const selected = name => planLarkTests(parseRunnerArgs(['--operation='+name]),data).testPaths
    expect(selected('calendar:contactOne')).toEqual(['tests/lark/auth-shared.test.ts'])
    expect(selected('contacts:contactOne')).toContain('tests/lark/contacts-two.test.ts')
    data.inventory.operations.push(data.inventory.operations[0])
    expect(() => selected('calendar:contactOne')).toThrow('ambiguous Job producer')
  })
  it('assigns each complete file once regardless of source order and isolates packaged fixtures', () => {
    const paths = catalog().availableTests
    const heavy = new Set([paths[0]])
    const split = files => partitionAcceptanceFiles(files, undefined, heavy)
    const shards = split(paths)
    expect(shards).toEqual(split([...paths].reverse()))
    expect(shards.flatMap(shard => shard.testPaths).sort()).toEqual([...paths].sort())
    expect(shards.find(shard => shard.lane==='exclusive').testPaths).toEqual([paths[0]])
    expect(() => split([...paths,paths[0]])).toThrow('distinct')
  })
  const testPaths = ['tests/lark/auth.test.ts','tests/lark/contacts.test.ts']
  const shards = partitionAcceptanceFiles(testPaths)
  it('invalidates an edited service scenario independently but never shares fixtures across revisions',async()=>{
    const root = await directory()
    await mkdir(join(root,'tests/lark'),{recursive:true})
    for (const path of testPaths) await writeFile(join(root,path),'original')
    const snapshot = async () => testInputRevision(root,shards,(await treeDigest(join(root,'tests'))).sha256)
    const original = await snapshot()
    await writeFile(join(root,testPaths[0]),'changed assertion')
    const revised = await snapshot()
    expect(original.common).toBe(revised.common)
    expect(revised.shards.map((s,i)=>s.testSha256===original.shards[i].testSha256)).toEqual([false,true])
    await writeFile(join(root,'tests/shared.ts'),'new fixture')
    expect((await snapshot()).common).not.toBe(revised.common)
  })
  it('rechecks every unit suite but preserves independent service receipts after unit-only revisions',async()=>{
    const root = await directory()
    const paths = [...testPaths,'tests/unit/first.test.ts','tests/unit/second.test.ts']
    await mkdir(join(root,'tests/lark'),{recursive:true})
    await mkdir(join(root,'tests/unit'),{recursive:true})
    for (const test of paths) await writeFile(join(root,test),'original')
    const groups = paths.map((path,i)=>({id:'group-'+i,testPaths:[path]}))
    const snapshot = async () => testInputRevision(root,groups,(await treeDigest(join(root,'tests'))).sha256)
    const original = await snapshot()
    await writeFile(join(root,paths[2]),'new assertion')
    const revised = await snapshot()
    expect(revised.common).toBe(original.common)
    expect(revised.shards.map((s,i)=>s.testSha256===original.shards[i].testSha256)).toEqual([true,true,false,false])
    await writeFile(join(root,paths[1]),"import '../unit/first.test.ts'")
    const dependent = await snapshot()
    await writeFile(join(root,paths[2]),'changed unit dependency')
    expect((await snapshot()).common).not.toBe(dependent.common)
  })
  function passed(shard) {
    const testResults = shard.testPaths.map(name=>({name,status:'passed',assertionResults:[{status:'passed',title:'writes exact rows'}]}))
    return {code:0,raw:{success:true,numTotalTests:testResults.length,numPassedTests:testResults.length,testResults},
      evidence:[{testFile:shard.testPaths[0],testName:'writes exact rows',kind:'api-data-assertion'}],fixtureMetrics:[{}]}
  }
  it('rejects a green summary for skipped assertions, duplicated files, absent cases, and terminated processes', () => {
    const pair = {testPaths}
    expect(completeSlice(pair,passed(pair))).toBe(true)
    for (const mutate of [r=>r.code=1, r=>r.raw.numTodoTests=1, r=>r.raw.testResults[0].assertionResults[0].status='pending',
      r=>r.raw.testResults[1].name=testPaths[0],r=>r.raw.testResults.pop(), r=>r.raw.testResults[1].assertionResults=[]]) {
      const result = passed(pair)
      mutate(result)
      expect(completeSlice(pair,result)).toBe(false)
    }
  })
  it('replays only failed, missing or damaged slices under matching identity and retains all per-file data evidence',async()=>{
    const cacheDirectory = await directory(), calls = []
    const runShard = async shard=>{
      calls.push(shard.id)
      const result = passed(shard)
      if(calls.length===2)result.code=1
      return result
    }
    const run = (resume, fingerprint='v1') => runAcceptanceMatrix({shards,cacheDirectory,fingerprint,resume,runShard})
    expect((await run(false)).code).toBe(1)
    const resumed = await run(true)
    expect(resumed.matrix.shards.map(s=>s.reused)).toEqual([true,false])
    expect(resumed.code).toBe(0)
    expect(resumed.evidence.map(item=>item.testFile)).toEqual(testPaths)
    expect(resumed.raw.numPassedTests).toBe(2)
    const path = join(cacheDirectory,'v1',shards[0].id+'.json')
    const cached = JSON.parse(await readFile(path,'utf8'))
    cached.data.result.evidence=[]
    await writeFile(path,JSON.stringify(cached))
    expect((await run(true)).matrix.shards.map(s=>s.reused)).toEqual([false,true])
    expect((await run(true,'v2')).matrix.shards.map(s=>s.reused)).toEqual([false,false])
    expect((await run(false,'v2')).matrix.shards.map(s=>s.reused)).toEqual([false,false])
    expect(calls).toHaveLength(8)
  })
  it('never restores a previous successful generation after interrupted fresh execution or input drift',async()=>{
    const cacheDirectory = await directory()
    const options = {shards,cacheDirectory,fingerprint:'v3',runShard:async shard=>passed(shard)}
    await runAcceptanceMatrix(options)
    await expect(runAcceptanceMatrix({...options,verify:async()=>false})).rejects.toThrow('inputs changed')
    const result=await runAcceptanceMatrix({...options,resume:true})
    expect(result.matrix.shards.every(shard=>!shard.reused)).toBe(true)
  })
})

