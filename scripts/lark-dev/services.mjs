import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const bindings = {
  delivery: ['auth.delivery.receipt', 'auth.delivery.retry'],
  files: ['files.scan.result', 'messenger.media.result'],
  organization: ['messenger.organization.sync'],
  'calendar-device': ['calendar.room.heartbeat'],
  'calendar-events': ['calendar.events.ingest'],
  'calendar-reminder': ['calendar.reminder.dispatch'],
  'calendar-booking': ['calendar.booking.roll_forward'],
  'tasks-events': ['tasks.sync.consume'],
  'tasks-card': ['messenger.service.ingest'],
  'calendar-card': ['messenger.service.ingest'],
  'docs-card': ['messenger.service.ingest'],
  retention: ['messenger.retention.run'],
}

// Issue independent identities for this run only. The browser certificate and the
// private service CA never share a key or a trust store.
function credentials(dir) {
  const cwd = mkdtempSync(join(dir, 'mtls-'))
  const openssl = (...args) => execFileSync('openssl', args, { cwd, stdio: 'pipe' })
  const read = name => readFileSync(join(cwd, name), 'utf8')
  const keyArgs = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']
  try {
    openssl('req', '-x509', ...keyArgs, '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '30',
      '-subj', '/CN=Lark local services', '-addext', 'basicConstraints=critical,CA:TRUE')
    function peer(name) {
      openssl('req', '-new', ...keyArgs, '-keyout', 'peer.key', '-out', 'peer.csr', '-subj', '/CN=' + name)
      writeFileSync(join(cwd, 'peer.ext'), 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=' +
        (name === 'server' ? 'serverAuth\nsubjectAltName=IP:127.0.0.1' : 'clientAuth') + '\n')
      openssl('x509', '-req', '-in', 'peer.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
        '-CAcreateserial', '-days', '30', '-extfile', 'peer.ext', '-out', 'peer.crt')
      return { cert: read('peer.crt'), key: read('peer.key') }
    }
    const clients = Object.fromEntries(Object.keys(bindings).map(id => [id, peer(id)]))
    return { clients, server: peer('server'), ca: read('ca.crt') }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export function serviceEnvironment({ dir, ports }, bots = {}) {
  const { clients, server, ca } = credentials(dir)
  const services = Object.entries(bindings).map(([id, policies]) => ({
    id, bindings: policies, providers: id === 'delivery' ? ['local-delivery'] : [],
    certificateSha256: createHash('sha256').update(new X509Certificate(clients[id].cert).raw).digest('hex'),
  }))
  // An unseeded instance must never grant a service permission on an arbitrary tenant.
  const unbound = '9223372036854775806'
  const tenantId = bots.tasks?.tenantKey ?? unbound
  const shared = {
    LARK_SERVICE_REGISTRY_JSON: JSON.stringify({ services, providers: { 'local-delivery': randomBytes(32).toString('base64') } }),
    LARK_MESSENGER_ORGANIZATION_SIGNERS_JSON: JSON.stringify([
      { serviceId: 'organization', tenantId, keyBase64: randomBytes(32).toString('base64') },
    ]),
    LARK_CALENDAR_EVENT_SERVICES_JSON: JSON.stringify([
      { serviceId: 'calendar-events', provider: 'auth', tenantId },
      { serviceId: 'calendar-reminder', provider: 'scheduler', tenantId },
      { serviceId: 'calendar-booking', provider: 'scheduler', tenantId },
    ]),
    LARK_CALENDAR_DEVICE_SERVICES_JSON: JSON.stringify([
      { serviceId: 'calendar-device', tenantId, deviceId: '30000000-0000-4000-8000-000000000001', deviceKey: 'local-display' },
    ]),
    LARK_TASKS_EVENT_SERVICES_JSON: JSON.stringify([{ serviceId: 'tasks-events', provider: 'auth', tenantId }]),
    LARK_MESSENGER_SERVICE_MEMBERS_JSON: JSON.stringify(['tasks', 'calendar', 'docs'].map(name => ({
      serviceId: name + '-card', provider: 'mokelay.' + name,
      tenantId: bots[name]?.tenantKey ?? unbound, memberId: bots[name]?.memberKey ?? unbound,
    }))),
  }
  function workerClient(prefix, ids) {
    return {
      [prefix + 'BASE_URL']: 'https://127.0.0.1:' + ports.SERVICE,
      [prefix + 'SERVER_CA']: ca,
      [prefix + 'CLIENTS_JSON']: JSON.stringify(ids.map(serviceId => ({ serviceId, ...clients[serviceId] }))),
    }
  }
  return {
    web: { ...shared, LARK_SERVICE_HOST: '127.0.0.1', LARK_SERVICE_PORT: String(ports.SERVICE),
      LARK_SERVICE_TLS_CERT: server.cert, LARK_SERVICE_TLS_KEY: server.key, LARK_SERVICE_CLIENT_CA: ca },
    worker: { ...shared, ...workerClient('LARK_TASKS_CARD_', ['tasks-card']),
      ...workerClient('LARK_CALENDAR_CARD_', ['calendar-card']),
      ...workerClient('LARK_CALENDAR_SERVICE_', ['calendar-reminder', 'calendar-booking']) },
  }
}
