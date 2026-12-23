import { describe, expect, it } from 'vitest'
import {
  listMokelayApiJsons,
  type MokelayApiAssetStorage,
} from '../../server/utils/blocks/listMokelayApiJsons'

function apiJson(uuid: string, alias: string) {
  return {
    uuid,
    alias,
    method: 'GET',
    blocks: [{ uuid: 'starter', nextBlock: null }],
  }
}

function fragmentJson(uuid: string) {
  return {
    uuid,
    alias: `${uuid} Fragment`,
    fragment: true,
    params: ['name'],
    blocks: [{ uuid: 'starter', nextBlock: null }],
    response: { name: { template: '{{params.name}}' } },
  }
}

function storage(keys: string[], values: Record<string, unknown>): MokelayApiAssetStorage {
  return {
    getKeys: async () => keys,
    getItem: async (key) => values[key],
  }
}

describe('listMokelayApiJsons', () => {
  it('reads top-level JSON assets, preserves raw objects, and sorts by file name', async () => {
    const alpha = apiJson('alpha', 'Alpha API')
    const zeta = apiJson('zeta', 'Zeta API')
    const result = await listMokelayApiJsons(false, storage([
      'mokelay:apis:zeta.json',
      'mokelay:apis:nested/ignored.json',
      'mokelay:apis:notes.txt',
      'other:outside.json',
      'mokelay:apis:alpha.json',
    ], {
      'mokelay:apis:zeta.json': JSON.stringify(zeta),
      'mokelay:apis:alpha.json': alpha,
    }))

    expect(result).toEqual({
      apis: [alpha, zeta].map(api => ({ ...api, assetApp: 'mokelay' })),
      count: 2,
    })
    expect(result.apis[0]).not.toHaveProperty('request')
    expect(result.apis[0]).not.toHaveProperty('response')
  })

  it('includes nested built-in Fragments and preserves fragment metadata', async () => {
    const endpoint = {
      ...apiJson('calls_shared_logic', 'Caller'),
      blocks: [
        { uuid: 'starter', nextBlock: 'call_shared_logic' },
        {
          uuid: 'call_shared_logic',
          functionName: 'executeFragment',
          inputs: { fragmentUuid: 'shared_logic', params: { name: 'Mokelay' } },
          outputs: ['result'],
          nextBlock: null,
        },
      ],
    }
    const fragment = fragmentJson('shared_logic')
    const result = await listMokelayApiJsons(true, storage([
      'mokelay:apis:calls_shared_logic.json',
      'mokelay:apis:fragment/shared_logic.json',
    ], {
      'mokelay:apis:calls_shared_logic.json': endpoint,
      'mokelay:apis:fragment/shared_logic.json': fragment,
    }))

    expect(result).toEqual({ apis: [{ ...fragment, assetApp: 'mokelay' }], count: 1 })
    expect(result.apis[0]).toMatchObject({ uuid: 'shared_logic', fragment: true })
  })

  it('rejects a built-in caller whose Fragment target is not a nested built-in asset', async () => {
    const caller = {
      ...apiJson('invalid_system_caller', 'Invalid caller'),
      blocks: [
        { uuid: 'starter', nextBlock: 'call_database_only' },
        {
          uuid: 'call_database_only',
          functionName: 'executeFragment',
          inputs: { fragmentUuid: 'database_only', params: {} },
          outputs: ['result'],
          nextBlock: null,
        },
      ],
    }

    await expect(listMokelayApiJsons(false, storage(
      ['mokelay:apis:invalid_system_caller.json'],
      { 'mokelay:apis:invalid_system_caller.json': caller },
    ))).rejects.toMatchObject({
      data: { code: 'API_JSON_INVALID_FLOW' },
      message: expect.stringMatching(/只能引用.*mokelay\/apis\/fragment.*database_only/),
    })
  })

  it('rejects a built-in caller whose params violate the nested Fragment contract', async () => {
    const caller = {
      ...apiJson('invalid_system_params', 'Invalid params'),
      blocks: [
        { uuid: 'starter', nextBlock: 'call_shared_logic' },
        {
          uuid: 'call_shared_logic',
          functionName: 'executeFragment',
          inputs: { fragmentUuid: 'shared_logic', params: { rogue: true } },
          outputs: ['result'],
          nextBlock: null,
        },
      ],
    }

    await expect(listMokelayApiJsons(false, storage([
      'mokelay:apis:invalid_system_params.json',
      'mokelay:apis:fragment/shared_logic.json',
    ], {
      'mokelay:apis:invalid_system_params.json': caller,
      'mokelay:apis:fragment/shared_logic.json': fragmentJson('shared_logic'),
    }))).rejects.toMatchObject({
      data: { code: 'API_JSON_INVALID_FLOW' },
      message: expect.stringMatching(/未声明参数：rogue.*缺少必填参数：name/),
    })
  })

  it('rejects a Fragment outside the dedicated nested directory', async () => {
    await expect(listMokelayApiJsons(false, storage(
      ['mokelay:apis:misplaced.json'],
      { 'mokelay:apis:misplaced.json': fragmentJson('misplaced') },
    ))).rejects.toMatchObject({
      data: { code: 'API_JSON_INVALID_SCHEMA' },
      message: expect.stringContaining('根目录'),
    })
  })

  it('fails the whole operation when an asset is invalid JSON', async () => {
    await expect(listMokelayApiJsons(false, storage(
      ['mokelay:apis:broken.json'],
      { 'mokelay:apis:broken.json': '{not-json' },
    ))).rejects.toMatchObject({
      data: { code: 'API_JSON_INVALID_JSON' },
      statusCode: 400,
    })
  })

  it('fails the whole operation when an asset has an invalid DSL schema', async () => {
    await expect(listMokelayApiJsons(false, storage(
      ['mokelay:apis:broken.json'],
      {
        'mokelay:apis:broken.json': {
          uuid: 'broken',
          blocks: [{ uuid: 'starter', nextBlock: null }],
        },
      },
    ))).rejects.toMatchObject({
      data: { code: 'API_JSON_INVALID_SCHEMA' },
      statusCode: 400,
    })
  })

  it('fails the whole operation when the file name and DSL UUID differ', async () => {
    await expect(listMokelayApiJsons(false, storage(
      ['mokelay:apis:expected.json'],
      { 'mokelay:apis:expected.json': apiJson('different', 'Different API') },
    ))).rejects.toMatchObject({
      data: { code: 'API_JSON_UUID_MISMATCH' },
      statusCode: 400,
    })
  })
})

