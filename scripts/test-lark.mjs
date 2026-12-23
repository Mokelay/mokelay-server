import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir, readdir, readlink, realpath, mkdtemp, rm, stat, rename } from 'node:fs/promises'
import { resolve, join, sep, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveAcceptanceDependencies, matchingOperations, partitionAcceptanceFiles } from './lark-test-dependencies.mjs'

const modules = new Set(['auth', 'organization', 'contacts', 'messenger', 'tasks', 'calendar', 'docs', 'files'])
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const jsonDigest = value => sha(JSON.stringify(value))
// Completion status changes during recording; fixed migration identities may not.
export const operationBindingDigest = inventory => jsonDigest(inventory.operations.map(row => ({ module:row.module, operationId:row.operationId, canonicalOperation:row.canonicalOperation, reservedDslUuid:row.reservedDslUuid })))
const testPattern = /^tests\/(?:lark|lark-mysql|unit)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.test\.(?:ts|mjs|js)$/

/** Targeted development always executes complete files; test-name filtering is
 * intentionally absent so business and MySQL assertions cannot be selected out. */
export function parseRunnerArgs(args) {
  const options = { module: undefined, tests: [], operations: [], plan: false, rebuild: false }
  for (const arg of args) {
    if (arg === '--plan' && !options.plan) options.plan = true
    else if (arg === '--matrix' && !options.matrix) options.matrix = true
    else if (arg === '--resume' && !options.resume) options.resume = true
    else if (arg === '--rebuild' && !options.rebuild) options.rebuild = true
    else if (arg.startsWith('--module=') && !options.module && modules.has(arg.slice(9))) options.module = arg.slice(9)
    else if (arg.startsWith('--test=') && testPattern.test(arg.slice(7))) options.tests.push(arg.slice(7))
    else if (arg.startsWith('--operation=') && /^[A-Za-z0-9_.:-]{1,160}$/.test(arg.slice(12))) options.operations.push(arg.slice(12))
    else throw new Error('Usage: test-lark.mjs [--matrix [--resume] | --module=<module> | --test=tests/lark/<file>.test.ts --operation=[module:]operationId] [--plan] [--rebuild]')
  }
  if (options.resume && !options.matrix) throw new Error('Resume requires --matrix')
  if (options.matrix && (options.module || options.tests.length || options.operations.length)) throw new Error('The matrix requires complete application acceptance')
  if (options.module && (options.tests.length || options.operations.length)) throw new Error('Module acceptance cannot be mixed with targeted development selectors')
  options.tests = [...new Set(options.tests)]
  options.operations = [...new Set(options.operations)]
  return { ...options, mode: options.tests.length || options.operations.length ? 'development' : 'acceptance' }
}

