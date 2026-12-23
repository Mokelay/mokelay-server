import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect,it } from 'vitest'
const roots=[resolve(process.env.LARK_M1_CANDIDATE_ROOT??'server/assets/lark'),resolve('server/assets/lark')]
async function asset(name:string){for(const root of roots){try{return JSON.parse(await readFile(resolve(root,'apis/fragment',name+'.json'),'utf8'))}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}}throw Error('Missing '+name)}
it('planning facts and scope proofs never authenticate or acquire row locks before the tenant plan is sorted',async()=>{
 const pending=['messenger__creation_actor_subject','organization__messenger_actor_plan','contacts__messenger_target_plan','messenger__prospective_plan_subject','messenger__conversation_plan','messenger__conversation_subject'],seen=new Set<string>()
 while(pending.length){const name=pending.pop()!;if(seen.has(name))continue;seen.add(name);const api=await asset(name)
  for(const block of api.blocks){if(!block.functionName)continue;expect(['read','list','assert','callDbFunction','executeFragment','if_controller']).toContain(block.functionName);expect(block.inputs).not.toHaveProperty('lock')
   if(block.functionName==='executeFragment'){expect(block.inputs).not.toHaveProperty('readScope');expect(block.inputs).not.toHaveProperty('writeScope');expect(block.inputs.fragmentUuid).not.toMatch(/^auth__/);pending.push(block.inputs.fragmentUuid)}
   if(block.functionName==='callDbFunction'){expect(block.inputs.functionName).toBe('feishu_admin.read_contact_pair_identity');expect(block.inputs.mode).toBe('read')}
  }
 }
})
it('creation transitions from all planned tenant locks into current session before any pair or conversation mutations',async()=>{
 for(const name of ['messenger__direct_create','messenger__group_create']){const api=await asset(name),nodes=new Map<string,any>(api.blocks.map((b:any)=>[b.uuid,b]));expect(nodes.get('actor').inputs.fragmentUuid).toBe('organization__messenger_actor_plan');expect(nodes.get('tenants').nodes[0].nextBlock).toBe('current_actor');expect(nodes.get('current_actor').inputs.fragmentUuid).toBe('messenger__creation_actor');expect(nodes.get('current_actor').nextBlock).toBe('pairs')}
})
it('list read transactions cannot leak the preliminary actor tenant lock into an item cross-tenant transaction',async()=>{
 for(const name of ['messenger__conversation_list','messenger__snapshot_ref','messenger__snapshot_item'])expect(await asset(name)).not.toHaveProperty('transaction')
 expect((await asset('messenger__conversation_get')).transaction.isolationLevel).toBe('read committed')
})

it('snapshot materialization and page reads require a root RR transaction, with no inherited RC authority',async()=>{
 for(const name of ['messenger__list_snapshot_create','messenger__list_snapshot_page'])expect((await asset(name)).transaction).toMatchObject({mode:'root',isolationLevel:'repeatable read'})
})
