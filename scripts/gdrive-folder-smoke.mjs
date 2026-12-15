#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const {
  parseGoogleDriveLink,
  parseGoogleDriveFolderHtml,
  formatGoogleDriveFolderList,
  rememberGoogleDriveSelection,
  peekGoogleDriveSelection,
  clearGoogleDriveSelection,
} = await import('../apps/bot/dist/services/gdrive-folder.js')

// Enlaces de carpeta: app móvil, web y cuenta múltiple.
assert.deepEqual(
  parseGoogleDriveLink('https://drive.google.com/drive/mobile/folders/1BNbzmDD6kARC2gkOUmcUgRBBxqbvpgXs?usp=sharing'),
  { kind: 'folder', id: '1BNbzmDD6kARC2gkOUmcUgRBBxqbvpgXs' },
)
assert.deepEqual(
  parseGoogleDriveLink('https://drive.google.com/drive/folders/ABC123_-xyz?usp=drive_link'),
  { kind: 'folder', id: 'ABC123_-xyz' },
)
assert.deepEqual(
  parseGoogleDriveLink('https://drive.google.com/drive/u/0/folders/ABC123'),
  { kind: 'folder', id: 'ABC123' },
)
assert.deepEqual(
  parseGoogleDriveLink('https://drive.google.com/embeddedfolderview?id=ABC123#list'),
  { kind: 'folder', id: 'ABC123' },
)

// Enlaces de archivo directo: se comportan como siempre.
assert.deepEqual(
  parseGoogleDriveLink('https://drive.google.com/file/d/FILE123/view?usp=sharing'),
  { kind: 'file', id: 'FILE123' },
)
assert.deepEqual(
  parseGoogleDriveLink('https://drive.google.com/open?id=FILE123'),
  { kind: 'file', id: 'FILE123' },
)
assert.deepEqual(
  parseGoogleDriveLink('https://docs.google.com/document/d/DOC123/edit'),
  { kind: 'file', id: 'DOC123' },
)
// Enlaces directos de descarga de drive.usercontent.google.com.
assert.deepEqual(
  parseGoogleDriveLink('https://drive.usercontent.google.com/uc?id=FILE123&export=download'),
  { kind: 'file', id: 'FILE123' },
)
assert.deepEqual(
  parseGoogleDriveLink('https://drive.usercontent.google.com/download?id=FILE123&export=download&confirm=t'),
  { kind: 'file', id: 'FILE123' },
)
assert.deepEqual(
  parseGoogleDriveLink('https://drive.google.com/uc?id=FILE123&export=download'),
  { kind: 'file', id: 'FILE123' },
)
assert.equal(parseGoogleDriveLink('https://example.com/drive/folders/ABC123'), null)
assert.equal(parseGoogleDriveLink('no es una url'), null)

// HTML de embeddedfolderview con archivo, subcarpeta y duplicado.
const html = `
<div class="flip-entries">
  <div class="flip-entry" id="entry-FILE1">
    <div class="flip-entry-info">
      <a href="https://drive.google.com/file/d/FILE1/view?usp=drive_web" target="_blank">
        <div class="flip-entry-thumb"><img src="https://example.com/t.png"></div>
        <div class="flip-entry-title">pelicula.mp4</div>
      </a>
    </div>
  </div>
  <div class="flip-entry" id="entry-SUB1">
    <div class="flip-entry-info">
      <a href="https://drive.google.com/drive/folders/SUB1?usp=drive_web" target="_blank">
        <div class="flip-entry-title">Temporada 1</div>
      </a>
    </div>
  </div>
  <div class="flip-entry" id="entry-FILE1">
    <div class="flip-entry-info">
      <a href="https://drive.google.com/file/d/FILE1/view?usp=drive_web" target="_blank">
        <div class="flip-entry-title">pelicula.mp4</div>
      </a>
    </div>
  </div>
  <div class="flip-entry" id="entry-FILE2">
    <div class="flip-entry-info">
      <a href="https://drive.google.com/file/d/FILE2/view?usp=drive_web" target="_blank">
        <div class="flip-entry-title">  notas   finales.pdf </div>
      </a>
    </div>
  </div>
</div>`

const listing = parseGoogleDriveFolderHtml(html, 'ROOT1')
assert.equal(listing.truncated, false)
assert.deepEqual(listing.entries, [
  { id: 'FILE1', name: 'pelicula.mp4', kind: 'file' },
  { id: 'SUB1', name: 'Temporada 1', kind: 'folder' },
  { id: 'FILE2', name: 'notas finales.pdf', kind: 'file' },
])

const text = formatGoogleDriveFolderList(listing, '.')
assert.ok(text.includes('1. 📄 pelicula.mp4'), 'list must number files')
assert.ok(text.includes('2. 📁 Temporada 1/'), 'list must mark subfolders')
assert.ok(text.includes('3. 📄 notas finales.pdf'), 'list must number every entry')
assert.ok(text.includes('Responde solo con el *número*'), 'list must explain numeric reply')

// Selección pendiente aislada por chat + usuario + instancia.
const key = { chatId: '120363@g.us', sender: '521111@s.whatsapp.net' }
assert.equal(peekGoogleDriveSelection(key), null, 'no selection before listing a folder')
rememberGoogleDriveSelection(key, listing)
assert.deepEqual(peekGoogleDriveSelection(key), listing)
assert.equal(
  peekGoogleDriveSelection({ chatId: key.chatId, sender: '521222@s.whatsapp.net' }),
  null,
  'another user in the same chat must not inherit the selection',
)
assert.equal(
  peekGoogleDriveSelection({ instanceId: 7, chatId: key.chatId, sender: key.sender }),
  null,
  'a subbot instance must not inherit the main bot selection',
)
clearGoogleDriveSelection(key)
assert.equal(peekGoogleDriveSelection(key), null, 'cleared selection must be gone')

// Cableado: comando lista carpetas y el router consume el número suelto
// solo cuando hay selección activa.
const command = readFileSync('apps/bot/src/commands/resources.ts', 'utf8')
assert.ok(command.includes("link.kind === 'folder'"), 'gdrive must detect folder links')
assert.ok(command.includes('listGoogleDriveFolder(link.id)'), 'gdrive must list folder contents')
assert.ok(command.includes('handleGoogleDriveSelection({'), 'gdrive <número> fallback must exist')

const router = readFileSync('apps/bot/src/core/router.ts', 'utf8')
assert.ok(router.includes('handleGoogleDriveSelection({'), 'router must resolve bare numeric replies')
assert.ok(
  router.indexOf('handleGoogleDriveSelection({') < router.indexOf('relationshipResponse'),
  'numeric Drive selection must run inside the non-prefix branch',
)

console.log('gdrive folder smoke: OK')