export function planLarkTests(options, { manifest, inventory, acceptance, availableTests, dialect, dependencyMetadata }) {
  const available = new Set(availableTests), files = new Map(), requiredTests = new Set(), selectedOperations = new Set()
  let dependencySelection = { strategy: options.mode === 'development' ? 'explicit-development' : 'complete-application', fallbackReasons: [] }
  const add = (file, reason) => {
    if (!testPattern.test(file) || !available.has(file)) throw new Error('Missing or invalid complete test file: ' + file)
    if (!files.has(file)) files.set(file, new Set())
    files.get(file).add(reason)
  }
  const include = (binding, reason) => {
    if (!binding || !Array.isArray(binding.testFiles) || !binding.testFiles.length) throw new Error('Missing acceptance binding: ' + reason)
    for (const file of [...binding.testFiles, ...(binding.lifecycle?.testFiles ?? [])]) add(file, reason)
    for (const name of [...(binding.requiredTests ?? []), ...(binding.lifecycle?.requiredTests ?? [])]) requiredTests.add(name)
  }
  const producersOf = (kind, binding) => {
    const asset = manifest.assets.find(asset => asset.kind === 'job' && asset.path === binding.definition)
    return [binding.producerOperationId, ...(binding.producerOperationIds ?? [])].filter(Boolean).map(name => {
      const matches = matchingOperations(inventory.operations, name, asset?.module ?? kind.split('.')[0])
      if (matches.length !== 1) throw new Error('Unknown or ambiguous Job producer: ' + kind + ' / ' + name)
      return matches[0].canonicalOperation
    })
  }
  const requireOperation = row => {
    const entry = manifest.http.find(entry => entry.origin.method + ' ' + entry.origin.path === row.canonicalOperation)
    if (!entry || (options.matrix && entry.origin.operationId !== row.operationId) || entry.module !== row.module || entry.uuid !== row.reservedDslUuid || !acceptance.operations[row.canonicalOperation]) throw new Error('Operation lacks an executable fixed binding and acceptance cases: ' + row.operationId)
    include(acceptance.operations[row.canonicalOperation], 'operation:' + row.operationId)
    selectedOperations.add(row.canonicalOperation)
  }
  if (options.mode === 'development') {
    for (const file of options.tests) add(file, 'explicit-file')
    for (const operation of options.operations) {
      const rows = matchingOperations(inventory.operations, operation)
      if (rows.length !== 1) throw new Error('Unknown or ambiguous original operationId: ' + operation)
      requireOperation(rows[0])
      for (const [kind, binding] of Object.entries(acceptance.jobs ?? {})) {
        const producers = producersOf(kind, binding)
        if (producers.includes(rows[0].canonicalOperation)) {
          if (!manifest.assets.some(asset => asset.kind === 'job' && asset.path === binding.definition)) throw new Error('Selected operation Job is absent from the release: ' + kind)
          include(binding, 'produced-job:' + kind)
        }
      }
    }
  } else if (options.module) {
    const expected = inventory.operations.filter(row => row.module === options.module)
    if (!expected.length) throw new Error('A module run requires declared operations')
    dependencySelection = resolveAcceptanceDependencies(options.module, { metadata: dependencyMetadata, manifest, acceptance, availableTests })
    if (dependencySelection.strategy === 'explicit-dependencies') {
      for (const file of dependencySelection.testPaths) if (dialect === 'mysql' || !file.startsWith('tests/lark-mysql/')) add(file, 'dependency-profile:' + options.module)

    } else {
      for (const file of ['tests/lark/job-store.test.ts', 'tests/lark/worker-dsl.test.ts', 'tests/lark/node-worker-artifact.test.ts']) add(file, 'shared-worker-infrastructure')
      if (dialect === 'mysql') for (const file of availableTests.filter(file => file.startsWith('tests/lark-mysql/'))) add(file, 'mysql-infrastructure')
      // Unit catalogs are explicit; on drift keep all available units rather than silently losing a new host/protocol regression.
      for (const file of availableTests.filter(file => file.startsWith('tests/unit/'))) add(file, 'conservative-host-infrastructure')
      for (const [name, binding] of Object.entries(acceptance.internal ?? {})) include(binding, 'shared-internal:' + name)
    }
    for (const operationId of dependencySelection.operations) {
      const rows = matchingOperations(inventory.operations, operationId)
      if (rows.length !== 1) throw new Error('Unknown or ambiguous dependency operationId: ' + operationId)
      requireOperation(rows[0])
    }
    for (const name of dependencySelection.internal) include(acceptance.internal?.[name], 'dependency-internal:' + name)
    for (const path of dependencySelection.jobs) {
      if (!manifest.assets.some(asset => asset.kind === 'job' && asset.path === path)) throw new Error('Required dependency Job is absent from the release: ' + path)
      const matches = Object.entries(acceptance.jobs ?? {}).filter(([, binding]) => binding.definition === path)
      if (matches.length !== 1) throw new Error('Required dependency Job lacks a unique acceptance binding: ' + path)
      include(matches[0][1], 'dependency-job:' + matches[0][0])
    }
    // Own-module suites and every declared HTTP binding remain unconditional.
    for (const file of availableTests.filter(file => file.startsWith('tests/lark/' + options.module + '-') || file.startsWith('tests/lark-mysql/' + options.module + '-'))) add(file, 'complete-module')
    for (const row of expected) requireOperation(row)
    for (const asset of manifest.assets.filter(asset => asset.kind === 'job' && asset.module === options.module)) {
      const matches = Object.entries(acceptance.jobs ?? {}).filter(([, binding]) => binding.definition === asset.path)
      if (matches.length !== 1) throw new Error('Module Job lacks a unique acceptance binding: ' + asset.path)
      include(matches[0][1], 'module-job:' + matches[0][0])
    }
    for (const [kind, binding] of Object.entries(acceptance.jobs ?? {})) {
      const producers = producersOf(kind, binding)
      if (producers.some(operation => selectedOperations.has(operation))) {
        if (!manifest.assets.some(asset => asset.kind === 'job' && asset.path === binding.definition)) throw new Error('Produced Job is absent from the release: ' + kind)
        include(binding, 'produced-job:' + kind)
      }
    }
  } else {
    if (options.matrix) {
      if (dialect !== 'mysql') throw new Error('The matrix requires MySQL lark')
      const expected = inventory.operations
      if (!expected.length || expected.length !== manifest.http.length || new Set(expected.map(row => row.reservedDslUuid)).size !== expected.length) throw new Error('Incomplete HTTP release or duplicate UUID')
      const missing = expected.filter(row => !acceptance.operations[row.canonicalOperation]).map(row => row.canonicalOperation)
      const jobs = manifest.assets.filter(asset => asset.kind === 'job')
      const bindings = Object.entries(acceptance.jobs ?? {})
      for (const asset of jobs) if (bindings.filter(([, binding]) => binding.definition === asset.path).length !== 1) missing.push(asset.path)
      if (missing.length && !options.plan) throw new Error('Incomplete acceptance bindings (' + missing.length + '): ' + missing.slice(0, 5).join(', '))
      for (const row of expected) if (acceptance.operations[row.canonicalOperation]) requireOperation(row)
      if (Object.keys(acceptance.operations).length !== selectedOperations.size || bindings.some(([, b]) => !jobs.some(asset => asset.path === b.definition))) throw new Error('Stale acceptance binding')
      for (const [kind, binding] of bindings) {
        producersOf(kind, binding)
        include(binding, 'job:' + kind)
      }
      for (const [name, binding] of Object.entries(acceptance.internal ?? {})) include(binding, 'internal:' + name)
      dependencySelection = { ...dependencySelection, operationCount: expected.length, jobCount: jobs.length, missing }
    }
    for (const file of availableTests) if (file.startsWith('tests/lark/') || dialect === 'mysql') add(file, 'complete-application')
  }
  if (!files.size) throw new Error('A test run cannot select zero files')
  return { mode: options.mode, acceptanceEligible: options.mode === 'acceptance', modules: options.module ? [options.module] : [],
    selectors: { tests: options.tests, operations: options.operations }, dependencySelection: { ...dependencySelection, metadataSha256: dependencyMetadata ? jsonDigest(dependencyMetadata) : null }, testPaths: [...files.keys()].sort(), requiredTests: [...requiredTests].sort(),
    reasons: Object.fromEntries([...files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([file, reasons]) => [file, [...reasons].sort()])) }
}

