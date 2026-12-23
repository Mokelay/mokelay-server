import { randomUUID } from 'node:crypto'
import type { realtimeFixture,RealtimeTestActor as Actor } from './messenger-realtime-fixture'

/** Pre-authenticated administrator fixture. All-scope permission, active member,
 * live TOTP and admin level are checked by real Auth and Organization leaves. */
export async function grantMessengerAdmin(f:ReturnType<typeof realtimeFixture>,a:Actor,permission:string) {
  const sql=f.database.admin
  const [scope]=await sql`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${a.t},${randomUUID()},'all') RETURNING id`
  const [role]=await sql`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES(${a.t},${randomUUID()},'Retention') RETURNING id`
  await sql`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${a.t},${role!.id},id,${scope!.id} FROM feishu_admin.permission WHERE code=${permission}`
  await sql`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id) VALUES(${a.t},${role!.id},${a.m})`
  await sql`INSERT INTO feishu_admin.tenant_owner(tenant_id,member_id) VALUES(${a.t},${a.m}) ON CONFLICT DO NOTHING`
  await sql`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES(${a.t},${a.a},'totp',${randomUUID()},'enabled','vault://fixture/proven-factor',now())`
  await sql`UPDATE feishu_admin.tenant_account SET mfa_enabled=true,recovery_codes_acknowledged_at=now() WHERE id=${a.a}`
  await sql`UPDATE feishu_admin.login_session SET auth_method='password+totp',auth_level='admin_mfa',mfa_at=now() WHERE id=${a.webId}`
  return a
}
