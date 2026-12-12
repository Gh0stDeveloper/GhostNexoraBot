import type { GroupParticipant, ParticipantAction, WAMessage, WASocket } from 'baileys'
import { config } from '../config.js'
import { settings } from '../core/settings.js'
import { economy } from './economy.js'
import { community } from './community.js'
import { getBrandingAsset } from './branding.js'
import { subbotCustomization } from './subbot-customization.js'
import { getMessageText, getSender } from '../utils/message.js'
import { preferredJid, registerIdentity } from './identity.js'
import { getCurrentBotVisualStyle, resolveBotVisualStyleAsset } from './bot-styles-v13.js'
import { logger } from '../utils/logger.js'
import { resolveChatLocale, translate } from '../i18n/index.js'
import { createLocalizedSocket } from './localized-socket.js'
import { preloadWhatsAppMedia } from './whatsapp-media.js'
import { sendRichLinkPreview } from './rich-link-preview.js'
import { claimGroupMessage, currentClaimOwnerInstance, PARTICIPANT_CLAIM_TTL_MS } from './message-claims.js'

const db = economy.db
const spamWindows = new Map<string, number[]>()
const linkRegex = /(?:https?:\/\/|www\.|chat\.whatsapp\.com\/|whatsapp\.com\/channel\/)/i
const WARNING_TTL = 24 * 60 * 60_000

db.exec(`
  CREATE TABLE IF NOT EXISTS group_warnings (
    group_jid TEXT NOT NULL,
    user_jid TEXT NOT NULL,
    kind TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    last_warning INTEGER NOT NULL,
    PRIMARY KEY(group_jid, user_jid, kind)
  );
`)

function participantJid(participant: GroupParticipant) { return preferredJid([participant.phoneNumber, participant.id, participant.lid]) }
function isAdmin(participant?: GroupParticipant) { return Boolean(participant?.admin) }

function warning(groupJid: string, userJid: string, kind: 'link' | 'spam') {
  const row = db.prepare('SELECT count, last_warning as lastWarning FROM group_warnings WHERE group_jid = ? AND user_jid = ? AND kind = ?').get(groupJid, userJid, kind) as { count?: number; lastWarning?: number } | undefined
  const previous = row && Date.now() - Number(row.lastWarning ?? 0) <= WARNING_TTL ? Number(row.count ?? 0) : 0
  const count = previous + 1
  db.prepare(`INSERT INTO group_warnings(group_jid, user_jid, kind, count, last_warning) VALUES(?, ?, ?, ?, ?)
    ON CONFLICT(group_jid, user_jid, kind) DO UPDATE SET count = excluded.count, last_warning = excluded.last_warning`)
    .run(groupJid, userJid, kind, count, Date.now())
  return count
}

function resetWarnings(groupJid: string, userJid: string) {
  db.prepare('DELETE FROM group_warnings WHERE group_jid = ? AND user_jid = ?').run(groupJid, userJid)
}

async function warnOrKick(socket: WASocket, message: WAMessage, kind: 'link' | 'spam', userJid: string) {
  const chatId = message.key.remoteJid!
  // Reclamo antes de contar la advertencia, borrar o expulsar: las ventanas
  // de spam son por proceso y ambas instancias pueden llegar al umbral con
  // los mismos mensajes.
  if (!claimGroupMessage({
    scope: 'moderation',
    chatJid: chatId,
    messageId: message.key.id ?? '',
  })) return true
  const locale = resolveChatLocale(chatId)
  const localizedSocket = createLocalizedSocket(socket, locale)
  const t = (key: string, values: Record<string, string | number> = {}) => translate(locale, key, values)
  const count = warning(chatId, userJid, kind)
  const label = t(kind === 'link' ? 'moderation.antiLink' : 'moderation.antiSpam')
  const reason = t(kind === 'link' ? 'moderation.linkReason' : 'moderation.spamReason')
  await socket.sendMessage(chatId, { delete: message.key }).catch(() => undefined)

  if (count < 3) {
    await localizedSocket.sendMessage(chatId, {
      text: t('moderation.warning', { label, user: userJid.split('@')[0] ?? '', reason, count }),
      mentions: [userJid],
    }).catch(() => undefined)
    return true
  }

  const removed = await socket.groupParticipantsUpdate(chatId, [userJid], 'remove').then(() => true).catch(() => false)
  if (removed) resetWarnings(chatId, userJid)
  await localizedSocket.sendMessage(chatId, {
    text: removed
      ? t('moderation.kicked', { label, user: userJid.split('@')[0] ?? '' })
      : t('moderation.kickFailed', { user: userJid.split('@')[0] ?? '' }),
    mentions: [userJid],
  }).catch(() => undefined)
  return true
}

