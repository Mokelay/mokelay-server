import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { expect, it } from 'vitest'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { startLarkWeb, stopLarkProcess } from '../helpers/lark-process'

const digest = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex')
const build = '.output/nitro.json'
const manifestPath = 'server/assets/lark/manifest.json'

// Run against a private socket with no active Worker. Include the entire model
// so an unexpected update, audit or job cannot hide behind a stable row count.
async function checksums(connection: Connection) {
  const [tables] = await connection.query<RowDataPacket[]>(
    "SELECT TABLE_NAME AS name FROM information_schema.tables WHERE table_schema='lark' AND table_type='BASE TABLE' ORDER BY TABLE_NAME",
  )
  expect(tables.length).toBeGreaterThanOrEqual(229)
  const names = tables.map(({ name }) => connection.escapeId(name))
  const [rows] = await connection.query<RowDataPacket[]>('CHECKSUM TABLE ' + names.join(',') + ' EXTENDED')
  expect(rows).toHaveLength(tables.length)
  expect(rows.every(row => row.Checksum != null)).toBe(true)
  return Object.fromEntries(rows.map(row => [row.Table, row.Checksum]))
}

it('LARK-ROUTES-159: every retired HTTP endpoint fails before business dispatch', async () => {
  // Freeze the previously published methods and URLs independently of the new generator.
  const retired: Record<string, string> = JSON.parse(await readFile('tests/fixtures/lark-retired-routes.json', 'utf8'))
  const manifest: ApplicationRelease = JSON.parse(await readFile(manifestPath, 'utf8'))
  const manifestSha256 = await digest(manifestPath)
  const packagedBuildSha256 = await digest(build)
  expect(new Set(Object.values(retired)).size).toBe(497)
  const db = await createLarkMysqlTestDatabase()
  let web: Awaited<ReturnType<typeof startLarkWeb>> | undefined
  let connection: Connection | undefined
  try {
    connection = await mysql.createConnection({ socketPath: db.socketPath, user: 'root', database: 'lark' })
    const env: NodeJS.ProcessEnv = { ...process.env, LARK_AUTH_CSRF_KEY_B64: randomBytes(32).toString('base64') }
    delete env.LARK_ASSET_DIR
    web = await startLarkWeb(env)
    const before = await checksums(connection)
    const requests = []
    for (const [name, previous] of Object.entries(retired)) {
      const [method, oldPath] = previous.split(' ')
      const entry = manifest.http.find(row => row.uuid === name)!
      expect(entry, name).toMatchObject({ method, path: '/api/lark/' + name })
      expect(oldPath).toMatch(/^\/api\/lark\/[0-9a-f-]{36}$/)
      const result = await fetch(web.base + oldPath, { method, redirect: 'manual', signal: AbortSignal.timeout(10000) })
      const body = await result.json()
      expect(result.status, name).toBe(200)
      expect(result.headers.has('location') || result.headers.has('set-cookie') || result.redirected).toBe(false)
      expect(body, name).toMatchObject({ ok: false, error: { code: 'API_JSON_NOT_FOUND' } })
      expect(body).not.toHaveProperty('data')
      requests.push({ module: entry.module, operationId: entry.origin.operationId, method, path: entry.path,
        oldPath, status: result.status, code: body.error.code, redirected: result.redirected })
    }
    expect(await checksums(connection)).toEqual(before)
    expect(await digest(build)).toBe(packagedBuildSha256)
    expect(await digest(manifestPath)).toBe(manifestSha256)
    const report = { releaseId: manifest.releaseId, manifestSha256, packagedBuildSha256,
      unchangedTables: Object.keys(before).length, requests }
    const output = process.env.LARK_RETIRED_REPORT || 'artifacts/retired-routes.json'
    await mkdir(dirname(output), { recursive: true })
    await writeFile(output, JSON.stringify(report, null, 2) + '\n')
  } finally {
    if (web) await stopLarkProcess(web.child)
    await connection?.end()
    await db.close()
  }
}, 240_000)
