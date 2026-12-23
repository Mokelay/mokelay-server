import { describe, expect, it } from 'vitest'
import { isRestrictedMysqlGrant } from '../../server/utils/lark/mysql-runtime'

describe('MySQL runtime database privilege gate', () => {
  it('accepts table/column grants and approved procedures inside the installed view schema', () => {
    for (const grant of [
      "GRANT USAGE ON *.* TO `web`@`127.0.0.1`",
      "GRANT SELECT, INSERT, UPDATE, DELETE ON `lark_runtime`.`member` TO `web`@`127.0.0.1`",
      "GRANT SELECT (`id`, `status`), UPDATE (`status`) ON `lark_runtime`.`auth_flow` TO `worker`@`127.0.0.1`",
      "GRANT EXECUTE ON PROCEDURE `lark_runtime`.`resolve_web_session_route` TO `web`@`127.0.0.1`",
    ]) expect(isRestrictedMysqlGrant(grant, 'lark_runtime')).toBe(true)
  })
  it('rejects base tables, wildcard grants, inherited roles, DDL and grant authority', () => {
    for (const grant of [
      "GRANT SELECT ON `lark`.`member` TO `web`@`127.0.0.1`",
      "GRANT SELECT ON `lark_runtime`.* TO `web`@`127.0.0.1`",
      "GRANT ALL PRIVILEGES ON *.* TO `web`@`127.0.0.1`",
      "GRANT `admin_role`@`%` TO `web`@`127.0.0.1`",
      "GRANT CREATE ON `lark_runtime`.`member` TO `web`@`127.0.0.1`",
      "GRANT SELECT ON `lark_runtime`.`member` TO `web`@`127.0.0.1` WITH GRANT OPTION",
    ]) expect(isRestrictedMysqlGrant(grant, 'lark_runtime')).toBe(false)
  })
})
