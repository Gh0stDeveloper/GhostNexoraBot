import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Los servicios se instancian al importar: se contienen en un DATA_DIR
// temporal para no tocar la DB real (mismo patrón que
// test-instagram-carousel.mjs).
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'instagram-album-test-'))

const { sendInstagramMedia, sendPinterestAlbum } = await import(
  '../dist/commands/media-download-fixes-v2.js'
)
const { translate } = await import('../dist/i18n/index.js')

// Socket falso: registra cada envío y devuelve una key como Baileys, para
// poder verificar el padre del álbum y el albumParentKey de los hijos.
function fakeCtx() {
  const sent = []
  const ctx = {
    chatId: '1234567890@g.us',
    message: { key: { id: 'original', remoteJid: '1234567890@g.us', fromMe: false } },
    prefix: '.',
    t: (key, values) => translate('es', key, values),
    reply: async () => undefined,
    socket: {
      sendMessage: async (chatId, content, options) => {
        const record = { chatId, content, options }
        sent.push(record)
        return { key: { id: `msg-${sent.length}`, remoteJid: chatId, fromMe: true } }
      },
    },
  }
  return { ctx, sent }
}

function imageFile(index, size = 100_000) {
  return {
    kind: 'image',
    filePath: `/tmp/ig-${index}.webp`,
    fileName: `ig-${index}.webp`,
    size,
    sourceUrl: 'https://www.instagram.com/p/DgpvE8tEd7c/',
  }
}

function videoFile(index, size = 5_000_000) {
  return {
    kind: 'video',
    filePath: `/tmp/ig-${index}.mp4`,
    fileName: `ig-${index}.mp4`,
    size,
    sourceUrl: 'https://www.instagram.com/reel/ejemplo/',
  }
}

test('carrusel de 10 imágenes: 1 padre de álbum + 10 hijos con albumParentKey', async () => {
  const { ctx, sent } = fakeCtx()
  const files = Array.from({ length: 10 }, (_, index) => imageFile(index + 1))
  await sendInstagramMedia(ctx, files)

  assert.equal(sent.length, 11)
  const [parent, ...children] = sent
  assert.deepEqual(parent.content, { album: { expectedImageCount: 10 } })
  assert.equal(parent.options, undefined)

  for (const [index, child] of children.entries()) {
    assert.equal(child.content.image.url, files[index].filePath)
    assert.deepEqual(child.content.albumParentKey, { id: 'msg-1', remoteJid: ctx.chatId, fromMe: true })
    if (index === 0) {
      assert.match(child.content.caption, /\*INSTAGRAM\*/)
      assert.match(child.content.caption, /Imágenes: \*10\*/)
      assert.match(child.content.caption, /Peso: \*1\.0 MB\*/)
      assert.equal(child.options.quoted, ctx.message)
    } else {
      assert.equal(child.content.caption, undefined)
      assert.equal(child.options.quoted, undefined)
    }
  }
})

test('una sola imagen: envío suelto con caption y quoted, sin álbum', async () => {
  const { ctx, sent } = fakeCtx()
  await sendInstagramMedia(ctx, [imageFile(1)])

  assert.equal(sent.length, 1)
  assert.equal(sent[0].content.image.url, '/tmp/ig-1.webp')
  assert.equal(sent[0].content.album, undefined)
  assert.equal(sent[0].content.albumParentKey, undefined)
  assert.match(sent[0].content.caption, /\*INSTAGRAM\*/)
  assert.equal(sent[0].options.quoted, ctx.message)
})

test('un video: envío de video con quoted, sin álbum (sin cambios)', async () => {
  const { ctx, sent } = fakeCtx()
  await sendInstagramMedia(ctx, [videoFile(1)])

  assert.equal(sent.length, 1)
  assert.equal(sent[0].content.video.url, '/tmp/ig-1.mp4')
  assert.equal(sent[0].content.album, undefined)
  assert.equal(sent[0].content.albumParentKey, undefined)
  assert.equal(sent[0].options.quoted, ctx.message)
})

