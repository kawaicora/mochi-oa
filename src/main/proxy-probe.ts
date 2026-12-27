/**
 * 出网代理连通性探测（三步验证用）。
 *
 * 接入链路分三步，逐步验证，任一失败即回滚、不留半成品链路：
 *   1. probeRemoteProxy：直连远端代理，带账密发一次 CONNECT 探测，确认账密正确且远端可达。
 *   2. 启动本地中间商（无鉴权转发）。
 *   3. probeLocalProxy：经本地中间商再次发 CONNECT 探测，确认经中间商确实能上网后，才写系统代理 / TUN。
 *
 * 探测口径：CONNECT 到稳定探测目标 80 端口；响应首行 2xx/3xx 视为连通，407 判定账密错误，其余 4xx/5xx 视为不可用。
 */
import net from 'node:net'

/** 探测目标（HTTP 代理 CONNECT 目标，80 端口）。 */
const PROBE_TARGET_HOST = 'www.gstatic.com'
const PROBE_TARGET_PORT = 80
const PROBE_TIMEOUT_MS = 8000

export interface ProxyProbeTarget {
  host: string
  port: number
  username?: string
  password?: string
  /** 出站协议：http（明文 HTTP 隧道，默认）| socks5（RFC1928 握手 + 账密）。 */
  type?: string
}

export interface ProxyProbeResult {
  ok: boolean
  status?: string
  error?: string
}

function basicAuth(username: string, password: string): string {
  return 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
}

/**
 * 识别前置连接阶段的 DNS 解析失败：此时代理尚未建立，只能走本机系统解析，
 * 解析不到代理域名就明确报 DNS 错误，不泛化成"连接失败"。
 */
function describeConnectError(e: NodeJS.ErrnoException): string {
  if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN' || e.code === 'EAI_NONAME' || e.code === 'EAI_FAIL') {
    return `代理服务器域名解析失败（DNS）：${e.message}`
  }
  return '探测连接失败：' + e.message
}

/** 解析代理响应首行状态码（如 `HTTP/1.1 200 Connection established`）。 */
function parseStatus(line: string): { code: number; text: string } {
  const m = line.match(/^HTTP\/1\.[01]\s+(\d{3})\b/)
  return { code: m ? Number(m[1]) : 0, text: line.trim() }
}

/**
 * 对指定代理地址发起一次 CONNECT 探测。
 * @param host 代理主机
 * @param port 代理端口
 * @param auth 账密（直连远端时带；经本地中间商时为空，中间商层带鉴权）
 */
function probeThrough(host: string, port: number, auth: string): Promise<ProxyProbeResult> {
  return new Promise((resolve) => {
    const sock = net.connect(port, host, () => {
      sock.write(`CONNECT ${PROBE_TARGET_HOST}:${PROBE_TARGET_PORT} HTTP/1.1\r\nHost: ${PROBE_TARGET_HOST}:${PROBE_TARGET_PORT}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`)
    })
    let settled = false
    const finish = (r: ProxyProbeResult) => { if (!settled) { settled = true; sock.destroy(); resolve(r) } }
    const timer = setTimeout(() => finish({ ok: false, error: '探测超时' }), PROBE_TIMEOUT_MS)

    sock.once('data', (chunk) => {
      clearTimeout(timer)
      const head = chunk.toString('utf8', 0, Math.min(chunk.length, 512))
      const line = head.split('\r\n')[0] || ''
      const { code, text } = parseStatus(line)
      if (code === 407) {
        finish({ ok: false, status: text, error: '代理账密无效（407）' })
        return
      }
      if (code >= 200 && code < 400) {
        finish({ ok: true, status: text })
        return
      }
      finish({ ok: false, status: text, error: `代理响应异常：${text || '无状态行'}` })
    })
    sock.on('error', (e) => finish({ ok: false, error: describeConnectError(e) }))
    sock.on('close', () => { clearTimeout(timer); finish({ ok: false, error: '探测连接已关闭' }) })
  })
}

/**
 * SOCKS5 探测：完成 RFC1928 握手 + RFC1929 账密认证 + CONNECT 到探测目标。
 * REP=0x00 视为连通；认证子协商 status=0x01 判账密错误；其余 REP 判不可用。
 */
