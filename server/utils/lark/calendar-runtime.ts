import type { CapabilityPolicy } from 'mokelay-server-core/utils/execution-context'

/** Generic component grants for Calendar-owned DSL. Business decisions remain in the graphs. */
export function calendarCapabilities(shared: CapabilityPolicy['errors']): CapabilityPolicy {
  const tables = (names: string[]) => names.map(name => 'feishu_admin.' + name)
  return {
    errors: {
      ...shared,
      TIMEZONE_DATA_UNAVAILABLE: { statusCode: 409, message: '当前运行环境不提供该日程保存的时区规则版本。' },
    },
    blocks: ['read', 'page', 'update', 'create', 'upsert', 'assert', 'executeFragment', 'randomId', 'currentTime'],
    modules: ['calendar', 'platformjobs', 'audit'],
    datasources: { Lark: {
      read: tables(['cal_calendar', 'cal_subscription', 'cal_event', 'cal_recurrence', 'cal_exception', 'cal_attendee', 'cal_booking', 'cal_room', 'cal_occurrence', 'cal_room_request', 'cal_grant', 'cal_reminder', 'cal_notification', 'cal_activity']),
      write: tables(['cal_calendar', 'cal_subscription', 'cal_event', 'cal_attendee', 'cal_booking', 'cal_room_request', 'cal_grant', 'cal_reminder', 'cal_notification', 'cal_activity']),
    } },
  }
}
