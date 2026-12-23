const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0) && new Set(value).size === value.length
const id = value => typeof value === 'string' && /^[a-z][a-z0-9_.-]*$/.test(value)

/** An audited catalog may narrow only additional regression coverage. API/Job
 * bindings and their required cases remain mandatory in the calling planner.
 * Unknown files/releases fall back to the previous conservative scope. */
export function resolveAcceptanceDependencies(module, { metadata, manifest, acceptance, availableTests }) {
  const declared = object(metadata?.moduleProfiles?.[module]) ? metadata.moduleProfiles[module] : {}
  const legacy = reason => ({ strategy: 'legacy-conservative', fallbackReasons: [reason], testPaths: [],
    jobs: strings(declared.jobs) ? declared.jobs : [], operations: strings(declared.operations) ? declared.operations : [], internal: strings(declared.internal) ? declared.internal : [] })
  if (!object(metadata) || metadata.schemaVersion !== 1) return legacy('dependency-metadata-missing-or-invalid')
  const profile = metadata.moduleProfiles?.[module]
  if (!profile) return legacy('module-profile-not-declared:' + module)
  if (!object(metadata.tests) || !object(metadata.groups) || !object(metadata.jobs) || !object(metadata.internal)
    || !object(profile) || !strings(profile.groups) || !strings(profile.jobs) || !strings(profile.operations) || !strings(profile.internal)) return legacy('dependency-metadata-invalid')
  const available = new Set(availableTests)
  for (const file of available) {
    const rule = metadata.tests[file]
    if (!object(rule) || !strings(rule.owners) || !rule.owners.every(id) || !strings(rule.groups)) return legacy('test-not-classified:' + file)
    if (rule.groups.some(group => !Object.hasOwn(metadata.groups, group))) return legacy('test-has-unknown-group:' + file)
  }
  const groups = new Set(), visiting = new Set()
  function visit(group) {
    if (groups.has(group)) return
    const rule = metadata.groups[group]
    if (!id(group) || !object(rule) || !strings(rule.dependsOn)) throw new Error('unknown-group:' + group)
    if (visiting.has(group)) throw new Error('dependency-cycle:' + group)
    visiting.add(group); for (const dependency of rule.dependsOn) visit(dependency); visiting.delete(group); groups.add(group)
  }
  try { for (const group of profile.groups) visit(group) } catch (error) { return legacy(error.message) }
  const testPaths = []
  for (const [file, rule] of Object.entries(metadata.tests)) {
    if (!object(rule) || !strings(rule.owners) || !strings(rule.groups)) return legacy('invalid-test-rule:' + file)
    if (rule.owners.includes(module) || rule.groups.some(group => groups.has(group))) {
      if (!available.has(file)) throw new Error('Missing required dependency test file: ' + file)
      testPaths.push(file)
    }
  }
  for (const asset of manifest.assets.filter(asset => asset.kind === 'job')) {
    const rule = metadata.jobs[asset.path]
    if (!object(rule) || rule.module !== asset.module) return legacy('job-not-classified:' + asset.path)
  }
  const internalNames = new Set([...(manifest.internal ?? []).map(row => row.name), ...Object.keys(acceptance.internal ?? {})])
  for (const name of internalNames) if (!object(metadata.internal[name])) return legacy('internal-not-classified:' + name)
  for (const entry of manifest.internal ?? []) if (metadata.internal[entry.name].module !== entry.module) return legacy('internal-owner-changed:' + entry.name)
  if (profile.internal.some(name => !Object.hasOwn(metadata.internal, name))) return legacy('profile-internal-not-classified')
  return { strategy: 'explicit-dependencies', fallbackReasons: [], groups: [...groups].sort(), testPaths: testPaths.sort(),
    jobs: [...profile.jobs], operations: [...profile.operations], internal: [...profile.internal] }
}

/** An operationId is local to the originating specification. Job definitions
 * disambiguate same-named Tasks and Calendar producers; unique cross-module
 * producers such as fileUploadComplete keep their original owner. */
export function matchingOperations(rows, name, owner) {
  const found = rows.filter(row => row.operationId === name || row.module + ':' + row.operationId === name)
  if (found.length <= 1 || !owner) return found
  const local = found.filter(row => row.module === owner)
  return local.length ? local : found
}

/** Assign complete files once. The metadata can affect scheduling and ownership
 * labels here, never the set of selected files. Isolate subprocess/scale tests
 * to keep heavy Web and Worker startup away from other MySQL test fixtures. */
export function partitionAcceptanceFiles(paths, metadata, heavy = new Set()) {
  const ordered = ['shared','auth','organization','contacts','files','messenger','tasks','calendar','docs']
  const buckets = new Map(ordered.map(name => [name, { unit: [], service: [], exclusive: [] }]))
  const unique = new Set(paths)
  if (!unique.size || unique.size !== paths.length) throw new Error('The matrix requires distinct complete files')
  for (const file of [...unique].sort()) {
    const fromPath = file.split('/').at(-1).split(/[.-]/)[0]
    const owner = metadata?.tests?.[file]?.owners?.[0] ?? fromPath
    const bucket = buckets.get(owner) ?? buckets.get('shared')
    const lane = heavy.has(file) ? 'exclusive' : file.startsWith('tests/unit/') ? 'unit' : 'service'
    bucket[lane].push(file)
  }
  const shards = []
  for (const [module, bucket] of buckets) {
    for (const [lane, files] of Object.entries(bucket)) {
      const size = lane === 'unit' ? 40 : lane === 'exclusive' ? 3 : 8
      for (let i = 0; i < files.length; i += size) {
        shards.push({ id:module + '-' + lane + '-' + (i / size + 1), module, lane, testPaths:files.slice(i, i + size) })
      }
    }
  }
  return shards
}

