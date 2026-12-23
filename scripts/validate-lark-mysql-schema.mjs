import 'dotenv/config'
import { randomBytes, createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import mysql from 'mysql2/promise'
import { mysqlIntegrityProbes } from './lark-mysql-integrity.mjs'

const url = new URL(process.env.Lark_DATABASE_URL)
if (url.protocol !== 'mysql:' || !['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
  throw new Error('This validator only accepts an explicitly configured local MySQL datasource')
}
const schema = JSON.parse(await readFile(resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace', 'design/platform/db/mysql/schema.manifest.json'), 'utf8'))
const database = 'lark_verify_' + randomBytes(8).toString('hex')
url.pathname = '/'
const connectionOptions = { ...(process.env.LARK_MYSQL_ADMIN_SOCKET
  ? { socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET, user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root' }
  : { uri: url.href }), dateStrings: true, supportBigNumbers: true, bigNumberStrings: true }
const db = await mysql.createConnection(connectionOptions)
const report = { dialect: 'mysql', status: 'running', schemaSha256: createHash('sha256').update(JSON.stringify(schema)).digest('hex'), sourceTables: schema.tableCount, completedSteps: 0 }
let created = false
try {
  const [[version]] = await db.query('SELECT VERSION() AS version')
  report.version = version.version
  await db.query('CREATE DATABASE `' + database + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs')
  created = true
  await db.query('USE `' + database + '`')
  await db.query("SET time_zone='+00:00'")
  for (const step of schema.statements) {
    try { await db.query(step.sql) }
    catch (error) { report.failedStep = { kind: step.kind, name: step.name, table: step.table, code: error.code, message: error.sqlMessage }; throw error }
    report.completedSteps++
  }
  const [tables] = await db.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME")
  if (JSON.stringify(tables.map(r => r.name)) !== JSON.stringify([...schema.tables, ...schema.auxiliaryTables].map(t => t.name).sort())) throw new Error('Physical MySQL table inventory differs from the ownership model')
  report.auxiliaryTables = schema.auxiliaryTables
  report.tables = tables.map(r => r.name)
  const [[constraints]] = await db.query("SELECT count(*) AS total FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()")
  report.foreignKeys = Number(constraints.total)
  report.cases = await mysqlIntegrityProbes(db, async () => {
    const peer = await mysql.createConnection(connectionOptions)
    await peer.query('USE `' + database + '`')
    await peer.query("SET time_zone='+00:00'")
    await peer.query('SET SESSION innodb_lock_wait_timeout=5')
    return peer
  })
  report.status = 'passed'
  report.scope = 'Complete MySQL DDL, physical inventory and database integrity probes; API runtime acceptance is separately required'
} catch (error) {
  report.status = 'failed'
  if (error.probeCases) report.cases = error.probeCases
  if (!report.failedStep) report.error = { code: error.code, message: error.sqlMessage ?? error.message }
  process.exitCode = 1
} finally {
  if (created) await db.query('DROP DATABASE `' + database + '`')
  await db.end()
  report.completedAt = new Date().toISOString()
  await mkdir('artifacts', { recursive: true })
  await writeFile('artifacts/lark-mysql-schema-validation.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ ...report, tables: report.tables?.length }, null, 2))
}
