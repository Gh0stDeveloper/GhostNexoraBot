import {
  resolveCapabilityRequirements,
  type CapabilityName,
  type NormalizedMessage,
  type PlatformAdapter,
} from '@ghostnexora/platform-contracts'
import type {
  BotCommand,
  CommandContext,
  LegacyCompatibleCommandContext,
  NeutralBotCommand,
  RequestContext,
} from '../types.js'
import type { SettingsStore } from './settings.js'
import type { TranslationValues } from '../i18n/types.js'
import { assertRequestContextBinding } from './request-context.js'
import { logger } from '../utils/logger.js'

export type SharedCommandContextInput = {
  request: RequestContext
  adapter: PlatformAdapter
  normalizedMessage: NormalizedMessage
  /**
   * Optional transport reply target. null explicitly disables quoting/replying
   * when the request is an interaction/event rather than a chat message.
   */
  replyToMessageId?: string | null
  commandName: string
  args: string[]
  prefix: string
  settings: SettingsStore
  t: (key: string, values?: TranslationValues) => string
  instanceOwnerJid?: string
}

export type SharedCommandExecuteOptions = {
  allowLegacy?: boolean
  enforceMetadata?: boolean
  enforceCapabilities?: boolean
  isGroupAdmin?: boolean
  botIsGroupAdmin?: boolean
}

export type SharedCommandExecutionResult =
  | { executed: true; command: BotCommand; fallbackCapabilities: CapabilityName[] }
  | { executed: false; reason: 'not_found' | 'legacy_only'; command?: BotCommand }

export function createNeutralCommandContext(input: SharedCommandContextInput): CommandContext {
  const {
    request,
    adapter,
    normalizedMessage,
    replyToMessageId,
    commandName,
    args,
    prefix,
    settings,
    t,
    instanceOwnerJid,
  } = input
  assertRequestContextBinding(request, {
    platform: adapter.id,
    botInstanceId: adapter.botInstanceId,
    chatId: normalizedMessage.chatId,
    userId: normalizedMessage.senderId,
    messageId: normalizedMessage.messageId,
  })
  const {
    platform,
    locale,
    instanceId,
    permissions,
  } = request
  const {
    isOwner,
    isStaff: isBotStaff,
    isGroup,
    isInstanceOwner: isSubbotOwner,
  } = permissions
  const chatId = request.chatId
  const currentReplyTo = replyToMessageId === null
    ? undefined
    : ((replyToMessageId ?? normalizedMessage.messageId) || undefined)
  const delivery = {
    userId: request.userId,
    locale: request.locale,
    correlationId: request.correlationId,
  }
  const withCurrentReply = <T extends { replyTo?: string; delivery?: unknown }>(options?: T) => ({
    ...options,
    replyTo: options?.replyTo ?? currentReplyTo,
    delivery: options?.delivery ?? delivery,
  })
  const sendText: CommandContext['sendText'] = (text, options) =>
    adapter.sendText(chatId, text, withCurrentReply(options))
  const sendMedia: CommandContext['sendMedia'] = async (media, options) => {
    if (adapter.capabilities.files) return adapter.sendMedia(chatId, media, withCurrentReply(options))
    if (media.source.kind === 'url') {
      const fallbackText = [media.caption, media.source.value].filter(Boolean).join('\n')
      return adapter.sendText(chatId, fallbackText || media.source.value, withCurrentReply(options))
    }
    throw new Error(t('router.capabilityUnavailable', { platform, capabilities: 'files' }))
  }
  const sendUi: CommandContext['sendUi'] = (ui, options) =>
    adapter.sendUi(chatId, ui, withCurrentReply(options))
  const setTyping: CommandContext['setTyping'] = async (active) => {
    if (adapter.capabilities.typing && adapter.setTyping) await adapter.setTyping(chatId, active)
  }
  const editMessage: CommandContext['editMessage'] = async (messageId, text) => {
    if (adapter.capabilities.editMessage && adapter.editMessage) {
      await adapter.editMessage(chatId, messageId, text, delivery)
      return
    }
    await sendText(text)
  }
  const reply: CommandContext['reply'] = async (text) => {
    const sent = await sendText(text)
    return sent.raw
  }
  const react: CommandContext['react'] = async (reaction) => {
    if (!normalizedMessage.messageId || !adapter.capabilities.reactions || !adapter.react) return undefined
    await adapter.react(chatId, normalizedMessage.messageId, reaction, delivery)
    return undefined
  }

  return {
    request,
    platform,
    adapter,
    normalizedMessage,
    chatId,
    sender: request.userId,
    pushName: normalizedMessage.pushName ?? request.userId,
    commandName,
    args,
    argText: args.join(' '),
    prefix,
    settings,
    locale,
    t,
    isOwner,
    isBotStaff,
    isGroup,
    isSubbotOwner,
    instanceId,
    instanceOwnerJid,
    reply,
    react,
    sendText,
    sendMedia,
    sendUi,
    setTyping,
    editMessage,
  }
}

