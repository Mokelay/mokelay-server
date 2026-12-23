import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import type { SqlExecutor } from 'mokelay-server-core/utils/orchestration-schema'
import { validateApiDefinition, executeAssertApiDefinitionsDeletableBlock } from '../../server/utils/blocks/apiDefinitions'
import { executeFragmentCalls } from '../../server/utils/blocks/fragmentContracts'

const fragment = (uuid: string, target?: string) => ({ schemaVersion: 2, module: 'tasks', uuid, fragment: true, params: [], blocks: [
  { uuid: 'starter', nextBlock: target ? 'call' : null },
  ...(target ? [{ uuid: 'call', functionName: 'executeFragment', inputs: { fragmentUuid: target, params: {} }, outputs: ['result'], nextBlock: null }] : []),
], response: { success: true } });

describe('v2 publish dependency checks', () => {
  it('allows nested v2 fragments and rejects recursive replacement graphs', async () => {
    const child = fragment('child');
    const rows = new Map([['child', { uuid: 'child', api_json: child, fragment: true, status: 'published' }]]);
    const executeSql: SqlExecutor = async (query) => {
      const params = new PgDialect().sqlToQuery(query).params;
      const row = rows.get(String(params[0]));
      return { databaseType: 'postgres', rows: row ? [row] as never : [] };
    };
    const root = fragment('root', 'child');
    const input = { uuid: 'root', apiJson: root, status: 'published', fragment: true };
    await expect(validateApiDefinition(input, executeSql)).resolves.toEqual({ method: 'FRAGMENT', fragment: true });
    rows.set('child', { uuid: 'child', api_json: fragment('child', 'root'), fragment: true, status: 'published' });
    await expect(validateApiDefinition(input, executeSql)).rejects.toMatchObject({ data: { code: 'FRAGMENT_CYCLE' } });
  });

  it('recognizes collection dependencies when checking whether a fragment can be removed', async () => {
    const caller = { uuid: 'parent', blocks: [{ uuid: 'loop', type: 'controller', functionName: 'for_each_controller', inputs: { fragmentUuid: 'child', params: {} }, nodes: [] }] };
    expect(executeFragmentCalls(caller)).toEqual([{ fragmentUuid: 'child', params: {} }]);
    const executeSql: SqlExecutor = async query => ({ databaseType: 'postgres', rows: (new PgDialect().sqlToQuery(query).params[0] === 'child'
      ? [{ uuid: 'child', fragment: true, status: 'published' }]
      : [{ uuid: 'parent', api_json: caller }]) as never });
    await expect(executeAssertApiDefinitionsDeletableBlock({ inputs: { uuids: ['child'] }, executeSql } as never)).rejects.toMatchObject({ data: { code: 'API_JSON_INVALID_FLOW' } });
  });
});
