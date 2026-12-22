/**
 * Mochi OA - 服务器地址/端口配置持久化。
 * 落盘 userData/server-config.json。登录/连接成功后回写 serverUrl 与 token。
 */
import { app, safeStorage } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FileTransferMode, ServerSettings } from '../shared/server-types'
import { readBranding } from './branding'

const FALLBACK_SERVER_URL = 'http://127.0.0.1:3000'

/** 品牌配置中的服务器地址列表 */
function brandUrls(): { defaultUrl: string; fallbackUrl: string } {
  const b = readBranding()
  return {
    defaultUrl: b.defaultServerUrl || '',
    fallbackUrl: b.fallbackServerUrl || ''
  }
}

/** 默认服务器地址：优先 brand.json 的 defaultServerUrl，其次 fallbackServerUrl，最后内置兜底 */
function defaultServerUrl(): string {
  const { defaultUrl, fallbackUrl } = brandUrls()
  return defaultUrl || fallbackUrl || FALLBACK_SERVER_URL
}

/**
 * 服务器地址故障转移：按顺序循环 default → fallback → 用户设置 → default ...
 * 用户手动设置新 URL 后，下次失败从新 URL 开始循环。
 */
let failoverIndex = 0

function candidateUrls(userUrl: string): string[] {
  const { defaultUrl, fallbackUrl } = brandUrls()
  const list: string[] = []
  if (defaultUrl) list.push(defaultUrl)
  if (fallbackUrl && fallbackUrl !== defaultUrl) list.push(fallbackUrl)
  if (userUrl && userUrl !== defaultUrl && userUrl !== fallbackUrl) list.push(userUrl)
  return list.length ? list : [FALLBACK_SERVER_URL]
}

/** 报告当前服务器连接失败，返回下一个应该尝试的 URL（已持久化） */
export function reportServerFailure(currentUrl: string): string {
  const cfg = loadServerConfig()
  const userUrl = cfg.serverUrl
  const urls = candidateUrls(userUrl)
  // 找到当前 URL 在列表中的位置，取下一个
  const idx = urls.indexOf(currentUrl)
  failoverIndex = idx >= 0 ? (idx + 1) % urls.length : 0
  const next = urls[failoverIndex]
  console.warn(`[failover] 服务器 ${currentUrl} 失败 → 切换到 ${next}`)
  saveServerConfig({ serverUrl: next })
  return next
}

function configPath(): string {
  return join(app.getPath('userData'), 'server-config.json')
}

/** 默认下载目录：Documents/麻薯（每次运行动态解析，跟随系统「文档」目录的位置迁移） */
function defaultDownloadDir(): string {
  try {
    return join(app.getPath('documents'), '麻薯')
  } catch {
    return join(app.getPath('home'), '麻薯')
  }
}

/**
 * 解析实际下载目录。配置里 downloadDir 为空 = 未自定义，走动态默认目录；
 * 填了绝对路径但该目录已不存在（系统把「文档」迁走、或自定义目录被删）时，
 * 不再死守旧路径，回退到当前系统文档目录下的默认目录。
 */
function resolveDownloadDir(stored: unknown): string {
  const s = typeof stored === 'string' ? stored.trim() : ''
  if (!s) return defaultDownloadDir()
  try {
    if (existsSync(s)) return s
  } catch {
    // 存在性检查失败按目录已失效处理，回退默认
  }
  return defaultDownloadDir()
}

/** 读磁盘上持久化的原始 downloadDir（未解析）；配置缺失/损坏返回空串（=用默认目录） */
function readStoredDownloadDir(): string {
  try {
    if (!existsSync(configPath())) return ''
    const parsed = JSON.parse(readFileSync(configPath(), 'utf-8')) as Record<string, unknown>
    return typeof parsed.downloadDir === 'string' ? parsed.downloadDir.trim() : ''
  } catch {
    return ''
  }
}

function defaultConfig(): ServerSettings {
  return {
    serverUrl: defaultServerUrl(),
    token: '',
    fileTransferMode: 'local',
    downloadDir: defaultDownloadDir(),
    downloadDirStored: '',
    autoDownload: true,
    audioSampleRate: 48000,
    audioChannels: 2,
    notifySound: true,
    callSound: true,
    messageSoundFile: '',
    callSoundFile: '',
    dnd: false,
    dndConvs: [],
    convRings: {},
    soundOverrides: {},
    rememberPassword: false,
    savedAccount: '',
    savedPassword: '',
    passwordEnc: false
  }
}

