import { createMokelayOrchestrationHandler } from 'mokelay-server-core/utils/orchestration'
import { serverBlockDefinitions } from '../../../utils/blocks'
import { publicRuntimeConfig } from '../../../utils/publicRuntimeConfig'

export default createMokelayOrchestrationHandler({
  blockDefinitions: serverBlockDefinitions,
  publicConfig: publicRuntimeConfig(),
})
