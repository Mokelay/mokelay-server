import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { constants, createReadStream } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'
import mysql from 'mysql2/promise'

const roles = [['mokelay_app', 'web'], ['mokelay_worker', 'worker'], ['auth_retention', 'retention'], ['mokelay_job_operator', 'operator']] as const
export const mysqlFixtureRoles = roles
type Manifest = { statements: { sql: string }[]; tables: { name: string }[]; tableCount: number; modelSha256: string;
  grants: Record<string, Record<string, Record<string, string[]>>>; procedureGrants: Record<string, string[]>; permissions: Record<string, unknown>[] }
type Definition = { schema: Manifest; security: Manifest; seed: Manifest; digest: string; key: string; schemaSha256: string; seedSha256: string }
type SnapshotFile = { path: string; sha256: string; size: number }
type Snapshot = { format: 1; key: string; files: SnapshotFile[] }
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms))

/** A definition change always creates a new baseline, including a seed-only or
 * grant-only change. The initializer source is part of the key, not just a
 * manually maintained cache version. */
export function mysqlFixtureKey(identity: { engine: string; platform: string; initializer: string; schema: unknown; security: unknown; seed: unknown }) {
  return hash(JSON.stringify({ format: 1, ...identity }))
}

async function loadDefinition(bin: string, specs: string): Promise<Definition> {
  const [schema, security, seed] = await Promise.all(['schema', 'security', 'seed'].map(async name =>
    JSON.parse(await readFile(join(specs, 'design/platform/db/mysql', name + '.manifest.json'), 'utf8')) as Manifest))
  if (security!.modelSha256 !== hash(JSON.stringify(schema))) throw new Error('MySQL model/security revision mismatch')
  const executable = await realpath(bin), binary = await lstat(executable)
  const engine = executable + '\n' + binary.size + ':' + binary.mtimeMs + '\n' + execFileSync(bin, ['--no-defaults', '--version'], { encoding: 'utf8' }).trim()
  const key = mysqlFixtureKey({ engine, platform: process.platform + ':' + process.arch,
    initializer: hash(await readFile(fileURLToPath(import.meta.url))), schema, security, seed })
  return { schema: schema!, security: security!, seed: seed!, digest: hash(JSON.stringify(security)), key,
    schemaSha256: hash(JSON.stringify(schema)), seedSha256: hash(JSON.stringify(seed)) }
}

async function snapshotFiles(directory: string): Promise<SnapshotFile[]> {
  const result: SnapshotFile[] = []
  async function visit(relative = '') {
    for (const name of (await readdir(join(directory, relative))).sort()) {
      const path = relative ? relative + '/' + name : name, absolute = join(directory, path), stat = await lstat(absolute)
      if (stat.isSymbolicLink()) throw new Error('A MySQL baseline must not contain symlinks')
      if (stat.isDirectory()) await visit(path)
      else if (stat.isFile()) {
        const digest = createHash('sha256')
        for await (const chunk of createReadStream(absolute)) digest.update(chunk)
        result.push({ path, sha256: digest.digest('hex'), size: stat.size })
      } else throw new Error('A MySQL baseline contains a live process artifact')
    }
  }
  await visit()
  return result
}

export async function stopMysqlFixtureProcess(child: ChildProcess, requireClean = false) {
  const assertClean = () => { if (requireClean && (child.exitCode !== 0 || child.signalCode !== null)) throw new Error('MySQL baseline did not shut down cleanly') }
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) { assertClean(); return }
  const exited = new Promise<void>(done => child.once('exit', () => done()))
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
  try { await exited } finally { clearTimeout(timer) }
  assertClean()
}

