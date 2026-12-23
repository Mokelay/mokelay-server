import mysql from 'mysql2/promise'
import { registerMysqlRuntime } from 'mokelay-server-core/utils/mysql-runtime'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'

const pending = new Map<string, Promise<void>>()

export function isRestrictedMysqlGrant(grant: string, schema: string) {
  if (/\bWITH GRANT OPTION\b/i.test(grant)) return false
  if (/^GRANT USAGE ON \*\.\* TO /i.test(grant)) return true
  const match = /^GRANT (.+) ON (PROCEDURE )?`([^`]+)`\.`([^`]+)` TO /i.exec(grant)
  if (!match || match[3] !== schema) return false
  if (match[2]) return match[1] === 'EXECUTE'
  return match[1]!.replace(/\([^)]*\)/g, '').split(',').every(value => ['SELECT','INSERT','UPDATE','DELETE'].includes(value.trim()))
}

/** Verify installation and database privileges before enabling MySQL context handling. */
export async function ensureLarkMysqlRuntime(role: 'web' | 'worker' | 'retention' | 'operator' = 'web', raw = process.env.Lark_DATABASE_URL) {
  if (!raw || new URL(raw).protocol !== 'mysql:') return
  const schema = process.env.LARK_MYSQL_VIEWS_SCHEMA
  const digest = process.env.LARK_MYSQL_SECURITY_SHA256
  if (!schema || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(schema) || !digest || !/^[a-f0-9]{64}$/.test(digest)
      || new URL(raw).pathname !== '/' + schema) throw mokelayError('RUNTIME_CONTEXT_INVALID', 'Lark MySQL 需要已验证的受限视图数据库配置。', 503)
  const key = raw + ':' + digest + ':' + role
  if (!pending.has(key)) {
    const check = (async () => {
      const client = await mysql.createConnection(raw)
      try {
        const [rows] = await client.query<mysql.RowDataPacket[]>('SELECT role,security_sha256 FROM _mokelay_runtime_status')
        if (rows.length !== 1 || rows[0]!.role !== role || rows[0]!.security_sha256 !== digest) throw new Error('Installation mismatch')
        const [grants] = await client.query<mysql.RowDataPacket[]>('SHOW GRANTS FOR CURRENT_USER')
        if (!grants.length || grants.some(row => !isRestrictedMysqlGrant(String(Object.values(row)[0]), schema))) throw new Error('Overprivileged runtime identity')
        registerMysqlRuntime('Lark', { isolation: 'guarded-views', schemaMappings: { feishu_admin: schema } })
      } finally { await client.end() }
    })().catch(() => {
      pending.delete(key)
      throw mokelayError('RUNTIME_CONTEXT_INVALID', 'Lark MySQL 安装摘要或数据库身份验证失败。', 503)
    })
    pending.set(key, check)
  }
  await pending.get(key)
}
