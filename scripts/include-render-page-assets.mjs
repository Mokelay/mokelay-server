import { copyFile, mkdir, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const functionsDir = join(projectRoot, '.vercel', 'output', 'functions')
const require = createRequire(import.meta.url)
const componentCss = require.resolve('mokelay-components/style.css')

const nodeBuild = process.argv.includes('--node')
const entries = nodeBuild ? [] : await readdir(functionsDir, { withFileTypes: true })
const functionDirs = nodeBuild ? [join(projectRoot, '.output', 'server')] : entries
  .filter((entry) => entry.isDirectory() && entry.name.endsWith('.func'))
  .map((entry) => join(functionsDir, entry.name))

if (functionDirs.length === 0) {
  throw new Error(`No Vercel function output found in ${functionsDir}`)
}

await Promise.all(functionDirs.map(async (functionDir) => {
  const target = join(
    functionDir,
    'node_modules',
    'mokelay-components',
    'dist',
    'mokelay-components.css',
  )
  await mkdir(dirname(target), { recursive: true })
  await copyFile(componentCss, target)
}))

console.log(`[renderPage] included component CSS in ${functionDirs.length} ${nodeBuild ? 'Node artifact(s)' : 'Vercel function(s)'}`)

if (nodeBuild) {
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(process.cwd(), '.output/server/job-operator.mjs'), `import { mkdtempSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const directory=mkdtempSync(join(tmpdir(),'lark-operator-'));chmodSync(directory,0o700);
process.env.LARK_RUN_ROLE='operator';process.env.NITRO_UNIX_SOCKET=join(directory,'runtime.sock');
delete process.env.NITRO_SSL_CERT;delete process.env.NITRO_SSL_KEY;
console.log=(...values)=>console.error(...values);
process.once('exit',()=>rmSync(directory,{recursive:true,force:true}));
await import('./index.mjs');
`)
}
