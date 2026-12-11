import type { WASocket } from 'baileys'

/**
 * Reviewed low-level WhatsApp relay boundary.
 *
 * Raw relayMessage access is centralized here so compatibility bridges can use
 * it without spreading Baileys raw transport calls through routers/adapters.
 */
export async function relayWhatsAppMessage(
  socket: Pick<WASocket, 'relayMessage'>,
  jid: string,
  content: unknown,
  // Baileys 7.x desestructura el 3er parámetro de relayMessage SIN valor
  // por defecto: llamarlo sin opciones lanza
  // `TypeError: Cannot destructure property 'messageId' of 'undefined'`
  // antes de enviar nada. El `{}` por defecto evita que ningún llamador
  // vuelva a caer en eso (así murió la reacción con sticker: el único
  // llamador sin opciones era sticker-reaction).
  relayOptions: unknown = {},
) {
  return socket.relayMessage(jid, content as never, relayOptions as never)
}
