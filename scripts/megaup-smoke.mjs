#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { classifyMegaLink, parseMegaUpPage } = await import(
  '../apps/bot/dist/services/megaup.js'
)

const megaup = ['megaup', 'net'].join('.')
const megaNz = ['mega', 'nz'].join('.')
const megaIo = ['mega', 'io'].join('.')

// Clasificación: MegaUp no es MEGA.
assert.equal(classifyMegaLink('https://' + megaup + '/5xzn/archivo.rar'), 'megaup')
assert.equal(classifyMegaLink('https://download.' + megaup + '/?url=abc'), 'megaup')
assert.equal(classifyMegaLink('mira https://' + megaup + '/abc/x.zip porfa'), 'megaup')
assert.equal(classifyMegaLink('https://' + megaNz + '/file/abc#key'), 'mega')
assert.equal(classifyMegaLink('https://' + megaIo + '/'), 'mega')
assert.equal(classifyMegaLink('https://example.com/archivo.rar'), 'other')
assert.equal(classifyMegaLink('sin enlace'), 'other')

// Página real de MegaUp (estructura verificada 2026-12-17): el enlace
// directo ya viene en el script, con + y / en el token.
const html = [
  '<html><head><title>PWAA-SOJ-EUR-DecrTD-Ziperto.rar - MegaUp</title></head><body>',
  '<h2>PWAA-SOJ-EUR-DecrTD-Ziperto.rar</h2>',
  '<table><tr><th><strong>PWAA-SOJ-EUR-DecrTD-Ziperto.rar (648.82 MB)</strong></th></tr></table>',
  "<script>$('.download-timer').html(\"<a href='https://download." + megaup
    + "/?url=l9OwIz8mqd2LDNCTvf69KU262BEcwqIPDNMIkc18j6n/8M+pv5XLLF5EYYGnDWrCbK4SvhCxlHa2DwKnXPoiWFqt1rlEJJna6AYuhQ6Oy'>DOWNLOAD</a>\")</script>",
  '</body></html>',
].join('\n')
const page = parseMegaUpPage(html)
assert.equal(page.fileName, 'PWAA-SOJ-EUR-DecrTD-Ziperto.rar')
assert.equal(page.sizeBytes, Math.round(648.82 * 1024 * 1024))
assert.ok(page.directUrl.startsWith('https://download.' + megaup + '/?url=l9Ow'))
assert.ok(page.directUrl.includes('/8M+pv5X'), 'el token conserva / y +')

// Sin enlace directo: error claro, no un falso éxito.
assert.throws(
  () => parseMegaUpPage('<html><body><h2>x.rar</h2></body></html>'),
  /enlace público de descarga/,
)

// El comando ya no devuelve el enlace como si hubiera descargado.
const command = readFileSync('apps/bot/src/commands/media-dev-v6.ts', 'utf8')
assert.ok(command.includes('downloadMegaUp(input)'), '.mega debe descargar de verdad')
assert.ok(!command.includes("text: `☁️ *MEGA*"), '.mega no debe limitarse a repetir el enlace')
assert.ok(command.includes("ctx.t('mega.error.blocked')")
  || command.includes('mega.error.blocked'), 'error de bloqueo traducido')

// Textos en ambos idiomas y versión sincronizada.
for (const lang of ['es', 'en']) {
  const catalog = readFileSync(
    'apps/bot/src/i18n/locales/' + lang + '/extended.ts', 'utf8')
  for (const key of ['mega.usage', 'mega.started', 'mega.caption',
    'mega.error.invalid', 'mega.error.unsupported', 'mega.error.blocked',
    'mega.error.tooLarge']) {
    assert.ok(catalog.includes("'" + key + "'"), lang + ' falta ' + key)
  }
}
const rootPkg = JSON.parse(readFileSync('package.json', 'utf8'))
const botPkg = JSON.parse(readFileSync('apps/bot/package.json', 'utf8'))
assert.equal(rootPkg.version, botPkg.version, 'versiones root/bot sincronizadas')
assert.equal(rootPkg.version, '2.0.4')

console.log('megaup smoke: OK')
