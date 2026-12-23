import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import postgres from 'postgres'
import { mysqlRole } from '../helpers/lark-mysql-role'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkTestDatabase } from '../helpers/lark-postgres'

const uuid = '275a2aeb-3aea-5e07-90a8-1547920fdde2'
let db: Awaited<ReturnType<typeof createLarkTestDatabase>>, server: Server, base: string
beforeAll(async () => {
  db = await createLarkTestDatabase()
  const app = createLarkApplication({ readAsset: path => readFile(resolve('server/assets/lark', path)) })
  await app.snapshot()
  const h3 = createApp(); const router = createRouter(); router.use('/api/lark/:apiJsonUuid', app.handler); h3.use(router)
  server = createServer(toNodeListener(h3))
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/lark/${uuid}`
}, 120_000)
// Reset only this test's private cluster. Production agreement versions are append-only.
beforeEach(async () => { await db.admin`TRUNCATE feishu_admin.agreement_version CASCADE` })
afterAll(async () => { if (server) await new Promise<void>(done => server.close(() => done())); if (db) await db.close() })
afterEach(async () => {
  recordLarkEvidence('database', await db.admin`SELECT public_id,code,version,locale,required,reconfirm_required,published_at FROM feishu_admin.agreement_version ORDER BY id`)
})

async function seed(code: string, version = '1', options: { locale?: string, required?: boolean, reconfirm?: boolean, date?: string } = {}) {
  const id = randomUUID(), date = options.date ?? '2025-01-01T00:00:00Z'
  await db.admin`INSERT INTO feishu_admin.agreement_version (public_id,code,version,locale,content_url,content_sha256,required,reconfirm_required,published_at)
    VALUES (${id},${code},${version},${options.locale ?? 'zh-CN'},${'https://legal.example.test/' + code + '/' + version},${'a'.repeat(64)},${options.required ?? true},${options.reconfirm ?? false},${date}::timestamptz)`
  return id
}
async function get(query = '') {
  const response = await fetch(base + query); const body = await response.json()
  expect(body, JSON.stringify(body)).toMatchObject({ ok: true })
  return { response, data: body.data }
}

describe('actual Auth agreement query DSL', () => {
  it('LARK-AUTH-AGREEMENTS-001: reads the real empty catalog without creating browser or account state', async () => {
    const r = await get()
    expect(r.data).toEqual({ items: [], next_cursor: null })
    expect(r.response.headers.get('set-cookie')).toBeNull()
    expect(r.response.headers.get('cache-control')).toBe('no-store')
    expect(r.response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/)
    expect((await db.admin`SELECT count(*)::int AS n FROM feishu_admin.browser_session`)[0]?.n).toBe(0)
  })

  it('TC-AUTH-22-001/backend: returns current necessary agreements without marketing or unintegrated third parties', async () => {
    await seed('terms', '1'); const current = await seed('terms', '2', { date: '2025-02-01T00:00:00Z' })
    await seed('privacy', '1'); await seed('marketing'); await seed('unintegrated_provider')
    await seed('terms', 'future', { date: '2999-01-01T00:00:00Z' }); await seed('terms', 'en', { locale: 'en-US' })
    const r = await get('?purpose=join')
    expect(r.data.items.map((a: { code: string }) => a.code)).toEqual(['terms', 'privacy'])
    expect(r.data.items[0]).toMatchObject({ agreement_id: current, version: '2', required: true, content_sha256: 'a'.repeat(64) })
    expect(Object.keys(r.data.items[0]).sort()).toEqual(['agreement_id', 'code', 'version', 'content_url', 'content_sha256', 'required', 'reconfirm_required'].sort())
  })

  it('TC-AUTH-22-002/backend: reconfirmation follows the latest version rather than an older required flag', async () => {
    await seed('terms', '1', { reconfirm: true }); await seed('terms', '2', { reconfirm: false, date: '2025-02-01T00:00:00Z' })
    const privacy = await seed('privacy', '2', { reconfirm: true })
    const r = await get('?purpose=reconfirm')
    expect(r.data.items).toHaveLength(1); expect(r.data.items[0].agreement_id).toBe(privacy)
    expect((await get('?purpose=register')).data.items).toHaveLength(2)
  })

  it('LARK-AUTH-AGREEMENTS-004: respects locale and does not resurrect an optional superseding agreement', async () => {
    await seed('terms', '1'); await seed('terms', '2', { required: false, date: '2025-02-01T00:00:00Z' })
    const english = await seed('privacy', 'en', { locale: 'en-US' })
    expect((await get()).data.items).toEqual([])
    expect((await get('?locale=en-US')).data.items[0].agreement_id).toBe(english)
    expect((await get('?locale=unavailable')).data.items).toEqual([])
  })

  it('LARK-AUTH-AGREEMENTS-005: rejects invalid, duplicate and unknown parameters with the module error contract', async () => {
    for (const query of ['?purpose=marketing', '?locale=', '?purpose=', '?purpose=join&purpose=register', '?tenant_id=1', '?locale=' + 'x'.repeat(33)]) {
      const body = await (await fetch(base + query)).json()
      expect(body, query).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT', details: { field: expect.any(String), rule: expect.any(String) } } })
      expect(body).not.toHaveProperty('data'); expect(body).not.toHaveProperty('debug')
    }
  })

  it('LARK-AUTH-AGREEMENTS-006: the Web role cannot modify the public agreement catalog', async () => {
    await seed('terms')
    await expect(db.admin`UPDATE feishu_admin.agreement_version SET version='changed'`).rejects.toThrow(db.dialect==='mysql'?'Immutable event':'append-only')
    if (db.dialect === 'mysql') {
      const web = await mysqlRole()
      try {
        await web.query("SET @mokelay_app_auth_flow_scope='pre_auth'")
        const before = await db.admin`SELECT public_id,content_url FROM feishu_admin.agreement_version ORDER BY id`
        await expect(web.query("UPDATE agreement_version SET content_url='https://invalid.example.test'")).rejects.toMatchObject({ code: 'ER_SIGNAL_EXCEPTION', sqlState: '45000', sqlMessage: 'Immutable event' })
        expect(await db.admin`SELECT public_id,content_url FROM feishu_admin.agreement_version ORDER BY id`).toEqual(before)
      } finally { await web.close() }
    } else {
    const web = postgres(process.env.Lark_DATABASE_URL!, { max: 1 })
    try {
      await web.begin(async tx => {
        await tx`SELECT set_config('app.auth_flow_scope','pre_auth',true)`
        expect(await tx`UPDATE feishu_admin.agreement_version SET content_url='https://invalid.example.test' RETURNING public_id`).toHaveLength(0)
      })
    } finally { await web.end() }
    }
  })
})
