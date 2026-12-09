import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { config } from '../config.js'
import { normalizeLocale, type LocaleCode } from '../i18n/types.js'

interface RuntimeSettings {
  prefix: string
  adultEnabled: boolean
  privateCommandsRequireAccess: boolean
  botAdmins: string[]
  authorizedGroups: string[]
  botDisplayName: string
  currencyName: string
  language: LocaleCode
  automaticResponsesEnabled: boolean
}

function normalizeNumber(value: string) {
  return value.replace(/\D/g, '')
}

export function normalizeGroupJid(value: string) {
  const normalized = value.trim().toLowerCase()
  return normalized.endsWith('@g.us') ? normalized : ''
}

export class SettingsStore {
  private readonly file = path.join(config.dataDir, 'settings.json')
  private data: RuntimeSettings = {
    prefix: config.defaultPrefix,
    adultEnabled: false,
    privateCommandsRequireAccess: true,
    botAdmins: [],
    authorizedGroups: [],
    botDisplayName: config.botName,
    currencyName: 'Nexora Coins',
    language: 'es',
    automaticResponsesEnabled: true,
  }

  async init() {
    await mkdir(config.dataDir, { recursive: true })
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as Partial<RuntimeSettings>
      if (typeof parsed.prefix === 'string' && parsed.prefix.length >= 1 && parsed.prefix.length <= 4) this.data.prefix = parsed.prefix
      if (typeof parsed.adultEnabled === 'boolean') this.data.adultEnabled = parsed.adultEnabled
      // Desde V1 el chat privado es siempre premium. Se fuerza a true incluso si una
      // instalación antigua conservaba privateCommandsRequireAccess=false.
      this.data.privateCommandsRequireAccess = true
      if (Array.isArray(parsed.botAdmins)) this.data.botAdmins = [...new Set(parsed.botAdmins.map((value) => normalizeNumber(String(value))).filter(Boolean))]
      if (Array.isArray(parsed.authorizedGroups)) this.data.authorizedGroups = [...new Set(parsed.authorizedGroups.map((value) => normalizeGroupJid(String(value))).filter(Boolean))]
      if (typeof parsed.botDisplayName === 'string' && parsed.botDisplayName.trim()) this.data.botDisplayName = parsed.botDisplayName.trim().slice(0, 60)
      if (typeof parsed.currencyName === 'string' && parsed.currencyName.trim()) this.data.currencyName = parsed.currencyName.trim().slice(0, 32)
      this.data.language = normalizeLocale(parsed.language, 'es')
      if (typeof parsed.automaticResponsesEnabled === 'boolean') this.data.automaticResponsesEnabled = parsed.automaticResponsesEnabled
      await this.save()
    } catch {
      await this.save()
    }
  }

  get prefix() { return this.data.prefix }
  get adultEnabled() { return this.data.adultEnabled }
  get privateCommandsRequireAccess() { return true }
  get botAdmins() { return [...this.data.botAdmins] }
  get authorizedGroups() { return [...this.data.authorizedGroups] }
  get botDisplayName() { return this.data.botDisplayName }
  get currencyName() { return this.data.currencyName }
  get language() { return this.data.language }
  get automaticResponsesEnabled() { return this.data.automaticResponsesEnabled }

  isBotAdmin(number: string) {
    const normalized = normalizeNumber(number)
    return Boolean(normalized) && this.data.botAdmins.includes(normalized)
  }

  async addBotAdmin(number: string) {
    const normalized = normalizeNumber(number)
    if (normalized.length < 8 || normalized.length > 20) throw new Error('Número de WhatsApp inválido para administrador.')
    if (!this.data.botAdmins.includes(normalized)) this.data.botAdmins.push(normalized)
    await this.save()
    return normalized
  }

  async removeBotAdmin(number: string) {
    const normalized = normalizeNumber(number)
    const before = this.data.botAdmins.length
    this.data.botAdmins = this.data.botAdmins.filter((item) => item !== normalized)
    await this.save()
    return this.data.botAdmins.length !== before
  }

  isGroupAuthorized(groupJid: string) {
    const normalized = normalizeGroupJid(groupJid)
    return Boolean(normalized) && this.data.authorizedGroups.includes(normalized)
  }

  async addAuthorizedGroup(groupJid: string) {
    const normalized = normalizeGroupJid(groupJid)
    if (!normalized) throw new Error('JID de grupo inválido.')
    if (!this.data.authorizedGroups.includes(normalized)) this.data.authorizedGroups.push(normalized)
    await this.save()
    return normalized
  }

  async removeAuthorizedGroup(groupJid: string) {
    const normalized = normalizeGroupJid(groupJid)
    if (!normalized) throw new Error('JID de grupo inválido.')
    const before = this.data.authorizedGroups.length
    this.data.authorizedGroups = this.data.authorizedGroups.filter((item) => item !== normalized)
    await this.save()
    return this.data.authorizedGroups.length !== before
  }

  async setBotDisplayName(name: string) {
    const next = name.trim()
    if (next.length < 2 || next.length > 60) throw new Error('El nombre del bot debe tener entre 2 y 60 caracteres.')
    this.data.botDisplayName = next
    await this.save()
  }

  async setCurrencyName(name: string) {
    const next = name.trim()
    if (next.length < 2 || next.length > 32) throw new Error('El nombre de la moneda debe tener entre 2 y 32 caracteres.')
    this.data.currencyName = next
    await this.save()
  }

  async setPrefix(prefix: string) {
    const next = prefix.trim()
    if (!next || next.length > 4 || /\s/.test(next)) throw new Error('El prefijo debe tener entre 1 y 4 caracteres y no contener espacios.')
    this.data.prefix = next
    await this.save()
  }

  async setLanguage(language: LocaleCode) {
    this.data.language = normalizeLocale(language, 'es')
    await this.save()
    return this.data.language
  }

  async setAdultEnabled(enabled: boolean) {
    this.data.adultEnabled = enabled
    await this.save()
  }

  async setAutomaticResponsesEnabled(enabled: boolean) {
    this.data.automaticResponsesEnabled = enabled
    await this.save()
    return this.data.automaticResponsesEnabled
  }

  async setPrivateCommandsRequireAccess(enabled: boolean) {
    if (!enabled) throw new Error('El acceso privado premium es obligatorio y ya no puede desactivarse.')
    this.data.privateCommandsRequireAccess = true
    await this.save()
  }

  private async save() {
    await mkdir(config.dataDir, { recursive: true })
    await writeFile(this.file, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 })
  }
}

export const settings = new SettingsStore()
