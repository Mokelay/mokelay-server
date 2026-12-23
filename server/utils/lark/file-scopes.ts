import type { CapabilityPolicy } from 'mokelay-server-core/utils/execution-context'

/** Row locks need an explicit writeScope even for a read operation. This grant
 * contains no write component: table write membership permits only the locks
 * of its pinned read/assert children, never arbitrary INSERT/UPDATE/DELETE. */
export const fileUploadRowScopes:NonNullable<CapabilityPolicy['writeScopes']>={
 files__upload_subject:{
  fragments:['files__upload_rows_read','files__upload_rows_write'],
  blocks:['read','assert'],
  datasources:{Lark:{
   read:['feishu_admin.file_upload','feishu_admin.stored_object','feishu_admin.managed_resource'],
   write:['feishu_admin.file_upload','feishu_admin.stored_object','feishu_admin.managed_resource'],
  }},
 },
}
