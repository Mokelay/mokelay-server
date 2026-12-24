import { defineEventHandler, getRouterParam } from 'h3'
import { localPlatformDomains } from '../../../utils/local-development'
import { createMokelayOrchestrationHandler } from 'mokelay-server-core/utils/orchestration'
import { serverBlockDefinitions } from '../../../utils/blocks'
import { publicRuntimeConfig } from '../../../utils/publicRuntimeConfig'

const handler = createMokelayOrchestrationHandler({
  blockDefinitions: serverBlockDefinitions,
  publicConfig: publicRuntimeConfig(),
})

export default defineEventHandler(async event => {
  const result = await handler(event)
  return getRouterParam(event, 'apiJsonUuid') === 'list_api_domains' ? localPlatformDomains(result) : result
})
