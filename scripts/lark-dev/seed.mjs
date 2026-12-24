import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { link, lstat, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'dotenv'
import mysql from 'mysql2/promise'
import { hashPassword } from 'mokelay-server-core/utils/password'

export const developmentPassword = 'Lark.Web.Example.2026!'
export const workforceIssuer = 'https://local-workforce.example.test'
export const agreements = {
  terms: '云杉协作本地开发服务协议。本环境仅供本机开发使用，请使用模拟数据。',
  privacy: '云杉协作本地开发隐私说明。账号与业务数据将保存在本地数据库，请勿输入真实个人资料。',
}

function localURL(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('Missing or invalid Lark local development URL')
  }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search || url.hash) {
    throw new Error('Lark development requires a loopback URL without query or fragment')
  }
  return url
}

function connectionOptions(value, database) {
  const url = localURL(value)
  if (url.protocol !== 'mysql:' || url.pathname !== '/' + database || !url.username) {
    throw new Error('Expected local MySQL credentials for ' + database)
  }
  return {
    host: url.hostname === '[::1]' ? '::1' : '127.0.0.1',
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectTimeout: 5000,
  }
}

// This startup probe uses only the restricted Web/Worker accounts. It never installs
// schema, provisions accounts or reads the installation credentials.
export async function probeDevelopmentCredentials(env, { checkCollation = false } = {}) {
  const digest = env.LARK_MYSQL_SECURITY_SHA256
  if (!/^[a-f0-9]{64}$/.test(digest) || env.LARK_MYSQL_VIEWS_SCHEMA !== 'lark_runtime') {
    throw new Error('Missing Lark local MySQL security configuration')
  }
  let serverId
  for (const [role, value] of [['web', env.Lark_DATABASE_URL], ['worker', env.LARK_WORKER_DATABASE_URL]]) {
    const db = await mysql.createConnection(connectionOptions(value, 'lark_runtime'))
    try {
      const [rows] = await db.query('SELECT role, security_sha256, @@server_uuid AS server_id FROM _mokelay_runtime_status')
      const [status] = rows
      if (rows.length !== 1 || status.role !== role || status.security_sha256 !== digest ||
          !status.server_id || (serverId && serverId !== status.server_id)) {
        throw new Error('Invalid Lark local MySQL runtime identity or schema for ' + role)
      }
      if (role === 'web' && checkCollation) {
        const [mismatch] = await db.query(`SELECT 1 FROM information_schema.PARAMETERS
          WHERE SPECIFIC_SCHEMA=DATABASE() AND DATA_TYPE='varchar' AND CHARACTER_SET_NAME='utf8mb4'
            AND COLLATION_NAME <> 'utf8mb4_0900_as_cs' LIMIT 1`)
        if (mismatch.length) throw new Error('Local MySQL procedure collation mismatch. See scripts/repair-lark-mysql-routine-collations.mjs before starting Lark.')
      }
      serverId = status.server_id
    } finally {
      await db.end()
    }
  }
  return serverId
}

function authKey(env, name) {
  const encoded = env['LARK_AUTH_' + name + '_KEY_B64']
  const key = Buffer.from(encoded ?? '', 'base64')
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new Error('Invalid local Lark authentication key for ' + name)
  }
  return key
}

async function assertEmpty(db) {
  const [tables] = await db.query(
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'",
  )
  for (const { name } of tables) {
    // The installation creates the permission catalog and MySQL management tables.
    // Reimbursement belongs to the pre-existing, independent demonstration app.
    if (name === 'permission' || name.startsWith('_mokelay_') || name.startsWith('reimbursement_')) continue
    const [rows] = await db.query('SELECT 1 FROM ' + mysql.escapeId(name) + ' LIMIT 1')
    if (rows.length) throw new Error('Refusing to seed a nonempty Lark database (' + name + ')')
  }
  const [permissions] = await db.query('SELECT 1 FROM permission LIMIT 1')
  if (!permissions.length) throw new Error('Missing Lark permission catalog')
}

