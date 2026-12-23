import { defineEventHandler, setResponseStatus } from 'h3'
import { larkReadiness } from '../utils/lark/readiness'

export default defineEventHandler(event => {
  if (!process.env.LARK_RUN_ROLE) return { ok: true, service: 'mokelay-server' }
  if (!larkReadiness.ready) setResponseStatus(event, 503)
  return { ok: larkReadiness.ready, service: 'mokelay-server', state: larkReadiness.state }
})
