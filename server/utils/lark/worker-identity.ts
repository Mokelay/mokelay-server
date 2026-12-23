import { createExecutionContext, type ExecutionContext, type Principal } from 'mokelay-server-core/utils/execution-context'
import { checkJsonContract } from 'mokelay-server-core/utils/json-contract'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks'
import { blockEffect } from 'mokelay-server-core/utils/orchestration-compiler'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'

const id = { type: 'string', pattern: '^[1-9][0-9]*$', maxLength: 20 }
const uuid = { type: 'string', format: 'uuid' }
const resultContract = {
  type: 'object', required: ['principal'], additionalProperties: false,
  properties: { principal: { anyOf: [ { type: 'null' }, {
    type: 'object', additionalProperties: false,
    required: ['tenantId', 'memberId', 'accountId', 'authVersion'],
    properties: { tenantId: id, memberId: id, accountId: id, authVersion: id,
      tenantPublicId: uuid, memberPublicId: uuid, accountPublicId: uuid },
  } ] } },
}

/** Only a published resolver can supply an actor. Payload fields never become identity.
 * Session, credential, MFA, service and maintenance claims cannot be minted here. */
export async function resolveWorkerIdentity(fragmentUuid: string, payload: unknown,
  context: ExecutionContext, runtime: OrchestrationHandlerOptions): Promise<ExecutionContext> {
  if (context.entrypoint !== 'worker' || !context.job || !context.principal?.tenantId
    || context.browser || context.service || context.staff || context.operator) {
    throw mokelayError('RUNTIME_CONTEXT_INVALID', 'Worker 身份解析缺少租户领取上下文。', 400)
  }
  const identityContext = createExecutionContext({ ...context,
    principal: { tenantId: context.principal.tenantId }, job: { ...context.job, phase: 'identity' } })
  const definitions = { ...blockDefinitions, ...runtime.blockDefinitions }
  const result = await executeFragmentCommand({ fragmentUuid, params: { payload } }, {
    ...runtime, context: identityContext,
    resolveCapabilities: (module, execution) => {
      const policy = runtime.resolveCapabilities!(module, execution)
      return { ...policy,
        datasources: Object.fromEntries(Object.entries(policy.datasources).map(([name, grant]) => [name, { ...grant, write: [], writeFunctions: [] }])),
        blocks: policy.blocks.filter(name => definitions[name] && !['write', 'external', 'http'].includes(blockEffect(name, definitions[name]!))),
      }
    },
  })
  checkJsonContract(result.data, resultContract, 'job.identity')
  const principal = result.data.principal as Principal | null
  if (principal && principal.tenantId !== context.principal.tenantId) {
    throw mokelayError('RUNTIME_CAPABILITY_DENIED', 'Worker 身份不能跨越领取租户。', 403)
  }
  return createExecutionContext({ ...context, principal: principal ?? { tenantId: context.principal.tenantId } })
}
