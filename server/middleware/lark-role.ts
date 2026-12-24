import { createError, defineEventHandler } from 'h3'
import { isLarkApi } from '../utils/lark/cors'
import { larkReadiness } from '../utils/lark/readiness'

export default defineEventHandler(event => {
  const role = process.env.LARK_RUN_ROLE
  const path = event.path.split('?')[0]!
  if (!role || path === '/health') return
  if (role !== 'web') {
    throw createError({ statusCode: 503, statusMessage: 'Only health checks are available on this role' })
  }
  // Platform APIs remain available while the Lark release is being validated.
  const match = /^\/api\/lark\/([^/]+)\/?$/.exec(path)
  if (match && isLarkApi(match[1]!) && !larkReadiness.ready) {
    throw createError({ statusCode: 503, statusMessage: 'Lark runtime is not ready' })
  }
})
