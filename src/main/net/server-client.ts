/**
 * Mochi OA - 中心服务器客户端（Socket.IO 封装，主进程单例）。
 *
 * 架构：renderer → preload(window.pantry) → ipcMain(server-ipc) → 本文件 → socket.io → teahouse-server。
 * 本文件只负责 socket 生命周期与事件协议，不依赖任何 teahouse 原有代码。
 */
import { io, type Socket } from 'socket.io-client'
import { EventEmitter } from 'node:events'
import os from 'node:os'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { getClientLocation } from './location'
import { getMachineId } from '../machine-id'
import { decodeAndSanitizePath } from '../url-name'
import { reportServerFailure } from '../server-config'
import { constants, publicEncrypt, randomUUID } from 'node:crypto'
import { writeFile, mkdir, stat, open, readFile } from 'node:fs/promises'
import { join, basename, normalize, sep } from 'node:path'
import type {
  Ack,
  AuthAck,
  Company,
  CompanyInvitation,
  CompanyMembership,
  ConversationItem,
  Department,
  Group,
  GroupInviteEvent,
  GroupInvitation,
  InvitationStatus,
  MemberProfile,
  OrgImportResult,
  RtcDmIncomingEvent,
  RtcDmRejectedEvent,
  RtcEndedEvent,
  RtcGroupCallEvent,
  RtcIceServer,
  RtcKind,
  RtcPeer,
  RtcPeerJoinedEvent,
  RtcPeerLeftEvent,
  RtcRoom,
  RtcSfuInfo,
  RtcChatMessageEvent,
  ServerChatMessage,
  EmojiItem,
  EmojiPacket,
  ServerClientState,
  ServerConnState,
  ServerMessageDeleted,
  ServerPresenceUpdate,
  ServerGroupMember,
  ServerSession,
  Holiday,
  HolidayType,
  UserInfo,
  UserProfileUpdateAck
} from '../../shared/server-types'
import { SfuAckFields } from '../../shared/sfu'

/** 上报给服务端的设备标识（用于登录会话列表 / 新设备登录弹窗） */
function buildDeviceLabel(): string {
  return `MochiOA ${os.type()} ${os.release()} ${os.arch()}`
}

/** 登录/注册附带的 clientInfo：IP 归属地 + 稳定机器码（主板/CPU 混合哈希）。 */
async function buildClientInfo(): Promise<Record<string, unknown>> {
  const loc = await getClientLocation()
  const machine = await getMachineId()
  return { ...loc, machine }
}

export interface ServerClientOptions {
  serverUrl: string
  token?: string
}

/** 日志：payload 脱敏（截断超长、掩盖 enc/token/password），避免打印敏感长串 */
function safeLog(payload: unknown): string {
  try {
    let s = JSON.stringify(payload ?? {})
    s = s.replace(/"enc":"[^"]{8,}"/g, '"enc":"***"').replace(/token[=:][^"&,}]{6,}/gi, 'token=***')
    return s
  } catch {
    return String(payload)
  }
}

/** 日志：URL 脱敏（掩盖 query 里的 token） */
function safeUrl(url: string): string {
  try {
    const u = new URL(url)
    if (u.searchParams.has('token')) u.searchParams.set('token', '***')
    return u.toString()
  } catch {
    return String(url).replace(/token=[^&]+/g, 'token=***')
  }
}

/** ws/wss → http(s) 取服务访问根地址（去掉尾部斜杠） */
function httpBase(url: string): string {
  return (url || '')
    .replace(/^wss:/i, 'https:')
    .replace(/^ws:/i, 'http:')
    .replace(/\/+$/, '')
}

/** 相对文件路径按服务端根地址补全；已是 http(s) 绝对 URL 原样返回 */
function joinAbsolute(base: string, rel: string): string {
  if (!rel) return rel
  if (/^https?:\/\//i.test(rel)) return rel
  if (!base) return rel
  return base + (rel.startsWith('/') ? rel : '/' + rel)
}

/** 带超时的 emit + ack 包装。
 *  服务端 ack 结构为 `{ ok:true, fieldA, fieldB }`（字段在顶层），
 *  客户端统一规整为 `{ ok, error, data:{ fieldA, fieldB } }`，供 applyAuthAck / 各 store 用 ack.data 读取。 */
function emitWithAck<T = unknown>(
  socket: Socket,
  event: string,
  payload: unknown,
  timeoutMs = 10000
): Promise<Ack & { data?: T }> {
  return new Promise((resolve) => {
    const t0 = Date.now()
    // console.log(`[io:send] ${event} ${safeLog(payload)}`)
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      // console.log(`[io:ack] ${event} TIMEOUT after ${timeoutMs}ms`)
      resolve({ ok: false, error: '请求超时' })
    }, timeoutMs)
    socket.emit(event, payload, (raw: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const ack = normalizeAck<T>(raw)
      // console.log(`[io:ack] ${event} ok=${ack.ok} err=${ack.error ?? ''} ${Date.now() - t0}ms`)
      resolve(ack)
    })
  })
}

/** 把服务端顶层字段 ack 规整为 { ok, error, data } */
function normalizeAck<T>(raw: unknown): Ack & { data?: T } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: '无响应' }
  const a = raw as Record<string, unknown>
  const data: Record<string, unknown> = {}
  for (const k of Object.keys(a)) {
    if (k === 'ok' || k === 'error') continue
    data[k] = a[k]
  }
  return {
    ok: a.ok === true,
    error: typeof a.error === 'string' && a.error ? a.error : undefined,
    data: Object.keys(data).length ? (data as T) : undefined
  }
}

/**
 * 用 node:http/https 发 POST（主进程 net.fetch 在部分 Electron 版本/打包下为 null，不依赖它）。
 * 支持任意 URL（http/https）、自定义请求头、Buffer/string body；返回状态码 + 响应文本。
 */
function httpPost(url: string, headers: Record<string, string>, body: Buffer | string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    let u: URL
    try {
      u = new URL(url)
    } catch (e) {
      reject(e instanceof Error ? e : new Error('URL 不合法'))
      return
    }
    const mod = u.protocol === 'https:' ? httpsRequest : httpRequest
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body)
    const req = mod(
      u,
      { method: 'POST', headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(Buffer.from(c)))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          console.log(`[http] POST ${safeUrl(url)} -> ${res.statusCode ?? 0} ${text.length}B ${Date.now() - t0}ms`)
          resolve({ status: res.statusCode ?? 0, text })
        })
      }
    )
    req.on('error', (e) => {
      console.log(`[http] POST ${safeUrl(url)} ERROR ${e.message} ${Date.now() - t0}ms`)
      reject(e)
    })
    req.write(payload)
    req.end()
  })
}

function httpDelete(url: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    let u: URL
    try {
      u = new URL(url)
    } catch (e) {
      reject(e instanceof Error ? e : new Error('URL 不合法'))
      return
    }
    const mod = u.protocol === 'https:' ? httpsRequest : httpRequest
    const req = mod(u, { method: 'DELETE' }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(Buffer.from(c)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', (e) => reject(e))
    req.end()
  })
}

/** 尝试把响应文本解析成 JSON，失败返回 null */
function parseJson(text: string): Record<string, unknown> | null {
  const t = text.trim()
  if (!t.startsWith('{') && !t.startsWith('[')) return null
  try {
    return JSON.parse(t) as Record<string, unknown>
  } catch {
    return null
  }
}

/** 用 node:http/https 发 GET，返回状态码 + 原始 Buffer（文件内容为二进制）。
 *  onProgress 有传时按 (已接收字节, 总字节) 回调；总字节取自 content-length，
 *  服务端没给（分块传输）时为 0，界面据此做「不确定进度」。 */
function httpGet(url: string, onProgress?: (received: number, total: number) => void): Promise<{ status: number; buf: Buffer }> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    let u: URL
    try {
      u = new URL(url)
    } catch (e) {
      reject(e instanceof Error ? e : new Error('URL 不合法'))
      return
    }
    const mod = u.protocol === 'https:' ? httpsRequest : httpRequest
    const req = mod(u, { method: 'GET' }, (res) => {
      const chunks: Buffer[] = []
      const total = Number(res.headers['content-length'] ?? 0) || 0
      let received = 0
      res.on('data', (c) => {
        const b = Buffer.from(c)
        chunks.push(b)
        received += b.length
        if (onProgress) onProgress(received, total)
      })
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        console.log(`[http] GET ${safeUrl(url)} -> ${res.statusCode ?? 0} ${buf.length}B ${Date.now() - t0}ms`)
        resolve({ status: res.statusCode ?? 0, buf })
      })
    })
    req.on('error', (e) => {
      console.log(`[http] GET ${safeUrl(url)} ERROR ${e.message} ${Date.now() - t0}ms`)
      reject(e)
    })
    req.end()
  })
}

/**
 * 断线重连的最大连续失败次数。
 * socket.io 本身是无限重连（reconnectionAttempts: Infinity），这里额外兜一层：
 * 连续失败到上限就退回登录页（保留 token），避免用户对着一个永远转圈的主界面干等。
 */
const MAX_RECONNECT_FAILURES = 3

/** 服务端返回的错误是不是「凭据解不开」（= 客户端手上的 RSA 公钥过期了） */
function isDecryptFailure(msg: string | undefined): boolean {
  const s = msg ?? ''
  return s.includes('解密失败') || /decrypt/i.test(s)
}

export class ServerClient extends EventEmitter {
  private socket: Socket | null = null
  private _state: ServerClientState = {
    connected: false,
    state: 'idle',
    serverUrl: '',
    userId: undefined,
    username: undefined,
    nick: undefined,
    avatar: undefined,
    phone: undefined,
    extra: undefined,
    token: undefined,
    error: undefined,
    activeCompanyId: 0
  }
  private token = ''
  /** 当前连接的 RSA 登录加密公钥（每次连接从服务端获取，连接销毁即失效） */
  private pubKey: string | null = null
  /** token 过期巡检定时器（1 分钟一次；过期自动退出到登录页） */
  private tokenWatcher: ReturnType<typeof setInterval> | null = null
  /** 断线重连连续失败次数（连上一次就清零） */
  private reconnectFailures = 0
  /** 是否已经因为连续失败提示过「退回登录页」（去重，避免每次重试都弹一次） */
  private gaveUp = false

