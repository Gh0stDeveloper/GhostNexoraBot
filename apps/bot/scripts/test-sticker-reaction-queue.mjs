import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createStickerReactionQueue, shuffleCycle } from '../dist/services/sticker-reaction-queue.js'

// Azar determinista para que el test no sea flaky.
function seededRandom(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pool6 = [
  { kind: 'webp', id: 1 },
  { kind: 'webp', id: 2 },
  { kind: 'lottie', id: 10 },
  { kind: 'webp', id: 3 },
  { kind: 'lottie', id: 11 },
  { kind: 'webp', id: 4 },
]
const key = (entry) => `${entry.kind}:${entry.id}`

test('shuffleCycle cubre todo el pool exactamente una vez', () => {
  for (let seed = 1; seed <= 50; seed++) {
    const cycle = shuffleCycle(pool6, null, seededRandom(seed))
    assert.equal(cycle.length, pool6.length)
    assert.deepEqual(new Set(cycle.map(key)), new Set(pool6.map(key)))
  }
})

test('shuffleCycle nunca empieza con el último sticker usado (N > 1)', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const last = pool6[seed % pool6.length]
    const cycle = shuffleCycle(pool6, key(last), seededRandom(seed))
    assert.notEqual(key(cycle[0]), key(last))
  }
})

test('la bolsa recorre el ciclo completo sin repetidos y el nuevo ciclo no repite el último', () => {
  const db = new DatabaseSync(':memory:')
  const queue = createStickerReactionQueue(db)
  const firstCycle = []
  for (let i = 0; i < pool6.length; i++) firstCycle.push(queue.next(pool6))
  assert.equal(firstCycle.length, pool6.length)
  assert.deepEqual(new Set(firstCycle.map(key)), new Set(pool6.map(key)))
  // Bolsa agotada: el siguiente ciclo arranca con otro sticker distinto al último.
  const nextFirst = queue.next(pool6)
  assert.notEqual(key(nextFirst), key(firstCycle[firstCycle.length - 1]))
  const rest = [nextFirst]
  for (let i = 1; i < pool6.length; i++) rest.push(queue.next(pool6))
  assert.deepEqual(new Set(rest.map(key)), new Set(pool6.map(key)))
  db.close()
})

test('la bolsa se reconstruye cuando cambia el pool', () => {
  const db = new DatabaseSync(':memory:')
  const queue = createStickerReactionQueue(db)
  for (let i = 0; i < pool6.length; i++) queue.next(pool6)
  const smaller = pool6.filter((entry) => entry.id !== 11)
  const cycle = []
  for (let i = 0; i < smaller.length; i++) cycle.push(queue.next(smaller))
  assert.deepEqual(new Set(cycle.map(key)), new Set(smaller.map(key)))
  assert.ok(!cycle.some((entry) => entry.id === 11))
  db.close()
})

test('con un solo sticker la repetición es inevitable pero no rompe', () => {
  const db = new DatabaseSync(':memory:')
  const queue = createStickerReactionQueue(db)
  const only = [{ kind: 'webp', id: 7 }]
  assert.deepEqual(queue.next(only), only[0])
  assert.deepEqual(queue.next(only), only[0])
  assert.deepEqual(queue.next(only), only[0])
  db.close()
})
