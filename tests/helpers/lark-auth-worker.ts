import { DslWorker } from '../../server/utils/lark/worker'
import { recordLarkEvidence } from './lark-evidence'

type Args = ConstructorParameters<typeof DslWorker>
type Event = Parameters<NonNullable<Args[4]>>[0]
type Target = 'auth.delivery' | 'auth.vault_cleanup' | 'auth.sso_cleanup' | 'auth.refresh_cleanup'
  | 'auth.recovery_case' | 'auth.retention' | 'contacts.channel_sync'

// A default-role worker also schedules maintenance in an otherwise isolated test database.
// Keep the real scheduler, leases and cursor. Expose one target attempt per call, including failures.
export function authWorker(target: Target, sql: Args[0], owner: string, snapshot: Args[2], runtime: Args[3],
  onTarget: Args[4] = event => recordLarkEvidence('worker', event)) {
  const events: Event[] = []
  const worker = new DslWorker(sql, owner, snapshot, runtime, event => events.push(event))
  return {
    async runOnce() {
      for (let poll = 0; poll < 8; poll++) {
        if (!await worker.runOnce()) return false
        const event = events.shift()
        if (!event?.kind || !event.jobId || !event.releaseId || events.length)
          throw new Error('Expected one identified Worker outcome for ' + target)
        if (event.kind === target) {
          onTarget(event)
          return true
        }
        recordLarkEvidence('worker', event)
        const release = await snapshot()
        const scheduled = release.jobDefinitions().some(job => job.kind === event.kind &&
          job.trigger === 'scan' && job.schedule && (job.workerRole ?? 'default') === 'default')
        if (!scheduled || release.releaseId !== event.releaseId || event.event !== 'completed')
          throw new Error('Unexpected Worker outcome while waiting for ' + target + ': ' + event.kind + '/' + event.event)
      }
      throw new Error('Worker polling limit exceeded for ' + target)
    }
  }
}