function probeSocks5(host: string, port: number, username: string, password: string): Promise<ProxyProbeResult> {
  return new Promise((resolve) => {
    const sock = net.connect(port, host, () => {
      // 握手：VER=5，NMETHODS=1，METHOD=0x02（用户名/密码）
      sock.write(Buffer.from([0x05, 0x01, 0x02]))
    })
    let settled = false
    let phase: 'method' | 'auth' | 'connect' = 'method'
    let buf = Buffer.alloc(0)
    const finish = (r: ProxyProbeResult) => {
      clearTimeout(timer)
      if (!settled) { settled = true; sock.destroy(); resolve(r) }
    }
    const timer = setTimeout(() => finish({ ok: false, error: '探测超时' }), PROBE_TIMEOUT_MS)

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, Buffer.from(chunk)])
      if (phase === 'method') {
        if (buf.length < 2) return
        const ver = buf[0], method = buf[1]
        buf = buf.slice(2)
        if (ver !== 0x05) return finish({ ok: false, error: '代理响应异常：非 SOCKS5 版本 0x0' + ver.toString(16) })
        if (method !== 0x02) return finish({ ok: false, error: '代理不支持账密认证方法（0x02）' })
        // 账密子协商：VER=0x01, ulen, user, plen, pass
        const u = Buffer.from(username, 'utf8')
        const p = Buffer.from(password, 'utf8')
        if (u.length > 255 || p.length > 255) return finish({ ok: false, error: '账密长度超出 SOCKS5 限制' })
        sock.write(Buffer.concat([
          Buffer.from([0x01, u.length]), u,
          Buffer.from([p.length]), p
        ]))
        phase = 'auth'
        return
      }
      if (phase === 'auth') {
        if (buf.length < 2) return
        const av = buf[0], status = buf[1]
        buf = buf.slice(2)
        if (av !== 0x01) return finish({ ok: false, error: '代理认证子协商版本异常' })
        if (status !== 0x00) return finish({ ok: false, status: 'SOCKS5 auth 0x01', error: '代理账密无效（407）' })
        // CONNECT 请求：VER=5 CMD=1 RSV=0 ATYP=0x03(域名) DST.ADDR DST.PORT
        const h = Buffer.from(PROBE_TARGET_HOST, 'utf8')
        sock.write(Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h,
          Buffer.from([(PROBE_TARGET_PORT >> 8) & 0xff, PROBE_TARGET_PORT & 0xff])
        ]))
        phase = 'connect'
        return
      }
      // connect：响应 VER, REP, RSV, ATYP, BND.ADDR, BND.PORT
      if (buf.length < 4) return
      const rep = buf[1]
      if (rep !== 0x00) {
        const msg = rep === 0x05 ? '目标连接被拒绝' : ('SOCKS5 连接失败（REP 0x' + rep.toString(16) + '）')
        return finish({ ok: false, status: 'SOCKS5 REP 0x' + rep.toString(16), error: msg })
      }
      finish({ ok: true, status: 'SOCKS5 CONNECT 200' })
    })
    sock.on('error', (e) => finish({ ok: false, error: describeConnectError(e) }))
    sock.on('close', () => finish({ ok: false, error: '探测连接已关闭' }))
  })
}

/** 第一步：直连远端代理验证账密与连通性（账密随请求带）。按出站协议分流：socks5 走握手探测，http 走 CONNECT。 */
export function probeRemoteProxy(target: ProxyProbeTarget): Promise<ProxyProbeResult> {
  if (target.type === 'socks5') {
    return probeSocks5(target.host, Number(target.port), target.username || '', target.password || '')
  }
  const auth = target.username ? basicAuth(target.username, target.password || '') : ''
  return probeThrough(target.host, Number(target.port), auth)
}

/** 第三步：经本地中间商探测（中间商本地无鉴权，不带 Proxy-Authorization；远端鉴权由中间商层完成）。 */
export function probeLocalProxy(localPort: number): Promise<ProxyProbeResult> {
  return probeThrough('127.0.0.1', localPort, '')
}
