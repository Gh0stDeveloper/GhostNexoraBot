import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Contener cualquier estado que los servicios creen al importarse.
const testRoot = mkdtempSync(join(tmpdir(), 'youtube-download-test-'))
process.env.DATA_DIR = join(testRoot, 'data')

// Archivo de cookies falso: solo importa que exista para que
// cookieArgsFor('youtube') lo pase a yt-dlp; el yt-dlp falso no lo lee.
const fakeCookies = join(testRoot, 'cookies.txt')
writeFileSync(fakeCookies, '# Netscape HTTP Cookie File\n')
process.env.YTDLP_COOKIES_FILE = fakeCookies

const fakesDir = join(testRoot, 'fakes')
const logPath = join(testRoot, 'yt-dlp.log')
const modePath = join(testRoot, 'mode.txt')
writeFileSync(modePath, 'cookies-player-fail')

mkdirSync(fakesDir, { recursive: true })
const fakeYtDlp = join(fakesDir, 'yt-dlp')
writeFileSync(fakeYtDlp, `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_YTDLP_LOG"
mode=$(cat "$FAKE_YTDLP_MODE")
out=""
prev=""
has_cookies=0
has_ejs=0
for a in "$@"; do
  if [ "$prev" = "--output" ]; then out="$a"; fi
  if [ "$a" = "--cookies" ]; then has_cookies=1; fi
  if [ "$a" = "--remote-components" ]; then has_ejs=1; fi
  prev="$a"
done

if [ "$mode" = "ejs-unsupported" ] && [ "$has_ejs" = "1" ]; then
  echo "yt-dlp: error: no such option: --remote-components" >&2
  exit 2
fi
if [ "$mode" = "all-player-fail" ]; then
  echo "ERROR: [youtube] J2X5mJ3HDYE: Failed to extract any player response" >&2
  exit 1
fi
if [ "$has_cookies" = "1" ]; then
  echo "ERROR: [youtube] J2X5mJ3HDYE: Failed to extract any player response" >&2
  exit 1
fi
file=$(printf '%s' "$out" | sed 's/%(title).80s/fake-title/g; s/%(id)s/J2X5mJ3HDYE/g; s/%(ext)s/mp3/g')
printf 'fake-mp3-bytes' > "$file"
exit 0
`)
chmodSync(fakeYtDlp, 0o755)
process.env.PATH = `${fakesDir}:${process.env.PATH}`
process.env.FAKE_YTDLP_LOG = logPath
process.env.FAKE_YTDLP_MODE = modePath

const { downloadMp3 } = await import('../dist/services/local-downloads/youtube.js')
const { classifyDownloadError } = await import('../dist/services/local-downloads/shared.js')

const URL = 'https://www.youtube.com/watch?v=J2X5mJ3HDYE'
const PLAYER_ERROR = new Error(
  'Command failed with exit code 1: yt-dlp — ERROR: [youtube] J2X5mJ3HDYE: Failed to extract any player response; please report this issue on https://github.com/yt-dlp/yt-dlp/issues',
)

function resetFake(mode) {
  writeFileSync(modePath, mode)
  writeFileSync(logPath, '')
}

function calls() {
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean)
}

test('clasificador: player response con cookies va en claro, sin traceback', () => {
  const classified = classifyDownloadError(PLAYER_ERROR, 'youtube', true)
  assert.equal(classified.kind, 'blocked')
  assert.match(classified.message, /bloqueada por YouTube/i)
  assert.match(classified.message, /\.cookies youtube/)
  assert.doesNotMatch(classified.message, /Failed to extract any player response/)
  assert.doesNotMatch(classified.message, /Command failed/)
  assert.match(classified.detail, /Failed to extract any player response/)
})

test('clasificador: player response sin cookies pide subirlas', () => {
  const classified = classifyDownloadError(PLAYER_ERROR, 'youtube', false)
  assert.equal(classified.kind, 'missing-cookies')
  assert.match(classified.message, /Faltan las cookies de YouTube/)
  assert.doesNotMatch(classified.message, /Failed to extract any player response/)
})

test('downloadMp3: si la sesión es rechazada, reintenta sin cookies con EJS', async () => {
  resetFake('cookies-player-fail')
  const tempDir = mkdtempSync(join(tmpdir(), 'youtube-mp3-retry-'))
  const result = await downloadMp3(URL, tempDir)

  assert.equal(result.provider, 'yt-dlp (sin cookies)')
  assert.equal(result.cookiesUsed, false)
  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].kind, 'audio')

  const invocations = calls()
  assert.equal(invocations.length, 2)
  assert.match(invocations[0], /--cookies/)
  assert.match(invocations[0], /--remote-components ejs:github/)
  assert.doesNotMatch(invocations[1], /--cookies/)
  assert.match(invocations[1], /--remote-components ejs:github/)
  assert.doesNotMatch(invocations[0], /--no-warnings/)
})

test('downloadMp3: un yt-dlp sin --remote-components cae a intentos sin EJS', async () => {
  resetFake('ejs-unsupported')
  const tempDir = mkdtempSync(join(tmpdir(), 'youtube-mp3-no-ejs-'))
  const result = await downloadMp3(URL, tempDir)

  assert.equal(result.provider, 'yt-dlp (sin cookies)')
  const invocations = calls()
  assert.equal(invocations.length, 3)
  assert.match(invocations[0], /--remote-components ejs:github/)
  assert.doesNotMatch(invocations[1], /--remote-components/)
  assert.match(invocations[1], /--cookies/)
  assert.doesNotMatch(invocations[2], /--remote-components/)
  assert.doesNotMatch(invocations[2], /--cookies/)
})

test('downloadMp3: si todos los intentos fallan, el mensaje sigue en claro', async () => {
  resetFake('all-player-fail')
  const tempDir = mkdtempSync(join(tmpdir(), 'youtube-mp3-all-fail-'))
  await assert.rejects(downloadMp3(URL, tempDir), (error) => {
    assert.match(error.message, /bloqueada por YouTube/i)
    assert.match(error.message, /\.cookies youtube/)
    assert.doesNotMatch(error.message, /Failed to extract any player response/)
    assert.doesNotMatch(error.message, /Command failed/)
    assert.match(error.detail, /Failed to extract any player response/)
    assert.match(error.detail, /sin cookies/)
    return true
  })
  assert.equal(calls().length, 4)
})
