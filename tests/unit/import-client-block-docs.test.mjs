import { normalizeClientBlockMethods, validateClientBlockMethods } from '../../../mokelay-editor/src/utils/clientBlockMethods.mjs'
import ts from 'typescript'
import { access, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import {
  collectClientBlockDocs,
  validateMethodExposure,
  parseClientBlockDocComment,
} from '../../scripts/import-block-component-docs.mjs'

let tempDir

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true })
    tempDir = undefined
  }
})

function validDoc(overrides = {}) {
  return {
    version: 1,
    blockType: 'MDemo',
    displayName: 'Demo Block',
    category: 'test',
    description: 'Demo client block docs.',
    registration: {
      sourceKind: 'mokelay-editor',
      sourcePackage: 'mokelay-editor',
      componentName: 'MDemo',
      toolSymbol: 'mDemoEditorTool',
      editorEnabled: true,
      toolboxVisible: true,
      sortOrder: 10,
    },
    toolbox: { title: 'Demo', icon: '<svg />' },
    defaultData: { label: 'Demo' },
    properties: [{ key: 'label', label: 'Label', type: 'text' }],
    events: [{ event: 'click', label: '点击', description: '点击时触发，载荷为鼠标事件。', payload: 'MouseEvent' }],
    methods: [],
    dataFields: [],
    saveRules: [{ key: 'serialize', description: 'Save data.' }],
    examples: [{ id: 'demo-example', type: 'MDemo', data: { label: 'Demo' } }],
    ...overrides,
  }
}

function commentFor(doc = validDoc()) {
  return `/**
 * @clientBlockDoc
 * ${JSON.stringify(doc, null, 2).split('\n').join('\n * ')}
 */`
}

const editorBlockTypes = [
  'MActionEditor',
  'MActionToolBarEditor',
  'MAdvanceTableColumnsEditor',
  'MChartDataEditor',
  'MDatasourceEditor',
  'MEditorSelector',
  'MFieldsEditor',
  'MFormItemsEditor',
  'MTabsConfigEditor',
  'MVariableValueEditor',
]

const runtimeBlockTypes = [
  'MButton',
  'MChart',
  'paragraph',
  'table',
  'columns',
]

async function writeFixture({ comment = commentFor(), secondComment, secondToolSymbol = 'mSecondEditorTool', legacyMetadata = false, layoutEntry = false, runtimeEntry = false } = {}) {
  tempDir = await mkdtemp(join(tmpdir(), 'client-block-docs-'))
  await mkdir(join(tempDir, 'src/blocks'), { recursive: true })
  await mkdir(join(tempDir, 'src/editors'), { recursive: true })
  if (layoutEntry) await mkdir(join(tempDir, 'src/layouts'), { recursive: true })
  const componentsRoot = join(tempDir, 'components')
  if (runtimeEntry) {
    await mkdir(join(componentsRoot, 'src/blocks'), { recursive: true })
    await writeFile(join(componentsRoot, 'src/blocks/runtimeRegistry.ts'), `
const builtInLoaders = {
  MDemo: () => import('./MDemo.vue')
}
`)
    await writeFile(join(componentsRoot, 'src/blocks/MDemo.vue'), '<template><div>Runtime demo</div></template>\n')
  }
  await writeFile(join(tempDir, 'src/editors/editorComponentRegistry.ts'), `
import MDemo, { mDemoEditorTool } from '@/blocks/MDemo.vue'
${secondComment ? `import MSecond, { ${secondToolSymbol} } from '@/blocks/MSecond.vue'` : ''}
${layoutEntry ? "import MLayoutOnly, { mLayoutOnlyEditorTool } from '@/layouts/MLayoutOnly.vue'" : ''}

function getEditorComponentName(component: { name?: string }) {
  return component.name || 'MDemo'
}

export const editorComponentRegistry = {
  [getEditorComponentName(MDemo)]: {
    component: MDemo,
    ...mDemoEditorTool
  },
  ${secondComment ? `[getEditorComponentName(MSecond)]: { component: MSecond, ...${secondToolSymbol} },` : ''}
  ${layoutEntry ? '[getEditorComponentName(MLayoutOnly)]: { component: MLayoutOnly, ...mLayoutOnlyEditorTool },' : ''}
}
`)
  await writeFile(join(tempDir, 'src/blocks/MDemo.vue'), `
<script lang="ts">
import { defineEditorTool } from '@/editors/editorToolDefinition'
${comment}
export const mDemoEditorTool = defineEditorTool({
  ${legacyMetadata ? "toolbox: { title: 'Demo', icon: '<svg />' }," : ''}
  normalizeProps: (props) => ({ edit: false, ...props }),
  serialize: (props) => ({ label: props.label })
})
</script>
`)
  if (secondComment) {
    await writeFile(join(tempDir, 'src/blocks/MSecond.vue'), `
<script lang="ts">
import { defineEditorTool } from '@/editors/editorToolDefinition'
${secondComment}
export const ${secondToolSymbol} = defineEditorTool({
  normalizeProps: (props) => ({ edit: false, ...props }),
  serialize: (props) => props
})
</script>
`)
  }
  if (layoutEntry) {
    await writeFile(join(tempDir, 'src/layouts/MLayoutOnly.vue'), `
<script lang="ts">
import { defineEditorTool } from '@/editors/editorToolDefinition'
export const mLayoutOnlyEditorTool = defineEditorTool({
  normalizeProps: (props) => props,
  serialize: (props) => props
})
</script>
`)
  }

  return {
    editorRoot: tempDir,
    registryFile: join(tempDir, 'src/editors/editorComponentRegistry.ts'),
    ...(runtimeEntry ? {
      componentsRoot,
      runtimeRegistryFile: join(componentsRoot, 'src/blocks/runtimeRegistry.ts'),
    } : {}),
    includeManual: false,
  }
}

