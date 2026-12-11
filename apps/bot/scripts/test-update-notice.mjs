import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// El servicio se instancia al importar: se contiene en un DATA_DIR temporal
// para no tocar update-notice.json ni update-status.json reales.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'update-notice-test-'))

const { writeUpdateNotice, readUpdateNotice, deliverPendingUpdateNotice } = await import('../dist/services/update-notice.js')

const dataDir = process.env.DATA_DIR
const noticeFile = join(dataDir, 'update-notice.json')
const statusFile = join(dataDir, 'update-status.json')

function writeStatus(patch = {}) {
  writeFileSync(statusFile, `${JSON.stringify({
    schemaVersion: 1,
    stage: 'fetch',
    status: 'running',
    progress: 5,
    jobId: 'job_test123',
    updatedAt: Date.now(),
    ...patch,
  }, null, 2)}\n`)
}

function fakeSocket(failTimes = 0) {
  const sent = []
  let failuresLeft = failTimes
  return {
    sent,
    async sendMessage(jid, content) {
      if (failuresLeft > 0) {
        failuresLeft -= 1
        throw new Error('socket_not_ready')
      }
      sent.push({ jid, text: content.text })
    },
  }
}

async function writeMarker(overrides = {}) {
  return writeUpdateNotice({
    jobId: 'job_test123',
    chatId: '529711436909@s.whatsapp.net',
    requestedBy: '529711436909@s.whatsapp.net',
    locale: 'es',
    ...overrides,
  })
}

test('el marcador se escribe y se lee con todos sus campos', async () => {
  const marker = await writeMarker()
  assert.equal(marker.schemaVersion, 1)
  assert.equal(marker.jobId, 'job_test123')
  assert.equal(marker.chatId, '529711436909@s.whatsapp.net')
  assert.equal(marker.locale, 'es')
  assert.equal(marker.attempts, 0)
  assert.deepEqual(await readUpdateNotice(), marker)
})

test('sin update-status.json el aviso queda pendiente y no se envía nada', async () => {
  const sock = fakeSocket()
  assert.equal(await deliverPendingUpdateNotice(sock), 'pending')
  assert.equal(sock.sent.length, 0)
  assert.ok(await readUpdateNotice(), 'el marcador debe seguir ahí')
})

test('con estado running el aviso queda pendiente', async () => {
  writeStatus({ status: 'running', stage: 'dependencies', progress: 30 })
  const sock = fakeSocket()
  assert.equal(await deliverPendingUpdateNotice(sock), 'pending')
  assert.equal(sock.sent.length, 0)
  assert.ok(await readUpdateNotice(), 'el marcador debe seguir ahí')
})

test('con estado completed envía el aviso una vez y borra el marcador', async () => {
  writeStatus({ status: 'completed', stage: 'healthcheck', progress: 100, version: '2.0.0', newSha: 'abcdef1234567890' })
  const sock = fakeSocket()
  assert.equal(await deliverPendingUpdateNotice(sock), 'sent')
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].jid, '529711436909@s.whatsapp.net')
  assert.match(sock.sent[0].text, /ACTUALIZACIÓN COMPLETADA/)
  assert.match(sock.sent[0].text, /2\.0\.0/)
  assert.match(sock.sent[0].text, /abcdef123456/)
  assert.equal(await readUpdateNotice(), null)
  // Segundo arranque: no se vuelve a avisar.
  assert.equal(await deliverPendingUpdateNotice(sock), 'none')
  assert.equal(sock.sent.length, 1)
})

test('con estado failed envía el aviso de fallo con la etapa', async () => {
  await writeMarker()
  writeStatus({ status: 'failed', stage: 'build', progress: 50, error: 'npm install falló' })
  const sock = fakeSocket()
  assert.equal(await deliverPendingUpdateNotice(sock), 'sent')
  assert.equal(sock.sent.length, 1)
  assert.match(sock.sent[0].text, /ACTUALIZACIÓN FALLIDA/)
  assert.match(sock.sent[0].text, /\*build\*/)
  assert.match(sock.sent[0].text, /npm install falló/)
  assert.equal(await readUpdateNotice(), null)
})

test('un jobId distinto no dispara el aviso', async () => {
  await writeMarker()
  writeStatus({ status: 'completed', jobId: 'job_otro', version: '2.0.0', newSha: 'abcdef1234567890' })
  const sock = fakeSocket()
  assert.equal(await deliverPendingUpdateNotice(sock), 'pending')
  assert.equal(sock.sent.length, 0)
  writeStatus({ status: 'completed', jobId: 'job_test123', version: '2.0.0', newSha: 'abcdef1234567890' })
  assert.equal(await deliverPendingUpdateNotice(sock), 'sent')
  assert.equal(sock.sent.length, 1)
})

test('si el envío falla reintenta una vez y luego suelta el marcador', async () => {
  await writeMarker()
  writeStatus({ status: 'completed', jobId: 'job_test123', version: '2.0.0', newSha: 'abcdef1234567890' })
  const sock = fakeSocket(2)
  assert.equal(await deliverPendingUpdateNotice(sock), 'retry')
  assert.equal(sock.sent.length, 0)
  const kept = await readUpdateNotice()
  assert.ok(kept, 'el marcador debe seguir tras el primer fallo')
  assert.equal(kept.attempts, 1)
  assert.equal(await deliverPendingUpdateNotice(sock), 'dropped')
  assert.equal(sock.sent.length, 0)
  assert.equal(await readUpdateNotice(), null)
})

test('un marcador sin estado terminal y con más de 2 h se descarta', async () => {
  // Sin update-status.json: el DATA_DIR se comparte entre tests y los
  // anteriores dejan un estado 'completed' que dispararía el envío.
  rmSync(statusFile, { force: true })
  await writeMarker({ requestedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() })
  const sock = fakeSocket()
  assert.equal(await deliverPendingUpdateNotice(sock), 'dropped')
  assert.equal(sock.sent.length, 0)
  assert.equal(await readUpdateNotice(), null)
})

test('un marcador inválido se descarta sin enviar nada', async () => {
  writeFileSync(noticeFile, '{esto no es json')
  const sock = fakeSocket()
  assert.equal(await deliverPendingUpdateNotice(sock), 'dropped')
  assert.equal(sock.sent.length, 0)
  assert.equal(await readUpdateNotice(), null)
})
