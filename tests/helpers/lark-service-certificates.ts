import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Ephemeral CA and peers for local TLS tests. Never use these credentials for deployment. */
export function serviceTestCertificates() {
  const dir = mkdtempSync(join(tmpdir(), 'lark-service-tls-'))
  const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
  try {
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Local Lark Test CA', '-keyout', 'ca.key', '-out', 'ca.crt')
    for (const name of ['server', 'delivery', 'files', 'messenger', 'calendarCard', 'tasks', 'calendarEvents', 'calendarReminder', 'calendarBookingRoll', 'calendarDevice', 'retention', 'organization', 'unregistered']) {
      run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=Local Test ${name}`, '-keyout', `${name}.key`, '-out', `${name}.csr`)
      writeFileSync(join(dir, name + '.ext'), name === 'server'
        ? 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n'
        : 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n')
      run('x509', '-req', '-days', '2', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-extfile', `${name}.ext`, '-out', `${name}.crt`)
    }
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Untrusted Test Peer', '-keyout', 'untrusted.key', '-out', 'untrusted.crt')
    const pem = (name: string) => readFileSync(join(dir, name), 'utf8')
    const peer = (name: string) => ({ key: pem(name + '.key'), cert: pem(name + '.crt') })
    const tasks = peer('tasks')
    const calendarEvents=peer('calendarEvents'), calendarReminder=peer('calendarReminder'), calendarBookingRoll=peer('calendarBookingRoll'), calendarDevice=peer('calendarDevice')
    const delivery = peer('delivery'), files = peer('files'), messenger = peer('messenger'), retention = peer('retention'), organization = peer('organization')
    return { ca: pem('ca.crt'), server: peer('server'), calendarCard: peer('calendarCard'), calendarEvents, calendarReminder, calendarBookingRoll, calendarDevice, tasks, delivery, files, messenger, retention, organization, unregistered: peer('unregistered'), untrusted: peer('untrusted'),
      fingerprint: createHash('sha256').update(new X509Certificate(delivery.cert).raw).digest('hex'),
      filesFingerprint: createHash('sha256').update(new X509Certificate(files.cert).raw).digest('hex'),
      organizationFingerprint: createHash('sha256').update(new X509Certificate(organization.cert).raw).digest('hex'),
      retentionFingerprint: createHash('sha256').update(new X509Certificate(retention.cert).raw).digest('hex'),
      calendarEventsFingerprint: createHash('sha256').update(new X509Certificate(calendarEvents.cert).raw).digest('hex'),
      calendarReminderFingerprint: createHash('sha256').update(new X509Certificate(calendarReminder.cert).raw).digest('hex'),
      calendarDeviceFingerprint: createHash('sha256').update(new X509Certificate(calendarDevice.cert).raw).digest('hex'),
      calendarBookingRollFingerprint: createHash('sha256').update(new X509Certificate(calendarBookingRoll.cert).raw).digest('hex'),
      tasksFingerprint: createHash('sha256').update(new X509Certificate(tasks.cert).raw).digest('hex'),
      messengerFingerprint: createHash('sha256').update(new X509Certificate(messenger.cert).raw).digest('hex'),
      cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