describe('parseClientBlockDocComment', () => {
  it('parses a structured client block doc JSON comment', () => {
    const doc = parseClientBlockDocComment(commentFor())

    expect(doc.blockType).toBe('MDemo')
    expect(doc.registration.toolSymbol).toBe('mDemoEditorTool')
    expect(doc.properties).toEqual([{ key: 'label', label: 'Label', type: 'text' }])
  })

  it('throws for invalid JSON', () => {
    expect(() => parseClientBlockDocComment(`/**
 * @clientBlockDoc
 * { "blockType": }
 */`)).toThrow('Invalid @clientBlockDoc JSON')
  })
})

describe('collectClientBlockDocs', () => {
  it('collects all registered client block docs from the repo', async () => {
    const docs = await collectClientBlockDocs()
    const blockTypes = docs.map((doc) => doc.block_type)
    const editorDocs = docs.filter((doc) => doc.source_kind === 'mokelay-editor')
    const componentDocs = docs.filter((doc) => doc.source_kind === 'mokelay-components')

    expect(docs).toHaveLength(55)
    expect(blockTypes).toContain('MButton')
    expect(blockTypes).toContain('MBlockPlayground')
    expect(blockTypes).toContain('MForm')
    expect(blockTypes).toContain('MJson')
    expect(blockTypes).toContain('MPageState')
    expect(blockTypes).toContain('MLayoutPreview')
    editorBlockTypes.forEach((blockType) => {
      expect(docs.find((doc) => doc.block_type === blockType)).toMatchObject({
        editor_block: true,
      })
    })
    runtimeBlockTypes.forEach((blockType) => {
      expect(docs.find((doc) => doc.block_type === blockType)).toMatchObject({
        editor_block: false,
      })
    })
    expect(docs.find((doc) => doc.block_type === 'MButton')).toMatchObject({
      source_kind: 'mokelay-components',
      source_package: 'mokelay-components',
      source_file: 'submodule/mokelay-components/src/blocks/MButton.vue',
      component_name: 'MButton',
      tool_symbol: 'mButtonEditorTool',
      editor_enabled: true,
      raw_meta: expect.objectContaining({
        runtimeComponentModule: './MButton.vue',
        sourcePackage: 'mokelay-components',
        registryFile: 'submodule/mokelay-editor/src/editors/editorComponentRegistry.ts',
      }),
    })
    expect(docs.find((doc) => doc.block_type === 'MForm')).toMatchObject({
      source_kind: 'mokelay-components',
      source_package: 'mokelay-components',
      source_file: 'submodule/mokelay-components/src/blocks/MForm.vue',
      property_schema: expect.not.arrayContaining([
        expect.objectContaining({ key: 'draft' }),
      ]),
      raw_meta: expect.objectContaining({
        componentModule: '@/editors/blocks/MFormEditor.vue',
        runtimeComponentModule: './MForm.vue',
      }),
    })
    expect(docs.find((doc) => doc.block_type === 'MJson')).toMatchObject({
      uuid: 'mokelay-editor-MJson',
      source_kind: 'mokelay-components',
      source_package: 'mokelay-components',
      source_file: 'submodule/mokelay-components/src/blocks/MJson.vue',
      component_name: 'MJson',
      tool_symbol: 'mJsonTool',
      editor_enabled: true,
      toolbox_visible: false,
      sort_order: 81,
      default_data: {
        height: 360,
        expandDepth: 1,
      },
    })
    expect(docs.find((doc) => doc.block_type === 'MVariableValueEditor')).toMatchObject({
      uuid: 'mokelay-editor-MVariableValueEditor',
      source_kind: 'mokelay-editor',
      component_name: 'MVariableValueEditor',
      tool_symbol: 'mVariableValueEditorTool',
      editor_enabled: false,
      toolbox_visible: false,
      editor_block: true,
      sort_order: 170,
      default_data: {
        value: '',
        valueType: 'string',
        multiline: false,
        readonly: false,
        placeholder: '',
      },
    })
    expect(docs.find((doc) => doc.block_type === 'MChartDataEditor')).toMatchObject({
      uuid: 'mokelay-editor-MChartDataEditor',
      source_kind: 'mokelay-editor',
      component_name: 'MChartDataEditor',
      tool_symbol: 'mChartDataEditorTool',
      editor_enabled: false,
      toolbox_visible: false,
      editor_block: true,
      sort_order: 171,
      default_data: {
        chartType: 'line',
        readonly: false,
      },
    })
    expect(docs.find((doc) => doc.block_type === 'MActionToolBarEditor')).toMatchObject({
      uuid: 'mokelay-editor-MActionToolBarEditor',
      source_kind: 'mokelay-editor',
      component_name: 'MActionToolBarEditor',
      tool_symbol: 'mActionToolBarEditorTool',
      editor_enabled: false,
      toolbox_visible: false,
      editor_block: true,
      sort_order: 172,
    })
    expect(docs.find((doc) => doc.block_type === 'MAdvanceTableColumnsEditor')).toMatchObject({
      uuid: 'mokelay-editor-MAdvanceTableColumnsEditor',
      source_kind: 'mokelay-editor',
      component_name: 'MAdvanceTableColumnsEditor',
      tool_symbol: 'mAdvanceTableColumnsEditorTool',
      editor_enabled: false,
      toolbox_visible: false,
      editor_block: true,
      sort_order: 173,
    })
    expect(docs.find((doc) => doc.block_type === 'MFormItemsEditor')).toMatchObject({
      uuid: 'mokelay-editor-MFormItemsEditor',
      source_kind: 'mokelay-editor',
      component_name: 'MFormItemsEditor',
      tool_symbol: 'mFormItemsEditorTool',
      editor_enabled: false,
      toolbox_visible: false,
      editor_block: true,
      sort_order: 174,
    })
    expect(docs.find((doc) => doc.block_type === 'MTabsConfigEditor')).toMatchObject({
      uuid: 'mokelay-editor-MTabsConfigEditor',
      source_kind: 'mokelay-editor',
      component_name: 'MTabsConfigEditor',
      tool_symbol: 'mTabsConfigEditorTool',
      editor_enabled: false,
      toolbox_visible: false,
      editor_block: true,
      sort_order: 1010,
    })
    expect(docs.find((doc) => doc.block_type === 'MBlockPlayground')).toMatchObject({
      uuid: 'mokelay-editor-MBlockPlayground',
      source_kind: 'mokelay-editor',
      component_name: 'MBlockPlayground',
      tool_symbol: 'mBlockPlaygroundTool',
      editor_enabled: true,
      toolbox_visible: false,
      editor_block: true,
      sort_order: 82,
    })
    expect(docs).not.toContainEqual(expect.objectContaining({ source_kind: 'layout' }))
    expect(docs.some((doc) => doc.source_file.includes('/src/layouts/'))).toBe(false)
    expect(componentDocs).toHaveLength(41)
    expect(editorDocs).toHaveLength(11)
    expect(JSON.stringify(docs)).not.toMatch(/"line":\d+/)
    expect(editorDocs.every((doc) => doc.description.trim().length >= 8)).toBe(true)
    expect(editorDocs.some((doc) => doc.description.includes('属性、事件、方法由当前 mokelay-editor 源码自动抽取'))).toBe(false)
    expect(docs.flatMap((doc) => (
      doc.property_schema
        .filter((property) => typeof property.label !== 'string' || property.label.trim() === '')
        .map((property) => `${doc.block_type}.${property.key}`)
    ))).toEqual([])
    expect(docs.flatMap((doc) => (
      doc.event_schema
        .filter((event) => typeof event.label !== 'string' || event.label.trim() === '')
        .map((event) => `${doc.block_type}.${event.event}`)
    ))).toEqual([])
    expect(docs.flatMap((doc) => (
      doc.method_schema
        .filter((method) => typeof method.label !== 'string' || method.label.trim() === '')
        .map((method) => `${doc.block_type}.${method.name}`)
    ))).toEqual([])

    for (const ref of docs.flatMap((doc) => doc.source_refs ?? [])) {
      if (typeof ref.file !== 'string' || !ref.file.startsWith('submodule/')) continue
      await expect(access(resolve(process.cwd(), '../..', ref.file))).resolves.toBeUndefined()
    }
  })

  it('normalizes a valid fixture doc', async () => {
    const options = await writeFixture()
    const docs = await collectClientBlockDocs(options)

    expect(docs).toHaveLength(1)
    expect(docs[0]).toMatchObject({
      uuid: 'mokelay-editor-MDemo',
      block_type: 'MDemo',
      component_name: 'MDemo',
      tool_symbol: 'mDemoEditorTool',
      editor_block: false,
      default_data: { label: 'Demo' },
      raw_meta: expect.objectContaining({
        editorBlock: false,
      }),
    })
    expect(docs[0].raw_meta.counts.properties).toBe(1)
  })

  it('uses the components runtime registry as the source of truth for render blocks', async () => {
    const componentDoc = validDoc({
      registration: {
        ...validDoc().registration,
        sourceKind: 'mokelay-components',
        sourcePackage: 'mokelay-components',
      },
    })
    const options = await writeFixture({
      comment: commentFor(componentDoc),
      runtimeEntry: true,
    })
    const docs = await collectClientBlockDocs(options)

    expect(docs).toMatchObject([{
      block_type: 'MDemo',
      source_kind: 'mokelay-components',
      source_package: 'mokelay-components',
      source_file: expect.stringMatching(/components\/src\/blocks\/MDemo\.vue$/),
      raw_meta: expect.objectContaining({
        componentModule: '@/blocks/MDemo.vue',
        runtimeComponentModule: './MDemo.vue',
      }),
    }])
  })

  it('rejects editor ownership metadata for a components runtime block', async () => {
    const options = await writeFixture({ runtimeEntry: true })

    await expect(collectClientBlockDocs(options))
      .rejects.toThrow('expected "mokelay-components" from the runtime registry')
  })

  it('ignores layout modules even when they appear in the editor component registry', async () => {
    const options = await writeFixture({ layoutEntry: true })

    await expect(collectClientBlockDocs(options)).resolves.toMatchObject([
      { block_type: 'MDemo' },
    ])
  })

  it('throws when a registered editor tool is missing a doc comment', async () => {
    const options = await writeFixture({ comment: '' })

    await expect(collectClientBlockDocs(options))
      .rejects.toThrow('Missing @clientBlockDoc')
  })

  it('throws when a required doc field is missing', async () => {
    const doc = validDoc()
    delete doc.examples
    const options = await writeFixture({ comment: commentFor(doc) })

    await expect(collectClientBlockDocs(options))
      .rejects.toThrow('missing required field')
  })

  it.each([
    [{ event: '', label: '点击', description: '点击时触发。' }],
    [{ event: 'click', label: '', description: '点击时触发。' }],
    [{ event: 'click', label: '点击' }],
    [...validDoc().events, ...validDoc().events],
  ])('rejects incomplete or duplicate event metadata: %j', async (...events) => {
    const options = await writeFixture({ comment: commentFor(validDoc({ events })) })
    await expect(collectClientBlockDocs(options)).rejects.toThrow('@clientBlockDoc.events[]')
  })

  it('throws when documented metadata does not match the registry', async () => {
    const options = await writeFixture({
      comment: commentFor(validDoc({ registration: { ...validDoc().registration, toolSymbol: 'wrongTool' } })),
    })

    await expect(collectClientBlockDocs(options))
      .rejects.toThrow('documents toolSymbol')
  })

  it('discovers a registered tool whose symbol does not end with EditorTool', async () => {
    const secondDoc = validDoc({
      blockType: 'MSecond',
      registration: {
        ...validDoc().registration,
        componentName: 'MSecond',
        toolSymbol: 'mSecondTool',
      },
    })
    const options = await writeFixture({
      secondComment: commentFor(secondDoc),
      secondToolSymbol: 'mSecondTool',
    })

    await expect(collectClientBlockDocs(options)).resolves.toHaveLength(2)
  })

  it('rejects legacy runtime metadata that duplicates @clientBlockDoc', async () => {
    const options = await writeFixture({ legacyMetadata: true })

    await expect(collectClientBlockDocs(options))
      .rejects.toThrow('must declare toolbox only in its @clientBlockDoc comment')
  })

  it('throws when doc uuids are duplicated', async () => {
    const secondDoc = validDoc({
      uuid: 'mokelay-editor-MDemo',
      blockType: 'MSecond',
      registration: {
        ...validDoc().registration,
        componentName: 'MSecond',
        toolSymbol: 'mSecondEditorTool',
      },
    })
    const options = await writeFixture({ secondComment: commentFor(secondDoc) })

    await expect(collectClientBlockDocs(options))
      .rejects.toThrow('Duplicate client block doc uuid')
  })
})