export async function treeDigest(directory) {
  const files = [], pending = [], root = await realpath(directory)
  async function visit(relativePath = '') {
    for (const entry of await readdir(join(directory, relativePath), { withFileTypes: true })) {
      const path = relativePath ? `${relativePath}/${entry.name}` : entry.name
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) pending.push(path)
      else if (entry.isSymbolicLink()) {
        const target = await realpath(join(directory, path))
        if (!target.startsWith(root + sep)) throw new Error('Artifact link escapes its directory: ' + path)
        files.push([path, sha('symlink:' + await readlink(join(directory, path)))])
      } else throw new Error('Artifact contains a non-file entry: ' + path)
    }
  }
  await visit()
  // The packaged release has thousands of small files. Bound open descriptors
  // while hashing asynchronously, and preserve the original canonical ordering.
  let next = 0
  await Promise.all(Array.from({length:Math.min(pending.length, 24)}, async () => {
    while (next < pending.length) {
      const path = pending[next++]
      files.push([path, sha(await readFile(join(directory, path)))])
    }
  }))
  files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return { sha256: sha(files.map(([path, digest]) => `${digest}  ${path}\n`).join('')), entryCount: files.length }
}

// Only isolated Vitest entry points can be invalidated separately. A shared
// fixture, helper or configuration change invalidates every shard.
// Unit tests inspect other tests' source, so they pin the full tree as well.
// The full tests digest remains mandatory at every write and at registration.
export async function testInputRevision(root, shards, fullDigest) {
  const entries = new Map(), shared = []
  const names = new Set(shards.flatMap(shard => shard.testPaths))
  async function visit(dir) {
    for (const item of await readdir(join(root, dir), {withFileTypes:true})) {
      const path = dir + '/' + item.name
      if (item.isDirectory()) { await visit(path); continue }
      if (!item.isFile()) { shared.push([path, fullDigest]); continue }
      const bytes = await readFile(join(root, path))
      const digest = sha(bytes)
      // Conservatively make any reverse dependency on unit sources global.
      if (!path.startsWith('tests/unit/') && /(?:^|\/)unit\//m.test(bytes.toString('utf8'))) {
        shared.push([path, fullDigest])
      }
      if (names.has(path) && /^tests\/unit\/.+\.test\.(ts|mjs|js)$/.test(path)) {
        // Unit suites inspect test sources. Rerun all of them when any test
        // changes. The isolated service suites never import unit tests.
        entries.set(path, fullDigest)
        continue
      }
      if (names.has(path) && /^tests\/(lark|lark-mysql)\/.+\.test\.(ts|mjs|js)$/.test(path)) {
        entries.set(path, digest)
        // A suite importing another test stops being a leaf.
        if (/(?:from\s+|import\(|readFile\()['"][^'"]+\.test(?:\.[a-z]+)?['"]/.test(bytes.toString('utf8'))) shared.push([path, fullDigest])
      } else shared.push([path, digest])
    }
  }
  await visit('tests')
  return {
    common: jsonDigest(shared.sort(([a],[b]) => a.localeCompare(b))),
    shards: shards.map(shard => ({...shard, testSha256: jsonDigest(shard.testPaths.map(file => [file, entries.get(file) ?? fullDigest]))}))
  }
}

async function optionalFileDigest(path) {
  try { return sha(await readFile(path)) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

/** Record all installed package identities, including nested dependency copies.
 * Local Mokelay packages additionally pin their actual files, not only versions. */
export async function installedDependencies(root) {
  const entries = [], visited = new Set()
  async function packages(directory) {
    let items
    try { items = await readdir(directory, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    for (const item of items) {
      if (item.name.startsWith('.')) continue
      const path = join(directory, item.name)
      if (item.name.startsWith('@')) { await packages(path); continue }
      const actual = await realpath(path)
      let text
      try { text = await readFile(join(path, 'package.json'), 'utf8') } catch (error) { if (error.code === 'ENOENT') continue; throw error }
      const pkg = JSON.parse(text), key = relative(root, path).split(sep).join('/')
      entries.push({ path: key, name: pkg.name, version: pkg.version, packageSha256: sha(text),
        ...(String(pkg.name).startsWith('mokelay-') ? { content: await treeDigest(actual) } : {}) })
      if (!visited.has(actual)) { visited.add(actual); await packages(join(path, 'node_modules')) }
    }
  }
  await packages(join(root, 'node_modules'))
  entries.sort((a, b) => a.path.localeCompare(b.path))
  return { sha256: jsonDigest(entries), packageCount: entries.length }
}

export async function buildInputRevision(root, env = process.env) {
  const configNames = ['nitro.config.ts', 'nitro.config.js', 'nitro.config.mjs', 'tsconfig.json', 'package.json', 'package-lock.json', 'node_modules/.package-lock.json', 'scripts/include-render-page-assets.mjs', 'scripts/test-lark.mjs', 'scripts/lark-test-dependencies.mjs']
  // Nitro may load dotenv/config input. Only digests, never values, are recorded.
  for (const item of await readdir(root, { withFileTypes: true })) if (item.isFile() && /^\.env(?:\.|$)/.test(item.name)) configNames.push(item.name)
  const configuration = Object.fromEntries(await Promise.all(configNames.sort().map(async name => [name, await optionalFileDigest(join(root, name))])))
  const environment = Object.fromEntries(Object.entries(env).filter(([name]) => name === 'NODE_ENV' || name === 'NODE_OPTIONS' || name.startsWith('NITRO_') || name.startsWith('ROLLUP_')).sort(([a], [b]) => a.localeCompare(b)))
  environment.NITRO_PRESET = 'node-server'
  let publicAssets = null
  try { publicAssets = await treeDigest(join(root, 'public')) } catch (error) { if (error.code !== 'ENOENT') throw error }
  return { schemaVersion: 1, node: process.version, platform: process.platform, arch: process.arch, server: await treeDigest(join(root, 'server')),
    corePackage: await treeDigest(join(root, 'node_modules/mokelay-server-core/dist')), dependencies: await installedDependencies(root),
    configuration, publicAssets, environmentSha256: jsonDigest(environment) }
}

export async function prepareBuild({ root, cachePath, rebuild = false, runBuild, revision = () => buildInputRevision(root) }) {
  const start = performance.now(), inputs = await revision(), inputSha256 = jsonDigest(inputs)
  if (!rebuild) {
    try {
      const cached = JSON.parse(await readFile(cachePath, 'utf8'))
      if (cached.schemaVersion === 1 && cached.inputSha256 === inputSha256) {
        const artifact = await treeDigest(join(root, '.output'))
        if (JSON.stringify(artifact) === JSON.stringify(cached.artifact)) return { artifact, inputs, reused: true, inputSha256, durationMs: Math.round(performance.now() - start) }
      }
    } catch (error) { if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error }
  }
  if (await runBuild() !== 0) throw new Error('Lark Node artifact build failed; API tests were not run.')
  const artifact = await treeDigest(join(root, '.output'))
  if (inputSha256 !== jsonDigest(await revision())) throw new Error('Build inputs changed during compilation; no reusable artifact was recorded')
  await mkdir(resolve(cachePath, '..'), { recursive: true })
  await writeFile(cachePath, JSON.stringify({ schemaVersion: 1, inputSha256, artifact, createdAt: new Date().toISOString() }, null, 2) + '\n')
  return { artifact, inputs, reused: false, inputSha256, durationMs: Math.round(performance.now() - start) }
}

export function reportDestination(root, plan, runId) {
  return plan.mode === 'development'
    ? join(root, 'artifacts', 'lark-development', runId)
    : join(root, 'artifacts')
}

export function summarizeFixtureMetrics(metrics) {
  const sum = key => metrics.reduce((value, row) => value + (Number.isFinite(row[key]) ? row[key] : 0), 0)
  return { count: metrics.length, baselineModes: Object.fromEntries(['built', 'reused', 'fresh'].map(mode => [mode, metrics.filter(row => row.baseline?.mode === mode).length])),
    totalSetupMs: sum('totalSetupMs'), baselineSetupMs: metrics.reduce((value, row) => value + (Number.isFinite(row.baseline?.setupMs) ? row.baseline.setupMs : 0), 0) }
}



/** The formal runner must exercise the shipped definitions. Candidate manifests
 * and in-memory worker substitutes stay available to targeted development. */
export function releaseEnvironment(plan, releaseId, env = process.env) {
  if (plan.mode !== 'acceptance') return {}
  if (!releaseId || Object.keys(env).some(key => key.startsWith('LARK_') && key.includes('CANDIDATE') && env[key]))
    throw new Error('A formal run requires the published release, without candidate overrides')
  const result = { LARK_DOCS_PACKAGED:'1', LARK_DOCS_PRODUCERS:'1', LARK_TEST_BOOT_TIMEOUT_MS:env.LARK_TEST_BOOT_TIMEOUT_MS ?? '180000' }
  for (const name of ['MESSENGER','TASKS','CALENDAR','DOCS']) {
    result['LARK_' + name + '_RELEASE'] = releaseId
    result['LARK_' + name + '_DOCUMENTED'] = '1'
  }
  return result
}

async function readRecords(directory, optional = false) {
  let files
  try { files = await readdir(directory) }
  catch (error) { if (optional && error.code === 'ENOENT') return []; throw error }
  const records = []
  for (let start = 0; start < files.length; start += 32) {
    const batch = files.slice(start, start + 32).filter(name => name.endsWith('.json'))
    records.push(...await Promise.all(batch.map(async name => JSON.parse(await readFile(join(directory, name), 'utf8')))))
  }
  return records
}

export function completeSlice(shard, result) {
  const raw = result?.raw
  if (result?.code !== 0 || raw?.success !== true || raw.incomplete || raw.numPendingTests || raw.numTodoTests || raw.numFailedTests ||
      !Array.isArray(result.evidence) || !Array.isArray(result.fixtureMetrics) || raw.testResults?.length !== shard.testPaths.length) return false
  const remaining = new Set(shard.testPaths.map(file => resolve(file)))
  let passed = 0
  for (const suite of raw.testResults) {
    if (suite.status !== 'passed' || !remaining.delete(resolve(suite.name)) || !suite.assertionResults.length ||
        suite.assertionResults.some(test => test.status !== 'passed')) return false
    passed += suite.assertionResults.length
  }
  return !remaining.size && passed > 0 && passed === raw.numPassedTests && passed === raw.numTotalTests
}

async function atomicJson(path, value) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, JSON.stringify(value), {mode:0o600, flag:'wx'})
  await rename(temporary, path)
}

async function cachedResult(path, fingerprint, shard, generation) {
  try {
    const {data, checksum} = JSON.parse(await readFile(path, 'utf8'))
    if (data?.fingerprint === fingerprint && data.generation === generation && checksum === jsonDigest(data) &&
        jsonDigest(data.shard) === jsonDigest(shard) && completeSlice(shard, data.result)) return data.result
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error
  }
}

/** Each fresh run starts a new generation before invoking any test. A resumed
 * run may reuse only complete files with the same release/build/input digest.
 * Failed or interrupted shards have no receipt in the current generation. */
export async function runAcceptanceMatrix({shards, cacheDirectory, fingerprint, resume, runShard, verify = async () => true, log = () => {}}) {
  const folder = join(cacheDirectory, fingerprint)
  await mkdir(folder, {recursive:true, mode:0o700})
  const pointer = join(folder, 'generation.json')
  let generation
  if (resume) {
    try { generation = JSON.parse(await readFile(pointer, 'utf8')).generation }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
  }
  if (!/^[a-f0-9-]{36}$/.test(generation)) {
    generation = randomUUID()
    await atomicJson(pointer, {generation})
  }
  const matrix = { fingerprint, generation, shards:[] }
  const raw = {success:true, testResults:[], startTime:Date.now()}
  const evidence = [], fixtureMetrics = []
  for (const shard of shards) {
    const path = join(folder, shard.id + '.json')
    const cached = resume ? await cachedResult(path, fingerprint, shard, generation) : undefined
    log(shard.id + ' ' + (cached ? 'restored' : 'running') + ' (' + shard.testPaths.length + ' files)')
    const result = cached ?? await runShard(shard)
    const passed = completeSlice(shard, result)
    if (passed && !cached) {
      if (!await verify()) throw new Error('Acceptance inputs changed while executing ' + shard.id + '. Shard was not cached.')
      const data = {fingerprint, generation, shard, result}
      await atomicJson(path, {data, checksum:jsonDigest(data)})
    }
    if (!passed) { raw.success = false; log(shard.id + ' failed; remaining shards will still run') }
    if (result.raw.incomplete) raw.incomplete = true
    raw.startTime = Math.min(raw.startTime, result.raw.startTime ?? raw.startTime)
    raw.testResults.push(...result.raw.testResults)
    for (const key of ['numTotalTestSuites','numPassedTestSuites','numFailedTestSuites','numPendingTestSuites',
      'numTotalTests','numPassedTests','numFailedTests','numPendingTests','numTodoTests']) raw[key] = (raw[key] ?? 0) + (result.raw[key] ?? 0)
    for (const record of result.evidence) evidence.push(record)
    fixtureMetrics.push(...result.fixtureMetrics)
    matrix.shards.push({...shard, status:passed ? 'passed' : 'failed', reused:Boolean(cached), durationMs:result.durationMs,
      passed:result.raw.numPassedTests, failed:result.raw.numFailedTests, records:result.evidence.length})
  }
  return {raw, code:raw.success ? 0 : 1, matrix, evidence, fixtureMetrics}
}

async function documentationRevision(root) {
  const files = []
  for (const module of modules) {
    const directory = join(root, 'design', module === 'files' ? 'platform/api' : module + '/tech-doc/api')
    const names = (await readdir(directory)).filter(name => name.endsWith('.sh') || /^(?:openapi|integration|jobs|asyncapi|catalog)\.json$/.test(name))
    if (!names.includes('openapi.json') || !names.includes('dsl-calls.sh')) throw new Error('Incomplete documented API: ' + module)
    for (const name of names.sort()) files.push([module, name, sha(await readFile(join(directory, name)))])
  }
  return jsonDigest(files)
}

export async function main() {
const runStarted = performance.now()
const directory = resolve('artifacts')
const options = parseRunnerArgs(process.argv.slice(2))
const selectedModule = options.module
// Each suite owns a full local MySQL lark database. Bound concurrent suites so startup,
// Argon2 and release preflight do not exhaust the machine and invalidate timings.
// Default to serial execution; dedicated test hosts may explicitly raise the limit.
// Integration scenarios include multiple real HTTP commands, password hashing
// and database assertions. This is the scenario budget, not an API deadline.
// A matrix scenario can include real commits, WS heartbeats and receipt drains.
// No request, database or worker deadline is increased by this test harness.
const scenarioTimeoutMs = options.matrix ? 90_000 : 30_000
const workers=Number(process.env.LARK_TEST_WORKERS??1)
if(!Number.isInteger(workers)||workers<1||workers>8)throw new Error('LARK_TEST_WORKERS must be an integer from 1 to 8')
const manifestPath = resolve('server/assets/lark/manifest.json')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const databaseDialect = process.env.LARK_TEST_DATABASE ?? 'mysql'
if (!['mysql','postgres'].includes(databaseDialect)) throw new Error('Unsupported test database dialect')
const specificationRoot = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
async function databaseRevision() {
  if (databaseDialect !== 'mysql') return {dialect:databaseDialect}
  const models = await Promise.all(['schema','security','seed'].map(async kind => {
    const document=JSON.parse(await readFile(join(specificationRoot,'design/platform/db/mysql',kind+'.manifest.json'),'utf8'))
    return [kind+'Sha256',sha(JSON.stringify(document))]
  }))
  return {dialect:'mysql',name:'lark',...Object.fromEntries(models)}
}
const database = await databaseRevision()
const before = await readFile(manifestPath)
const manifest = JSON.parse(before)
const acceptanceText=await readFile(join(specificationRoot,'design/platform/dsl/acceptance-map.json'),'utf8')
const inventoryText=await readFile(join(specificationRoot,'design/platform/dsl/operation-manifest.json'),'utf8')
const acceptance=JSON.parse(acceptanceText), inventory=JSON.parse(inventoryText)
const dependencyMetadataPath = join(specificationRoot,'design/platform/dsl/test-dependencies.json')
let dependencyMetadata, dependencyMetadataText
try { dependencyMetadataText = await readFile(dependencyMetadataPath,'utf8'); dependencyMetadata = JSON.parse(dependencyMetadataText) } catch(error) { if(error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
const availableTests = []
async function collectTests(folder, root) {
  for (const entry of await readdir(folder, {withFileTypes:true})) {
    const path=folder+'/'+entry.name
    if (entry.isDirectory()) await collectTests(path, root)
    else if (/\.test\.(?:ts|mjs|js)$/.test(entry.name)) {
      const absolute=await realpath(path)
      if (!absolute.startsWith(root+sep) || !(await stat(path)).isFile()) throw new Error('Test file escapes its declared directory')
      availableTests.push(path)
    }
  }
}
for (const folder of ['tests/lark', 'tests/lark-mysql', 'tests/unit']) await collectTests(folder, await realpath(folder))
const plan = planLarkTests(options, {manifest,inventory,acceptance,availableTests,dialect:databaseDialect,dependencyMetadata})
if (options.matrix) {
  const heavy = new Set()
  for (const file of plan.testPaths) {
    const source = await readFile(file, 'utf8')
    if (/startLark(Web|Worker)\(|\.output\/server\/index\.mjs|5[_ ,]?000\s*(?:人|members|users)|5k[- ](?:member|group)/i.test(source) ||
        /(?:capacity|large-group|pipeline|scale|load-test)/.test(file)) heavy.add(file)
  }
  plan.shards = partitionAcceptanceFiles(plan.testPaths, dependencyMetadata, heavy)
}
if(options.plan){console.log(JSON.stringify(plan,null,2));return}
const testPaths = plan.testPaths
const runId = new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8)
const reportDirectory = reportDestination(process.cwd(), plan, runId)
await mkdir(reportDirectory, {recursive:true})
const build = await prepareBuild({root:process.cwd(),cachePath:join(directory,'lark-build-cache.json'),rebuild:options.rebuild,runBuild:async()=>await new Promise(done => {
  const child=spawn('npm',['run','build:lark'],{stdio:'inherit',env:process.env})
  child.on('error',()=>done(1));child.on('exit',code=>done(code??1))
})})
console.log('[lark-test] '+plan.mode+': '+testPaths.length+' complete test files; Node build '+(build.reused?'reused after input/artifact digest verification':'rebuilt'))
const artifact = build.artifact
const corePackage = await treeDigest(resolve('node_modules/mokelay-server-core/dist'))
const sourceRevision = async () => ({ server: await treeDigest(resolve('server')), tests: await treeDigest(resolve('tests')),
  runnerSha256: sha(await readFile('scripts/test-lark.mjs')), dependencyPlannerSha256:sha(await readFile('scripts/lark-test-dependencies.mjs')),
  dependencyMetadataSha256:await optionalFileDigest(dependencyMetadataPath), acceptanceMapSha256:await optionalFileDigest(join(specificationRoot,'design/platform/dsl/acceptance-map.json')), operationBindingsSha256:operationBindingDigest(JSON.parse(await readFile(join(specificationRoot,'design/platform/dsl/operation-manifest.json'),'utf8'))) })
const sources = await sourceRevision()
const planningSources = { acceptanceMapSha256:sha(acceptanceText), operationBindingsSha256:operationBindingDigest(inventory), dependencyMetadataSha256:dependencyMetadataText === undefined ? null : sha(dependencyMetadataText) }
const planningUnchanged = Object.entries(planningSources).every(([key,value]) => sources[key] === value)
const evidenceDirectory = await mkdtemp(join(reportDirectory, 'lark-evidence-'))
// Never reuse a prior run's Vitest results after cancellation or startup failure.
const runnerDirectory = join(evidenceDirectory, 'runner')
await mkdir(runnerDirectory)
const runnerReport = join(runnerDirectory, 'vitest.json')
const env = releaseEnvironment(plan, manifest.releaseId)
const testsStarted = performance.now()
const docs = options.matrix ? await documentationRevision(specificationRoot) : null
async function verify() {
  return planningUnchanged && sha(before) === sha(await readFile(manifestPath))
    && artifact.sha256 === (await treeDigest(resolve('.output'))).sha256
    && corePackage.sha256 === (await treeDigest(resolve('node_modules/mokelay-server-core/dist'))).sha256
    && JSON.stringify(database) === JSON.stringify(await databaseRevision())
    && JSON.stringify(sources) === JSON.stringify(await sourceRevision())
    && (!options.matrix || docs === await documentationRevision(specificationRoot))
}

async function runShard(shard) {
  const start = performance.now()
  const location = options.matrix ? await mkdtemp(join(evidenceDirectory, shard.id + '-')) : evidenceDirectory
  const output = options.matrix ? join(runnerDirectory, shard.id + '.json') : runnerReport
  const concurrency = shard.lane === 'exclusive' ? 1 : workers
  const code = await new Promise(done => {
    const child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...shard.testPaths, '--testTimeout='+scenarioTimeoutMs,
      '--minWorkers=1','--maxWorkers='+concurrency, '--reporter=default', '--reporter=json', '--outputFile=' + output],
      { stdio:'inherit', env:{...process.env, ...env, LARK_TEST_DATABASE:databaseDialect, LARK_EVIDENCE_DIR:location} })
    child.on('error', () => done(1))
    child.on('exit', code => done(code ?? 1))
  })
  let raw
  try { raw = JSON.parse(await readFile(output, 'utf8')) }
  catch { raw = {success:false, numPassedTests:0, numFailedTests:0, numPendingTests:0, numTotalTests:0, testResults:[], incomplete:true} }
  const evidence = await readRecords(location)
  const fixtureMetrics = await readRecords(join(location, 'fixture-metrics'), true)
  return {code, raw, evidence, fixtureMetrics, durationMs:Math.round(performance.now() - start)}
}

let matrix, code, raw, evidence, fixtureMetrics
if (options.matrix) {
  const revisions = await testInputRevision(process.cwd(), plan.shards, sources.tests.sha256)
  const fingerprint = jsonDigest({plan, release:sha(before), artifact, corePackage, sources:{...sources, tests:revisions.common}, database, docs,
    inputs:build.inputSha256, workers, scenarioTimeoutMs, env})
  ;({matrix, code, raw, evidence, fixtureMetrics} = await runAcceptanceMatrix({shards:revisions.shards, fingerprint, resume:options.resume, runShard,
    cacheDirectory:join(directory, 'lark-matrix'), verify, log:message => console.log('[lark-matrix] ' + message)}))
  matrix.documentationSha256 = docs
  await writeFile(runnerReport, JSON.stringify(raw))
} else {
  ;({code, raw, evidence, fixtureMetrics} = await runShard({testPaths}))
}
const testsDurationMs = Math.round(performance.now() - testsStarted)
await writeFile(resolve(reportDirectory, 'lark-tests.json'), JSON.stringify(raw, null, 2) + '\n')
const byFile = new Map()
for (const record of evidence.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))) {
  if (typeof record.testFile !== 'string') continue
  const file = resolve(record.testFile)
  if (!byFile.has(file)) byFile.set(file, [])
  byFile.get(file).push(record)
}
const unchanged = await verify()
const observedNames = new Set(raw.testResults.flatMap(suite => suite.assertionResults.filter(test => test.status === 'passed').map(test => test.title)))
const missingRequiredTests = plan.requiredTests.filter(name => !observedNames.has(name))
const missingTestFiles = testPaths.filter(path => !raw.testResults.some(suite => resolve(suite.name) === resolve(path)))
const buildUnchanged = build.inputSha256 === jsonDigest(await buildInputRevision(process.cwd()))
const passed = code === 0 && planningUnchanged && unchanged && buildUnchanged && !missingRequiredTests.length && !missingTestFiles.length && raw.success && raw.numPassedTests === raw.numTotalTests && raw.numTotalTests > 0
const report = {
  // An interrupted Vitest process may not flush its JSON reporter. Retain the
  // independently written, redacted evidence for diagnosis instead of losing
  // it while correctly marking the run incomplete and unaccepted.
  ...(!passed ? { evidenceDirectory } : {}),
  execution: { ...(matrix ? {matrix} : {}), mode:plan.mode, acceptanceEligible:plan.acceptanceEligible, modules:plan.modules,selectors:plan.selectors,dependencySelection:plan.dependencySelection,selectionReasons:plan.reasons,missingRequiredTests,missingTestFiles,build:{reused:build.reused,inputSha256:build.inputSha256,durationMs:build.durationMs},fixtureMetrics,fixtureSummary:summarizeFixtureMetrics(fixtureMetrics),timings:{testsMs:testsDurationMs,totalMs:Math.round(performance.now()-runStarted)},testPaths,maxWorkers: workers, defaultScenarioTimeoutMs: scenarioTimeoutMs, ...(selectedModule==='auth'?{fixtureSetupTimeoutMs:120_000}:{}), vitestExitCode: code, incomplete: raw.incomplete === true, requestDeadlines: 'unchanged application budgets; explicit longer scenario budgets remain per test' },
  schemaVersion: 1, completedAt: new Date().toISOString(), status: passed ? 'passed' : 'failed',
  scope: (plan.mode==='development'?'Targeted development only; this report cannot register module acceptance. ':'') + 'Executed HTTP, Worker infrastructure and registered module Job producer/handler tests using controlled providers. Fixture Jobs do not count as business implementations; remaining operations, WS, UI and vendor sandbox acceptance are not counted.',
  releaseId: manifest.releaseId, manifestSha256: sha(before), assets: manifest.assets,
  artifact, corePackage, database, sources, planningSources,
  coreRuntimeSha256: sha(await readFile('node_modules/mokelay-server-core/dist/utils/orchestration.js')),
  passed: raw.numPassedTests, failed: raw.numFailedTests, skipped: raw.numPendingTests,
  cases: raw.testResults.flatMap(suite => suite.assertionResults.map(test => ({ file: suite.name, name: test.title, status: test.status, durationMs: test.duration,
    evidence: (byFile.get(resolve(suite.name)) ?? []).filter(record => record.testName.endsWith(test.title)) }))),
}
await writeFile(resolve(reportDirectory, 'lark-validation.json'), JSON.stringify(report, null, 2) + '\n')
const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
await writeFile(resolve(reportDirectory, 'lark-validation.html'), '<!doctype html><meta charset="utf-8"><title>Lark DSL 验证</title><style>body{font:15px/1.6 system-ui;margin:32px;color:#18283b}table{border-collapse:collapse;width:100%}th,td{padding:12px;border:1px solid #ddd;text-align:left;vertical-align:top}pre{max-height:480px;overflow:auto;background:#f5f7fa;padding:16px;white-space:pre-wrap}summary{cursor:pointer;color:#1565c0}</style><h1>Lark DSL 验证</h1><p>' + escape(report.releaseId) + ' · ' + report.status + '</p><p>' + escape(report.scope) + '</p><details><summary>执行范围、构建与数据库准备耗时</summary><pre>' + escape(JSON.stringify(report.execution, null, 2)) + '</pre></details><p>制品 SHA-256：<code>' + report.artifact.sha256 + '</code></p><table><thead><tr><th>用例与脱敏证据</th><th>状态</th><th>毫秒</th></tr></thead><tbody>' + report.cases.map(c => '<tr><td>' + escape(c.name) + (c.evidence.length ? '<details><summary>' + c.evidence.length + ' 条运行证据</summary><pre>' + escape(JSON.stringify(c.evidence, null, 2)) + '</pre></details>' : '') + '</td><td>' + escape(c.status) + '</td><td>' + c.durationMs + '</td></tr>').join('') + '</tbody></table>')
console.log('[lark-test] '+report.status+'; report: '+relative(process.cwd(),join(reportDirectory,'lark-validation.json')))
if (passed) await rm(evidenceDirectory, { recursive: true, force: true })
if (!passed) process.exitCode = 1

}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
