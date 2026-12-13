import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readdirSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// La economía se instancia al importar los servicios: se contiene en un
// DATA_DIR temporal para no tocar la DB real (mismo patrón que
// test-sticker-reaction-relay.mjs).
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'instagram-carousel-test-'))

// Cookies guardadas presentes (como en la VPS): la ruta de video debe
// reintentar sin ellas cuando Instagram rechaza la sesión.
const cookiesDir = mkdtempSync(join(tmpdir(), 'instagram-carousel-cookies-'))
const cookiesPath = join(cookiesDir, 'cookies.txt')
writeFileSync(cookiesPath, '# Netscape HTTP Cookie File\n.instagram.com\tTRUE\t/\tTRUE\t1893456000\tsessionid\tfake\n')
process.env.YTDLP_COOKIES_FILE = cookiesPath

const { extractCarouselImageUrls, downloadCarouselImages } = await import(
  '../dist/services/local-downloads/instagram-carousel.js'
)
const { downloadFromUrl } = await import('../dist/services/local-downloads/instagram.js')
const { classifyDownloadError } = await import('../dist/services/local-downloads/shared.js')

// ---------------------------------------------------------------------------
// Fixture: la forma SJS real de la página del post
// (`xig_polaris_media.if_not_gated_logged_out.carousel_media`, cada hijo
// con `image_versions2.candidates`), verificada en vivo 2026-12-11 con el
// post DgpvE8tEd7c (10 imágenes). Los candidatos reales solo traen `url`
// (sin width/height) y el primero es el original a tamaño completo.
// ---------------------------------------------------------------------------

function mediaWithChildren(childUrls) {
  return {
    __typename: 'XIGPolarisCarouselMedia',
    pk: '4046972788413685468',
    code: 'DgpvE8tEd7c',
    if_not_gated_logged_out: {
      __typename: 'XIGPolarisCarouselMedia',
      carousel_media: childUrls.map((urls, i) => ({
        __typename: 'XIGPolarisImageMedia',
        pk: `404697256985977408${i}`,
        image_versions2: { candidates: urls.map((url) => ({ url })) },
      })),
      image_versions2: { candidates: [{ url: childUrls[0][0] }] },
      seo_original_audio: null,
    },
  }
}

function sjsHtml(media) {
  const payload = {
    require: [
      [
        'RelayPrefetchedStreamCache',
        'next',
        [],
        ['adp_PolarisLoggedOutDesktopWWWPostRootContentQueryRelayPreloader_x', { __bbox: { complete: true, result: { data: { xig_polaris_media: media } } } }],
      ],
    ],
  }
  return `<html><head><script type="application/json" nonce="f8mLmN6z" data-content-len="1" data-sjs>${JSON.stringify(payload)}</script></head></html>`
}

// El otro formato de dump: con curl_cffi (impersonación) yt-dlp llama la
// API GraphQL y el dump es JSON puro, sin etiquetas SJS (caso del VPS,
// probado en vivo 2026-12-11: el parser solo-SJS devolvía [] ahí).
function graphqlDump(media) {
  return JSON.stringify({ data: { xig_polaris_media: media } })
}

test('parser: extrae las 10 imágenes del carrusel en orden', () => {
  const urls = Array.from({ length: 10 }, (_, i) => [`https://scontent.example/i${i}.webp`])
  const found = extractCarouselImageUrls(sjsHtml(mediaWithChildren(urls)))
  assert.equal(found.length, 10)
  assert.deepEqual(found, urls.map(([u]) => u))
})

test('parser: con dimensiones elige la variante de mayor área', () => {
  const media = {
    if_not_gated_logged_out: {
      carousel_media: [
        {
          image_versions2: {
            candidates: [
              { url: 'https://scontent.example/small.webp', width: 100, height: 100 },
              { url: 'https://scontent.example/big.webp', width: 1080, height: 1350 },
            ],
          },
        },
      ],
    },
  }
  assert.deepEqual(extractCarouselImageUrls(sjsHtml(media)), ['https://scontent.example/big.webp'])
})

test('parser: sin carousel_media usa image_versions2 del propio post', () => {
  const media = {
    if_not_gated_logged_out: {
      image_versions2: { candidates: [{ url: 'https://scontent.example/single.webp' }] },
    },
  }
  assert.deepEqual(extractCarouselImageUrls(sjsHtml(media)), ['https://scontent.example/single.webp'])
})