export async function moderateIncomingV2(socket: WASocket, message: WAMessage) {
  const chatId = message.key.remoteJid
  if (!chatId?.endsWith('@g.us') || message.key.fromMe) return false
  if (!community.getGroupSettings(chatId).botEnabled) return false
  const policy = economy.getGroupPolicy(chatId)
  if (!policy.antiLink && !policy.antiSpam) return false
  const metadata = await socket.groupMetadata(chatId).catch(() => null)
  const senderRaw = getSender(message)
  const participant = metadata?.participants.find((item) => [item.id, item.phoneNumber, item.lid].filter(Boolean).includes(senderRaw))
  if (isAdmin(participant)) return false
  const aliases = [participant?.id, participant?.phoneNumber, participant?.lid, senderRaw].filter((value): value is string => Boolean(value))
  const sender = preferredJid([participant?.phoneNumber, participant?.id, senderRaw, participant?.lid]) || senderRaw
  registerIdentity(chatId, aliases, sender)
  const text = getMessageText(message)

  if (policy.antiLink && linkRegex.test(text)) return warnOrKick(socket, message, 'link', sender)

  if (policy.antiSpam) {
    const key = `${chatId}:${sender}`
    const cutoff = Date.now() - 8_000
    const history = (spamWindows.get(key) ?? []).filter((stamp) => stamp >= cutoff)
    history.push(Date.now())
    spamWindows.set(key, history)
    if (history.length >= 6) {
      spamWindows.set(key, [])
      return warnOrKick(socket, message, 'spam', sender)
    }
  }
  return false
}

function renderTemplate(template: string, jid: string, groupName: string) {
  return template.replaceAll('$user', `@${jid.split('@')[0]}`).replaceAll('$namegroup', groupName)
}

async function currentBotAvatar(socket: WASocket) {
  const jid = socket.user?.id
  if (!jid) return undefined
  return socket.profilePictureUrl(jid, 'image').catch(() => undefined)
}

async function currentVisualIdentity(socket: WASocket) {
  const style = getCurrentBotVisualStyle()
  const fallback = await currentBotAvatar(socket)
  if (style.id === 'default') {
    return { style, imageUrl: fallback, displayName: 'Ghost Nexora Bot' }
  }
  try {
    const asset = await resolveBotVisualStyleAsset(style)
    return {
      style,
      imageUrl: asset.imageUrl || fallback,
      displayName: asset.characterName || style.characterQuery || style.name.split('·')[0]!.trim(),
    }
  } catch {
    return {
      style,
      imageUrl: fallback,
      displayName: style.characterQuery || style.name.split('·')[0]!.trim(),
    }
  }
}

async function sendPreloadedVideo(
  socket: WASocket,
  chatId: string,
  source: string,
  caption: string,
  mentions: string[],
  label: string,
) {
  const video = await preloadWhatsAppMedia(source, { maxBytes: 25 * 1024 * 1024, timeoutMs: 10_000, label })
  await socket.sendMessage(chatId, { video, gifPlayback: true, caption, mentions })
}