/**
 * 「记住密码」的落盘加密。
 * safeStorage 在 Windows 走 DPAPI、macOS 走钥匙串、Linux 走 libsecret/kwallet；
 * 系统不支持时（如没装密钥环的 Linux）退化为明文，并把 passwordEnc 置 false，
 * 读取时按该标志决定要不要解密 —— 自己加密自己解，跨机器读不了是预期行为。
 */
function encryptPassword(pw: string): { savedPassword: string; passwordEnc: boolean } {
  if (!pw) return { savedPassword: '', passwordEnc: false }
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return { savedPassword: safeStorage.encryptString(pw).toString('base64'), passwordEnc: true }
    }
  } catch (err) {
    console.warn('[mochi-oa] 密码加密失败，回退明文保存：', err)
  }
  return { savedPassword: pw, passwordEnc: false }
}

function decryptPassword(stored: string, enc: boolean): string {
  if (!stored) return ''
  if (!enc) return stored
  try {
    return safeStorage.decryptString(Buffer.from(stored, 'base64'))
  } catch (err) {
    // 换机器/换用户后 DPAPI 解不开：当没记住处理，别让登录页崩掉
    console.warn(`[mochi-oa] 记住的密码解密失败（可能换了机器/用户），已忽略：${err instanceof Error ? err.message : String(err)}`)
    return ''
  }
}

function normalizeMode(value: unknown): FileTransferMode {
  return value === 'server' ? 'server' : 'local'
}

/** 规整分范围音效覆盖：仅保留 message/ring 两个字符串路径，丢弃非法条目 */
function normalizeSoundOverrides(value: unknown): Record<string, { message?: string; ring?: string }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, { message?: string; ring?: string }> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue
    const o = v as Record<string, unknown>
    const entry: { message?: string; ring?: string } = {}
    if (typeof o.message === 'string') entry.message = o.message
    if (typeof o.ring === 'string') entry.ring = o.ring
    if (entry.message || entry.ring) out[k] = entry
  }
  return out
}