test('parser: sin datos devuelve [] y nunca lanza', () => {
  assert.deepEqual(extractCarouselImageUrls('<html><body>sin json</body></html>'), [])
  assert.deepEqual(extractCarouselImageUrls(''), [])
  assert.deepEqual(
    extractCarouselImageUrls('<script type="application/json" data-sjs>{esto no es json</script>'),
    [],
  )
  // Bloque válido pero sin xig_polaris_media.
  assert.deepEqual(extractCarouselImageUrls(sjsHtml({ __typename: 'OtraCosa' })), [])
})

test('parser: sin if_not_gated_logged_out usa el propio media', () => {
  const media = {
    carousel_media: [
      { image_versions2: { candidates: [{ url: 'https://scontent.example/direct.webp' }] } },
    ],
  }
  assert.deepEqual(extractCarouselImageUrls(sjsHtml(media)), ['https://scontent.example/direct.webp'])
})

test('parser: deduplica URLs repetidas', () => {
  const media = mediaWithChildren([
    ['https://scontent.example/same.webp'],
    ['https://scontent.example/same.webp'],
  ])
  assert.deepEqual(extractCarouselImageUrls(sjsHtml(media)), ['https://scontent.example/same.webp'])
})

test('parser: dump GraphQL en JSON puro (sin SJS) extrae las 10 imágenes', () => {
  const urls = Array.from({ length: 10 }, (_, i) => [`https://scontent.example/g${i}.webp`])
  const found = extractCarouselImageUrls(graphqlDump(mediaWithChildren(urls)))
  assert.equal(found.length, 10)
  assert.deepEqual(found, urls.map(([u]) => u))
})

test('parser: JSON puro sin xig_polaris_media devuelve []', () => {
  assert.deepEqual(extractCarouselImageUrls(JSON.stringify({ data: { otra: 'cosa' } })), [])
  assert.deepEqual(extractCarouselImageUrls('{"esto no cierra'), [])
})

// ---------------------------------------------------------------------------
// Clasificador: el fallo de carrusel ya no muestra el traceback crudo
// ---------------------------------------------------------------------------

const COMBINED_CAROUSEL_ERROR = new Error(
  'Instagram: gallery-dl falló (Command failed with exit code 1: gallery-dl — [instagram][error] An unexpected error occurred: JSONDecodeError - Expecting value: line 1 column 1 (char 0). Please run gallery-dl again with the --verbose flag) y el reintento con yt-dlp también (Command failed with exit code 1: yt-dlp — ERROR: [Instagram] DgpvE8tEd7c: Failed to parse JSON (caused by JSONDecodeError("Expecting value in \'<!DOCTYPE \': line 1 column 1 (char 0)")).',
)

test('clasificador: JSONDecodeError/Failed to parse JSON ya no muestran el traceback', () => {
  const classified = classifyDownloadError(COMBINED_CAROUSEL_ERROR, 'instagram', true)
  assert.match(classified.message, /carrusel/i)
  assert.doesNotMatch(classified.message, /JSONDecodeError/)
  assert.doesNotMatch(classified.message, /Command failed/)
  assert.doesNotMatch(classified.message, /<!DOCTYPE/)
  // El detalle técnico se conserva para el log, no para el usuario.
  assert.match(classified.detail, /JSONDecodeError/)
})

test('clasificador: "No video formats found" también va en claro', () => {
  const classified = classifyDownloadError(
    new Error('Command failed with exit code 1: yt-dlp — ERROR: [Instagram] DgpvE8tEd7c: No video formats found!'),
    'instagram',
    true,
  )
  assert.match(classified.message, /carrusel/i)
  assert.doesNotMatch(classified.message, /No video formats found/)
  assert.doesNotMatch(classified.message, /Command failed/)
})

test('clasificador: el diagnóstico del carrusel va al detalle, no al usuario', () => {
  const combined = new Error(
    'Instagram: gallery-dl falló (Command failed with exit code 1: gallery-dl — JSONDecodeError) y el reintento con yt-dlp también (Command failed with exit code 1: yt-dlp — ERROR: [Instagram] DgpvE8tEd7c: No video formats found!). Carrusel: Instagram: no se encontraron imágenes del carrusel en la página del post. Diagnóstico: yt-dlp exit=1 stderr="ERROR: [Instagram] DgpvE8tEd7c: No video formats found!"; dumps: DgpvE8tEd7c.dump 336123B sjs=0 json=sí xig=sí urls=0',
  )
  const classified = classifyDownloadError(combined, 'instagram', true)
  assert.match(classified.message, /carrusel/i)
  assert.doesNotMatch(classified.message, /Diagnóstico/)
  assert.doesNotMatch(classified.message, /\.dump/)
  assert.match(classified.detail, /Diagnóstico: yt-dlp exit=1/)
  assert.match(classified.detail, /\.dump 336123B sjs=0 json=sí xig=sí urls=0/)
})