async function installModel(db: mysql.Connection, definition: Definition) {
  const { schema, security, seed, digest } = definition
  for (const name of ['lark', 'lark_runtime']) await db.query('CREATE DATABASE `' + name + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs')
  await db.query('USE lark'); await db.query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  for (const step of [...schema.statements, ...security.statements]) await db.query(step.sql.replaceAll('{{base}}', '`lark`').replaceAll('{{views}}', '`lark_runtime`'))
  for (const row of seed.permissions) {
    const keys = Object.keys(row)
    await db.query('INSERT INTO permission(' + keys.map(k => '`' + k + '`').join(',') + ') VALUES(' + keys.map(() => '?').join(',') + ')', Object.values(row))
  }
  await db.query('CREATE SQL SECURITY DEFINER VIEW lark_runtime._mokelay_runtime_status AS SELECT lark_runtime.actor_role() AS role,? AS security_sha256', [digest])
  for (const [sourceRole, role] of roles) {
    const user = 'lark_test_' + role
    // Cached accounts cannot authenticate. Each private copy receives fresh
    // passwords and is unlocked only after starting on its own random port.
    await db.query('CREATE USER ?@? IDENTIFIED BY ? ACCOUNT LOCK', [user, '127.0.0.1', randomBytes(32).toString('hex')])
    await db.query('INSERT INTO _mokelay_runtime_identities VALUES(?,?)', [user, role])
    for (const [table, permissions] of Object.entries(security.grants[sourceRole]!)) {
      for (const [operation, fields] of Object.entries(permissions)) {
        const columns = fields.includes('*') ? '' : '(' + fields.map(c => '`' + c + '`').join(',') + ')'
        await db.query('GRANT ' + operation + columns + ' ON lark_runtime.`' + table + '` TO ?@?', [user, '127.0.0.1'])
      }
    }
    for (const procedure of security.procedureGrants[role] ?? []) await db.query('GRANT EXECUTE ON PROCEDURE lark_runtime.`' + procedure + '` TO ?@?', [user, '127.0.0.1'])
    await db.query('GRANT SELECT ON lark_runtime._mokelay_runtime_status TO ?@?', [user, '127.0.0.1'])
  }
  await assertMysqlFixtureModel(db, definition)
  // Only the intended shared seed may exist before a physical baseline is cut.
  for (const table of schema.tables) {
    const [rows] = await db.query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS n FROM lark.`' + table.name + '`')
    const expected = table.name === 'permission' ? seed.permissions.length : 0
    if (Number(rows[0]!.n) !== expected) throw new Error('MySQL fixture baseline contains unexpected business data: ' + table.name)
  }
}

export async function assertMysqlFixtureModel(db: mysql.Connection, definition: Definition) {
  const [rows] = await db.query<mysql.RowDataPacket[]>("SELECT TABLE_NAME AS name FROM information_schema.tables WHERE TABLE_SCHEMA='lark' AND TABLE_TYPE='BASE TABLE'")
  const actual = new Set(rows.map(row => String(row.name)))
  if (!definition.schema.tableCount || definition.schema.tables.length !== definition.schema.tableCount || definition.schema.tables.some(table => !actual.has(table.name))) throw new Error('MySQL fixture does not contain the complete Lark model')
  const [status] = await db.query<mysql.RowDataPacket[]>('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status')
  if (status.length !== 1 || status[0]!.security_sha256 !== definition.digest) throw new Error('MySQL fixture security fingerprint mismatch')
}

async function buildColdBaseline(bin: string, directory: string, definition: Definition) {
  // macOS Unix sockets have a short path limit; the cache key directory itself
  // must never be used as the socket location.
  const sockets = await mkdtemp(join(tmpdir(), 'lmb-'))
  const data = join(directory, 'data'), socketPath = join(sockets, 's'), log = join(directory, 'bootstrap.log')
  let child: ChildProcess | undefined, startupError: Error | undefined
  const stopOnExit = () => { if (child?.exitCode === null) child.kill('SIGTERM') }
  let db: mysql.Connection | undefined
  try {
    await mkdir(data)
    execFileSync(bin, ['--no-defaults', '--initialize-insecure', '--datadir=' + data], { stdio: 'pipe' })
    child = spawn(bin, ['--no-defaults', '--datadir=' + data, '--socket=' + socketPath, '--skip-networking', '--mysqlx=OFF', '--skip-log-bin', '--default-time-zone=+00:00', '--log-error=' + log], { stdio: 'ignore' })
    child.once('error', error => { startupError = error })
    process.once('exit', stopOnExit)
    const until = Date.now() + 30_000
    while (!db && Date.now() < until) {
      if (startupError) throw startupError
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Private baseline MySQL failed to start')
      try { db = await mysql.createConnection({ socketPath, user: 'root' }) } catch { await pause(50) }
    }
    if (!db) throw new Error('Private baseline MySQL startup timed out')
    await installModel(db, definition)
    await db.query('SET GLOBAL innodb_fast_shutdown=0')
  } finally {
    try { await db?.end() } finally { try { if (child) await stopMysqlFixtureProcess(child, true) } finally { process.off('exit', stopOnExit); await rm(sockets, { recursive: true, force: true }) } }
  }
  const snapshot: Snapshot = { format: 1, key: definition.key, files: await snapshotFiles(data) }
  await writeFile(join(directory, 'snapshot.json'), JSON.stringify(snapshot), { mode: 0o600 })
}

async function readSnapshot(entry: string, key: string): Promise<Snapshot | undefined> {
  try {
    if (!(await lstat(entry)).isDirectory() || (await lstat(entry)).isSymbolicLink()) throw new Error('MySQL baseline path is not a private directory')
    const value = JSON.parse(await readFile(join(entry, 'snapshot.json'), 'utf8')) as Snapshot
    if (value.format !== 1 || value.key !== key || !Array.isArray(value.files) || !value.files.length) throw new Error('MySQL baseline metadata is invalid')
    return value
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

/** The OS can expire files in tmp while leaving their parent directories.
 * Called only by the key's lock holder after a second missing-metadata check.
 * Move the incomplete directory aside without following or deleting its data. */
export async function quarantineIncompleteBaseline(entry: string) {
  const stat = await lstat(entry).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!stat) return
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('Untrusted MySQL baseline directory')
  }
  try {
    await lstat(join(entry, 'snapshot.json'))
    throw new Error('Refusing to displace an existing MySQL snapshot')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await rename(entry, entry + '.incomplete-' + randomBytes(12).toString('hex'))
}

/** Reuse installation work, never mutable test state. The cached process is
 * already stopped; every caller gets separate inode contents and a new server
 * UUID. Hashing the actual copied bytes detects corruption and copy races. */
export async function prepareMysqlFixtureData(options: { bin: string; specs: string; directory: string; cacheDirectory?: string; mode?: 'snapshot' | 'fresh' }) {
  const started = performance.now(), definition = await loadDefinition(options.bin, options.specs)
  if (options.mode === 'fresh') {
    await buildColdBaseline(options.bin, options.directory, definition)
    await rm(join(options.directory, 'data/auto.cnf'), { force: true })
    return { definition, baseline: { key: definition.key, mode: 'fresh' as const, setupMs: performance.now() - started } }
  }
  const root = resolve(options.cacheDirectory ?? join(tmpdir(), 'lark-mysql-baselines-' + (process.getuid?.() ?? 'local')))
  await mkdir(root, { recursive: true, mode: 0o700 })
  const rootStat = await lstat(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) || (process.getuid && rootStat.uid !== process.getuid())) throw new Error('MySQL baseline cache must be a private owned directory')
  const entry = join(root, definition.key), lock = entry + '.lock'
  let snapshot = await readSnapshot(entry, definition.key), built = false
  if (!snapshot) {
    let acquired = false
    const until = Date.now() + 180_000
    while (!acquired && !snapshot) {
      try {
        await mkdir(lock, { mode: 0o700 }); acquired = true
        await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        // A terminated builder cannot leave a permanent lock. Never remove a
        // lock while its owning process still exists, including another suite.
        try {
          const owner = JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8')) as { pid: number }
          if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('Invalid baseline lock owner')
          try { process.kill(owner.pid, 0) } catch (probe) {
            if ((probe as NodeJS.ErrnoException).code === 'ESRCH') await rm(lock, { recursive: true, force: true })
            else throw probe
          }
        } catch (probe) { if ((probe as NodeJS.ErrnoException).code !== 'ENOENT') throw probe }
        if (Date.now() >= until) throw new Error('Timed out waiting for the private MySQL baseline builder')
        await pause(100); snapshot = await readSnapshot(entry, definition.key)
      }
    }
    if (acquired) {
      let candidate: string | undefined
      try {
        snapshot = await readSnapshot(entry, definition.key)
        if (!snapshot) {
          await quarantineIncompleteBaseline(entry)
          candidate = await mkdtemp(join(root, '.building-'))
          await buildColdBaseline(options.bin, candidate, definition)
          await rename(candidate, entry); candidate = undefined; built = true
          snapshot = await readSnapshot(entry, definition.key)
        }
      } finally { if (candidate) await rm(candidate, { recursive: true, force: true }); await rm(lock, { recursive: true, force: true }) }
    }
  }
  if (!snapshot) throw new Error('MySQL baseline was not published')
  const data = join(options.directory, 'data')
  await cp(join(entry, 'data'), data, { recursive: true, errorOnExist: true, force: false, mode: constants.COPYFILE_FICLONE })
  if (JSON.stringify(await snapshotFiles(data)) !== JSON.stringify(snapshot.files)) throw new Error('MySQL baseline bytes changed; refusing to start a corrupted fixture')
  await rm(join(data, 'auto.cnf'), { force: true })
  return { definition, baseline: { key: definition.key, mode: built ? 'built' as const : 'reused' as const, setupMs: performance.now() - started } }
}
