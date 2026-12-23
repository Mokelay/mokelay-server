import { readFile } from 'node:fs/promises'
import { it,expect } from 'vitest'
import { assetDigest } from 'mokelay-server-core/utils/application-release'
import { createLarkApplication,readLarkAsset } from '../../server/utils/lark/application'

it('validates the entire pinned Lark release once and checks Messenger protocols and command ownership',async()=>{
  const reads=new Map<string,number>()
  const app=createLarkApplication({readAsset:async path=>{
    reads.set(path,(reads.get(path)??0)+1)
    return readLarkAsset(path)
  }})
  const started=performance.now()
  const [a,b]=await Promise.all([app.snapshot(),app.snapshot()])
  const elapsed=performance.now()-started
  expect(a).toBe(b)
  const manifest=a.manifest
  expect(reads.get('manifest.json')).toBe(2)
  expect([...reads].filter(([name,count])=>name!=='manifest.json' && count!==1)).toEqual([])
  expect(reads.size).toBe(manifest.assets.length+1)
  const endpoints=manifest.http.filter(entry=>entry.module==='messenger')
  expect(new Set(endpoints.map(e=>e.uuid)).size).toBe(endpoints.length)
  for (const entry of endpoints) {
    const asset=manifest.assets.find(x=>x.uuid===entry.uuid)!
    const endpoint=await a.loadApiJson(entry.uuid)
    expect(asset.path).toMatch(/^apis\/messenger_[a-z0-9_]+\.json$/)
    const slug=entry.origin.operationId.replace(/[A-Z]/g,letter=>'_'+letter.toLowerCase())
    expect(asset.path).toBe('apis/messenger_'+slug+'.json')
    if (entry.origin.operationId==='mediaResult') {
      expect(entry.servicePolicy).toBe('messenger.media.result')
      expect(entry.uuid).toBe('a592492e-8091-53c0-b01a-8b7becd693ae')
    } else expect(endpoint.alias).toBe(entry.origin.operationId)
    expect(entry.path).toBe('/api/lark/'+entry.uuid)
    expect(endpoint.module).toBe('messenger')
    expect(endpoint).toHaveProperty('method',entry.method)
  }
  const ws=JSON.parse(await readFile('server/assets/lark/ws/messenger.json','utf8'))
  expect(new Set(ws.frames.map((f:{type:string})=>f.type)).size).toBe(14)
  for (const frame of ws.frames) {
    const asset=manifest.assets.find(x=>x.path===frame.contract)!
    expect(asset.kind).toBe('contract')
    expect(assetDigest(await readLarkAsset(frame.contract))).toBe(asset.sha256)
    if (frame.fragmentUuid) expect(await a.loadApiJson(frame.fragmentUuid)).toMatchObject({fragment:true,module:'messenger'})
  }
  expect(await app.snapshot()).toBe(a)
  expect(reads.get('manifest.json')).toBe(3)
  console.info('Lark preflight',manifest.releaseId,manifest.assets.length,'assets',endpoints.length,'Messenger HTTP',Math.round(elapsed),'ms')
},120000)
