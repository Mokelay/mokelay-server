import { createError, defineEventHandler } from 'h3'
import { larkReadiness } from '../utils/lark/readiness'

export default defineEventHandler(event => {
  const role = process.env.LARK_RUN_ROLE
  if (!role || event.path.split('?')[0] === '/health') return
  if (!larkReadiness.ready) throw createError({ statusCode: 503, statusMessage: 'Lark runtime is not ready' })
  if (role === 'worker') {
    throw createError({ statusCode: 503, statusMessage: 'Worker role only exposes health checks' })
  }
})