  /** 解析 JWT 的 exp（毫秒）。token 非 JWT 或解析失败返回 null（不触发过期巡检） */
  private parseJwtExp(token: string): number | null {
    try {
      const part = token.split('.')[1]
      if (!part) return null
      const b64 = part.replace(/-/g, '+').replace(/_/g, '/')
      const json = decodeURIComponent(Array.prototype.map.call(atob(b64), (c: string) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''))
      const payload = JSON.parse(json) as { exp?: unknown }
      return typeof payload.exp === 'number' ? payload.exp * 1000 : null
    } catch { return null }
  }

  /** token 过期/丢失：清会话 → 渲染层回登录页（复用 sessionRevoked 事件链路） */
  private onAuthExpired(reason: string): void {
    if (!this.token && this._state.userId == null) return // 已登出
    console.error(`[auth] 会话失效，自动退出到登录页：${reason}`)
    this.token = ''
    this.stopTokenWatcher()
    this.setState({ token: undefined, userId: undefined, username: undefined, nick: undefined, error: reason })
    this.emit('sessionRevoked', { sessionId: 0, reason: 'expired', at: new Date().toISOString() })
  }

  /** 1 分钟巡检：登录 token 过期 → 自动退出 */
  private startTokenWatcher(): void {
    if (this.tokenWatcher) return
    this.tokenWatcher = setInterval(() => {
      const t = this.token
      if (!t) return
      const exp = this.parseJwtExp(t)
      if (exp != null && Date.now() > exp) this.onAuthExpired('登录 token 已过期')
    }, 60_000)
  }

  private stopTokenWatcher(): void {
    if (this.tokenWatcher) { clearInterval(this.tokenWatcher); this.tokenWatcher = null }
  }

  /** 无 token（上传/下载等受保护操作）→ 记录日志并触发自动退出 */
  private logNoToken(what: string): void {
    console.error(`[auth] ${what} 失败：无会话 token（会话已失效），触发自动退出`)
    this.onAuthExpired(`${what} 无 token，会话已失效`)
  }

  /**
   * 断线后连续重试仍连不上 → 退回登录页，但【不清 token、也不放弃连接】。
   *
   * 和 onAuthExpired 的区别：那是「会话真的没了」（过期/被踢），必须清 token；
   * 这里只是「现在连不上服务器」（服务端重启、网线掉了），token 仍然有效。
   *
   * 关键：这里【不 disconnect】。socket.io 自己还在按 reconnectionAttempts 无限重连，
   * 一旦服务器回来就会连上并自动 authMe 恢复会话；如果把 socket 断掉/nil 掉，
   * 用户回到登录页后点「登录」也发不出去（没有 socket 可 emit），只能重启客户端——
   * 那就是「服务器已经起来了，但怎么点登录都没反应」的原因。
   */
  private onReconnectGaveUp(reason: string): void {
    this.stopTokenWatcher()
    console.error(`[io:lifecycle] 连续重试失败，先退回登录页（保留 token，后台继续重连）：${reason}`)
    // 注意：不动 this.token、不 socket.disconnect()、不置 socket=null
    this.setState({
      connected: false,
      state: 'error',
      error: reason,
      userId: undefined,
      username: undefined,
      nick: undefined,
      avatar: undefined,
      phone: undefined,
      extra: undefined,
      activeCompanyId: 0
    })
    this.emit('reconnectGaveUp', { reason, at: new Date().toISOString() })
  }