test('clasificador: un reel con Failed to parse JSON NO se reporta como carrusel', () => {
  // Caso real 2026-12-13: tres reels de video fallaron con el mensaje de
  // carrusel porque la sesión guardada estaba rechazada.
  const classified = classifyDownloadError(
    new Error('Command failed with exit code 1: yt-dlp — ERROR: [Instagram] DeUGEl6s7rE: Failed to parse JSON (caused by JSONDecodeError("Expecting value in \'<!DOCTYPE \': line 1 column 1 (char 0)")).'),
    'instagram',
    true,
    { contentType: 'video' },
  )
  assert.doesNotMatch(classified.message, /carrusel/i)
  assert.match(classified.message, /video de Instagram/i)
  assert.doesNotMatch(classified.message, /JSONDecodeError/)
  assert.match(classified.detail, /JSONDecodeError/)
})

test('clasificador: un fallo de login sin cookies sigue pidiendo las cookies', () => {
  const classified = classifyDownloadError(new Error('Login required'), 'instagram', false)
  assert.match(classified.message, /Faltan las cookies de Instagram/)
})

// ---------------------------------------------------------------------------
// Regresión end-to-end de downloadFromUrl con herramientas falsas en PATH
// ---------------------------------------------------------------------------

const fakesDir = mkdtempSync(join(tmpdir(), 'instagram-carousel-fakes-'))
const fixturePath = join(fakesDir, 'fixture.html')
const fixture2Path = join(fakesDir, 'fixture2.dump')

function writeFake(name, body) {
  const file = join(fakesDir, name)
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
}

// gallery-dl siempre falla como en el caso real (sesión rechazada).
writeFake('gallery-dl', `echo "[instagram][error] An unexpected error occurred: JSONDecodeError - Expecting value: line 1 column 1 (char 0)" >&2
exit 1`)

// yt-dlp falso: para el carrusel DgpvE8tEd7c falla con "No video formats
// found!" y, con --write-pages, escribe el .dump con la fixture; para un
// reel escribe un mp4 en el --output y sale 0.
writeFake('yt-dlp', `out=""
write_pages=0
prev=""
last=""
for a in "$@"; do
  if [ "$prev" = "--output" ]; then out="$a"; fi
  if [ "$a" = "--write-pages" ]; then write_pages=1; fi
  prev="$a"
  last="$a"
done
has_cookies=0
for a in "$@"; do
  if [ "$a" = "--cookies" ]; then has_cookies=1; fi
done
case "$last" in
  *DeUGEl6s7rE*)
    if [ "$has_cookies" = "1" ]; then
      echo "ERROR: [Instagram] DeUGEl6s7rE: Failed to parse JSON (caused by JSONDecodeError)" >&2
      exit 1
    fi
    file=$(printf '%s' "$out" | sed 's/%(id)s/abc123/g; s/%(ext)s/mp4/g')
    printf 'fake-mp4-bytes' > "$file"
    exit 0
    ;;
  *DgpvE8tEd7c*)
    if [ "$write_pages" = "1" ]; then
      cat "$FIXTURE_PATH" > "$PWD/DgpvE8tEd7c_https_-_www.instagram.com_p_DgpvE8tEd7c.dump"
      if [ -n "$FIXTURE2_PATH" ]; then
        cat "$FIXTURE2_PATH" > "$PWD/segundo.dump"
      fi
    fi
    echo "ERROR: [Instagram] DgpvE8tEd7c: No video formats found!" >&2
    exit 1
    ;;
esac
file=$(printf '%s' "$out" | sed 's/%(id)s/abc123/g; s/%(ext)s/mp4/g')
printf 'fake-mp4-bytes' > "$file"
exit 0`)

// ffprobe falso: el video ya es H.264 + AAC, así que no hay transcode.
writeFake('ffprobe', `printf '{"streams":[{"codec_type":"video","codec_name":"h264"},{"codec_type":"audio","codec_name":"aac"}]}'`)

process.env.PATH = `${fakesDir}:${process.env.PATH}`
process.env.FIXTURE_PATH = fixturePath