/** 读取持久化配置；文件缺失/损坏回退默认值（不抛错）。 */
export function loadServerConfig(): ServerSettings {
  const fallback = defaultConfig()
  try {
    const file = configPath()
    if (!existsSync(file)) return fallback
    const raw = readFileSync(file, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<Record<keyof ServerSettings, unknown>>
    return {
      serverUrl:
        typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()
          ? parsed.serverUrl.trim()
          : defaultServerUrl(),
      token: typeof parsed.token === 'string' ? parsed.token : '',
      fileTransferMode: normalizeMode(parsed.fileTransferMode),
      downloadDir: resolveDownloadDir(parsed.downloadDir),
      downloadDirStored: typeof parsed.downloadDir === 'string' ? parsed.downloadDir.trim() : '',
      autoDownload: typeof parsed.autoDownload === 'boolean' ? parsed.autoDownload : true,
      audioSampleRate: typeof parsed.audioSampleRate === 'number' && parsed.audioSampleRate > 0 ? parsed.audioSampleRate : 48000,
      audioChannels: parsed.audioChannels === 1 || parsed.audioChannels === 2 ? parsed.audioChannels : 2,
      notifySound: typeof parsed.notifySound === 'boolean' ? parsed.notifySound : true,
      callSound: typeof parsed.callSound === 'boolean' ? parsed.callSound : true,
      messageSoundFile: typeof parsed.messageSoundFile === 'string' ? parsed.messageSoundFile : '',
      callSoundFile: typeof parsed.callSoundFile === 'string' ? parsed.callSoundFile : '',
      dnd: typeof parsed.dnd === 'boolean' ? parsed.dnd : false,
      dndConvs: Array.isArray(parsed.dndConvs)
        ? parsed.dndConvs.filter((x): x is string => typeof x === 'string')
        : [],
      convRings:
        parsed.convRings && typeof parsed.convRings === 'object' && !Array.isArray(parsed.convRings)
          ? Object.fromEntries(
              Object.entries(parsed.convRings as Record<string, unknown>).filter(
                (e): e is [string, string] => typeof e[1] === 'string'
              )
            )
          : {},
      soundOverrides: normalizeSoundOverrides(parsed.soundOverrides),
      rememberPassword: parsed.rememberPassword === true,
      savedAccount: typeof parsed.savedAccount === 'string' ? parsed.savedAccount : '',
      savedPassword: decryptPassword(
        typeof parsed.savedPassword === 'string' ? parsed.savedPassword : '',
        parsed.passwordEnc === true
      ),
      passwordEnc: parsed.passwordEnc === true
    }
  } catch (err) {
    console.warn('[mochi-oa] 读取服务器配置失败，使用默认：', err)
    return fallback
  }
}

/** 合并 patch 后整体写回；返回最新配置。写盘失败仅告警。 */
export function saveServerConfig(patch: Partial<ServerSettings>): ServerSettings {
  const current = loadServerConfig()
  // 「记住密码」：渲染层给的是明文（读配置时已解密），这里统一重新加密落盘。
  // 注意：不能只在 patch 带 savedPassword 时才处理——否则「没改密码只改了别的东西」的保存
  // 会把 current 里的【明文】原样写回，却带着上次的 passwordEnc=true，下次读取就会拿明文去
  // DPAPI 解密 → 报「解密失败」。所以这里无条件重新加密一次（空串加密后也是空串）。
  const plainPw = (typeof patch.savedPassword === 'string' ? patch.savedPassword : current.savedPassword) ?? ''
  const pw = encryptPassword(plainPw)
  const next: ServerSettings = {
    serverUrl:
      typeof patch.serverUrl === 'string' && patch.serverUrl.trim()
        ? patch.serverUrl.trim()
        : current.serverUrl,
    token: typeof patch.token === 'string' ? patch.token : current.token,
    fileTransferMode:
      patch.fileTransferMode === 'local' || patch.fileTransferMode === 'server'
        ? patch.fileTransferMode
        : current.fileTransferMode,
    // downloadDir 持久化只存「用户显式选择的绝对路径」；空串=回到动态默认目录。
    // 字符串（含空串）按传入值落盘；undefined/非字符串才保留磁盘上的旧值，避免把
    // 当时的默认绝对路径固化——系统迁移「文档」目录后旧路径失效。
    downloadDir:
      typeof patch.downloadDir === 'string'
        ? patch.downloadDir.trim()
        : readStoredDownloadDir(),
    autoDownload:
      typeof patch.autoDownload === 'boolean' ? patch.autoDownload : current.autoDownload,
    audioSampleRate:
      typeof patch.audioSampleRate === 'number' && patch.audioSampleRate > 0
        ? patch.audioSampleRate
        : current.audioSampleRate,
    audioChannels:
      patch.audioChannels === 1 || patch.audioChannels === 2
        ? patch.audioChannels
        : current.audioChannels,
    notifySound:
      typeof patch.notifySound === 'boolean' ? patch.notifySound : current.notifySound,
    callSound: typeof patch.callSound === 'boolean' ? patch.callSound : current.callSound,
    messageSoundFile:
      typeof patch.messageSoundFile === 'string' ? patch.messageSoundFile : current.messageSoundFile,
    callSoundFile:
      typeof patch.callSoundFile === 'string' ? patch.callSoundFile : current.callSoundFile,
    dnd: typeof patch.dnd === 'boolean' ? patch.dnd : current.dnd,
    dndConvs: Array.isArray(patch.dndConvs)
      ? patch.dndConvs.filter((x): x is string => typeof x === 'string')
      : current.dndConvs,
    convRings:
      patch.convRings && typeof patch.convRings === 'object' && !Array.isArray(patch.convRings)
        ? Object.fromEntries(
            Object.entries(patch.convRings as Record<string, unknown>).filter(
              (e): e is [string, string] => typeof e[1] === 'string'
            )
          )
        : current.convRings,
    soundOverrides: normalizeSoundOverrides(patch.soundOverrides),
    rememberPassword:
      typeof patch.rememberPassword === 'boolean' ? patch.rememberPassword : current.rememberPassword,
    // 渲染层传的是明文（读配置时已解密），落盘前重新加密；
    // 取消勾选时渲染层会同时传空串 → 这里立刻清掉，不是等下次登录才清
    savedAccount:
      typeof patch.savedAccount === 'string' ? patch.savedAccount : current.savedAccount,
    savedPassword: pw.savedPassword,
    passwordEnc: pw.passwordEnc
  }
  try {
    writeFileSync(configPath(), JSON.stringify(next, null, 2), 'utf-8')
  } catch (err) {
    console.warn('[mochi-oa] 写回服务器配置失败：', err)
  }
  return next
}