test('mixto 3 imágenes + 1 video: álbum de imágenes y video suelto', async () => {
  const { ctx, sent } = fakeCtx()
  const files = [imageFile(1), videoFile(2), imageFile(3), imageFile(4)]
  await sendInstagramMedia(ctx, files)

  assert.equal(sent.length, 5)
  assert.deepEqual(sent[0].content, { album: { expectedImageCount: 3 } })
  const children = sent.slice(1, 4)
  assert.deepEqual(
    children.map((child) => child.content.image.url),
    ['/tmp/ig-1.webp', '/tmp/ig-3.webp', '/tmp/ig-4.webp'],
  )
  for (const child of children) assert.ok(child.content.albumParentKey)
  const video = sent[4]
  assert.equal(video.content.video.url, '/tmp/ig-2.mp4')
  assert.equal(video.content.albumParentKey, undefined)
})

test('desborde 35 imágenes: álbumes sucesivos 18 + 17, ninguna suelta', async () => {
  const { ctx, sent } = fakeCtx()
  const files = Array.from({ length: 35 }, (_, index) => imageFile(index + 1))
  await sendInstagramMedia(ctx, files)

  const parents = sent.filter((record) => record.content.album)
  const children = sent.filter((record) => record.content.image)
  assert.equal(parents.length, 2)
  assert.deepEqual(
    parents.map((parent) => parent.content.album.expectedImageCount),
    [18, 17],
  )
  assert.equal(children.length, 35)
  for (const child of children) assert.ok(child.content.albumParentKey)
  // Caption solo en la primera imagen del primer álbum.
  assert.match(children[0].content.caption, /Imágenes: \*35\*/)
  assert.equal(children.filter((child) => child.content.caption).length, 1)
})

test('Pinterest sin cambios: 12 imágenes en álbum, 1 suelta, 0 lanza', async () => {
  const pinterestFile = (index) => ({
    kind: 'image',
    filePath: `/tmp/pin-${index}.jpg`,
    fileName: `pin-${index}.jpg`,
    size: 200_000,
    sourceUrl: 'https://i.pinimg.com/ejemplo.jpg',
    cleanup: async () => undefined,
  })

  const album = fakeCtx()
  const files = Array.from({ length: 12 }, (_, index) => pinterestFile(index + 1))
  await sendPinterestAlbum(album.ctx, files, 12)
  assert.equal(album.sent.length, 13)
  assert.deepEqual(album.sent[0].content, { album: { expectedImageCount: 12 } })
  assert.match(album.sent[1].content.caption, /\*PINTEREST\*/)
  assert.match(album.sent[1].content.caption, /Resultados: \*12\*/)
  assert.match(album.sent[1].content.caption, /Enviadas: \*12\*/)
  assert.equal(album.sent[1].options.quoted, album.ctx.message)
  for (const child of album.sent.slice(1)) assert.ok(child.content.albumParentKey)
  assert.equal(album.sent.slice(2).filter((child) => child.content.caption).length, 0)

  const single = fakeCtx()
  await sendPinterestAlbum(single.ctx, [pinterestFile(1)], 7)
  assert.equal(single.sent.length, 1)
  assert.equal(single.sent[0].content.image.url, '/tmp/pin-1.jpg')
  assert.equal(single.sent[0].content.album, undefined)
  assert.match(single.sent[0].content.caption, /Resultados: \*7\*/)
  assert.match(single.sent[0].content.caption, /Peso:/)
  assert.equal(single.sent[0].options.quoted, single.ctx.message)

  const empty = fakeCtx()
  await assert.rejects(
    () => sendPinterestAlbum(empty.ctx, [], 0),
    /No se pudo descargar ninguna imagen de Pinterest/,
  )
  assert.equal(empty.sent.length, 0)
})
