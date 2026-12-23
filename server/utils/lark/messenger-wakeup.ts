// Hints carry no data or authority. Consumers still read the durable event
// log with their own live session, membership and delivery cursor.
const listeners = new WeakMap<object, Set<(conversation: string) => void>>()

export function onMessengerCommit(runtime: object, signal: AbortSignal, notify: (conversation:string) => void) {
  if (signal.aborted) return
  const group = listeners.get(runtime) ?? new Set()
  listeners.set(runtime, group)
  group.add(notify)
  signal.addEventListener('abort', () => { group.delete(notify) }, {once:true})
}

export function wakeMessenger(runtime: object, result: unknown) {
  const id = (result as {conversation_id?: unknown} | undefined)?.conversation_id
  if (typeof id !== 'string' || !id) return
  for (const notify of listeners.get(runtime) ?? []) {
    // A dropped hint is recoverable on the next periodic pull. Never make a
    // committed send appear to have failed because a listener disconnected.
    try { notify(id) } catch { /* a peer is leaving */ }
  }
}
