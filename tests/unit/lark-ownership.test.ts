import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { larkCapabilities } from '../../server/utils/lark/application'

it('all published database writes and default host write grants belong to the unchanged Lark table owner',async()=>{
 const root=resolve('server/assets/lark'),manifest=JSON.parse(await readFile(resolve(root,'manifest.json'),'utf8')),
 ownership=JSON.parse(await readFile(resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/platform/ownership.json'),'utf8')),
 owners=new Map<string,string>(ownership.tables.map((t:any)=>[t.table,t.owner.toLowerCase()])),modules=new Set<string>();
 const snapshotTables=['msg_list_snapshot','msg_list_snapshot_item']
 for(const table of snapshotTables)expect(owners.get(table),table).toBe('messenger')
 expect([...owners.keys()].filter(table=>!snapshotTables.includes(table))).toHaveLength(229)
 expect(owners.size).toBe(231)
 for(const asset of manifest.assets){
  if(!['endpoint','fragment'].includes(asset.kind))continue
  const api=JSON.parse(await readFile(resolve(root,asset.path),'utf8'));modules.add(api.module)
  for(const block of api.blocks){
   if(!['create','update','upsert','delete','cascadeDelete'].includes(block.functionName))continue
   const table=block.inputs.table.replace(/^feishu_admin\./,'');expect(owners.get(table),`${api.uuid}/${block.uuid} writes ${table}`).toBe(api.module)
  }
 }
 for(const module of modules)for(const table of larkCapabilities(module).datasources.Lark?.write??[]){
  expect(owners.get(table.replace(/^feishu_admin\./,'')),`${module} host grant permits ${table}`).toBe(module)
 }
})