describe('client block document persistence', () => {
  it('keeps database-managed toolbox settings on MySQL and Postgres rescans', async () => {
    const source = await readFile(resolve(process.cwd(), 'scripts/import-block-component-docs.mjs'), 'utf8')

    expect(source).not.toContain('editor_enabled = VALUES(editor_enabled)')
    expect(source).not.toContain('toolbox_visible = VALUES(toolbox_visible)')
    expect(source).not.toContain('sort_order = VALUES(sort_order)')
    expect(source).not.toContain('editor_enabled = excluded.editor_enabled')
    expect(source).not.toContain('toolbox_visible = excluded.toolbox_visible')
    expect(source).not.toContain('sort_order = excluded.sort_order')
    expect(source).toContain('editor_block = VALUES(editor_block)')
    expect(source).toContain('editor_block = excluded.editor_block')
  })

  it('does not generate an editor-side document cache', async () => {
    const source = await readFile(resolve(process.cwd(), 'scripts/import-block-component-docs.mjs'), 'utf8')

    expect(source).not.toContain('clientBlockDocs.generated')
    expect(source).toContain('--write-editor-cache has been removed')
  })
})


describe('method dictionary contract', () => {
  const method = { name: 'setValue', label: '设置值', description: '更新值', params: [
    { name: 'value', label: '值', description: '需要保存的值', type: 'unknown', optional: false, editor: { type: 'MActionValueEditor', data: {} } }
  ], returns: 'void', async: false, exposed: true, actionCallable: true }

  it('rejects incomplete fields, duplicate parameters and unknown editors', () => {
    expect(() => validateClientBlockMethods([method], 'Demo')).not.toThrow()
    for (const key of ['name', 'label', 'description', 'type', 'editor']) {
      const param = { ...method.params[0] }; delete param[key]
      expect(() => validateClientBlockMethods([{ ...method, params: [param] }], 'Demo')).toThrow()
    }
    expect(() => validateClientBlockMethods([{ ...method, params: [...method.params, ...method.params] }], 'Demo')).toThrow(/duplicate/)
    expect(() => validateClientBlockMethods([{ ...method, params: [{ ...method.params[0], editor: { type: 'Missing', data: {} } }] }], 'Demo')).toThrow(/editor/)
    expect(normalizeClientBlockMethods([{ name: 'legacy', params: 'value: string' }])[0].params).toBeNull()
  })

  it('checks runtime exposed methods and aliases in both directions', () => {
    const source = ts.createSourceFile('Demo.ts', 'defineExpose({ setValue, getValue: readValue })', ts.ScriptTarget.Latest, true)
    expect(() => validateMethodExposure([method], 'Demo', source)).toThrow(/getValue/)
    expect(() => validateMethodExposure([method, { ...method, name: 'getValue' }], 'Demo', source)).not.toThrow()
    expect(() => validateMethodExposure([method, { ...method, name: 'getValue' }, { ...method, name: 'missing' }], 'Demo', source)).toThrow(/missing/)
  })

  it('keeps normalized IDE method metadata and generated document parameter rows consistent', async () => {
    const docs = await collectClientBlockDocs()
    for (const doc of docs.filter(doc => !doc.raw_meta.manual)) {
      expect(normalizeClientBlockMethods(doc.method_schema)).toEqual(doc.method_schema)
      expect(doc.raw_meta.methodParameters).toEqual(doc.method_schema.flatMap(method => method.params.map(param => ({ method: method.name, methodLabel: method.label, ...param, editorType: param.editor.type }))))
    }
    expect(docs.find(doc => doc.block_type === 'MForm').method_schema.find(method => method.name === 'setValues').params[0].editor.type).toBe('MActionFormValuesEditor')
  })
})
