// Regression: minershop carousel cards carried 3 buttons but WhatsApp admits
// max 2 per carousel card; the repeated third button was collected into an
// extra navigation card with duplicates. Cards now carry 2 buttons and
// overflow buttons are deduped by type + target.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dedupeCarouselOverflowButtons } from '../dist/platform/whatsapp/interactive.js'

const miner = { type: 'reply', text: '⛏️ Mis mineros', id: '.miner' }
const overflow = [miner, { ...miner }, { ...miner }, { ...miner }]
assert.deepEqual(dedupeCarouselOverflowButtons(overflow), [miner], 'identical overflow buttons collapse to one')

const mixed = [
  { type: 'reply', text: 'A', id: '.a' },
  { type: 'url', text: 'Web', url: 'https://example.com' },
  { type: 'reply', text: 'A again', id: '.a' },
  { type: 'copy', text: 'Copy', code: '123' },
  { type: 'copy', text: 'Copy again', code: '123' },
]
assert.equal(dedupeCarouselOverflowButtons(mixed).length, 3, 'dedupe by type + target, keeps distinct buttons')

for (const file of ['minershop-style-v13.ts', 'minershop-v11.ts']) {
  const src = readFileSync(new URL(`../src/commands/${file}`, import.meta.url), 'utf8')
  const cardButtons = src.match(/buttons: \[([\s\S]*?)\]/)?.[1] ?? ''
  const count = (cardButtons.match(/type: 'reply'/g) ?? []).length
  assert.equal(count, 2, `${file}: carousel card must carry exactly 2 buttons`)
  assert.ok(!cardButtons.includes('Mi saldo'), `${file}: balance button removed (balance is in carousel body)`)
}
console.log('minershop carousel buttons smoke ok')
