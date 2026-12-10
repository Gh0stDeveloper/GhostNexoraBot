import type { NormalizedUi } from '@ghostnexora/platform-contracts'

// Tarjeta del código de vinculación (.subbot pair). Módulo puro, sin
// dependencias de runtime, para poder testear la construcción sin WhatsApp.
//
// DETALLE CRÍTICO: el botón copia el código CRUDO, sin guiones — WhatsApp
// espera los 8 caracteres tal cual para vincular por número de teléfono; si
// se copiara con guion, al pegar fallaría. El guion solo existe para mostrar
// el código bonito en el cuerpo del mensaje.
export function formatPairCode(code: string): string {
  return code.match(/.{1,4}/g)?.join('-') ?? code
}

export function buildSubbotPairCard(code: string, instanceId: number, prefix: string): NormalizedUi {
  return {
    kind: 'card',
    title: '🔗 CÓDIGO DE SUBBOT',
    body: [
      `*${formatPairCode(code)}*`,
      '',
      'En el WhatsApp que quieres convertir en subbot:',
      '*Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono.*',
      '',
      `El código es temporal y pertenece únicamente a tu instancia #${instanceId}.`,
      'El estado pasará a *online* solo cuando WhatsApp confirme la conexión.',
      `Si WhatsApp rechaza el código, usa *${prefix}subbot qr*.`,
    ].join('\n'),
    footer: 'Ghost Developer / Nexora',
    buttons: [{ kind: 'copy', label: '📋 Copiar código', value: code }],
  }
}

// Texto plano de siempre: fallback si la tarjeta interactiva falla, para
// que el código nunca se pierda.
export function buildSubbotPairText(code: string, instanceId: number, prefix: string): string {
  return [
    '🔗 *CÓDIGO DE SUBBOT*',
    '',
    `*${formatPairCode(code)}*`,
    '',
    'En el WhatsApp que quieres convertir en subbot:',
    '*Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono.*',
    '',
    `El código es temporal y pertenece únicamente a tu instancia #${instanceId}.`,
    'El estado pasará a *online* solo cuando WhatsApp confirme la conexión.',
    `Si WhatsApp rechaza el código, usa *${prefix}subbot qr*.`,
  ].join('\n')
}
