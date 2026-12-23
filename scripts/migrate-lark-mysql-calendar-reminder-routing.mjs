import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { runRoutingMigration } from './migrate-lark-mysql-files-media-routing.mjs'
export { applyCalendarReminderRoutingMigration } from './migrate-lark-mysql-files-media-routing.mjs'
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runRoutingMigration('0042-calendar-reminder-routing')
}
