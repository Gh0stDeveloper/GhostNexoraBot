import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Se contiene en un DATA_DIR temporal para no tocar la DB real.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'pinterest-local-test-'))

const { parsePinterestSearchHtml, searchPinterestPins } = await import(
  '../dist/services/social-media-download.js'
)
const { searchPinterestDirect } = await import(
  '../dist/services/media-download-fixes-v2.js'
)

// Fixture mínima con la forma real de __PWS_INITIAL_PROPS__:
// initialReduxState.pins con id + images (orig / 736x / sin imágenes).
const PIN_A = 'e1_AfqPShw520JwxiZWPEKJ875nRF4qnwENVbNhsN2g3d_FbBhFwIWHsA'
const PIN_B = 'e1_AfqPShzMYMVdDQvpzCHxKHwiZoycVxO2XNW53kEYOGcraY2lcV_4'
const fixtureProps = JSON.stringify({
  initialReduxState: {
    pins: {
      [PIN_A]: {
        id: PIN_A,
        type: 'pin',
        images: {
          '236x': { url: 'https://i.pinimg.com/236x/45/4a/e5/454ae589a2b28da5307472c756b73b64.jpg' },
          orig: { url: 'https://i.pinimg.com/originals/45/4a/e5/454ae589a2b28da5307472c756b73b64.jpg' },
        },
      },
      [PIN_B]: {
        id: PIN_B,
        type: 'pin',
        images: {
          '736x': { url: 'https://i.pinimg.com/736x/71/10/b3/7110b3e36e889113628c04559cf2bd8d.jpg' },
        },
      },
      sinImagen: { id: 'sinImagen', type: 'pin', images: {} },
    },
  },
})
const fixtureHtml = `<html><head></head><body><div hidden id="S:1"><script id="__PWS_INITIAL_PROPS__" type="application/json">${fixtureProps}</script></div></body></html>`

const fallbackHtml = `<html><head>
<link rel="preload" as="image" imageSrcSet="https://i.pinimg.com/236x/42/03/37/42033722deefe4f5e249107f56e26cbe.jpg 1x, https://i.pinimg.com/474x/42/03/37/42033722deefe4f5e249107f56e26cbe.jpg 2x"/>
<link rel="preload" as="image" imageSrcSet="https://i.pinimg.com/236x/d7/e2/c2/d7e2c2576131eda7ca73a8599f48d29a.jpg 1x"/>
</head></html>`

function stubFetch(html, status = 200) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => html,
  })
}

test('parsePinterestSearchHtml: extrae pins del JSON inicial con imagen original', () => {
  const results = parsePinterestSearchHtml(fixtureHtml)
  assert.equal(results.length, 2)
  assert.equal(results[0].id, PIN_A)
  assert.equal(results[0].download, 'https://i.pinimg.com/originals/45/4a/e5/454ae589a2b28da5307472c756b73b64.jpg')
  assert.equal(results[0].url, `https://www.pinterest.com/pin/${PIN_A}/`)
  assert.equal(results[0].type, 'image')
  // Sin orig, usa 736x convertido a originals.
  assert.equal(results[1].download, 'https://i.pinimg.com/originals/71/10/b3/7110b3e36e889113628c04559cf2bd8d.jpg')
  assert.equal(results[1].url, `https://www.pinterest.com/pin/${PIN_B}/`)
})

test('parsePinterestSearchHtml: respaldo por URLs sueltas si no hay JSON inicial', () => {
  const results = parsePinterestSearchHtml(fallbackHtml)
  assert.equal(results.length, 2)
  assert.equal(results[0].download, 'https://i.pinimg.com/originals/42/03/37/42033722deefe4f5e249107f56e26cbe.jpg')
  assert.equal(results[1].download, 'https://i.pinimg.com/originals/d7/e2/c2/d7e2c2576131eda7ca73a8599f48d29a.jpg')
})

test('parsePinterestSearchHtml: HTML vacío devuelve lista vacía', () => {
  assert.deepEqual(parsePinterestSearchHtml('<html></html>'), [])
  assert.deepEqual(parsePinterestSearchHtml(''), [])
})

test('searchPinterestPins: respeta el límite y rechaza consulta vacía o HTTP con error', async () => {
  const one = await searchPinterestPins('gatos', 1, stubFetch(fixtureHtml))
  assert.equal(one.length, 1)
  const all = await searchPinterestPins('gatos', 50, stubFetch(fixtureHtml))
  assert.equal(all.length, 2)
  await assert.rejects(() => searchPinterestPins('   ', 12, stubFetch(fixtureHtml)), /Debes indicar/)
  await assert.rejects(() => searchPinterestPins('gatos', 12, stubFetch('', 403)), /HTTP 403/)
})

test('searchPinterestDirect: usa el motor propio y devuelve la forma LempiPinterestResult', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = stubFetch(fixtureHtml)
  try {
    const results = await searchPinterestDirect('gatos', 5)
    assert.equal(results.length, 2)
    assert.equal(results[0].download, 'https://i.pinimg.com/originals/45/4a/e5/454ae589a2b28da5307472c756b73b64.jpg')
    assert.equal(results[0].url, `https://www.pinterest.com/pin/${PIN_A}/`)
    assert.equal(results[0].type, 'image')
    assert.equal(results[0].likes, '')
  } finally {
    globalThis.fetch = originalFetch
  }
})
