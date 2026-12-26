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
}

export interface ProxyProbeResult {
  ok: boolean
  status?: string
  error?: string
}

function basicAuth(username: string, password: string): string {
  return 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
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
    sock.on('error', (e) => finish({ ok: false, error: '探测连接失败：' + e.message }))
    sock.on('close', () => { clearTimeout(timer); finish({ ok: false, error: '探测连接已关闭' }) })
  })
}

/** 第一步：直连远端代理验证账密与连通性（账密随请求带）。 */
export function probeRemoteProxy(target: ProxyProbeTarget): Promise<ProxyProbeResult> {
  const auth = target.username ? basicAuth(target.username, target.password || '') : ''
  return probeThrough(target.host, Number(target.port), auth)
}

/** 第三步：经本地中间商探测（中间商本地无鉴权，不带 Proxy-Authorization；远端鉴权由中间商层完成）。 */
export function probeLocalProxy(localPort: number): Promise<ProxyProbeResult> {
  return probeThrough('127.0.0.1', localPort, '')
}
