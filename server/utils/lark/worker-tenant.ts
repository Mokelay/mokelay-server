import { createExecutionContext, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { checkJsonContract } from 'mokelay-server-core/utils/json-contract'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks'
import { blockEffect } from 'mokelay-server-core/utils/orchestration-compiler'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'

type Routing = { policy: string, fragmentUuid: string }
const resultContract = {
  type: 'object', required: ['tenantId', 'scope'], additionalProperties: false,
  properties: {
    tenantId: { anyOf: [{ type: 'null' }, { type: 'string', pattern: '^[1-9][0-9]*$', maxLength: 20 }] },
    scope: { type: 'object', maxProperties: 16 },
  },
}

/** Resolve under the original lease tenant; only the pinned, read-only resolver
 * may delegate a service-neutral child Job. Payload never becomes identity. */
export async function resolveWorkerTenant(routing: Routing, commandFragmentUuid: string, module: string,
  payload: unknown, context: ExecutionContext, runtime: OrchestrationHandlerOptions) {
  const approved = runtime.workerTenantPolicies?.[routing.policy]
  if (!approved || approved.module !== module || approved.kind !== context.job?.kind
    || approved.fragmentUuid !== routing.fragmentUuid || approved.commandFragmentUuid !== commandFragmentUuid) {
    throw mokelayError('RUNTIME_CAPABILITY_DENIED', 'Worker 租户路由缺少匹配的宿主授权。', 403)
  }
  if (context.entrypoint !== 'worker' || !context.job || !context.databaseScope?.worker
    || !context.principal?.tenantId || context.principal.memberId || context.principal.accountId
    || context.browser || context.service || context.staff || context.operator) {
    throw mokelayError('RUNTIME_CONTEXT_INVALID', 'Worker 租户路由需要无账号身份的领取上下文。', 400)
  }
  const identityContext = createExecutionContext({ ...context, job: { ...context.job, phase: 'identity' } })
  const definitions = { ...blockDefinitions, ...runtime.blockDefinitions }
  const result = await executeFragmentCommand({ fragmentUuid: routing.fragmentUuid, params: { payload } }, {
    ...runtime, context: identityContext,
    resolveCapabilities: (owner, execution) => {
      const policy = runtime.resolveCapabilities!(owner, execution)
      return { ...policy,
        datasources: Object.fromEntries(Object.entries(policy.datasources).map(([name, grant]) => [name, { ...grant, write: [], writeFunctions: [] }])),
        blocks: policy.blocks.filter(name => definitions[name] && !['write', 'external', 'http'].includes(blockEffect(name, definitions[name]!))),
      }
    },
  })
  checkJsonContract(result.data, resultContract, 'job.tenantRouting')
  if (Buffer.byteLength(JSON.stringify(result.data), 'utf8') > 8192) {
    throw mokelayError('RUNTIME_LIMIT_EXCEEDED', 'Worker 租户路由结果超出大小限制。', 400)
  }
  const tenantId = result.data.tenantId as string | null
  return {
    active: tenantId !== null,
    scope: structuredClone(result.data.scope) as Record<string, unknown>,
    context: createExecutionContext({ ...context, principal: { tenantId: tenantId ?? context.principal.tenantId } }),
  }
}
