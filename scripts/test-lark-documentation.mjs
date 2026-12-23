// Revalidate the complete packaged documentation suite against a previously
// passed full Auth run. Never rebuild or substitute a different release here.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, readdir, readlink, realpath, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join, sep } from 'node:path'
import { operationBindingDigest } from './test-lark.mjs'

if (process.argv.length !== 2) throw new Error('Usage: node scripts/test-lark-documentation.mjs')
const directory = resolve('artifacts'), file = 'tests/lark/auth-documentation-artifact.test.ts'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function treeDigest(directory) {
  const files = []
  async function visit(relative = '') {
    for (const entry of await readdir(join(directory, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) files.push([path, sha(await readFile(join(directory, path)))])
      else if (entry.isSymbolicLink()) {
        if (!(await realpath(join(directory, path))).startsWith((await realpath(directory)) + sep)) throw new Error('Artifact link escapes its directory')
        files.push([path, sha('symlink:' + await readlink(join(directory, path)))])
      } else throw new Error('Artifact contains a non-file entry')
    }
  }
  await visit(); files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return { sha256: sha(files.map(([path, digest]) => `${digest}  ${path}\n`).join('')), entryCount: files.length }
}
const baselineBytes = await readFile(join(directory, 'lark-validation.json'))
const baseline = JSON.parse(baselineBytes)
if (baseline.status !== 'passed' || baseline.failed || baseline.skipped || baseline.execution?.incomplete
  || JSON.stringify(baseline.execution?.modules) !== '["auth"]' || !baseline.execution.testPaths.includes(file)
  || baseline.database?.dialect !== 'mysql' || baseline.database.name !== 'lark'
  || baseline.passed !== baseline.cases.length || baseline.cases.some(row => row.status !== 'passed')) {
  throw new Error('Documentation revalidation requires a complete passed MySQL Auth run')
}
async function verifyPinnedRelease() {
  const manifestBytes = await readFile('server/assets/lark/manifest.json')
  const manifest = JSON.parse(manifestBytes)
  if (sha(manifestBytes) !== baseline.manifestSha256 || manifest.releaseId !== baseline.releaseId
    || JSON.stringify(await treeDigest(resolve('.output'))) !== JSON.stringify(baseline.artifact)
    || JSON.stringify(await treeDigest(resolve('node_modules/mokelay-server-core/dist'))) !== JSON.stringify(baseline.corePackage)) throw new Error('The executed release has changed')
  for (const asset of baseline.assets) if (sha(await readFile(join('server/assets/lark', asset.path))) !== asset.sha256) throw new Error('An executed asset has changed')
  const specs = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
  if (baseline.sources) {
    const sources = {server:await treeDigest(resolve('server')),tests:await treeDigest(resolve('tests')),runnerSha256:sha(await readFile('scripts/test-lark.mjs'))}
    if ('dependencyPlannerSha256' in baseline.sources) {
      sources.dependencyPlannerSha256=sha(await readFile('scripts/lark-test-dependencies.mjs'))
      try { sources.dependencyMetadataSha256=sha(await readFile(join(specs,'design/platform/dsl/test-dependencies.json'))) } catch(error) { if(error.code!=='ENOENT')throw error; sources.dependencyMetadataSha256=null }
      sources.acceptanceMapSha256=sha(await readFile(join(specs,'design/platform/dsl/acceptance-map.json')))
      sources.operationBindingsSha256=operationBindingDigest(JSON.parse(await readFile(join(specs,'design/platform/dsl/operation-manifest.json'),'utf8')))
    }
    if (JSON.stringify(sources)!==JSON.stringify(baseline.sources)) throw new Error('The tested host, assertions or acceptance dependencies have changed')
  }
  for (const kind of ['schema', 'security', 'seed']) {
    const document = JSON.parse(await readFile(join(specs, 'design/platform/db/mysql', kind + '.manifest.json'), 'utf8'))
    if (sha(JSON.stringify(document)) !== baseline.database[kind + 'Sha256']) throw new Error('The tested MySQL definition has changed')
  }
}
await verifyPinnedRelease()
await mkdir(directory, { recursive: true })
const evidenceDirectory = await mkdtemp(join(directory, 'lark-documentation-evidence-'))
const runner = join(evidenceDirectory, 'runner'); await mkdir(runner)
const runnerReport = join(runner, 'vitest.json')
const code = await new Promise(done => {
  const child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', file, '--maxWorkers=1', '--testTimeout=30000', '--reporter=default', '--reporter=json', '--outputFile=' + runnerReport],
    { stdio: 'inherit', env: { ...process.env, LARK_TEST_DATABASE: 'mysql', LARK_EVIDENCE_DIR: evidenceDirectory } })
  child.on('error', () => done(1)); child.on('exit', code => done(code ?? 1))
})
let raw
try { raw = JSON.parse(await readFile(runnerReport, 'utf8')) }
catch { raw = { success: false, numPassedTests: 0, numFailedTests: 0, numPendingTests: 0, numTotalTests: 0, testResults: [], incomplete: true } }
await writeFile(join(directory, 'lark-documentation-tests.json'), JSON.stringify(raw, null, 2) + '\n')
const evidence = await Promise.all((await readdir(evidenceDirectory)).filter(name => name.endsWith('.json')).map(async name => JSON.parse(await readFile(join(evidenceDirectory, name), 'utf8'))))
const cases = raw.testResults.flatMap(suite => suite.assertionResults.map(test => ({ file: suite.name, name: test.title, status: test.status, durationMs: test.duration,
  evidence: evidence.filter(record => typeof record.testFile === 'string' && resolve(record.testFile) === resolve(suite.name) && record.testName.endsWith(test.title)) })))
const expected = baseline.cases.filter(row => resolve(row.file) === resolve(file)).map(row => row.name).sort()
await verifyPinnedRelease()
if (sha(await readFile(join(directory, 'lark-validation.json'))) !== sha(baselineBytes)) throw new Error('The full baseline report changed during revalidation')
const passed = code === 0 && raw.success && raw.numTotalTests > 0 && raw.numPassedTests === raw.numTotalTests && raw.numPendingTests === 0
  && JSON.stringify(cases.map(row => row.name).sort()) === JSON.stringify(expected)
const report = { schemaVersion: 1, scope: 'packaged-documentation-revalidation', status: passed ? 'passed' : 'failed',
  completedAt: new Date().toISOString(), baselineReportSha256: sha(baselineBytes),
  execution: { modules: ['auth'], testPaths: [file], maxWorkers: 1, fixtureSetupTimeoutMs: 120_000, vitestExitCode: code, incomplete: raw.incomplete === true },
  ...Object.fromEntries(['releaseId', 'manifestSha256', 'assets', 'artifact', 'corePackage', 'database', 'sources', 'planningSources'].map(key => [key, baseline[key]])),
  passed: raw.numPassedTests, failed: raw.numFailedTests, skipped: raw.numPendingTests, cases }
await writeFile(join(directory, 'lark-documentation-validation.json'), JSON.stringify(report, null, 2) + '\n')
await rm(evidenceDirectory, { recursive: true, force: true })
if (!passed) process.exitCode = 1
