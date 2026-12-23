import { defineNitroPlugin } from 'nitropack/runtime'
import { larkApplication } from '../utils/lark/application'
import { larkReadiness } from '../utils/lark/readiness'
import { createLarkRealtimeHooks } from '../utils/lark/lark-socket'

// Nitro passes the H3 websocket options to crossws at node-server startup.
// Install the transport limit before upgrade so oversized fragmented frames
// cannot first be reassembled into unbounded userland buffers.
export default defineNitroPlugin(nitro => {
  if (!import.meta._websocket) return
  const adapter = createLarkRealtimeHooks(larkApplication,
    () => process.env.LARK_RUN_ROLE === 'web' && larkReadiness.ready)
  Object.assign(nitro.h3App.websocket, { hooks:adapter.hooks, serverOptions:adapter.serverOptions })
  nitro.hooks.hook('close', () => adapter.stop())
})