async function insert(db, sql, args) {
  const [result] = await db.execute(sql, args)
  return String(result.insertId)
}

async function organization(db, code, name, departmentName, departmentCode) {
  const tenantId = randomUUID()
  const tenantKey = await insert(db, 'INSERT INTO tenant(public_id,code,name) VALUES (?,?,?)', [tenantId, code, name])
  const department = await insert(db,
    "INSERT INTO department(tenant_id,public_id,name,code,status) VALUES (?,?,?,?,'active')",
    [tenantKey, randomUUID(), departmentName, departmentCode],
  )
  return { tenantKey, tenantId, department }
}

async function member(db, { tenantKey, tenantId, department }, name, mfa = false) {
  const memberId = randomUUID()
  const accountId = randomUUID()
  const memberKey = await insert(db,
    "INSERT INTO member(tenant_id,public_id,display_name,account_status) VALUES (?,?,?,'active')",
    [tenantKey, memberId, name],
  )
  await db.execute('INSERT INTO member_department(tenant_id,member_id,department_id,is_primary) VALUES (?,?,?,1)',
    [tenantKey, memberKey, department])
  const accountKey = await insert(db,
    "INSERT INTO tenant_account(tenant_id,public_id,member_id,status,mfa_enabled) VALUES (?,?,?,'active',?)",
    [tenantKey, accountId, memberKey, mfa],
  )
  return { tenantKey, tenantId, memberKey, memberId, accountKey, accountId }
}

async function register(db, { tenantKey, accountKey }, email, verifier, keys) {
  // Keep the verification record required by the binding, without issuing a login session.
  const browser = await insert(db,
    "INSERT INTO browser_session(binding_hash,display_name,expires_at) VALUES (?,'Local registration',NOW(6) + INTERVAL 1 HOUR)",
    [randomBytes(32).toString('hex')],
  )
  const flow = await insert(db,
    "INSERT INTO auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (?,'login','/',NOW(6) + INTERVAL 10 MINUTE)",
    [browser],
  )
  await db.execute(`INSERT INTO tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at)
    VALUES (?,?,'password',?,'enabled',?,NOW(6))`, [tenantKey, accountKey, randomUUID(), verifier])

  const digest = createHmac('sha256', keys.lookup)
    .update('auth.identifier.v1:email:email:exact-local:' + email).digest('base64url')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keys.identifier, nonce)
  cipher.setAAD(Buffer.from('auth.identifier.v1:' + digest))
  const encrypted = Buffer.concat([cipher.update(email), cipher.final()])
  const ciphertext = Buffer.from('v1.' + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url'))
  const identifier = await insert(db,
    `INSERT INTO login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref)
      VALUES ('email','email:exact-local',?,?,'lark.auth.identifier')`,
    [digest, ciphertext],
  )
  await db.execute(`INSERT INTO tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id)
    VALUES (?,?,?,NOW(6),NOW(6),?)`, [tenantKey, accountKey, identifier, flow])
}

async function administrator(db, { tenantKey, memberKey, accountKey }, vault) {
  const scope = await insert(db, "INSERT INTO scope_set(tenant_id,name,base_mode) VALUES (?,'全员','all')", [tenantKey])
  const role = await insert(db, "INSERT INTO admin_role(tenant_id,code,name) VALUES (?,'demo_admin','开发管理员')", [tenantKey])
  await db.execute(`INSERT INTO admin_role_grant(tenant_id,role_id,permission_id,scope_id)
    SELECT ?,?,id,? FROM permission`, [tenantKey, role, scope])
  await db.execute('INSERT INTO admin_assignment(tenant_id,role_id,member_id) VALUES (?,?,?)', [tenantKey, role, memberKey])
  await db.execute('INSERT INTO tenant_owner(tenant_id,member_id) VALUES (?,?)', [tenantKey, memberKey])
  const ref = 'vault://lark/auth/totp/' + randomUUID()
  vault.push([ref, { tenant: tenantKey, secret: randomBytes(20).toString('base64') }])
  await db.execute(`INSERT INTO tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at)
    VALUES (?,?,'totp',?,'enabled',?,NOW(6) - INTERVAL 1 MINUTE)`, [tenantKey, accountKey, randomUUID(), ref])
}

