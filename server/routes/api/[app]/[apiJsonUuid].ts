import { defineEventHandler, getRouterParam } from 'h3'
import { createMokelayOrchestrationHandler } from 'mokelay-server-core/utils/orchestration'
import { serverBlockDefinitions } from '../../../utils/blocks'
import { publicRuntimeConfig } from '../../../utils/publicRuntimeConfig'
import { larkApplication } from '../../../utils/lark/application'

export default defineEventHandler(event => {
  if (getRouterParam(event, 'app') === 'lark' && !['reimbursement_init', 'reimbursement_submit', 'reimbursement_save_draft'].includes(getRouterParam(event, 'apiJsonUuid') ?? '')) {
    return larkApplication.handler(event)
  }
  return createMokelayOrchestrationHandler({
  assetApp: getRouterParam(event, 'app'),
  blockDefinitions: serverBlockDefinitions,
  publicConfig: publicRuntimeConfig(),
  })(event)
})
