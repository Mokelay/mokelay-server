import { defineEventHandler } from 'h3'
import { applyCors } from 'mokelay-server-core/utils/cors'
import { isLarkApi } from '../utils/lark/cors'

export default defineEventHandler(event => {
  if (process.env.LARK_RUN_ROLE && process.env.LARK_RUN_ROLE !== 'web') return
  // The Lark handler selects the public/staff/service policy from its release.
  // Avoid handling OPTIONS here before the role and readiness checks have run.
  const path = event.path.split('?')[0]!
  const [, prefix, app, id] = path.split('/')
  if (prefix === 'api' && app === 'lark' && isLarkApi(id ?? '')) return
  if (/^\/api\/(docs|messenger)\/v1\/realtime\/?$/.test(path)) return
  return applyCors(event)
})