function commandTokens(command: Pick<BotCommand, 'name' | 'aliases'>) {
  return [command.name, ...(command.aliases ?? [])]
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
}

export type CommandCollision = { token: string; shadowed: string; winner: string }

/** Tokens registrados por más de un comando distinto (el último gana). */
export function collectCommandCollisions(commands: readonly BotCommand[]): CommandCollision[] {
  const owners = new Map<string, BotCommand>()
  const collisions: CommandCollision[] = []
  for (const command of commands) {
    for (const token of commandTokens(command)) {
      const previous = owners.get(token)
      if (previous && previous !== command) collisions.push({ token, shadowed: previous.name, winner: command.name })
      owners.set(token, command)
    }
  }
  return collisions
}

const warnedCollisionSignatures = new Set<string>()

export class SharedCommandEngine {
  private readonly byName = new Map<string, BotCommand>()
  private readonly neutralNames = new Set<string>()

  constructor(commands: readonly BotCommand[], neutralCommands: readonly NeutralBotCommand[] = []) {
    const collisions = collectCommandCollisions(commands)
    if (collisions.length) {
      const signature = `${collisions.length}:${collisions[0].token}:${collisions[collisions.length - 1].token}`
      if (!warnedCollisionSignatures.has(signature)) {
        warnedCollisionSignatures.add(signature)
        logger.warn(
          { collisionCount: collisions.length, collisions: collisions.slice(0, 20), omitted: Math.max(0, collisions.length - 20) },
          'command token collisions: last registration wins',
        )
      }
    }
    for (const command of commands) {
      for (const token of commandTokens(command)) this.byName.set(token, command)
    }
    for (const command of neutralCommands) this.neutralNames.add(command.name.toLowerCase())
  }

  resolve(token: string) {
    return this.byName.get(token.trim().toLowerCase())
  }

  isNeutral(command: Pick<BotCommand, 'name'>) {
    return this.neutralNames.has(command.name.toLowerCase())
  }

  async execute(
    commandOrToken: BotCommand | string,
    context: CommandContext | LegacyCompatibleCommandContext,
    options: SharedCommandExecuteOptions = {},
  ): Promise<SharedCommandExecutionResult> {
    const command = typeof commandOrToken === 'string' ? this.resolve(commandOrToken) : commandOrToken
    if (!command) return { executed: false, reason: 'not_found' }

    assertRequestContextBinding(context.request, {
      platform: context.adapter.id,
      botInstanceId: context.adapter.botInstanceId,
      chatId: context.normalizedMessage.chatId,
      userId: context.normalizedMessage.senderId,
      messageId: context.normalizedMessage.messageId,
    })
    const requestPermissions = context.request.permissions
    if (
      context.platform !== context.request.platform
      || context.chatId !== context.request.chatId
      || context.sender !== context.request.userId
      || context.locale !== context.request.locale
      || context.isOwner !== requestPermissions.isOwner
      || context.isBotStaff !== requestPermissions.isStaff
      || context.isGroup !== requestPermissions.isGroup
      || context.isSubbotOwner !== requestPermissions.isInstanceOwner
    ) {
      throw new Error('CommandContext diverged from immutable RequestContext.')
    }

    if (!options.allowLegacy && !this.isNeutral(command)) {
      return { executed: false, reason: 'legacy_only', command }
    }

    const capabilityResolution = resolveCapabilityRequirements(
      context.adapter.capabilities,
      command.requiresCapabilities ?? [],
    )
    if (options.enforceCapabilities !== false && capabilityResolution.missing.length) {
      throw new Error(context.t('router.capabilityUnavailable', {
        platform: context.platform,
        capabilities: capabilityResolution.missing.join(', '),
      }))
    }

    if (options.enforceMetadata !== false) {
      if (command.ownerOnly && !context.isOwner) throw new Error(context.t('router.ownerOnly'))
      if (command.staffOnly && !context.isBotStaff && !(command.subbotOwnerAllowed && context.isSubbotOwner)) {
        throw new Error(context.t('router.staffOnly'))
      }
      if (command.groupOnly && !context.isGroup) throw new Error(context.t('router.groupOnly'))
      const isGroupAdmin = options.isGroupAdmin ?? requestPermissions.isGroupAdmin
      const botIsGroupAdmin = options.botIsGroupAdmin ?? requestPermissions.isBotGroupAdmin
      if (command.adminOnly && !context.isOwner && !context.isBotStaff && !context.isSubbotOwner && !isGroupAdmin) {
        throw new Error(context.t('router.adminOnly'))
      }
      if (command.botAdminOnly && context.isGroup && !botIsGroupAdmin) {
        throw new Error(context.t('router.botAdminOnly'))
      }
    }

    await command.handler(context as LegacyCompatibleCommandContext)
    return {
      executed: true,
      command,
      fallbackCapabilities: capabilityResolution.fallback.map((entry) => entry.name),
    }
  }
}
