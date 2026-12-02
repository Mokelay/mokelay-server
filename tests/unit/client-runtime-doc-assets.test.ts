import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error The scanner is an executable JavaScript module with exported test helpers.
import { collectClientRuntimeDocs } from '../../scripts/import-client-runtime-docs.mjs'

const assetsDir = resolve(process.cwd(), 'server/assets')

type RuntimeDocs = {
  actions: Array<{
    action_name: string
    source_kind: string
    source_package: string
    source_file: string
    raw_meta: { registryFile?: string, sourcePackage?: string }
  }>
  processors: Array<{
    processor_name: string
    source_kind: string
    source_package: string
    source_file: string
    raw_meta: { registryFile?: string, sourcePackage?: string }
  }>
}

async function readJsonAsset<T>(relativePath: string) {
  return JSON.parse(await readFile(resolve(assetsDir, relativePath), 'utf8')) as T
}

type LocalizedLabel = string | { $i18n: Record<string, string> }
const labelText = (value: LocalizedLabel | undefined) => typeof value === 'string' ? value : value?.$i18n['zh-CN']

describe('client Action and Processor documentation assets', () => {
  it('scans all registered client runtime docs from source comments', async () => {
    const docs = await collectClientRuntimeDocs() as RuntimeDocs

    expect(docs.actions.map((doc) => doc.action_name)).toEqual(expect.arrayContaining([
      'execute_ds', 'confirm', 'open_dialog', 'close_dialog', 'jump_url',
      'call_block_method', 'upload_file', 'download_blob', 'if_controller', 'switch_controller',
      'flush_event', 'retry_event', 'trigger_event',
    ]))
    expect(docs.actions).toHaveLength(13)
    expect(docs.actions.every((doc) => (
      doc.source_kind === 'mokelay-components'
      && doc.source_package === 'mokelay-components'
      && doc.source_file.startsWith('submodule/mokelay-components/src/actions/')
      && doc.raw_meta.sourcePackage === 'mokelay-components'
    ))).toBe(true)
    expect(docs.processors.map((doc) => doc.processor_name)).toEqual([
      'ai_dsl_request_context', 'filter', 'date_time_format', 'merge_data', 'random_id', 'trim',
    ])
    expect(docs.processors).toHaveLength(6)
    expect(docs.processors.every((doc) => (
      doc.source_kind === 'mokelay-components'
      && doc.source_package === 'mokelay-components'
      && doc.source_file.startsWith('submodule/mokelay-components/src/processors/executors/')
      && doc.raw_meta.sourcePackage === 'mokelay-components'
      && doc.raw_meta.registryFile === 'submodule/mokelay-components/src/processors/registry.ts'
    ))).toBe(true)
  })

  it.each([
    'mokelay/apis/list_client_action_docs.json',
    'mokelay/apis/read_client_action_doc.json',
    'mokelay/apis/list_client_processor_docs.json',
    'mokelay/apis/read_client_processor_doc.json',
  ])('declares a valid API asset: %s', async (fileName) => {
    const api = await readJsonAsset<{ method: string, request?: { query?: unknown[] }, blocks: unknown[], responses: unknown }>(fileName)
    expect(api.method).toMatch(/^(GET)$/)
    expect(api.request?.query).toBeTruthy()
    expect(api.blocks.length).toBeGreaterThan(1)
    expect(api.responses).toBeTruthy()
  })

  it('uses the client runtime tabs and stable detail routes', async () => {
    const page = await readJsonAsset<{
      blocks: Array<{ data?: { tabs?: Array<{ name?: LocalizedLabel, pageUUID?: string }> } }>
    }>('mokelay/pages/client_docs.json')
    const tabs = page.blocks.flatMap((block) => block.data?.tabs ?? []).map(tab => ({ ...tab, name: labelText(tab.name) }))

    expect(tabs).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Block文档', pageUUID: 'block_component_docs' }),
      expect.objectContaining({ name: 'Action文档', pageUUID: 'client_action_docs' }),
      expect.objectContaining({ name: 'Processor文档', pageUUID: 'client_processor_docs' }),
    ]))
  })

  it.each([
    ['mokelay/pages/client_action_doc_detail.json', '/api/mokelay/read_client_action_doc'],
    ['mokelay/pages/client_processor_doc_detail.json', '/api/mokelay/read_client_processor_doc'],
  ])('binds detail page %s to route UUID and the correct API', async (fileName, apiPath) => {
    const page = await readJsonAsset<{
      layoutUuid?: string
      dataSources: Array<{ ds?: { path?: string, queryData?: Array<{ key?: string, value?: { variable?: string } }> } }>
      blocks: Array<{ type?: string, data?: { value?: { variable?: string }, hiddenFields?: string[] } }>
    }>(fileName)
    const datasource = page.dataSources[0]?.ds

    expect(page.layoutUuid).toBe('mokelay_layout')
    expect(datasource?.path).toBe(apiPath)
    expect(datasource?.queryData).toContainEqual({
      key: 'uuid',
      value: expect.objectContaining({ variable: 'context.route.query.uuid' }),
    })
    expect(page.blocks.filter((block) => block.type === 'MJson')).not.toHaveLength(0)
    expect(page.blocks.find((block) => block.type === 'MRecordList')?.data?.hiddenFields).toEqual(expect.arrayContaining([
      'input_schema', 'output_schema', 'error_schema', 'config_schema', 'examples', 'source_refs', 'raw_meta',
    ]))
  })

  it.each([
    ['mokelay/pages/client_action_docs.json', ['Action', '名称', '类型', '说明', '操作']],
    ['mokelay/pages/client_processor_docs.json', ['Processor', '名称', '分类', '说明', '操作']],
  ])('omits source file columns from list page %s', async (fileName, expectedColumns) => {
    const page = await readJsonAsset<{
      blocks: Array<{ type?: string, data?: { columns?: Array<{ columnName?: LocalizedLabel, fieldVariable?: string }> } }>
    }>(fileName)
    const columns = page.blocks.find((block) => block.type === 'MAdvanceTable')?.data?.columns ?? []

    expect(columns.map((column) => labelText(column.columnName))).toEqual(expectedColumns)
    expect(columns.map((column) => column.fieldVariable)).not.toContain('source_file')
  })
})

it('syncs exactly the generated Action inputs and creation defaults, all with registered editors', async () => {
  // @ts-expect-error Shared build-time parser is plain JavaScript.
  const { collectActionMetadata } = await import('../../../mokelay-components/scripts/action-metadata.mjs')
  const metadata = await collectActionMetadata()
  const { actions } = await collectClientRuntimeDocs()
  const registry = await readFile(resolve('../mokelay-editor/src/actions/editorRegistry.ts'), 'utf8')
  for (const doc of metadata) {
    const synced = actions.find((action: { action_name: string }) => action.action_name === doc.actionName)
    expect(synced.input_schema).toEqual(doc.inputs)
    expect(synced.raw_meta.defaultConfig).toEqual(doc.defaultConfig)
    for (const field of doc.inputs) expect(registry).toContain(`${field.editor.type}:`)
  }
  const page = await readJsonAsset<{ blocks: Array<{ id: string, data?: { columns?: { fieldVariable: string }[] } }> }>('mokelay/pages/client_action_doc_detail.json')
  const columns = page.blocks.find(block => block.id === 'client-action-detail-inputs')!.data!.columns!
  expect(columns.map(column => column.fieldVariable)).toEqual(expect.arrayContaining(['key', 'displayName', 'description', 'editor.type']))
})
