import { afterAll, beforeAll, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import mysql from 'mysql2/promise'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'

let cache: string
const prior = { root: process.env.LARK_TEST_MYSQL_BASELINE_DIR, mode: process.env.LARK_TEST_MYSQL_BASELINE_MODE }
beforeAll(async () => {
  cache = await mkdtemp(join(tmpdir(), 'lark-baseline-check-'))
  process.env.LARK_TEST_MYSQL_BASELINE_DIR = cache
  process.env.LARK_TEST_MYSQL_BASELINE_MODE = 'snapshot'
})
afterAll(async () => {
  for (const [key, value] of Object.entries({ LARK_TEST_MYSQL_BASELINE_DIR: prior.root, LARK_TEST_MYSQL_BASELINE_MODE: prior.mode })) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value
  }
  await rm(cache, { recursive: true, force: true })
})

it('MYSQL-BASELINE-001: a warm private copy retains the full model and grants without inheriting rows, DDL or credentials from a previous suite', async () => {
  const first = await createLarkMysqlTestDatabase()
  let oldUrl: string, firstUuid: string, coldKey: string
  try {
    expect(first.baseline.mode).toBe('built')
    coldKey = first.baseline.key; oldUrl = process.env.Lark_DATABASE_URL!
    firstUuid = String((await first.admin.unsafe('SELECT @@server_uuid AS id'))[0]!.id)
    await first.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Suite isolation sentinel')`
    await first.admin.unsafe('CREATE TABLE lark.suite_only_sentinel(id INT PRIMARY KEY) ENGINE=InnoDB')
    expect((await first.admin`SELECT count(*)::int AS n FROM feishu_admin.tenant`)[0]!.n).toBe(1)
  } finally { await first.close() }
  const second = await createLarkMysqlTestDatabase()
  try {
    expect(second.baseline.mode).toBe('reused'); expect(second.baseline.key).toBe(coldKey!)
    expect(await second.admin`SELECT id FROM feishu_admin.tenant`).toEqual([])
    expect((await second.admin`SELECT count(*)::int AS n FROM feishu_admin.permission`)[0]!.n).toBe(44)
    expect(String((await second.admin.unsafe('SELECT @@server_uuid AS id'))[0]!.id)).not.toBe(firstUuid!)
    await expect(second.admin.unsafe('SELECT * FROM lark.suite_only_sentinel')).rejects.toMatchObject({ code: 'ER_NO_SUCH_TABLE' })
    const web = await mysql.createConnection(process.env.Lark_DATABASE_URL!)
    try {
      await expect(web.query('SELECT * FROM lark.tenant')).rejects.toMatchObject({ code: 'ER_TABLEACCESS_DENIED_ERROR' })
      const [rows] = await web.query<mysql.RowDataPacket[]>('SELECT role,security_sha256 FROM _mokelay_runtime_status')
      expect(rows[0]!.role).toBe('web'); expect(rows[0]!.security_sha256).toBe(process.env.LARK_MYSQL_SECURITY_SHA256)
    } finally { await web.end() }
    const old = new URL(oldUrl!); old.port = String(second.port)
    await expect(mysql.createConnection(old.toString())).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' })
    console.info(JSON.stringify({ fixtureBaseline: { cold: first.baseline, warm: second.baseline }, scope: 'Isolated complete MySQL model setup; no API acceptance claim' }))
  } finally { await second.close() }
}, 120_000)

it('MYSQL-BASELINE-002: changed cached bytes fail before a cloned fixture can start', async () => {
  // The first test built this private cache; obtain its key without changing it.
  const probe = await createLarkMysqlTestDatabase()
  const key = probe.baseline.key
  await probe.close()
  const metadata = join(cache, key, 'snapshot.json'), source = await readFile(metadata, 'utf8')
  const snapshot = JSON.parse(source)
  snapshot.files[0].sha256 = '0'.repeat(64)
  await writeFile(metadata, JSON.stringify(snapshot))
  try { await expect(createLarkMysqlTestDatabase()).rejects.toThrow('baseline bytes changed') }
  finally { await writeFile(metadata, source) }
}, 120_000)

it('MYSQL-BASELINE-003: an initialization failure preserves its cause and removes owned sockets, data and test service state', async () => {
  const temporary=await mkdtemp('/tmp/lark-fixture-failure-'),bin=join(temporary,'fake-mysqld')
  await writeFile(bin,'#!/bin/sh\ncase "$*" in *--version*) echo "controlled fixture mysql"; exit 0;; esac\nexit 42\n',{mode:0o700})
  const previous={TMPDIR:process.env.TMPDIR,DSL_TEST_MYSQL_BIN:process.env.DSL_TEST_MYSQL_BIN,LARK_TEST_MYSQL_BASELINE_MODE:process.env.LARK_TEST_MYSQL_BASELINE_MODE}
  const before={url:process.env.Lark_DATABASE_URL,service:process.env.LARK_SERVICE_REGISTRY_JSON,listeners:['exit','SIGTERM','SIGINT'].map(event=>process.listenerCount(event))}
  Object.assign(process.env,{TMPDIR:temporary,DSL_TEST_MYSQL_BIN:bin,LARK_TEST_MYSQL_BASELINE_MODE:'fresh'})
  try {
    await expect(createLarkMysqlTestDatabase()).rejects.toMatchObject({status:42})
    expect(await readdir(temporary)).toEqual(['fake-mysqld'])
    expect(process.env.Lark_DATABASE_URL).toBe(before.url);expect(process.env.LARK_SERVICE_REGISTRY_JSON).toBe(before.service)
    expect(['exit','SIGTERM','SIGINT'].map(event=>process.listenerCount(event))).toEqual(before.listeners)
  } finally {
    for(const[key,value]of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value}
    await rm(temporary,{recursive:true,force:true})
  }
},30_000)
