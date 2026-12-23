import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import postgres from 'postgres'
import { serviceTestEnvironment } from './lark-service'
import { workforceTestEnvironment } from './lark-workforce'
import { closeDatasourceConnection } from 'mokelay-server-core/utils/db'
import { createLarkMysqlTestDatabase } from './lark-mysql'

/** MySQL is the local default; PostgreSQL remains an explicit compatibility run. */
export async function createLarkTestDatabase() {
  if (process.env.LARK_TEST_DATABASE !== 'postgres') return await createLarkMysqlTestDatabase()
  const bin = process.env.DSL_TEST_PG_BIN ?? '/opt/homebrew/opt/postgresql@16/bin'
  const specs = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
  const dir = mkdtempSync(join(tmpdir(), 'lark-api-pg-'))
  const listener = createServer()
  await new Promise<void>(done => listener.listen(0, '127.0.0.1', done))
  const port = (listener.address() as { port: number }).port
  await new Promise<void>(done => listener.close(() => done()))
  const env = { ...process.env, PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: 'lark_test_admin', PGDATABASE: 'postgres' }
  let started = false
  let admin: postgres.Sql | undefined
  const service = serviceTestEnvironment()
  const workforce = await workforceTestEnvironment()
  const previousUrl = process.env.Lark_DATABASE_URL
  async function close() {
    await closeDatasourceConnection('Lark')
    if (previousUrl === undefined) delete process.env.Lark_DATABASE_URL
    else process.env.Lark_DATABASE_URL = previousUrl
    if (admin) await admin.end({ timeout: 2 })
    if (started) execFileSync(join(bin, 'pg_ctl'), ['-D', join(dir, 'data'), '-m', 'immediate', '-w', 'stop'], { stdio: 'pipe' })
    rmSync(dir, { recursive: true, force: true })
    service.close()
    await workforce.close()
  }
  try {
    execFileSync(join(bin, 'initdb'), ['-D', join(dir, 'data'), '-U', 'lark_test_admin', '--auth=trust', '--no-locale', '-E', 'UTF8'], { stdio: 'pipe' })
    execFileSync(join(bin, 'pg_ctl'), ['-D', join(dir, 'data'), '-l', join(dir, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port} -k ${dir}`, '-w', 'start'], { stdio: 'pipe' })
    started = true
    for (const file of ['bootstrap.sql', 'runtime-roles.sql']) execFileSync(join(bin, 'psql'), ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', join(specs, 'design/platform/db', file)], { env, stdio: 'pipe' })
    admin = postgres(`postgres://lark_test_admin@127.0.0.1:${port}/postgres`, { max: 1 })
    await admin.unsafe('CREATE ROLE lark_test_web LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS IN ROLE mokelay_app')
    await admin.unsafe('CREATE ROLE lark_test_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS IN ROLE mokelay_worker')
    process.env.Lark_DATABASE_URL = `postgres://lark_test_web@127.0.0.1:${port}/postgres`
    return { admin, close, service, workforce, workerUrl: `postgres://lark_test_worker@127.0.0.1:${port}/postgres`, dialect: 'postgres' as const }
  } catch (error) { await close(); throw error }
}
