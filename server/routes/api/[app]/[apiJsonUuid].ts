import { defineEventHandler, getRouterParam } from 'h3'
import { executeDatasourceSql, executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createMokelayOrchestrationHandler } from 'mokelay-server-core/utils/orchestration'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { serverBlockDefinitions } from '../../../utils/blocks'
import { publicRuntimeConfig } from '../../../utils/publicRuntimeConfig'
import { isLarkApi } from '../../../utils/lark/cors'
import { larkApplication } from '../../../utils/lark/application'

// The original reimbursement example predates the restricted Lark database.
// Map its old datasource name only for these three built-in endpoints.
const legacyDatasource = (name: string) => name === 'Lark' ? 'Reimbursement' : name
const reimbursement: OrchestrationHandlerOptions = {
  executeSql: (query, name) => executeDatasourceSql(query, legacyDatasource(name)),
  executeTransaction: (name, callback, options) => executeDatasourceTransaction(legacyDatasource(name), callback, options),
}

export default defineEventHandler(event => {
  const app = getRouterParam(event, 'app')
  const id = getRouterParam(event, 'apiJsonUuid') ?? ''
  if (app === 'lark' && isLarkApi(id)) return larkApplication.handler(event)
  return createMokelayOrchestrationHandler({
    assetApp: app,
    blockDefinitions: serverBlockDefinitions,
    publicConfig: publicRuntimeConfig(),
    ...(app === 'lark' && process.env.Reimbursement_DATABASE_URL ? reimbursement : {}),
  })(event)
})
