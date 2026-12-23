import { createHmac, randomBytes } from 'node:crypto'
import { request } from 'node:https'
import { serviceTestCertificates } from './lark-service-certificates'
import { recordLarkEvidence } from './lark-evidence'

/** Private test identities, installed only for the lifetime of a private test database. */
export function serviceTestEnvironment() {
  const certs = serviceTestCertificates(), signingKey = randomBytes(32)
  const env = {
    LARK_SERVICE_REGISTRY_JSON: JSON.stringify({ services: [{ id: 'delivery-test', certificateSha256: certs.fingerprint,
      bindings: ['auth.delivery.receipt', 'auth.delivery.retry'], providers: ['controlled-test'] },
      { id: 'files-test', certificateSha256: certs.filesFingerprint,
        bindings: ['files.scan.result', 'messenger.media.result'], providers: [] },
      { id: 'organization-test', certificateSha256: certs.organizationFingerprint,
        bindings: ['messenger.organization.sync'], providers: [] },
      { id: 'calendar-device-test', certificateSha256: certs.calendarDeviceFingerprint, bindings: ['calendar.room.heartbeat'], providers: [] },
      { id: 'calendar-events-test', certificateSha256: certs.calendarEventsFingerprint, bindings: ['calendar.events.ingest'], providers: [] },
      { id: 'calendar-reminder-test', certificateSha256: certs.calendarReminderFingerprint, bindings: ['calendar.reminder.dispatch'], providers: [] },
      { id: 'calendar-booking-test', certificateSha256: certs.calendarBookingRollFingerprint, bindings: ['calendar.booking.roll_forward'], providers: [] },
      { id: 'tasks-test', certificateSha256: certs.tasksFingerprint, bindings: ['tasks.sync.consume'], providers: [] },
      { id: 'messenger-test', certificateSha256: certs.messengerFingerprint,
        bindings: ['messenger.service.ingest'], providers: [] },
      { id: 'retention-test', certificateSha256: certs.retentionFingerprint,
        bindings: ['messenger.retention.run'], providers: [] }],
      providers: { 'controlled-test': signingKey.toString('base64') } }),
    // Absent test actors are deliberately unmapped until a service fixture
    // sets its concrete member. Never default to the first real tenant.
    LARK_MESSENGER_ORGANIZATION_SIGNERS_JSON: JSON.stringify([{serviceId:'organization-test',
      tenantId:'9223372036854775806',keyBase64:randomBytes(32).toString('base64')}]),
    LARK_CALENDAR_EVENT_SERVICES_JSON: JSON.stringify([
      {serviceId:'calendar-events-test',provider:'auth',tenantId:'9223372036854775806'},
      {serviceId:'calendar-reminder-test',provider:'scheduler',tenantId:'9223372036854775806'},
      {serviceId:'calendar-booking-test',provider:'scheduler',tenantId:'9223372036854775806'},
    ]),
    LARK_CALENDAR_DEVICE_SERVICES_JSON: JSON.stringify([{serviceId:'calendar-device-test',deviceId:'30000000-0000-4000-8000-000000000001',deviceKey:'fixture-display',tenantId:'9223372036854775806'}]),
    LARK_TASKS_EVENT_SERVICES_JSON: JSON.stringify([{serviceId:'tasks-test',provider:'auth',tenantId:'9223372036854775806'}]),
    LARK_MESSENGER_SERVICE_MEMBERS_JSON: JSON.stringify([{serviceId:'messenger-test', provider:'mokelay.tasks',
      tenantId:'9223372036854775806', memberId:'9223372036854775806'}]),
    LARK_SERVICE_HOST: '127.0.0.1', LARK_SERVICE_PORT: '0', LARK_SERVICE_TLS_CERT: certs.server.cert,
    LARK_SERVICE_TLS_KEY: certs.server.key, LARK_SERVICE_CLIENT_CA: certs.ca,
  }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  function headers(path: string, raw: string, time = String(Math.floor(Date.now() / 1000))) {
    return { 'x-provider-timestamp': time, 'x-provider-signature': createHmac('sha256', signingKey)
      .update(`mokelay.provider-receipt.v1\nPOST\n${path}\n${time}\n`).update(raw).digest('hex') }
  }
  async function send(base: string, path: string, body: unknown, options: {
    headers?: Record<string, string>; peer?: typeof certs.delivery | null; signed?: boolean; raw?: string
  } = {}) {
    const raw = options.raw ?? JSON.stringify(body), url = new URL(path, base)
    const h = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)),
      ...(options.signed === false ? {} : headers(path, raw)), ...options.headers }
    if ((process.env.LARK_MESSENGER_DOCUMENTED === '1' || process.env.LARK_TASKS_DOCUMENTED === '1' || process.env.LARK_CALENDAR_DOCUMENTED === '1' || process.env.LARK_DOCS_DOCUMENTED === '1') && options.peer && options.raw===undefined) {
      const response=await (await import('./messenger-documented')).documentedRequest(url,{method:'POST',headers:h,body:raw},{...options.peer,ca:certs.ca})
      if (response) return {status:response.status,headers:Object.fromEntries(response.headers) as Record<string,unknown>,body:await response.json()}
    }
    const result = await new Promise<{ status: number, headers: Record<string, unknown>, body: any }>((done, reject) => {
      const req = request(url, { method: 'POST', ca: certs.ca, agent: false,
        ...(options.peer === null ? {} : options.peer ?? certs.delivery), headers: h }, res => {
        const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => {
          try { done({ status: res.statusCode!, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString()) }) } catch (e) { reject(e) }
        })
      }); req.setTimeout(10_000, () => req.destroy(new Error('Service test request timed out'))); req.on('error', reject); req.end(raw)
    })
    recordLarkEvidence('http', { transport: 'mtls', request: { method: 'POST', path, headers: h, body }, response: result })
    return result
  }
  function close() {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    certs.cleanup()
  }
  return { certs, env, headers, send, close }
}
