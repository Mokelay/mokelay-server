import { setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { mokelayError, toMokelayErrorResponse } from 'mokelay-server-core/utils/mokelay-error'

const csvId = '65ad27fb-0033-5dab-8976-c67d64994055'
const csvBinding = 'messenger.members_csv'
const entries = new Map([
  ['24908d6c-d30c-5219-b9d6-66fe93ad545a', 'announcementGet'],
  ['f426c92d-baae-5522-8409-e2b38cc2abf9', 'announcementUpdate'],
  [csvId, 'memberExport'],
])
type Entry = ApplicationRelease['http'][number]

export function isMessengerBulletinEntry(entry: Entry): boolean {
  const name = entries.get(entry.uuid)
  const kinds = entry.credentialKinds ?? ['cookie']
  return !!name && name === entry.origin.operationId && entry.module === 'messenger'
    && entry.method === (name === 'announcementUpdate' ? 'POST' : 'GET')
    && entry.path === '/api/lark/' + entry.uuid && entry.auth === 'session' && !entry.routing
    && (entry.uuid === csvId ? entry.transport === 'protocol' && entry.protocolPolicy === csvBinding
      : entry.transport === 'json' && !entry.protocolPolicy)
    && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext && kinds.length > 0
    && kinds.every(kind => kind === 'cookie' || kind === 'bearer')
}
export const isMessengerCsvEntry = (entry: Entry) => entry.uuid === csvId && isMessengerBulletinEntry(entry)
export const isMessengerCsvPath = (path: string) => path === '/api/lark/' + csvId

const elevated = (context: ExecutionContext) => context.databaseScope?.worker || context.databaseScope?.service
  || context.databaseScope?.staff || context.databaseScope?.operator || context.databaseScope?.authFlow
  || context.service || context.job || context.operator || context.staff

/** Normalize the registered session protocol for capability lookup only.
 * The actual execution retains the protocol and pinned session. */
export function messengerBulletinContext(context?: ExecutionContext): ExecutionContext | undefined {
  if (context?.protocol?.binding !== csvBinding || context.entrypoint !== 'http' || elevated(context)
      || !context.principal?.memberId || !context.principal.accountId || !context.principal.tenantId
      || !['cookie','bearer'].includes(context.principal.credentialKind ?? '')) return context
  return { ...context, protocol: undefined }
}

export function augmentMessengerBulletinCapabilities(module: string, base: CapabilityPolicy, context?: ExecutionContext): CapabilityPolicy {
  if (context?.protocol && messengerBulletinContext(context) !== context) {
    // The protocol has exactly one write: the owner's audit receipt. Its
    // structural preflight carries an account without a session id, so the
    // clock grant cannot rely on the realtime ticket-issuance policy.
    const shared = { errors:base.errors }
    const tables = (names:string) => names.split(' ').map(s=>'feishu_admin.'+s)
    if (module === 'auth') return { ...shared,
      errors:{...base.errors,DEVICE_MISMATCH:{statusCode:403,message:'设备与会话绑定不一致。'}},
      modules:['auth','organization'], blocks:['assert','callDbFunction','currentTime','executeFragment','page','read'],
      datasources:{ Lark:{read:tables('account_recovery_execution account_recovery_request auth_recovery_admin browser_session identity_provider login_session managed_device member_federated_identity native_access_token policy_binding security_policy security_policy_version sso_auth_transaction tenant_account tenant_account_credential'),write:[],functions:['feishu_admin.current_database_time']} },
    }
    if (module === 'organization') return { ...shared, modules:['organization'],
      blocks:['assert','currentTime','executeFragment','page','read','treeQuery'],
      datasources:{Lark:{read:tables('admin_assignment admin_role department member member_department scope_department scope_group scope_member scope_set tenant user_group user_group_member'),write:[]}},
    }
    if (module === 'contacts') return { ...shared, modules:['contacts'],blocks:['read'],
      datasources:{Lark:{read:tables('ct_pair'),write:[]}} }
    if (module !== 'messenger') return { blocks:[],modules:[],datasources:{} }
    return { errors:{...base.errors,EXPORT_DISABLED:{statusCode:403,message:'当前企业未开放群成员导出。'}},
      modules:['auth','contacts','messenger','organization'], blocks:['assert','create','executeFragment','list','randomId','read'],
      datasources:{Lark:{read:tables('msg_conversation msg_membership_epoch msg_participant msg_personal_state msg_policy'),write:tables('msg_audit')}},
      readScopes:{
        messenger__conversation_subject:{fragments:['messenger__policy_subject'],blocks:['read','assert'],datasources:{Lark:{read:tables('msg_policy')}}},
        messenger__member_export_subject:{fragments:['organization__messenger_export_identity'],blocks:['page','assert'],datasources:{Lark:{read:tables('tenant member')}}},
      },
      writeScopes:{ messenger__conversation_subject:{ fragments:['organization__messenger_subject_tenant_state'],blocks:['read','assert'],datasources:{Lark:{read:tables('tenant'),write:tables('tenant')}} } },
    }
  }
  if (module !== 'messenger' || !context || !['http','internal'].includes(context.entrypoint)
      || elevated(context) || context.protocol || (!context.principal?.memberId && context.entrypoint !== 'internal')) return base
  const source = base.datasources.Lark
  const identity = base.readScopes?.messenger__message_sender_subject
  if (!source || !identity) return base
  const withBulletin = (names: readonly string[] = []) => [...new Set([...names, 'feishu_admin.msg_announcement'])]
  return {
    ...base, errors: { ...base.errors, EXPORT_DISABLED: {statusCode:403,message:'当前企业未开放群成员导出。'} },
    datasources: { ...base.datasources, Lark: { ...source, read:withBulletin(source.read),write:withBulletin(source.write) } },
    readScopes: { ...base.readScopes,
      messenger__announcement_author_subject: { ...identity, fragments:['organization__messenger_participant_label'] },

    },
  }
}

const invalidResult = () => mokelayError('RUNTIME_CONTEXT_INVALID', '成员导出结果无效。', 500)
const csvCell = (value: unknown) => {
  if (typeof value !== 'string' || value.length > 1024 || value.includes('\0')) throw invalidResult()
  // Apply before RFC 4180 quoting, including leading invisible characters.
  const prefix = /^[\p{Z}\p{Cf}\u0000-\u001f]*[=+\-@＝＋－＠\t\r\n]/u.test(value) ? "'" : ''
  return '"' + prefix + value.replaceAll('"','""') + '"'
}

export function sendMessengerCsv(event: H3Event, data: unknown) {
  const {seats,labels}=(data??{}) as {seats?:unknown,labels?:unknown}
  if (!Array.isArray(seats) || !Array.isArray(labels) || !seats.length || seats.length > 5000 || seats.length!==labels.length) throw invalidResult()
  const byMember = new Map(labels.map(value=>[value.id,value]))
  const records = seats.map(row => {
    const label=byMember.get(row.member_id)
    if (!label || !byMember.delete(row.member_id)) throw invalidResult()
    return [label.display_name, label.organization_name, row.role, row.joined_at].map(csvCell).join(',')
  })
  const csv = Buffer.from('\uFEFF显示名,来源组织,群角色,加入时间\r\n' + records.join('\r\n') + '\r\n', 'utf8')
  if (csv.length > 16 * 1024 * 1024) throw invalidResult()
  setResponseHeader(event,'Content-Type','text/csv; charset=utf-8')
  setResponseHeader(event,'Content-Disposition','attachment; filename="members.csv"')
  setResponseHeader(event,'Cache-Control','private, no-store')
  setResponseHeader(event,'X-Content-Type-Options','nosniff')
  return csv
}

export function failMessengerCsv(event: H3Event, error: unknown, errorMap: Record<string,string> = {}) {
  const response = toMokelayErrorResponse(error)
  const status = (error as {statusCode?:number}|null)?.statusCode ?? 500
  setResponseStatus(event,response.error.code!=='INTERNAL_ERROR' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500)
  setResponseHeader(event,'Cache-Control','private, no-store')
  return { ...response,error:{...response.error,code:errorMap[response.error.code] ?? response.error.code} }
}
