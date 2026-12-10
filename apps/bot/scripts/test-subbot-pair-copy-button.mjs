import test from 'node:test'
import assert from 'node:assert/strict'
import { nativeButton } from '../dist/platform/whatsapp/interactive.js'
import { interactiveButtonsToText, planInteractiveCard } from '../dist/platform/whatsapp/ui-compat.js'
import { buildSubbotPairCard, buildSubbotPairText, formatPairCode } from '../dist/commands/subbot-pair-card.js'
import { normalizedUiToText } from '../../../packages/platform-contracts/dist/index.js'

// El código de vinculación que devuelve WhatsApp son 8 caracteres.
// El botón debe copiarlo CRUDO (sin guiones); el guion solo es cosmético.
const RAW = 'AB12CD34'
const PRETTY = 'AB12-CD34'
const copyButton = { type: 'copy', text: '📋 Copiar código', code: RAW }

test('botón copy se mapea a cta_copy con copy_code igual al código crudo', () => {
  const mapped = nativeButton(copyButton)
  assert.equal(mapped.name, 'cta_copy')
  const params = JSON.parse(mapped.buttonParamsJson)
  assert.equal(params.display_text, '📋 Copiar código')
  assert.equal(params.copy_code, RAW)
  assert.ok(!params.copy_code.includes('-'), 'copy_code no debe llevar guiones')
})

test('planInteractiveCard con un botón copy → native-flow', () => {
  const plan = planInteractiveCard([copyButton])
  assert.equal(plan.mode, 'native-flow')
  assert.equal(plan.buttons.length, 1)
})

test('fallback textual incluye el código crudo', () => {
  const lines = interactiveButtonsToText([copyButton])
  assert.ok(lines.some((line) => line.includes(RAW)), `líneas: ${lines.join(' | ')}`)
  const card = buildSubbotPairCard(RAW, 7, '.')
  const text = normalizedUiToText(card)
  assert.ok(text.includes(RAW), 'el texto de fallback debe traer el código para copiar/pegar a mano')
  assert.ok(text.includes(PRETTY), 'el texto de fallback debe mostrar el código formateado')
})

test('la tarjeta del pair copia el crudo y muestra el formateado', () => {
  const card = buildSubbotPairCard(RAW, 7, '.')
  assert.equal(card.kind, 'card')
  assert.equal(card.title, '🔗 CÓDIGO DE SUBBOT')
  assert.ok(card.body.includes(`*${PRETTY}*`), 'el cuerpo muestra el código con guion')
  assert.ok(!card.body.includes(RAW), 'el cuerpo no debe mostrar el código crudo')
  assert.equal(card.buttons.length, 1)
  const button = card.buttons[0]
  assert.equal(button.kind, 'copy')
  assert.equal(button.label, '📋 Copiar código')
  assert.equal(button.value, RAW)
})

test('el texto plano de fallback es el mensaje de siempre', () => {
  const text = buildSubbotPairText(RAW, 7, '.')
  assert.ok(text.startsWith('🔗 *CÓDIGO DE SUBBOT*'))
  assert.ok(text.includes(`*${PRETTY}*`))
  assert.ok(text.includes('Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono'))
  assert.ok(text.includes('instancia #7'))
  assert.ok(text.includes('.subbot qr'))
})

test('formatPairCode agrupa de 4 en 4 y no toca códigos cortos', () => {
  assert.equal(formatPairCode('ABCDEFGH'), 'ABCD-EFGH')
  assert.equal(formatPairCode('ABC'), 'ABC')
})

test('los botones reply y url siguen mapeando igual (regresión)', () => {
  const reply = nativeButton({ type: 'reply', text: 'Sí', id: 'yes' })
  assert.equal(reply.name, 'quick_reply')
  assert.deepEqual(JSON.parse(reply.buttonParamsJson), { display_text: 'Sí', id: 'yes' })
  const url = nativeButton({ type: 'url', text: 'Ver', url: 'https://example.com' })
  assert.equal(url.name, 'cta_url')
  assert.equal(JSON.parse(url.buttonParamsJson).url, 'https://example.com')
})