it('filters by application and rejects cross-application Fragment references', async () => {
  const caller = { ...apiJson('caller', 'Lark caller'), blocks: [
    { uuid: 'starter', nextBlock: 'call' },
    { uuid: 'call', functionName: 'executeFragment', inputs: { fragmentUuid: 'logic', params: { name: 'lark' } }, outputs: ['result'], nextBlock: null },
  ] }
  const values = {
    'lark/apis/caller.json': caller,
    'mokelay/apis/fragment/logic.json': fragmentJson('logic'),
  }
  await expect(listMokelayApiJsons(false, storage(Object.keys(values), values))).rejects.toMatchObject({ data: { code: 'API_JSON_INVALID_FLOW' } })
  const complete = { ...values, 'lark/apis/fragment/logic.json': fragmentJson('logic') }
  const result = await listMokelayApiJsons(true, storage(Object.keys(complete), complete), 'lark')
  expect(result).toMatchObject({ count: 1, apis: [{ uuid: 'logic', assetApp: 'lark' }] })
})

function namedRelease() {
  const uuid='f1920a9a-7610-43ac-b68c-adbc80c95210'
  const manifest:any={schemaVersion:1,application:'lark',releaseId:'fixture',status:'draft',http:[],assets:[{path:'apis/auth_sign_in.json',kind:'endpoint',module:'auth',uuid,sha256:'a'.repeat(64)}]}
  const values:Record<string,any>={'lark/manifest.json':manifest,'lark/apis/auth_sign_in.json':apiJson(uuid,'Sign in')}
  return{uuid,manifest,values,read:()=>listMokelayApiJsons(false,storage(Object.keys(values),values),'lark')}
}
it('resolves business filenames through the application manifest while preserving stable API UUIDs',async()=>{const f=namedRelease();expect(await f.read()).toMatchObject({count:1,apis:[{uuid:f.uuid,alias:'Sign in',assetApp:'lark'}]})})
it('rejects a renamed asset whose contents disagree with the manifest UUID',async()=>{const f=namedRelease();f.values['lark/apis/auth_sign_in.json'].uuid='unrelated';await expect(f.read()).rejects.toMatchObject({data:{code:'API_JSON_UUID_MISMATCH'}})})
it('rejects conflicting manifest UUIDs, paths, fragment kinds and application identities',async()=>{
 for(const change of[(m:any)=>m.assets.push({...m.assets[0],path:'apis/other.json'}),(m:any)=>m.assets.push({...m.assets[0],uuid:'other'}),(m:any)=>m.assets[0].kind='fragment',(m:any)=>m.application='other']){const f=namedRelease();change(f.manifest);await expect(f.read()).rejects.toMatchObject({data:{code:'APPLICATION_RELEASE_INVALID'}})}
})
it('rejects an unregistered legacy alias colliding with a manifest-bound UUID',async()=>{const f=namedRelease();f.values['lark/apis/'+f.uuid+'.json']=apiJson(f.uuid,'Unregistered alias');await expect(f.read()).rejects.toMatchObject({data:{code:'API_JSON_INVALID_SCHEMA'}})})
it('rejects malformed manifests instead of silently falling back to filename identity',async()=>{const f=namedRelease();f.values['lark/manifest.json']='invalid';await expect(f.read()).rejects.toMatchObject({data:{code:'APPLICATION_RELEASE_INVALID'}})})