  /**
   * 确保有可用连接（登录/注册前调用）。
   * 场景：断线退回登录页后 socket 还没连上、或 socket 已被显式断开——
   * 这时点「登录」必须先把连接拉起来，否则 emitWithAck 在没有 socket 时直接失败，
   * 用户看到的就是「点登录没反应」。已连上则立即返回。
   */
  private async ensureConnected(timeoutMs = 8000): Promise<boolean> {
    const sock0 = this.socket as (Socket & { connected?: boolean }) | null
    if (sock0 && sock0.connected) return true
    const url = this._state.serverUrl || ''
    if (!url) {
      console.warn('[io:lifecycle] ensureConnected：没有服务器地址，无法重连')
      return false
    }
    if (!sock0) {
      console.log(`[io:lifecycle] ensureConnected：当前没有 socket，用 ${url} 重新连接`)
      this.connect({ serverUrl: url, token: this.token })
    } else {
      console.log(`[io:lifecycle] ensureConnected：socket 未连接（state=${this._state.state}），主动触发重连`)
      this.reconnectFailures = 0
      try { sock0.connect() } catch { /* 已在连 */ }
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const s = this.socket as (Socket & { connected?: boolean }) | null
      if (s && s.connected) {
        console.log('[io:lifecycle] ensureConnected：已连接')
        return true
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    console.warn(`[io:lifecycle] ensureConnected：${timeoutMs}ms 内未连上`)
    return false
  }

  get state(): ServerClientState {
    return { ...this._state }
  }

  get isAuthenticated(): boolean {
    return this._state.connected && this._state.state === 'connected' && this._state.userId != null
  }

  get currentToken(): string {
    return this.token
  }

  private setState(patch: Partial<ServerClientState>): void {
    this._state = { ...this._state, ...patch }
    this.emit('state', this.state)
  }

  connect(opts: ServerClientOptions): void {
    if (this.socket) {
      this.socket.disconnect()
      this.socket = null
    }
    this.token = opts.token ?? ''
    this.reconnectFailures = 0
    this.setState({
      serverUrl: opts.serverUrl,
      state: 'connecting',
      connected: false,
      error: undefined
    })

    const socket = io(opts.serverUrl, {
      auth: this.token ? { token: this.token, device: buildDeviceLabel() } : { device: buildDeviceLabel() },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
      timeout: 8000
    })
    this.socket = socket
    this.pubKey = null // 新连接对应服务端新的 RSA 密钥对，需重新获取公钥

    // 统一接收日志：捕获所有服务端下推事件（含业务推送，不含 ack 回调）
    socket.onAny((event, ...args) => {
      console.log(`[io:rx] ${event} ${safeLog(args[0])}`)
    })

    socket.on('connect', () => {
      console.log('[io:lifecycle] connect established (transport=' + (socket.io?.engine?.transport?.name ?? '?') + ')')
      this.reconnectFailures = 0
      this.gaveUp = false
      // 每次（重）连都要丢掉 RSA 公钥缓存：服务端密钥对是随连接生成的，
      // 重连后 socketID 变了、服务端换成了新私钥，留着旧公钥加密必然解不开。
      this.pubKey = null
      this.setState({ state: 'connected', connected: true, error: undefined })
      if (this.token) {
        void this.authMe().then((ack) => {
          if (!ack.ok) {
            console.error(`[auth] 重连后 auth:me 校验失败：${ack.error || '会话已失效'}，自动退出`)
            this.onAuthExpired(ack.error || '会话已失效')
          } else {
            this.startTokenWatcher()
          }
        })
      }
    })
    socket.on('disconnect', (reason) => {
      console.log(`[io:lifecycle] disconnect reason=${reason}`)
      this.stopTokenWatcher()
      this.setState({
        state: 'disconnected',
        connected: false,
        error: reason === 'io server disconnect' ? '服务端断开连接' : undefined
      })
    })
    socket.on('connect_error', (err) => {
      console.log(`[io:lifecycle] connect_error ${err.message} transport=${socket.io?.engine?.transport?.name ?? '?'}`)
      // 连续失败计数：连上一次就清零（见 'connect'）。
      // 超过阈值后只【退回登录页一次】（gaveUp 去重，避免每 10s 弹一次提示），
      // 但 socket 继续按 reconnectionAttempts 无限重连，服务器回来了就能自动恢复。
      this.reconnectFailures += 1
      if (this.reconnectFailures >= MAX_RECONNECT_FAILURES) {
        if (!this.gaveUp) {
          this.gaveUp = true
          // 故障转移：切换到下一个候选服务器地址并重连
          const oldUrl = this._state.serverUrl
          const next = reportServerFailure(oldUrl)
          console.warn(`[failover] 服务器 ${oldUrl} 连接失败 ${this.reconnectFailures} 次 → 切换到 ${next}`)
          // 断开旧连接，用新地址重连
          try { this.socket?.disconnect() } catch { /* ignore */ }
          this.socket = null
          this.setState({ state: 'connecting', connected: false, error: '' })
          this.reconnectFailures = 0
          this.connect({ serverUrl: next, token: this.token })
          this.onReconnectGaveUp(`服务器 ${oldUrl} 不可用，已切换到 ${next}`)
        } else {
          this.setState({ state: 'error', connected: false, error: err.message })
        }
        return
      }
      this.setState({ state: 'error', connected: false, error: err.message })
    })

    socket.on('chat:message', (msg: ServerChatMessage) => this.emit('message', msg))
    socket.on('dm:message', (msg: ServerChatMessage) => this.emit('message', msg))
    socket.on('presence:update', (p: ServerPresenceUpdate) => this.emit('presence', p))
    socket.on('user:profileUpdated', (d: { user: { id: number; username: string; nick: string; avatar: string; email: string; phone: string; extra: string } }) => this.emit('userProfileUpdated', d))
    socket.on('message:deleted', (d: ServerMessageDeleted) => this.emit('messageDeleted', d))
    socket.on('conversations:updated', (d: unknown) => this.emit('conversationsUpdated', d))
    socket.on('chat:readReceipt', (d: unknown) => this.emit('chatReadReceipt', d))
    // 管理员发布更新包后服务端广播 → 在线客户端立即静默检查版本
    socket.on('client:updateAvailable', (d: unknown) => this.emit('updateAvailable', d))

    // 公司通知类推送：proxy 审批 / 考勤审批等 → 统一 emit('companyNotification')
    socket.on('proxy:request:notification', (d: unknown) => {
      console.log('[companyNotif] proxy:request:notification', d)
      this.emit('companyNotification', d)
    })
    socket.on('attendance:request:notification', (d: unknown) => {
      console.log('[companyNotif] attendance:request:notification', d)
      this.emit('companyNotification', d)
    })
    socket.on('expense:request:notification', (d: unknown) => {
      console.log('[companyNotif] expense:request:notification', d)
      this.emit('companyNotification', d)
    })
    socket.on('advance:request:notification', (d: unknown) => {
      console.log('[companyNotif] advance:request:notification', d)
      this.emit('companyNotification', d)
    })
    // 打卡提醒（上班前/下班后 30 分钟，未打卡员工）→ 公司通知弹窗+响铃
    socket.on('checkin:reminder', (d: unknown) => {
      console.log('[companyNotif] checkin:reminder', d)
      const p = (d ?? {}) as { title?: string; body?: string; companyId?: number; date?: string }
      this.emit('companyNotification', {
        title: p.title || '打卡提醒',
        body: `${p.body ?? ''}${p.date ? `（${p.date}）` : ''}`,
        companyId: p.companyId
      })
    })
    // 月度考勤统计已生成 → 公司通知（仅 owner/admin 收到，提示财务/人事私聊发送）
    socket.on('attendance:stat:generated', (d: unknown) => {
      console.log('[companyNotif] attendance:stat:generated', d)
      const p = (d ?? {}) as { companyId?: number; month?: string; count?: number }
      this.emit('companyNotification', {
        title: '月度考勤统计已生成',
        body: `${p.month ?? ''} 考勤统计已生成（${p.count ?? 0} 人），请财务/人事下载 CSV 私聊发送给员工`,
        companyId: p.companyId,
        month: p.month
      })
    })

    // 多会话推送：新设备登录 → 本端弹窗提醒；本端会话被踢/过期 → 清 token 回登录页
    socket.on('auth:newDeviceLogin', (d: { sessionId: number; device: string; ip: string; at: string }) =>
      this.emit('sessionNewDevice', d)
    )
    socket.on('auth:sessionRevoked', (d: { sessionId: number; reason: string; device?: string; at?: string }) => {
      this.emit('sessionRevoked', d)
      if (this.token) {
        this.token = ''
        this.setState({ token: undefined, userId: undefined, username: undefined })
      }
    })

    // RTC 信令推送（服务端 → 本端）
    socket.on('rtc:dmIncoming', (d: RtcDmIncomingEvent) => this.emit('rtcDmIncoming', d))
    socket.on('rtc:dmRejected', (d: RtcDmRejectedEvent) => this.emit('rtcDmRejected', d))
    socket.on('rtc:peerJoined', (d: RtcPeerJoinedEvent) => this.emit('rtcPeerJoined', d))
    socket.on('rtc:peerLeft', (d: RtcPeerLeftEvent) => this.emit('rtcPeerLeft', d))
    socket.on('rtc:ended', (d: RtcEndedEvent) => this.emit('rtcEnded', d))
    socket.on('rtc:groupCall', (d: RtcGroupCallEvent) => this.emit('rtcGroupCall', d))
    socket.on('rtc:chatMessage', (d: RtcChatMessageEvent) => this.emit('rtcChatMessage', d))
    socket.on('group:members-updated', (d: { groupId: number }) => this.emit('groupMembersUpdated', d))
    socket.on('group:nick-updated', (d: { groupId: number; userId: number; nick: string }) => this.emit('groupNickUpdated', d))
    socket.on('group:renamed', (d: { groupId: number; name: string }) => this.emit('groupRenamed', d))
    socket.on('group:invite', (d: GroupInviteEvent) => this.emit('groupInvite', d))
    socket.on('group:dissolved', (d: { groupId: number }) => this.emit('groupDissolved', d))
    socket.on('company:dissolved', (d: { companyId: number }) => this.emit('companyDissolved', d))
    socket.on('company:updated', (d: { companyId: number }) => this.emit('companyUpdated', d))
    socket.on('company:removed', (d: { companyId: number }) => this.emit('companyRemoved', d))
    socket.on('company:added', (d: { companyId: number }) => this.emit('companyAdded', d))
    socket.on('group:added', (d: { groupId: number }) => this.emit('groupAdded', d))
    socket.on('group:removed', (d: { groupId: number }) => this.emit('groupRemoved', d))
    socket.on('friends:updated', () => this.emit('friendsUpdated'))
    socket.on('friend:request', (d: unknown) => this.emit('friendRequest', d))
    socket.on('company:inviteReceived', (d: unknown) => this.emit('companyInviteReceived', d))
    socket.on('company:joinRequest', (d: unknown) => this.emit('companyJoinRequest', d))
    socket.on('group:joinRequest', (d: unknown) => this.emit('groupJoinRequest', d))
    socket.on('holiday:updated', () => this.emit('holidaysUpdated'))
    socket.on('task:tasksUpdated', (d: { companyId?: number }) => this.emit('tasksUpdated', d))
    socket.on('task:projectsUpdated', (d: { companyId?: number }) => this.emit('projectsUpdated', d))
    socket.on('req:updated', (d: { companyId?: number; projectId?: number | null }) => this.emit('requirementsUpdated', d))
    // 日报/周报：服务端到点提醒 → 转推渲染层（照 req:updated 写法）
    socket.on('report:reminder', (d: { companyId?: number; type?: string; periodDate?: string; missingUsers?: Array<{ userId: number; nick?: string; username?: string }> }) => this.emit('reportReminder', d))
    socket.on('bug:updated', (d: { companyId?: number; projectId?: number | null }) => this.emit('bugsUpdated', d))
    socket.on('plan:updated', (d: { companyId?: number; projectId?: number | null }) => this.emit('plansUpdated', d))
    socket.on('doc:updated', (d: { companyId?: number; projectId?: number | null }) => this.emit('docsUpdated', d))
    socket.on('wiki:updated', (d: { companyId?: number; projectId?: number | null }) => this.emit('wikiUpdated', d))
    // 远程设备控制：服务端 → 被控端（渲染层 RemoteControl 消费）
    socket.on('dev:view', (d: { deviceId?: string; url?: string; token?: string; roomName?: string }) => this.emit('devView', d))
    socket.on('dev:enumerate', (d: { deviceId?: string }) => this.emit('devEnumerate', d))
    socket.on('dev:start', (d: { deviceId?: string; kind?: string; device?: unknown }) => this.emit('devStart', d))
    socket.on('dev:stop', (d: { deviceId?: string }) => this.emit('devStop', d))
    // 控制端请求在被控端执行命令 → 主进程执行后经 devExecResult 回传
    socket.on('dev:exec', (d: { deviceId?: string; shell?: string; cmd?: string }) => this.emit('devExec', d))
    // 交互终端：控制端输入 → 主进程写入常驻 shell stdin；输出经 devTermOut 回传
    socket.on('dev:termOpen', (d: { deviceId?: string; shell?: string }) => this.emit('devTermOpen', d))
    socket.on('dev:termIn', (d: { deviceId?: string; data?: string }) => this.emit('devTermIn', d))
    socket.on('dev:termClose', (d: { deviceId?: string }) => this.emit('devTermClose', d))
    socket.on('dev:execResult', (d: { deviceId?: string; ok?: boolean; exitCode?: number; stdout?: string; stderr?: string }) => this.emit('devExecResult', d))
  }

  disconnect(): void {
    if (this.socket) {
      this.socket.disconnect()
      this.socket = null
    }
    this.token = ''
    this.reconnectFailures = 0
    this.setState({ state: 'idle', connected: false, userId: undefined, username: undefined, nick: undefined, avatar: undefined, token: undefined, error: undefined, activeCompanyId: 0 })
  }

  // ─── 账号 ───────────────────────────────────────────────

  /**
   * 获取当前连接的服务端 RSA 公钥（登录/注册凭据加密用）。
   *
   * 关键：服务端的密钥对是【每个 socket 连接一份】的（服务端 rsaKeyStore 以 socketID 为键，
   * 连接一断就销毁）。所以客户端绝不能长期缓存：
   *  - 断线重连后 socketID 变了 → 服务端是新的私钥，旧公钥加密出来的密文解不开，
   *    服务端只能回「登录凭据解密失败」，用户看到的就是"密码明明对却登录失败"；
   *  - 服务端重启同理（内存里的密钥对全没了）。
   * 因此登录/注册每次都强制重新取一次（force=true），另外每次重连也会把缓存清掉。
   */
  private async ensurePublicKey(force = false): Promise<boolean> {
    if (!force && this.pubKey) return true
    if (!this.socket) return false
    const ack = await emitWithAck<{ publicKey: string }>(this.socket, 'auth:getPublicKey', {})
    if (ack.ok && ack.data?.publicKey) {
      const changed = !!this.pubKey && this.pubKey !== ack.data.publicKey
      if (changed) console.log('[auth] 服务端 RSA 公钥已变化（服务端重启或新连接），改用新公钥')
      this.pubKey = ack.data.publicKey
      return true
    }
    console.warn(`[auth] 获取 RSA 公钥失败：${ack.error || '未知原因'}`)
    return false
  }

  /** 用服务端公钥加密对象 → base64（RSA PKCS1）。登录/注册的敏感字段走加密传输 */
  private encryptCreds(payload: Record<string, unknown>): string | null {
    try {
      if (!this.pubKey) return null
      const buf = publicEncrypt(
        { key: this.pubKey, padding: constants.RSA_PKCS1_PADDING },
        Buffer.from(JSON.stringify(payload), 'utf8')
      )
      return buf.toString('base64')
    } catch {
      return null
    }
  }

  /** 注册；若提供 avatarPath（可选），注册成功后自动上传头像并写入资料 */
  async register(username: string, password: string, nick?: string, email?: string, avatarPath?: string, code?: string): Promise<AuthAck> {
    // 断线可能已经把连接搞没了：点注册同样要先把连接拉起来
    if (!(await this.ensureConnected())) return { ok: false, error: '连接服务器失败，请检查网络或服务器地址' }
    let sock = this.socket
    if (!sock) return { ok: false, error: '未连接服务器' }
    // force=true：每次都取当前连接的新公钥（服务端密钥对是每连接一份的，缓存会解不开）
    if (!(await this.ensurePublicKey(true))) return { ok: false, error: '获取注册加密公钥失败' }
    let enc = this.encryptCreds({ username, password })
    if (!enc) return { ok: false, error: '注册凭据加密失败' }
    const ci = await buildClientInfo()
    let ack = await emitWithAck<{ token: string; user: UserInfo; companies: CompanyMembership[] }>(
      sock, 'auth:register', { enc, nick, email, code, device: buildDeviceLabel(), clientInfo: ci }
    )
    // 解密失败 = 公钥过期（服务端重启/重新连接）：重新取公钥再试一次
    if (!ack.ok && isDecryptFailure(ack.error)) {
      console.warn(`[auth] 注册凭据解密失败（${ack.error}）→ 重新获取 RSA 公钥后重试一次`)
      this.pubKey = null
      sock = this.socket
      if (sock && (await this.ensurePublicKey(true))) {
        enc = this.encryptCreds({ username, password })
        if (enc) {
          ack = await emitWithAck<{ token: string; user: UserInfo; companies: CompanyMembership[] }>(
            sock, 'auth:register', { enc, nick, email, code, device: buildDeviceLabel(), clientInfo: ci }
          )
        }
      }
    }
    // 注册不自动登录：不 setState(userId/token)，由渲染层随后登出清理服务端自动创建的会话
    if (!ack.ok) return { ok: false, error: ack.error || '注册失败' }
    // 可选：注册成功后用服务端自动创建的会话上传头像（随后渲染层仍会登出清理）
    if (avatarPath && ack.data) {
      const savedToken = this.token
      this.token = ack.data.token // 让 uploadFile 携带有效 token
      try {
        const up = await this.uploadFile(avatarPath, 0)
        if (up.ok && up.data?.url) {
          const s2 = this.socket
          if (s2) await emitWithAck(s2, 'user:updateProfile', { avatar: up.data.url })
        }
      } catch {
        // 头像上传失败不影响注册本身
      }
      this.token = savedToken
    }
    return { ok: true }
  }

  /** 登录：账号可为用户名或邮箱；支持密码登录，或邮箱验证码登录（传 code） */
  async login(account: string, password?: string, code?: string): Promise<AuthAck> {
    // 断线退回登录页后 socket 可能还没连上：点「登录」必须先把连接拉起来。
    // 否则 emitWithAck 在没有 socket 时直接失败，用户看到的就是「服务器明明起来了，
    // 怎么点登录都没反应」。
    if (!(await this.ensureConnected())) return { ok: false, error: '连接服务器失败，请检查网络或服务器地址' }
    let sock = this.socket
    if (!sock) return { ok: false, error: '未连接服务器' }
    // force=true：登录/注册每次都取一次当前连接的 RSA 公钥。
    // 服务端的密钥对是每个 socket 连接一份、断了就销毁的；断线重连（socketID 变了）
    // 或服务端重启之后，用缓存的旧公钥加密出来的密文服务端解不开，
    // 表现就是「用户名密码明明是对的，却提示登录失败」。
    if (!(await this.ensurePublicKey(true))) return { ok: false, error: '获取登录加密公钥失败' }
    const ci = await buildClientInfo()
    const buildPayload = (): Record<string, unknown> => (code ? { account, code } : { account, password })
    let enc = this.encryptCreds(buildPayload())
    if (!enc) return { ok: false, error: '登录凭据加密失败' }
    let ack = await emitWithAck<{ token: string; user: UserInfo; companies: CompanyMembership[] }>(
      sock, 'auth:login', { enc, device: buildDeviceLabel(), clientInfo: ci }
    )
    // 服务端说解密失败 → 手上的公钥一定过期了：丢缓存、重取、重试一次
    if (!ack.ok && isDecryptFailure(ack.error)) {
      console.warn(`[auth] 登录凭据解密失败（${ack.error}）→ 重新获取 RSA 公钥后重试一次`)
      this.pubKey = null
      sock = this.socket
      if (sock && (await this.ensurePublicKey(true))) {
        enc = this.encryptCreds(buildPayload())
        if (enc) {
          ack = await emitWithAck<{ token: string; user: UserInfo; companies: CompanyMembership[] }>(
            sock, 'auth:login', { enc, device: buildDeviceLabel(), clientInfo: ci }
          )
        }
      }
    }
    return this.applyAuthAck(ack)
  }

  /** 发送邮箱验证码（注册验证 / 验证码登录） */
  async sendEmailCode(email: string, purpose: 'register' | 'login'): Promise<Ack> {
    if (!(await this.ensureConnected())) return { ok: false, error: '连接服务器失败，请检查网络或服务器地址' }
    const sock = this.socket
    if (!sock) return { ok: false, error: '未连接服务器' }
    return emitWithAck(sock, 'auth:sendEmailCode', { email, purpose })
  }

  /** 忘记密码：向绑定邮箱发送重置验证码 */
  async sendResetCode(email: string): Promise<Ack> {
    if (!(await this.ensureConnected())) return { ok: false, error: '连接服务器失败，请检查网络或服务器地址' }
    const sock = this.socket
    if (!sock) return { ok: false, error: '未连接服务器' }
    return emitWithAck(sock, 'auth:sendResetCode', { email })
  }

  /** 忘记密码：验证码通过后发送重置密码邮件（含 /view/reset-pwd 链接） */
  async sendResetMail(email: string, code: string, baseUrl: string): Promise<Ack> {
    if (!(await this.ensureConnected())) return { ok: false, error: '连接服务器失败，请检查网络或服务器地址' }
    const sock = this.socket
    if (!sock) return { ok: false, error: '未连接服务器' }
    return emitWithAck(sock, 'auth:sendResetMail', { email, code, baseUrl })
  }

  private applyAuthAck(ack: Ack & { data?: { token: string; user: UserInfo; companies: CompanyMembership[] } }): AuthAck {
    if (ack.ok && ack.data) {
      this.token = ack.data.token
      this.setState({
        token: ack.data.token,
        userId: ack.data.user.id,
        username: ack.data.user.username,
        nick: ack.data.user.nick,
        avatar: ack.data.user.avatar,
        phone: ack.data.user.phone ?? '',
        extra: ack.data.user.extra ?? '',
        connected: true,
        error: undefined
      })
      this.emit('authenticated', ack.data.user)
      return { ok: true, token: ack.data.token, userId: ack.data.user.id, username: ack.data.user.username, nick: ack.data.user.nick }
    }
    return { ok: false, error: ack.error || '登录失败' }
  }

  async logout(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    this.stopTokenWatcher()
    const ack = await emitWithAck(this.socket, 'auth:logout', {})
    this.token = ''
    this.setState({ token: undefined, userId: undefined, username: undefined, nick: undefined, avatar: undefined, connected: false, state: 'connected' })
    return ack
  }

  async authMe(): Promise<Ack & { data?: { user: UserInfo; companies: CompanyMembership[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    const ack = await emitWithAck<{ user: UserInfo; companies: CompanyMembership[] }>(this.socket, 'auth:me', {})
    if (ack.ok && ack.data) {
      this.setState({ userId: ack.data.user.id, username: ack.data.user.username, nick: ack.data.user.nick, avatar: ack.data.user.avatar, phone: ack.data.user.phone ?? '', extra: ack.data.user.extra ?? '', connected: true, error: undefined })
      this.emit('authenticated', ack.data.user)
    }
    return ack
  }

  // ─── 登录会话（多端）/ 账号安全 ──────────────────────────

  async listSessions(): Promise<Ack & { data?: { sessions: ServerSession[]; currentSessionId?: number; sessionDays?: number | null } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ sessions: ServerSession[]; currentSessionId?: number; sessionDays?: number | null }>(this.socket, 'auth:sessions', {})
  }

  async endSession(sessionId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'auth:endSession', { sessionId })
  }

  async endAllSessions(): Promise<Ack & { data?: { ended: number } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ ended: number }>(this.socket, 'auth:endAllSessions', {})
  }

  async setSessionDays(days: number | null): Promise<Ack & { data?: { sessionDays: number | null } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ sessionDays: number | null }>(this.socket, 'auth:setSessionDays', { days })
  }