async function populate(db, origin, keys) {
  const accounts = {}
  const bots = {}
  const vault = []
  for (const [code, content] of Object.entries(agreements)) {
    await db.execute(`INSERT INTO agreement_version(code,version,locale,content_url,content_sha256,required,published_at)
      VALUES (?,'1','zh-CN',?,?,1,NOW(6) - INTERVAL 1 DAY)`,
      [code, origin + '/api/workforce/legal/' + code, createHash('sha256').update(content).digest('hex')])
  }
  const main = await organization(db, 'cloudteam', '云杉协作', '产品研发部', 'PRODUCT')
  const external = await organization(db, 'external', '远山设计', '设计部', 'DESIGN')
  for (const [alias, name] of Object.entries({ alice: '林晓', bob: '陈遥', admin: '梁颖', recover: '韩琪', guest: '周远' })) {
    const email = alias + '@example.test'
    const identity = await member(db, alias === 'guest' ? external : main, name, alias === 'admin')
    const verifier = await hashPassword(developmentPassword, { algorithm: 'argon2id', memoryKiB: 19456, iterations: 2 })
    await register(db, identity, email, verifier, keys)
    if (alias === 'admin') await administrator(db, identity, vault)
    const { accountId, memberId, tenantId } = identity
    accounts[alias] = { email, name, accountId, memberId, tenantId }
  }
  for (const [alias, name] of Object.entries({ tasks: '任务助手', calendar: '日程助手', docs: '文档助手' })) {
    const { tenantId, tenantKey, memberId, memberKey } = await member(db, main, name)
    bots[alias] = { tenantId, tenantKey, memberId, memberKey }
  }
  for (const subject of ['reviewer-a', 'reviewer-b']) {
    await db.execute("INSERT INTO support_reviewer(issuer,subject,role) VALUES (?,?,'recovery_reviewer')", [workforceIssuer, subject])
  }
  return { accounts, bots, vault }
}

// Only the explicitly requested setup command may call this function.
export async function seedDevelopment({ env, origin, dir }) {
  if (env.NODE_ENV === 'production' || process.env.NODE_ENV === 'production') throw new Error('Development seed disabled in production')
  const url = localURL(origin)
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.username || url.password) {
    throw new Error('Expected a local Lark development origin')
  }
  const info = await lstat(dir)
  if (!info.isDirectory() || (info.mode & 0o077)) throw new Error('Expected a private Lark development directory (0700)')
  const destination = join(dir, 'accounts.json')
  const exists = await lstat(destination).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (exists) throw new Error('Refusing to overwrite local Lark accounts.json')
  const keys = { lookup: authKey(env, 'LOOKUP'), identifier: authKey(env, 'IDENTIFIER') }
  const serverId = await probeDevelopmentCredentials(env)
  const install = parse(await readFile(new URL('../../.env', import.meta.url)))
  const db = await mysql.createConnection(connectionOptions(install.Lark_DATABASE_URL, 'lark'))
  try {
    const [[status]] = await db.query("SELECT @@server_uuid AS server_id, GET_LOCK('mokelay:lark:dev-seed',0) AS acquired")
    if (status.server_id !== serverId || Number(status.acquired) !== 1) throw new Error('Wrong MySQL server or a Lark seed is already running')
    await db.query("SET time_zone='+00:00'")
    await db.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
    await db.beginTransaction()
    await assertEmpty(db)
    const state = await populate(db, url.origin, keys)

    // Publish the vault exclusively before commit. Never discard its only copy
    // if the connection drops and the outcome of COMMIT is uncertain.
    const temp = join(dir, '.accounts-' + randomUUID())
    await writeFile(temp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    try {
      await link(temp, destination)
    } finally {
      await unlink(temp)
    }
    await db.commit()
    return state
  } catch (error) {
    await db.rollback().catch(() => {})
    throw error
  } finally {
    await db.end()
  }
}