export async function handleParticipantUpdateV2(socket: WASocket, update: {
  id: string
  participants: GroupParticipant[]
  action: ParticipantAction
  author?: string
  authorPn?: string
  authorUsername?: string
}, instanceId?: number) {
  if (!['add', 'remove'].includes(update.action)) return
  const policy = economy.getGroupPolicy(update.id)
  const groupSettings = community.getGroupSettings(update.id)
  if (!groupSettings.botEnabled) return
  if (update.action === 'add' && !policy.welcome) return
  if (update.action === 'remove' && !groupSettings.goodbyeEnabled) return
  // El evento no trae messageId ni timestamp fiable: la clave se arma con
  // grupo + acción + autor + participantes ordenados y el TTL es corto,
  // para no suprimir una salida/reingreso legítimo posterior.
  const participantKey = update.participants
    .map((participant) => participantJid(participant) || participant.id || participant.phoneNumber || participant.lid || '')
    .filter(Boolean)
    .sort()
    .join(',')
  const authorKey = update.authorPn || update.author || update.authorUsername || ''
  if (!claimGroupMessage({
    scope: 'group-participants',
    chatJid: update.id,
    messageId: `${update.action}:${authorKey}:${participantKey}`,
    ownerInstance: currentClaimOwnerInstance(instanceId),
    ttlMs: PARTICIPANT_CLAIM_TTL_MS,
  })) return
  const locale = resolveChatLocale(update.id)
  const localizedSocket = createLocalizedSocket(socket, locale)
  const t = (key: string, values: Record<string, string | number> = {}) => translate(locale, key, values)
  const metadata = await socket.groupMetadata(update.id).catch(() => null)
  const groupName = metadata?.subject ?? t('moderation.groupFallback')
  const botName = instanceId ? subbotCustomization.get(instanceId).longName : settings.botDisplayName
  const welcomeAsset = update.action === 'add' ? await getBrandingAsset('welcome', instanceId).catch(() => null) : null
  const goodbyeAsset = update.action === 'remove' ? await getBrandingAsset('goodbye', instanceId).catch(() => null) : null
  const visual = await currentVisualIdentity(socket).catch(() => null)

  for (const participant of update.participants) {
    const jid = participantJid(participant)
    if (!jid) continue
    registerIdentity(update.id, [participant.id, participant.phoneNumber, participant.lid].filter((value): value is string => Boolean(value)), jid)
    if (update.action === 'add') {
      const waifuLine = visual && visual.style.id !== 'default' ? t('moderation.welcome.appearance', { name: visual.displayName }) : ''
      const defaultText = [
        t('moderation.welcome.heading', { group: groupName.toUpperCase() }),
        '━━━━━━━━━━━━━━━━━━',
        `👤 @${jid.split('@')[0]}`,
        t('moderation.welcome.intro', { bot: botName }),
        waifuLine,
        '',
        t('moderation.welcome.rules', { prefix: settings.prefix }),
        t('moderation.welcome.profile', { prefix: settings.prefix }),
        t('moderation.welcome.menu', { prefix: settings.prefix }),
        '',
        t('moderation.welcome.end'),
      ].filter(Boolean).join('\n')
      const text = groupSettings.welcomeText ? renderTemplate(groupSettings.welcomeText, jid, groupName) : defaultText

      if (welcomeAsset?.kind === 'video') {
        await sendPreloadedVideo(localizedSocket, update.id, welcomeAsset.path, text, [jid], 'welcome-video').catch(async (error) => {
          logger.warn({ error, groupId: update.id }, 'preloaded welcome video failed; using text fallback')
          await localizedSocket.sendMessage(update.id, { text, mentions: [jid] }).catch(() => undefined)
        })
        continue
      }

      const title = t('moderation.welcome.title', {
        icon: visual && visual.style.id !== 'default' ? visual.style.icon : '👻',
        name: visual && visual.style.id !== 'default' ? visual.displayName : botName,
      })
      const welcomeImage = welcomeAsset?.kind === 'image' ? welcomeAsset.path : visual?.imageUrl
      await sendRichLinkPreview(localizedSocket, update.id, {
        text,
        imageSource: welcomeImage,
        title,
        description: `${groupName} · ${botName}`,
        url: config.publicWebUrl,
        mentions: [jid],
        label: 'welcome-waifu-link-preview',
      }).catch(async (error) => {
        logger.warn({ error, groupId: update.id }, 'welcome rich preview failed; using text fallback')
        await localizedSocket.sendMessage(update.id, { text, mentions: [jid] }).catch(() => undefined)
      })
      continue
    }

    const goodbye = groupSettings.goodbyeText
      ? renderTemplate(groupSettings.goodbyeText, jid, groupName)
      : t('moderation.goodbye', { user: jid.split('@')[0] ?? '', group: groupName, bot: botName })

    if (goodbyeAsset?.kind === 'video') {
      await sendPreloadedVideo(localizedSocket, update.id, goodbyeAsset.path, goodbye, [jid], 'goodbye-video').catch(async (error) => {
        logger.warn({ error, groupId: update.id }, 'preloaded goodbye video failed; using text fallback')
        await localizedSocket.sendMessage(update.id, { text: goodbye, mentions: [jid] }).catch(() => undefined)
      })
      continue
    }

    const goodbyeImage = goodbyeAsset?.kind === 'image' ? goodbyeAsset.path : visual?.imageUrl
    if (goodbyeImage) {
      await sendRichLinkPreview(localizedSocket, update.id, {
        text: goodbye,
        imageSource: goodbyeImage,
        title: `👋 ${botName}`,
        description: groupName,
        url: config.publicWebUrl,
        mentions: [jid],
        label: 'goodbye-waifu-link-preview',
      }).catch(async (error) => {
        logger.warn({ error, groupId: update.id }, 'goodbye rich preview failed; using text fallback')
        await localizedSocket.sendMessage(update.id, { text: goodbye, mentions: [jid] }).catch(() => undefined)
      })
      continue
    }

    await localizedSocket.sendMessage(update.id, { text: goodbye, mentions: [jid] }).catch((error) => logger.warn({ error, groupId: update.id }, 'goodbye failed'))
  }
}