// Servidor local con las 10 imágenes del carrusel (sin red externa).
const imageBytes = Buffer.from('fake-webp-bytes')
const server = createServer((req, res) => {
  if (/^\/img\d+\.webp$/.test(req.url ?? '')) {
    res.writeHead(200, { 'content-type': 'image/webp', 'content-length': imageBytes.length })
    res.end(imageBytes)
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const carouselUrls = Array.from({ length: 10 }, (_, i) => [`http://127.0.0.1:${port}/img${i}.webp`])
writeFileSync(fixturePath, sjsHtml(mediaWithChildren(carouselUrls)))

test('downloadFromUrl: el carrusel cae al fallback y descarga las 10 imágenes', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'instagram-carousel-e2e-'))
  const result = await downloadFromUrl('https://www.instagram.com/p/DgpvE8tEd7c/', tempDir)
  assert.equal(result.type, 'post')
  assert.equal(result.fallbackUsed, true)
  assert.equal(result.provider, 'gallery-dl→yt-dlp→carousel-images')
  assert.equal(result.files.length, 10)
  assert.ok(result.files.every((file) => file.kind === 'image'))
  assert.deepEqual(
    result.files.map((file) => file.fileName),
    Array.from({ length: 10 }, (_, i) => `DgpvE8tEd7c_${String(i + 1).padStart(2, '0')}.webp`),
  )
  // Los .dump se limpian: no quedan como archivos producidos.
  assert.ok(!readdirSync(tempDir).some((name) => name.endsWith('.dump')))
  assert.ok(result.files.every((file) => existsSync(file.filePath)))
})

test('downloadFromUrl: un video sigue por yt-dlp sin tocar el fallback', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'instagram-carousel-video-'))
  const result = await downloadFromUrl('https://www.instagram.com/reel/DgAAAAAAAAB/', tempDir)
  assert.equal(result.type, 'video')
  assert.equal(result.fallbackUsed, false)
  assert.equal(result.provider, 'yt-dlp')
  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].kind, 'video')
})

test('downloadFromUrl: reel con cookies rechazadas reintenta sin cookies y baja el video', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'instagram-reel-cookies-'))
  const result = await downloadFromUrl('https://www.instagram.com/reel/DeUGEl6s7rE/', tempDir)
  assert.equal(result.type, 'video')
  assert.equal(result.fallbackUsed, true)
  assert.equal(result.provider, 'yt-dlp-sin-cookies')
  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].kind, 'video')
})

test('downloadCarouselImages directo: mezcla dump SJS + dump GraphQL con dedupe', async () => {
  // Primer dump (página HTML/SJS): imágenes 0-4. Segundo dump (GraphQL
  // JSON puro): imágenes 5-9 más una repetida de la 0. Entre los dos
  // deben salir las 10, sin duplicar.
  writeFileSync(fixturePath, sjsHtml(mediaWithChildren(carouselUrls.slice(0, 5))))
  writeFileSync(
    fixture2Path,
    graphqlDump(mediaWithChildren([...carouselUrls.slice(5), carouselUrls[0]])),
  )
  process.env.FIXTURE2_PATH = fixture2Path
  try {
    const tempDir = mkdtempSync(join(tmpdir(), 'instagram-carousel-mix-'))
    const files = await downloadCarouselImages('https://www.instagram.com/p/DgpvE8tEd7c/', tempDir)
    assert.equal(files.length, 10)
    assert.ok(!readdirSync(tempDir).some((name) => name.endsWith('.dump')))
  } finally {
    delete process.env.FIXTURE2_PATH
  }
})

test('downloadCarouselImages directo: sin datos lanza en claro con diagnóstico', async () => {
  // Fixture vacía: el dump no trae carrusel.
  writeFileSync(fixturePath, '<html><body>sin json</body></html>')
  const tempDir = mkdtempSync(join(tmpdir(), 'instagram-carousel-nodata-'))
  await assert.rejects(
    downloadCarouselImages('https://www.instagram.com/p/DgpvE8tEd7c/', tempDir),
    (error) => {
      assert.match(error.message, /no se encontraron imágenes del carrusel/i)
      // El diagnóstico dice el paso que murió: salida de yt-dlp e
      // inventario de dumps con tamaño y resultado del parseo.
      assert.match(error.message, /Diagnóstico: yt-dlp exit=1/)
      assert.match(error.message, /No video formats found/)
      assert.match(error.message, /\.dump \d+B sjs=0 json=no xig=no urls=0/)
      return true
    },
  )
})

after(() => server.close())