  setActiveCompany(companyId: number): void {
    this.setState({ activeCompanyId: companyId })
  }

  // ─── 公司 / 部门 ────────────────────────────────────────

  async listCompanies(): Promise<Ack & { data?: { companies: CompanyMembership[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ companies: CompanyMembership[] }>(this.socket, 'company:list', {})
  }

  async createCompany(name: string, code?: string): Promise<Ack & { data?: { company: Company } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ company: Company }>(this.socket, 'company:create', { name, code })
  }

  async joinCompany(code: string): Promise<Ack & { data?: { company: Company } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ company: Company }>(this.socket, 'company:join', { code })
  }

  async leaveCompany(companyId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'company:leave', { companyId })
  }

  async searchCompanies(keyword?: string): Promise<Ack & { data?: { companies: Company[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ companies: Company[] }>(this.socket, 'company:search', keyword ? { keyword } : {})
  }

  async setCompanyRole(companyId: number, userId: number, role: 'owner' | 'admin' | 'member'): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'company:setRole', { companyId, userId, role })
  }

  async kickCompanyMember(companyId: number, userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'company:kick', { companyId, userId })
  }

  async searchUsers(keyword: string): Promise<Ack & { data?: { users: Array<{ id: number; username: string; nick?: string; avatar?: string }> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ users: Array<{ id: number; username: string; nick?: string; avatar?: string }> }>(this.socket, 'user:search', { keyword })
  }

  // ─── 假期（全局日历：法定/调休/自定义，多端同步） ─────────

  async listHolidays(year?: number): Promise<Ack & { data?: { holidays: Holiday[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ holidays: Holiday[] }>(this.socket, 'holiday:list', { year: year ?? 0 })
  }

  async addHoliday(date: string, name: string, type: HolidayType): Promise<Ack & { data?: { holiday: Holiday } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ holiday: Holiday }>(this.socket, 'holiday:add', { date, name, type })
  }

  async removeHoliday(date: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'holiday:remove', { date })
  }

  async addHolidays(items: Array<{ date: string; name: string; type: HolidayType }>): Promise<Ack & { data?: { added: number } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ added: number }>(this.socket, 'holiday:addMany', { items })
  }

  async removeHolidays(dates: string[]): Promise<Ack & { data?: { removed: number } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ removed: number }>(this.socket, 'holiday:removeMany', { dates })
  }

  async resetHolidays(): Promise<Ack & { data?: { holidays: Holiday[]; count: number } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ holidays: Holiday[]; count: number }>(this.socket, 'holiday:reset', {})
  }

  async addCompanyMember(companyId: number, target: number | string, departmentId?: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    const isId = typeof target === 'number'
    return emitWithAck(this.socket, 'company:addMember', {
      companyId,
      userId: isId ? target : 0,
      username: isId ? undefined : String(target),
      departmentId: departmentId ?? null
    })
  }

  async renameCompany(companyId: number, name: string): Promise<Ack & { data?: { company: Company } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ company: Company }>(this.socket, 'company:rename', { companyId, name })
  }

  async listDepartments(companyId: number): Promise<Ack & { data?: { departments: Department[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ departments: Department[] }>(this.socket, 'company:listDepartments', { companyId })
  }

  async createDepartment(companyId: number, name: string, parentId?: number): Promise<Ack & { data?: { department: Department } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ department: Department }>(this.socket, 'company:createDepartment', { companyId, name, parentId })
  }

  async deleteDepartment(companyId: number, departmentId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'company:deleteDepartment', { companyId, departmentId })
  }

  async assignDepartment(departmentId: number, userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'department:assign', { departmentId, userId })
  }

  async removeDepartmentMember(departmentId: number, userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'department:removeMember', { departmentId, userId })
  }

  async companyMembers(companyId: number): Promise<Ack & { data?: { members: UserInfo[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ members: UserInfo[] }>(this.socket, 'company:members', { companyId })
  }

  async departmentMembers(departmentId: number): Promise<Ack & { data?: { members: UserInfo[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ members: UserInfo[] }>(this.socket, 'department:members', { departmentId })
  }

  // ─── 邀请 ───────────────────────────────────────────────

  async invite(companyId: number, opts?: { expiresAt?: string }): Promise<Ack & { data?: { invitation: CompanyInvitation } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ invitation: CompanyInvitation }>(this.socket, 'company:invite', { companyId, ...(opts ?? {}) })
  }

  async myInvites(): Promise<Ack & { data?: { invitations: CompanyInvitation[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ invitations: CompanyInvitation[] }>(this.socket, 'company:myInvites', {})
  }

  async listInvitations(companyId: number): Promise<Ack & { data?: { invitations: CompanyInvitation[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ invitations: CompanyInvitation[] }>(this.socket, 'company:listInvitations', { companyId })
  }

  async acceptInvite(invitationId: number): Promise<Ack & { data?: { company: Company } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ company: Company }>(this.socket, 'company:acceptInvite', { invitationId })
  }

  async declineInvite(invitationId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'company:declineInvite', { invitationId })
  }

  // ─── 人事信息 ───────────────────────────────────────────

  async getProfile(companyId: number): Promise<Ack & { data?: { profile: MemberProfile } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ profile: MemberProfile }>(this.socket, 'member:getProfile', { companyId })
  }

  async updateProfile(companyId: number, profile: Partial<MemberProfile>): Promise<Ack & { data?: { profile: MemberProfile } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ profile: MemberProfile }>(this.socket, 'member:updateProfile', { companyId, ...profile })
  }

  // ─── 群 ─────────────────────────────────────────────────

  async listGroups(): Promise<Ack & { data?: { groups: Group[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ groups: Group[] }>(this.socket, 'group:list', {})
  }

  async createGroup(companyId: number, name: string, departmentId?: number): Promise<Ack & { data?: { group: Group } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ group: Group }>(this.socket, 'group:create', { companyId, name, departmentId })
  }

  async joinGroup(code: string): Promise<Ack & { data?: { group: Group } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ group: Group }>(this.socket, 'group:join', { code })
  }

  async leaveGroup(groupId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:leave', { groupId })
  }

  async searchGroups(companyId?: number, keyword?: string): Promise<Ack & { data?: { groups: Group[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    const payload: Record<string, unknown> = {}
    if (companyId !== undefined) payload.companyId = companyId
    if (keyword) payload.keyword = keyword
    return emitWithAck<{ groups: Group[] }>(this.socket, 'group:search', payload)
  }

  async kickGroupMember(groupId: number, userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:kick', { groupId, userId })
  }

  async groupMembers(groupId: number): Promise<Ack & { data?: { members: ServerGroupMember[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ members: ServerGroupMember[] }>(this.socket, 'group:members', { groupId })
  }
  async groupSetAdmin(groupId: number, userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:setAdmin', { groupId, userId })
  }
  async groupUnsetAdmin(groupId: number, userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:unsetAdmin', { groupId, userId })
  }
  async groupMute(groupId: number, userId: number, seconds: number): Promise<Ack & { data?: { mutedUntil: string | null } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ mutedUntil: string | null }>(this.socket, 'group:mute', { groupId, userId, seconds })
  }
  async groupAdd(groupId: number, userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:add', { groupId, userId })
  }
  async groupInvite(groupId: number, userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:invite', { groupId, userId })
  }
  async groupAcceptInvite(invitationId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:acceptInvite', { invitationId })
  }
  async groupDeclineInvite(invitationId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:declineInvite', { invitationId })
  }
  async groupMyInvites(): Promise<Ack & { data?: { invites: GroupInvitation[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ invites: GroupInvitation[] }>(this.socket, 'group:myInvites', {})
  }
  async groupTransfer(groupId: number, userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:transfer', { groupId, userId })
  }
  async groupDissolve(groupId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:dissolve', { groupId })
  }
  async groupSetNick(groupId: number, nick: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:setNick', { groupId, nick })
  }
  async groupRename(groupId: number, name: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:rename', { groupId, name })
  }
  async companyTransfer(companyId: number, userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'company:transfer', { companyId, userId })
  }
  async companyDissolve(companyId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'company:dissolve', { companyId })
  }
  async updateCompanyLogo(companyId: number, logo: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'company:updateLogo', { companyId, logo })
  }

  async companyJobEnabledSet(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'company:jobEnabledSet', payload)
  }

  // ─── 消息 ───────────────────────────────────────────────

  async sendGroupMessage(groupId: number, content: string, kind: 'text' | 'image' | 'file' | 'video' | 'audio' | 'folder' | 'proxy_card' | 'expense_card' | 'advance_card' | 'attendance_card' = 'text', mentions?: number[], mentionAll?: boolean, emojiKey?: string, emojiPacketId?: string): Promise<Ack & { data?: { id: string } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ id: string }>(this.socket, 'chat:send', { groupId, kind, content, mentions, mentionAll, emojiKey, emojiPacketId })
  }

  async groupHistory(groupId: number, beforeId?: number, limit = 50): Promise<Ack & { data?: { messages: ServerChatMessage[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ messages: ServerChatMessage[] }>(this.socket, 'chat:history', { groupId, beforeId, limit })
  }

  async sendDmMessage(toUserId: number, content: string, kind: 'text' | 'image' | 'file' | 'video' | 'audio' | 'folder' | 'proxy_card' | 'expense_card' | 'advance_card' | 'attendance_card' = 'text', emojiKey?: string, emojiPacketId?: string): Promise<Ack & { data?: { id: string } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ id: string }>(this.socket, 'dm:send', { toUserId, kind, content, emojiKey, emojiPacketId })
  }

  async dmHistory(withUserId: number, beforeId?: number, limit = 50): Promise<Ack & { data?: { messages: ServerChatMessage[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ messages: ServerChatMessage[] }>(this.socket, 'dm:history', { withUserId, beforeId, limit })
  }

  // ─── 会话列表 / 置顶 / 已读 ─────────────────────────────

  async listConversations(type?: 'group' | 'dm'): Promise<Ack & { data?: { conversations: ConversationItem[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ conversations: ConversationItem[] }>(this.socket, 'conversation:list', type ? { type } : {})
  }

  async pinConversation(conversationId: number, pinned: boolean): Promise<Ack & { data?: { pinned: boolean } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ pinned: boolean }>(this.socket, 'conversation:pin', { conversationId, pinned })
  }

  async markConversationRead(conversationId: number, lastMessageId?: number | null): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'conversation:read', { conversationId, lastMessageId: lastMessageId && lastMessageId > 0 ? lastMessageId : null })
  }

  // ─── 删除 ───────────────────────────────────────────────

  async deleteMessage(conversationId: number, messageId: string, content = ''): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'message:delete', { conversationId, messageId, content })
  }

  async hardDeleteMessage(conversationId: number, messageId: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'message:hardDelete', { conversationId, messageId })
  }

  // ─── 好友 ───────────────────────────────────────────────

  async listFriends(): Promise<Ack & { data?: { friends: UserInfo[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<{ friends: UserInfo[] }>(this.socket, 'friend:list', {})
  }

  async addFriend(userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'friend:add', { userId })
  }

  async removeFriend(userId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'friend:remove', { userId })
  }

  async listFriendRequests(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'friend:requests', {})
  }

  async respondFriendRequest(requestId: number, accept: boolean): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'friend:respond', { requestId, accept })
  }

  async requestJoinGroup(groupId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'group:requestJoin', { groupId })
  }

  async requestJoinCompany(companyId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'company:requestJoin', { companyId })
  }

  // ─── 管理后台（server_admin） ────────────────────────────

  async adminVerify(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'admin:verify', {})
  }

  async adminListRooms(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'rtc:listRooms', {})
  }

  async adminListDevices(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'admin:listDevices', {})
  }

  async adminListDeviceAssets(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'admin:listDeviceAssets', {})
  }

  async adminListUsers(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'admin:listUsers', {})
  }

  async adminSysInfo(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'sys:info', {})
  }

  async adminSysPerf(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'sys:perf', {})
  }

  async adminSysProcesses(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'sys:processes', {})
  }

  async adminSysExec(cmd: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'sys:exec', { cmd })
  }

  async adminRtcJoin(roomId: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'rtc:join', { roomId })
  }

  async adminDevView(deviceId: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'dev:view', { deviceId })
  }

  async adminDevExec(deviceId: string, cmd: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'dev:execRemote', { deviceId, cmd })
  }

  async adminDevStart(deviceId: string, kind: string, device?: unknown): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'dev:start', { deviceId, kind, device })
  }

  async adminDevStop(deviceId: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'dev:stop', { deviceId })
  }

  // ─── CSV 导入 ───────────────────────────────────────────

  async importCsv(csv: string): Promise<Ack & { data?: OrgImportResult }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck<OrgImportResult>(this.socket, 'org:importCsv', { csv })
  }

  // ─── 文件上传（HTTP 中继） ──────────────────────────────

  async uploadFile(filePath: string, companyId = 0): Promise<Ack & { data?: { url?: string; uuid?: string; fileName?: string; size?: number } }> {
    // 统一走分块通道：不再区分大小文件，按 1MB 分片流式上传，避免整文件读入内存。
    // 仍包成原 { ok, data:{ url, uuid, fileName, size } } 契约，现有调用方无需改动。
    const up = await this.uploadFileChunked(filePath, undefined, companyId, '', '')
    if (!up.ok) return { ok: false, error: up.error || '上传失败' }
    return { ok: true, data: { url: up.url, uuid: up.uuid, fileName: up.fileName, size: up.size } }
  }

  // 分块上传（带进度回调；服务端按 uploadId 暂存分块，支持断点续传；relativePath 保留文件夹结构）
  async uploadFileChunked(
    filePath: string,
    onProgress?: (percent: number) => void,
    companyId = 0,
    relativePath = '',
    originalName = ''
  ): Promise<{ ok: boolean; error?: string; url?: string; uuid?: string; fileName?: string; size?: number }> {
    if (!this.token) { this.logNoToken('uploadFileChunked'); return { ok: false, error: '未登录（无会话 token，请重新登录）' } }
    const base = this._state.serverUrl.replace(/\/$/, '')
    if (!base) return { ok: false, error: '未配置服务器地址' }
    const authQ = `token=${encodeURIComponent(this.token)}&company=${companyId}`
    const CHUNK = 4 * 1024 * 1024 // 4MB/块
    console.log(`[upload] 开始分块上传 ${filePath} -> ${base}/api/upload/chunk (company=${companyId})`)
    try {
      const uploadId = randomUUID()
      const { size } = await stat(filePath)
      const name = originalName.trim() || basename(filePath)
      const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase()
      const mime =
        /^(png|jpe?g|gif|webp|bmp|svg)$/.test(ext) ? `image/${ext === 'jpg' ? 'jpeg' : ext}`
        : /^(mp4|webm|mov|mkv|avi|m4v|flv)$/.test(ext) ? `video/${ext}`
        : 'application/octet-stream'
      const total = Math.max(1, Math.ceil(size / CHUNK))
      console.log(`[upload] 分块参数 ${name} size=${size} chunks=${total} mime=${mime}`)
    const CRLF = '\r\n'
    const field = (b: string, k: string, v: string): string =>
      `--${b}${CRLF}Content-Disposition: form-data; name="${k}"${CRLF}${CRLF}${v}${CRLF}`
    // 大文件按偏移逐块读取：不把整个文件载入内存（整块 Buffer 会撞 2GiB 上限并吃满内存）。
    const fh = await open(filePath, 'r')
    try {
      for (let i = 0; i < total; i++) {
        const start = i * CHUNK
        const length = Math.min(CHUNK, size - start)
        const chunkBuf = Buffer.alloc(length)
        let slice: Buffer
        if (length > 0) {
          const { bytesRead } = await fh.read(chunkBuf, 0, length, start)
          if (bytesRead === 0) throw new Error(`读取分片 ${i + 1}/${total} 失败（文件字节不足）`)
          slice = bytesRead < length ? chunkBuf.subarray(0, bytesRead) : chunkBuf
        } else {
          slice = Buffer.alloc(0)
        }
        const b = '----moshi-' + Math.random().toString(16).slice(2)
        const head = Buffer.from(
          field(b, 'uploadId', uploadId) +
          field(b, 'chunkIndex', String(i)) +
          field(b, 'totalChunks', String(total)) +
          `--${b}${CRLF}Content-Disposition: form-data; name="file"; filename="chunk"${CRLF}` +
          'Content-Type: application/octet-stream' + CRLF + CRLF
        )
        const tail = Buffer.from(`${CRLF}--${b}--${CRLF}`)
        const body = Buffer.concat([head, slice, tail])
        const res = await httpPost(`${base}/api/upload/chunk?${authQ}`, { 'Content-Type': `multipart/form-data; boundary=${b}` }, body)
        const data = parseJson(res.text) as { ok?: boolean } | null
        console.log(`[upload] 分块 ${i + 1}/${total}: http=${res.status} ok=${data?.ok}`)
        if (!data?.ok) throw new Error(`分块 ${i + 1}/${total} 上传失败（http ${res.status}）`)
        onProgress?.(Math.round(((i + 1) / total) * 100))
      }
    } finally {
      await fh.close()
    }

      const compRes = await httpPost(`${base}/api/upload/chunk/complete?${authQ}`, { 'Content-Type': 'application/json' }, JSON.stringify({ uploadId, filename: name, totalChunks: total, mime, relativePath }))
      const comp = parseJson(compRes.text) as { ok?: boolean; error?: string; url?: string; uuid?: string; filename?: string; size?: number } | null
      console.log(`[upload] complete: http=${compRes.status} ok=${comp?.ok} url=${comp?.url} ${comp?.error || ''}`)
      if (!comp?.ok) throw new Error(comp?.error || `合并文件失败（http ${compRes.status}）`)
      return { ok: true, url: comp.url, uuid: comp.uuid, fileName: comp.filename, size: comp.size }
    } catch (err) {
      console.log(`[upload] 分块异常 ${filePath} ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ─── 文件夹下载（HTTP：清单 → 逐文件落盘到配置目录） ──────
  async downloadFile(url: string, onProgress?: (received: number, total: number) => void): Promise<{ ok: boolean; error?: string; buf?: Buffer }> {
    if (!this.token) { this.logNoToken('downloadFile'); return { ok: false, error: '未登录（无会话 token）' } }
    try {
      const fr = await httpGet(String(url), onProgress)
      if (fr.status >= 200 && fr.status < 300) return { ok: true, buf: fr.buf }
      return { ok: false, error: `下载失败（http ${fr.status}）` }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async downloadFolder(relPath: string, destDir: string): Promise<{ ok: boolean; error?: string; destDir?: string; count?: number }> {
    if (!this.token) { this.logNoToken('downloadFolder'); return { ok: false, error: '未登录（无会话 token）' } }
    const base = httpBase(this._state.serverUrl)
    if (!base) return { ok: false, error: '未配置服务器地址' }
    try {
      const listUrl = `${base}/api/folder/files?path=${encodeURIComponent(relPath)}&token=${encodeURIComponent(this.token)}`
      const lr = await httpGet(listUrl)
      const list = parseJson(lr.buf.toString('utf8')) as { ok?: boolean; error?: string; files?: { relPath?: string; url?: string }[] } | null
      if (!list?.ok) return { ok: false, error: list?.error || `获取文件夹清单失败（http ${lr.status}）` }
      const files = list.files ?? []
      console.log(`[fs:folder] 清单 ${relPath} -> ${files.length} 个文件 (http=${lr.status})`)
      // 落盘结构：去掉首段(companyKey) 后为 {文件夹名}/{子目录...}/{文件}，保持与发送一致
      const stripCompany = (p: string): string => p.split('/').slice(1).join('/')
      let count = 0
      for (const f of files) {
        if (!f.url || !f.relPath) continue
        // 服务端在相对 URL 模式下返回 /files/... 相对路径，主进程必须按 base 补全成绝对地址，
        // 否则 httpGet 的 new URL('/files/...') 抛 Invalid URL。
        const fileUrl = joinAbsolute(base, f.url)
        // 服务端返回的相对路径可能是百分号编码的，落盘前逐段还原中文并清洗非法字符（三端通用）
        const localRel = decodeAndSanitizePath(stripCompany(f.relPath))
        if (!localRel) continue
        const target = normalize(join(destDir, localRel))
        const baseNorm = normalize(destDir)
        if (target !== baseNorm && !target.startsWith(baseNorm + sep)) continue // 防穿越
        await mkdir(join(target, '..'), { recursive: true })
        const fr = await httpGet(fileUrl)
        if (fr.status >= 200 && fr.status < 300) {
          await writeFile(target, fr.buf)
          count += 1
        } else {
          console.log(`[fs:folder] 单文件失败 ${f.relPath} http=${fr.status}`)
        }
      }
      console.log(`[fs:folder] 落盘完成 ${relPath} -> ${count}/${files.length} 个文件 -> ${destDir}`)
      return { ok: true, destDir, count }
    } catch (err) {
      console.log(`[fs:folder] 异常 ${relPath} ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ─── 自定义表情 ──────────────────────────────────────────

  private emojiAuthQ(): string {
    return `token=${encodeURIComponent(this.token)}`
  }

  /** 拉取当前用户的表情包分组（收藏包 + 已安装 zip 包）。 */
  async listEmojiPackets(): Promise<Ack & { data?: { packets: EmojiPacket[] } }> {
    if (!this.token) { this.logNoToken('listEmojiPackets'); return { ok: false, error: '未登录（无会话 token）' } }
    const base = httpBase(this._state.serverUrl)
    if (!base) return { ok: false, error: '未配置服务器地址' }
    try {
      const res = await httpGet(`${base}/api/emoji/list?${this.emojiAuthQ()}`)
      const data = parseJson(res.buf.toString('utf8')) as { ok?: boolean; error?: string; packets?: EmojiPacket[] } | null
      if (!data?.ok) return { ok: false, error: data?.error || `获取表情失败（http ${res.status}）` }
      return { ok: true, data: { packets: data.packets ?? [] } }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** 收藏一张聊天图片到个人收藏包。 */
  async favoriteEmoji(payload: { url?: string; fileId?: string }): Promise<Ack & { data?: { emoji: EmojiItem; packetId: string; duplicated: boolean } }> {
    if (!this.token) { this.logNoToken('favoriteEmoji'); return { ok: false, error: '未登录（无会话 token）' } }
    const base = httpBase(this._state.serverUrl)
    if (!base) return { ok: false, error: '未配置服务器地址' }
    try {
      const res = await httpPost(`${base}/api/emoji/favorite?${this.emojiAuthQ()}`, { 'Content-Type': 'application/json' }, JSON.stringify(payload))
      const data = parseJson(res.text) as { ok?: boolean; error?: string; emoji?: EmojiItem; packetId?: string; duplicated?: boolean } | null
      if (!data?.ok) return { ok: false, error: data?.error || `收藏失败（http ${res.status}）` }
      return { ok: true, data: { emoji: data.emoji as EmojiItem, packetId: data.packetId ?? '', duplicated: !!data.duplicated } }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** 上传 zip 表情包安装；checksum 命中时服务端跳过并返回已有包。 */
  async uploadEmojiPackage(zipPath: string): Promise<Ack & { data?: { packet: EmojiPacket; packetId: string; duplicated: boolean } }> {
    if (!this.token) { this.logNoToken('uploadEmojiPackage'); return { ok: false, error: '未登录（无会话 token）' } }
    const base = httpBase(this._state.serverUrl)
    if (!base) return { ok: false, error: '未配置服务器地址' }
    try {
      const buf = await readFile(zipPath)
      const name = basename(zipPath)
      const b = '----moshi-emoji-' + Math.random().toString(16).slice(2)
      const CRLF = '\r\n'
      const head = Buffer.from(
        `--${b}${CRLF}Content-Disposition: form-data; name="file"; filename="${name}"${CRLF}Content-Type: application/zip${CRLF}${CRLF}`
      )
      const tail = Buffer.from(`${CRLF}--${b}--${CRLF}`)
      const body = Buffer.concat([head, buf, tail])
      const res = await httpPost(`${base}/api/emoji/package?${this.emojiAuthQ()}`, { 'Content-Type': `multipart/form-data; boundary=${b}` }, body)
      const data = parseJson(res.text) as { ok?: boolean; error?: string; packet?: EmojiPacket; packetId?: string; duplicated?: boolean } | null
      if (!data?.ok) return { ok: false, error: data?.error || `安装表情包失败（http ${res.status}）` }
      return { ok: true, data: { packet: data.packet as EmojiPacket, packetId: data.packetId ?? '', duplicated: !!data.duplicated } }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** 删除单条收藏/包内表情（仅本人）。 */
  async deleteEmoji(emojiId: number): Promise<Ack> {
    if (!this.token) { this.logNoToken('deleteEmoji'); return { ok: false, error: '未登录（无会话 token）' } }
    const base = httpBase(this._state.serverUrl)
    if (!base) return { ok: false, error: '未配置服务器地址' }
    try {
      const res = await httpDelete(`${base}/api/emoji/${emojiId}?${this.emojiAuthQ()}`)
      const data = parseJson(res.text) as { ok?: boolean; error?: string } | null
      if (!data?.ok) return { ok: false, error: data?.error || `删除失败（http ${res.status}）` }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** 卸载整包（仅本人）。 */
  async deleteEmojiPacket(packetId: string): Promise<Ack> {
    if (!this.token) { this.logNoToken('deleteEmojiPacket'); return { ok: false, error: '未登录（无会话 token）' } }
    const base = httpBase(this._state.serverUrl)
    if (!base) return { ok: false, error: '未配置服务器地址' }
    try {
      const res = await httpDelete(`${base}/api/emoji/package/${encodeURIComponent(packetId)}?${this.emojiAuthQ()}`)
      const data = parseJson(res.text) as { ok?: boolean; error?: string } | null
      if (!data?.ok) return { ok: false, error: data?.error || `卸载失败（http ${res.status}）` }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ─── RTC 信令 ───────────────────────────────────────────

  async rtcCreateMeeting(opts: { title?: string; startAt?: string; password?: string; kind: RtcKind }): Promise<Ack & { data?: { meeting: RtcRoom; scheduled: boolean; peers?: RtcPeer[]; iceServers?: RtcIceServer[] } & SfuAckFields }> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck<{ meeting: RtcRoom; scheduled: boolean; peers?: RtcPeer[]; iceServers?: RtcIceServer[] } & SfuAckFields>(this.socket, 'rtc:createMeeting', opts)
  }

  async rtcGetMeeting(meetingNo: string): Promise<Ack & { data?: { meeting: RtcRoom } }> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck<{ meeting: RtcRoom }>(this.socket, 'rtc:getMeeting', { meetingNo })
  }

  async rtcJoin(roomId: string, password?: string, kind?: RtcKind): Promise<Ack & { data?: { room: RtcRoom; peers: RtcPeer[]; iceServers: RtcIceServer[]; started: boolean } & SfuAckFields }> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    const payload: Record<string, unknown> = { roomId }
    if (password) payload.password = password
    if (kind) payload.kind = kind
    return emitWithAck<{ room: RtcRoom; peers: RtcPeer[]; iceServers: RtcIceServer[]; started: boolean } & SfuAckFields>(this.socket, 'rtc:join', payload)
  }

  async rtcLeave(roomId: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck(this.socket, 'rtc:leave', { roomId })
  }

  async rtcEnd(roomId: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck(this.socket, 'rtc:end', { roomId })
  }

  async rtcDmCall(userId: number, kind: RtcKind, password?: string): Promise<Ack & { data?: { room: RtcRoom; kind: RtcKind; iceServers?: RtcIceServer[] } & SfuAckFields }> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck<{ room: RtcRoom; kind: RtcKind; iceServers?: RtcIceServer[] } & SfuAckFields>(this.socket, 'rtc:dmCall', { userId, kind, password })
  }

  async rtcDmAnswer(roomId: string, accept: boolean): Promise<Ack & { data?: { room: RtcRoom; peers: RtcPeer[]; iceServers: RtcIceServer[] } & SfuAckFields }> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck<{ room: RtcRoom; peers: RtcPeer[]; iceServers: RtcIceServer[] } & SfuAckFields>(this.socket, 'rtc:dmAnswer', { roomId, accept })
  }

  async rtcGroupCall(groupId: number, kind: RtcKind): Promise<Ack & { data?: { room: RtcRoom; peers: RtcPeer[]; iceServers: RtcIceServer[] } & SfuAckFields }> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck<{ room: RtcRoom; peers: RtcPeer[]; iceServers: RtcIceServer[] } & SfuAckFields>(this.socket, 'rtc:groupCall', { groupId, kind })
  }

  async rtcChatMessage(roomId: string, content: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck(this.socket, 'rtc:chatMessage', { roomId, content })
  }

  // ─── 远程设备控制 ───────────────────────
  // 控制端发起查看远程设备（SERVER_ADMIN）：服务端为控制端/被控端签发同一 SFU room 的 token。
  async devView(deviceId: string): Promise<Ack & { data?: { deviceId: string } & SfuAckFields }> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck<{ deviceId: string } & SfuAckFields>(this.socket, 'dev:view', { deviceId })
  }

  // ─── 远程设备控制（被控端上报/信令） ───────────────────────
  async devRegister(payload: { deviceId: string; name: string; os: string; ip: string; username: string }): Promise<Ack & { status?: string }> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck(this.socket, 'dev:register', payload)
  }
  async devHeartbeat(deviceId: string | { deviceId?: unknown; name?: unknown; os?: unknown; ip?: unknown; username?: unknown }): Promise<void> {
    if (!this.socket) return
    if (typeof deviceId === 'string') this.socket.emit('dev:heartbeat', { deviceId })
    else this.socket.emit('dev:heartbeat', deviceId) // 携带完整设备信息，服务端按 deviceId upsert
  }
  async devDevices(deviceId: string, cams: Array<{ id: string; label: string }>, mics: Array<{ id: string; label: string }>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck(this.socket, 'dev:devices', { deviceId, cams, mics })
  }
  async devSys(payload: { deviceId: string; info: Record<string, unknown>; perf: Record<string, unknown> }): Promise<Ack & { status?: string }> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck(this.socket, 'dev:sys', payload)
  }
  /** 被控端把远程命令执行结果回传（经服务端转发给控制端） */
  async devExecResult(deviceId: string, result: { ok: boolean; exitCode: number; stdout: string; stderr: string }): Promise<void> {
    if (!this.socket) return
    this.socket.emit('dev:execResult', { deviceId, ...result })
  }
  /** 被控端实时回传终端输出（stdout/stderr 分路） */
  async devTermOut(deviceId: string, data: string, isErr: boolean): Promise<void> {
    if (!this.socket) return
    this.socket.emit('dev:termOut', { deviceId, data, isErr })
  }
  /** 被控端终端会话结束通知 */
  async devTermClose(deviceId: string, code: number): Promise<void> {
    if (!this.socket) return
    this.socket.emit('dev:termClose', { deviceId, code })
  }

  // ─── 个人信息 ───────────────────────────────────────────

  async userUpdateProfile(patch: { nick?: string; avatar?: string; phone?: string; extra?: { emergency: Array<{ name: string; phone: string }> } }): Promise<UserProfileUpdateAck> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    const ack = await emitWithAck<{ user: { id: number; username: string; nick?: string; avatar?: string; email?: string; phone?: string; extra?: string } }>(this.socket, 'user:updateProfile', patch)
    if (ack.ok && ack.data) {
      // 同步本地会话态：昵称/头像立即生效（不再回退默认）
      this.setState({ nick: ack.data.user.nick, avatar: ack.data.user.avatar, phone: ack.data.user.phone ?? '', extra: ack.data.user.extra ?? '' })
      return { ok: true, user: ack.data.user }
    }
    return { ok: false, error: ack.error || '更新失败' }
  }

  /** 修改密码：服务端校验旧密码 → 更新散列 → 踢下线其他会话 */
  async userChangePassword(oldPassword: string, newPassword: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck(this.socket, 'auth:changePassword', { oldPassword, newPassword })
  }

  /** 主邮件配置（含当前用户是否 SERVER_ADMIN、来源、是否可改） */
  async getMainMailConfig(): Promise<Ack & { data?: { serverAdmin: boolean; source: 'env' | 'db'; canEdit: boolean; config: {
    email: string; displayName: string; host: string; port: number; secure: boolean; user: string; enabled: boolean; isDefault: boolean; password: string
  } | null } }> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck(this.socket, 'mail:getMainConfig', {})
  }

  /** 设置主邮件配置（需 SERVER_ADMIN；仅当环境未配置主邮件时生效） */
  async setMainMailConfig(cfg: { email: string; displayName?: string; host: string; port?: number; secure?: boolean; user?: string; password: string }): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接服务器' }
    return emitWithAck(this.socket, 'mail:setMainConfig', cfg)
  }

  // ─── 任务流程系统 ─────────
  async taskListProjects(companyId: number): Promise<Ack & { data?: { projects: Array<{ id: number; companyId: number; name: string; pmId: number; createdAt: string }> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:projectList', { companyId })
  }
  async taskCreateProject(companyId: number, name: string): Promise<Ack & { data?: { project: { id: number; companyId: number; name: string; pmId: number; createdAt: string } } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:projectCreate', { companyId, name })
  }
  async taskDeleteProject(companyId: number, projectId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:projectDelete', { companyId, projectId })
  }
  async taskSetProjectRole(companyId: number, projectId: number, userId: number, role: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:projectSetRole', { companyId, projectId, userId, role })
  }
  async taskProjectMembers(projectId: number): Promise<Ack & { data?: { members: Array<{ projectId: number; userId: number; role: string; joinedAt: string }> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:projectMembers', { projectId })
  }
  async taskList(companyId: number, projectId?: number): Promise<Ack & { data?: { tasks: Array<Record<string, unknown>> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:list', { companyId, projectId: projectId ?? null })
  }
  async taskDetail(taskId: number): Promise<Ack & { data?: { detail: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:detail', { taskId })
  }
  async taskCreate(payload: Record<string, unknown>): Promise<Ack & { data?: { task: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:create', payload)
  }
  async taskUpdate(payload: Record<string, unknown>): Promise<Ack & { data?: { task: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:update', payload)
  }
  async taskDelete(taskId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:delete', { taskId })
  }
  async taskSetStatus(taskId: number, status: string, note: string): Promise<Ack & { data?: { task: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:setStatus', { taskId, status, note })
  }
  async taskSetReminder(taskId: number, reminderYellow: number, reminderRed: number): Promise<Ack & { data?: { task: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:setReminder', { taskId, reminderYellow, reminderRed })
  }
  async taskAddAssignment(taskId: number, userId: number, content: string): Promise<Ack & { data?: { assignment: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:addAssignment', { taskId, userId, content })
  }
  async taskRemoveAssignment(id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:removeAssignment', { id })
  }
  async taskSetAssignmentStatus(id: number, status: string): Promise<Ack & { data?: { assignment: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:setAssignmentStatus', { id, status })
  }
  async taskComment(taskId: number, content: string, attachments: Array<{ kind?: string; url: string; name?: string }> = []): Promise<Ack & { data?: { comment: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:comment', { taskId, content, attachments })
  }
  async taskAddIssue(taskId: number, title: string, content: string): Promise<Ack & { data?: { issue: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:addIssue', { taskId, title, content })
  }
  async taskResolveIssue(issueId: number): Promise<Ack & { data?: { issue: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:resolveIssue', { issueId })
  }
  async taskRequestExtension(taskId: number, requestedDueTime: string, reason: string): Promise<Ack & { data?: { extension: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:requestExtension', { taskId, requestedDueTime, reason })
  }
  async taskDecideExtension(companyId: number, taskId: number, extensionId: number, approved: boolean): Promise<Ack & { data?: { extension: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'task:decideExtension', { companyId, taskId, extensionId, approved })
  }

  // ─── TAPD 项目管理 ─────────
  async reqList(companyId: number, projectId?: number): Promise<Ack & { data?: { requirements: Array<Record<string, unknown>> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'req:list', { companyId, projectId: projectId ?? null })
  }
  async reqCreate(payload: Record<string, unknown>): Promise<Ack & { data?: { requirement: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'req:create', payload)
  }
  async reqUpdate(payload: Record<string, unknown>): Promise<Ack & { data?: { requirement: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'req:update', payload)
  }
  async reqStatus(id: number, status: string): Promise<Ack & { data?: { requirement: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'req:status', { id, status })
  }
  async reqDelete(id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'req:delete', { id })
  }
  async reqLinkTasks(id: number, taskIds: number[]): Promise<Ack & { data?: { linkedTaskIds: number[] } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'req:linkTasks', { id, taskIds })
  }
  async bugList(companyId: number, projectId?: number): Promise<Ack & { data?: { bugs: Array<Record<string, unknown>> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'bug:list', { companyId, projectId: projectId ?? null })
  }
  async bugCreate(payload: Record<string, unknown>): Promise<Ack & { data?: { bug: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'bug:create', payload)
  }
  async bugUpdate(payload: Record<string, unknown>): Promise<Ack & { data?: { bug: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'bug:update', payload)
  }
  async bugStatus(id: number, status: string): Promise<Ack & { data?: { bug: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'bug:status', { id, status })
  }
  async bugDelete(id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'bug:delete', { id })
  }
  async planList(companyId: number, projectId?: number): Promise<Ack & { data?: { plans: Array<Record<string, unknown>> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'plan:list', { companyId, projectId: projectId ?? null })
  }
  async planCreate(payload: Record<string, unknown>): Promise<Ack & { data?: { plan: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'plan:create', payload)
  }
  async planUpdate(payload: Record<string, unknown>): Promise<Ack & { data?: { plan: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'plan:update', payload)
  }
  async planDelete(id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'plan:delete', { id })
  }
  async docList(companyId: number, projectId?: number): Promise<Ack & { data?: { docs: Array<Record<string, unknown>> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'doc:list', { companyId, projectId: projectId ?? null })
  }
  async docCreate(payload: Record<string, unknown>): Promise<Ack & { data?: { doc: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'doc:create', payload)
  }
  async docUpdate(payload: Record<string, unknown>): Promise<Ack & { data?: { doc: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'doc:update', payload)
  }
  async docDelete(id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'doc:delete', { id })
  }
  async wikiList(companyId: number, projectId?: number): Promise<Ack & { data?: { pages: Array<Record<string, unknown>> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'wiki:list', { companyId, projectId: projectId ?? null })
  }
  async wikiCreate(payload: Record<string, unknown>): Promise<Ack & { data?: { page: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'wiki:create', payload)
  }
  async wikiUpdate(payload: Record<string, unknown>): Promise<Ack & { data?: { page: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'wiki:update', payload)
  }
  async wikiDelete(id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'wiki:delete', { id })
  }
  async pmDashboard(companyId: number, projectId?: number): Promise<Ack & { data?: { stats: Record<string, unknown> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'pm:dashboard', { companyId, projectId: projectId ?? null })
  }
  async pmMemberTracking(companyId: number, projectId?: number): Promise<Ack & { data?: { members: Array<Record<string, unknown>> } }> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'pm:memberTracking', { companyId, projectId: projectId ?? null })
  }

  // ─── 日报 / 周报（公司隔离，payload 均带 companyId）─────────
  /** 取本人当前周期报表（daily=今天 / weekly=本周周一） */
  async reportCurrent(companyId: number, type: string): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:current', { companyId, type })
  }
  async reportCreate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:create', payload)
  }
  async reportUpdate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:update', payload)
  }
  async reportSubmit(companyId: number, id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:submit', { companyId, id })
  }
  async reportDelete(companyId: number, id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:delete', { companyId, id })
  }
  async reportList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:list', payload)
  }
  /** 我收到的：别人发给我的报表（recipientIds 含本人），分页 */
  async reportInbox(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:inbox', payload)
  }
  async reportTemplateList(companyId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:template:list', { companyId })
  }
  async reportTemplateCreate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:template:create', payload)
  }
  async reportTemplateUpdate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:template:update', payload)
  }
  async reportTemplateDelete(companyId: number, id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:template:delete', { companyId, id })
  }
  async reportStats(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'report:stats', payload)
  }

  // ─── 考勤申请（补卡/请假/调休，公司隔离）─────────
  async attendanceCreate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'attendance:create', payload)
  }
  async attendanceList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'attendance:list', payload)
  }
  async attendanceStatList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'attendance:stat:list', payload)
  }
  async attendanceApprove(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'attendance:approve', payload)
  }
  async attendanceReject(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'attendance:reject', payload)
  }

  // ─── 审批流程配置 ─────────
  /** 取某类型（或全部）审批流程配置 */
  async approvalFlowGet(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'approval:flow:get', payload)
  }
  async approvalFlowSave(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'approval:flow:save', payload)
  }
  async approvalFlowList(companyId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'approval:flow:list', { companyId })
  }

  /** 审批设置：读公司默认审批抄送人 userId 列表（成员可读，审批发起预填用） */
  async approvalSettingsGet(companyId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'approval:settingsGet', { companyId })
  }
  /** 审批设置：整表替换公司默认审批抄送人（owner/admin） */
  async approvalSettingsSet(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'approval:settingsSet', payload)
  }

  /** 公司审批人名单：读 userId 列表（成员可读，发起审批选审批人候选用） */
  async approverListGet(companyId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'approval:approverGet', { companyId })
  }
  /** 公司审批人名单：整表替换（owner/admin） */
  async approverListSet(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'approval:approverSet', payload)
  }

  // ─── 打卡（公司隔离）─────────
  /** 打卡：payload 带 companyId + 可选 mac；服务端用连接 IP 校验白名单 */
  async checkinCreate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'checkin:create', payload)
  }
  /** 按月拉打卡记录：{companyId, month:'YYYY-MM'} → data.days */
  async checkinList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'checkin:list', payload)
  }
  async checkinSettingsGet(companyId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'checkin:settings:get', { companyId })
  }
  async checkinSettingsSave(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'checkin:settings:save', payload)
  }
  async checkinRulesGet(companyId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'checkin:rules:get', { companyId })
  }
  async checkinRulesSave(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'checkin:rules:save', payload)
  }
  async checkinStatusGet(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'checkin:status:get', payload)
  }
  async proxyCreate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:request:create', payload)
  }
  async proxyList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:request:list', payload)
  }
  async proxyGet(id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:request:get', { id })
  }
  async proxyApprove(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:request:approve', payload)
  }
  async proxyReject(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:request:reject', payload)
  }
  async proxyRenew(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:request:renew', payload)
  }
  async proxyAccountList(companyId: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:account:list', { companyId })
  }
  /** 主动停止某网络申请的循环提醒（服务端 proxy:request:notification:stop） */
  async proxyNotifyStop(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:request:notification:stop', payload)
  }
  /** 获取可用代理服务器列表（服务端 proxy:server:list；目前仅返回服务端自身代理一项） */
  async proxyServerList(): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:server:list', {})
  }
  async proxyCcList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:cc:list', payload)
  }
  async proxyCcView(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'proxy:cc:view', payload)
  }
  async attendanceReceived(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'attendance:received:list', payload)
  }
  async attendanceCcList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'attendance:cc:list', payload)
  }
  async attendanceCcView(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'attendance:cc:view', payload)
  }
  /** 主动停止某考勤审批的循环提醒（服务端 attendance:request:notification:stop） */
  async attendanceNotifyStop(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'attendance:request:notification:stop', payload)
  }

  // ─── 报销（公司隔离，审批流同 attendance）─────────
  async expenseCreate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'expense:create', payload)
  }
  async expenseList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'expense:list', payload)
  }
  async expenseReceived(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'expense:received:list', payload)
  }
  async expenseCcList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'expense:cc:list', payload)
  }
  async expenseCcView(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'expense:cc:view', payload)
  }
  async expenseApprove(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'expense:approve',payload )
  }
  async expenseReject(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'expense:reject', payload)
  }

  // ─── 备用金借款（公司隔离，审批流同 attendance）─────────
  async advanceCreate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'advance:create', payload)
  }
  async advanceList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'advance:list', payload)
  }
  async advanceReceived(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'advance:received:list', payload)
  }
  async advanceCcList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'advance:cc:list', payload)
  }
  async advanceCcView(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'advance:cc:view', payload)
  }
  async advanceApprove(payload :Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'advance:approve',payload)
  }
  async advanceReject(payload :Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'advance:reject', payload)
  }

  // ─── 资产管理（公司隔离）─────────
  async assetCreate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'asset:create', payload)
  }
  async assetList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'asset:list', payload)
  }
  async assetGet(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'asset:get', payload)
  }
  async assetUpdate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'asset:update', payload)
  }
  async assetDelete(companyId: number, id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'asset:delete', { companyId, id })
  }
  async assetFlowCreate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'asset:flow:create', payload)
  }
  async assetFlowList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'asset:flow:list', payload)
  }

  // ─── 公司职位系统（公司隔离）─────────
  async jobCreate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'job:create', payload)
  }
  async jobUpdate(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'job:update', payload)
  }
  async jobDelete(companyId: number, id: number): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'job:delete', { companyId, id })
  }
  async jobList(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'job:list', payload)
  }
  async jobBind(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'job:bind', payload)
  }
  async jobBindings(payload: Record<string, unknown>): Promise<Ack> {
    if (!this.socket) return { ok: false, error: '未连接' }
    return emitWithAck(this.socket, 'job:bindings', payload)
  }
}

export const serverClient = new ServerClient()
