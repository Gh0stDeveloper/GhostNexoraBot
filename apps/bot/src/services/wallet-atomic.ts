import { economy } from './economy.js'

// La atomicidad vive ahora en EconomyStore (applyAtomicWallet + transfer/
// purchase atómicos en economy.ts), así que cualquier entrypoint —main,
// subbot o Termux— queda cubierto sin monkey-patch. Estas funciones se
// conservan como delegación para los importadores existentes.

export function atomicTransfer(fromJid: string, toJid: string, amount: number) {
  return economy.transfer(fromJid, toJid, amount)
}

export function atomicPurchase(
  userJid: string,
  price: number,
  kind: string,
  durationMs: number,
  metadata?: Record<string, unknown>,
) {
  return economy.purchase(userJid, price, kind, durationMs, metadata)
}

/**
 * @deprecated EconomyStore.transfer/purchase ya son atómicos de forma
 * nativa; no hay bridge que instalar. Se mantiene como no-op porque
 * scripts/wallet-atomic-smoke.mjs aún lo importa. Eliminar junto con esa
 * referencia.
 */
