import { calendarDeviceBinding,calendarDeviceBindings,isCalendarDeviceEntry } from './calendar-room-devices'
import { isCalendarBookingEntry } from './calendar-event-runtime'
import { calendarBookingBinding,calendarEventBinding,calendarReminderBinding,calendarServiceBindings,isCalendarEventsEntry } from './calendar-collaboration'
import { tasksSyncBinding, tasksEventBindings, isTasksSyncEntry } from './tasks-subscriptions'
import { assertMessengerOrganizationConfiguration, isMessengerOrganizationEntry, organizationSyncBinding } from './messenger-organization-runtime'
import { isMessengerScanEntry } from './messenger-m2-scan'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { parseServiceRegistry, type ServiceRequestPolicy, type ServiceRegistry } from '../service-identity'
import type { ServiceListenerConfiguration } from '../service-listener'
import { assertMessengerIngestConfiguration, ingestBinding, isMessengerIngestEntry } from './messenger-m2-ingest'

import { assertMessengerRetentionConfiguration, isMessengerRetentionServiceEntry, retentionBinding } from './messenger-retention-runtime'

type ServiceEntry = ApplicationRelease['http'][number]
// This list registers transport proofs. Domain authorization and writes remain DSL.
const policies: Readonly<Record<string, { module: string, providerSignature: boolean }>> = {
  'auth.delivery.receipt': { module: 'auth', providerSignature: true },
  'auth.delivery.retry': { module: 'auth', providerSignature: false },
  'files.scan.result': { module: 'files', providerSignature: false },
  'messenger.media.result': { module: 'messenger', providerSignature: false },
  [retentionBinding]: { module: 'messenger', providerSignature: false },
  [calendarDeviceBinding]: { module:'calendar',providerSignature:false },
  [calendarBookingBinding]: { module:'calendar',providerSignature:false },
  [calendarEventBinding]: { module:'calendar',providerSignature:false },
  [calendarReminderBinding]: { module:'calendar',providerSignature:false },
  [tasksSyncBinding]: { module:'tasks',providerSignature:false },
  [organizationSyncBinding]: { module:'messenger',providerSignature:false },
  [ingestBinding]: { module: 'messenger', providerSignature: false },
}
export function larkServicePolicy(entry: ServiceEntry): ServiceRequestPolicy {
  const policy = entry.servicePolicy ? policies[entry.servicePolicy] : undefined
  const messengerScan = isMessengerScanEntry(entry)
  if (entry.auth !== 'service' || !policy || (policy.module !== entry.module && !messengerScan) || entry.method !== 'POST'
    || entry.transport !== 'json') throw mokelayError('APPLICATION_RELEASE_INVALID', '服务认证策略没有获宿主登记。', 503)
  if (entry.servicePolicy === 'files.scan.result' && !messengerScan && (entry.uuid !== 'ea85e747-2318-53b5-a7f1-f4e710238bb8'
    || entry.path !== '/api/lark/ea85e747-2318-53b5-a7f1-f4e710238bb8' || entry.origin.operationId !== 'fileScanResult')) {
    throw mokelayError('APPLICATION_RELEASE_INVALID', '扫描回调必须使用已登记的固定操作入口。', 503)
  }
  if (entry.servicePolicy === 'messenger.media.result' && (entry.uuid !== 'a592492e-8091-53c0-b01a-8b7becd693ae'
    || entry.path !== '/api/lark/a592492e-8091-53c0-b01a-8b7becd693ae' || entry.origin.operationId !== 'mediaResult')) {
    throw mokelayError('APPLICATION_RELEASE_INVALID', '媒体回调必须使用已登记的固定操作入口。', 503)
  }
  if (entry.servicePolicy === retentionBinding && !isMessengerRetentionServiceEntry(entry)) {
    throw mokelayError('APPLICATION_RELEASE_INVALID', '消息清理仅允许固定的双向 TLS 入口。', 503)
  }
  if (entry.servicePolicy === calendarDeviceBinding && !isCalendarDeviceEntry(entry)) {
    throw mokelayError('APPLICATION_RELEASE_INVALID', '日历设备心跳仅允许固定的双向 TLS 入口。', 503)
  }
  if (entry.servicePolicy === calendarBookingBinding && !isCalendarBookingEntry(entry)) {
    throw mokelayError('APPLICATION_RELEASE_INVALID', '日历预订续期仅允许固定的双向 TLS 入口。', 503)
  }
  if ((entry.servicePolicy === calendarEventBinding || entry.servicePolicy === calendarReminderBinding) && !isCalendarEventsEntry(entry)) {
    throw mokelayError('APPLICATION_RELEASE_INVALID', '日历服务仅允许固定的双向 TLS 入口。', 503)
  }
  if (entry.servicePolicy === tasksSyncBinding && !isTasksSyncEntry(entry)) {
    throw mokelayError('APPLICATION_RELEASE_INVALID', 'Tasks 服务事件仅允许固定的双向 TLS 入口。', 503)
  }
  if (entry.servicePolicy === organizationSyncBinding && !isMessengerOrganizationEntry(entry)) {
    throw mokelayError('APPLICATION_RELEASE_INVALID', '组织成员同步需要固定的双向 TLS 入口。', 503)
  }
  if (entry.servicePolicy === ingestBinding && !isMessengerIngestEntry(entry)) {
    throw mokelayError('APPLICATION_RELEASE_INVALID', '服务消息仅允许固定的双向 TLS 入口。', 503)
  }
  return { binding: entry.servicePolicy!, method: entry.method, path: entry.path,
    providerSignature: policy.providerSignature, maxBodyBytes: 16 * 1024 }
}
export function larkServiceRegistry(): ServiceRegistry {
  return parseServiceRegistry(process.env.LARK_SERVICE_REGISTRY_JSON)
}
export function larkServiceConfiguration(release: ApplicationRelease): { registry: ServiceRegistry, listener: ServiceListenerConfiguration } | undefined {
  const entries = release.http.filter(entry => entry.auth === 'service')
  if (!entries.length) return undefined
  const registry = larkServiceRegistry()
  for (const entry of entries) {
    const policy = larkServicePolicy(entry)
    if (policy.binding === retentionBinding) assertMessengerRetentionConfiguration(registry)
    if (policy.binding === calendarDeviceBinding) calendarDeviceBindings(registry)
    if (policy.binding === calendarBookingBinding || policy.binding === calendarEventBinding || policy.binding === calendarReminderBinding) calendarServiceBindings(registry)
    if (policy.binding === tasksSyncBinding) tasksEventBindings(registry)
    if (policy.binding === organizationSyncBinding) assertMessengerOrganizationConfiguration(registry)
    if (policy.binding === ingestBinding) assertMessengerIngestConfiguration(registry)
    if (!registry.services.some(service => service.bindings.includes(policy.binding)
      && (!policy.providerSignature || service.providers.length))) throw mokelayError('APPLICATION_RELEASE_INVALID', '服务入口缺少独立登记的调用身份。', 503)
  }
  const port = process.env.LARK_SERVICE_PORT, host = process.env.LARK_SERVICE_HOST ?? '127.0.0.1'
  if (!port || !/^(0|[1-9]\d{0,4})$/.test(port) || Number(port) > 65535 || !host
    || !process.env.LARK_SERVICE_TLS_CERT || !process.env.LARK_SERVICE_TLS_KEY || !process.env.LARK_SERVICE_CLIENT_CA) {
    throw mokelayError('RUNTIME_CONTEXT_INVALID', '服务入口需要独立监听地址、端口及双向 TLS 配置。', 503)
  }
  return { registry, listener: { host, port: Number(port), cert: process.env.LARK_SERVICE_TLS_CERT,
    key: process.env.LARK_SERVICE_TLS_KEY, ca: process.env.LARK_SERVICE_CLIENT_CA } }
}
