/**
 * TUN 全局代理（sing-box）：创建虚拟网卡接管全部流量（含 UDP，解决游戏/授权不走代理的流量）。
 * 三端支持：Windows/Linux/macOS，二进制随包内置（resources/sing-box/<plat>-<arch>/）。
 * 需要管理员/root 权限创建 TUN 网卡与自动路由：
 *   - Windows：若当前非 elevated，用 Start-Process -Verb RunAs 提权启动（触发 UAC）；停止用 taskkill。
 *   - macOS：用 osascript administrator privileges 提权。
 *   - Linux：要求以 root/sudo 运行客户端；否则尝试 pkexec。
 */
import { spawn, ChildProcess, execFile } from 'node:child_process'
import { writeFileSync, mkdirSync, existsSync, rmSync, chmodSync, readdirSync, readFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { probeRemoteProxy } from './proxy-probe'
import { clearSystemProxy } from './system-proxy'
import { isElevated, spawnElevatedDetached, runElevated, runElevatedCapture } from './elevate'

/** 代理协议：http（明文 HTTP 隧道）| socks5（SOCKS5，TCP+UDP）。 */
export type ProxyProtocol = 'http' | 'socks5'
export interface TunTarget {
  host: string
  port: number
  username?: string
  password?: string
  type?: ProxyProtocol
  // DNS 上游（由服务端容器环境变量下发，客户端不写死）。
  dnsPrimary?: string
  dnsSecondary?: string
  dnsSecure?: boolean
  dnsSecureAddr?: string
}

let tunProc: ChildProcess | null = null
let tunConfigPath = ''
let tunExePath = ''
/** 本次启动时主进程是否已提权（供失败归因区分直通与 RunAs 路径）。 */
let lastElevated = false

const SING_VERSION = '1.14.3'
/** TUN 虚拟网卡内网地址（校验网卡是否创建以此地址是否出现在接口上为准）。 */
const TUN_INET4 = '172.19.0.1/30'
/** TUN 网卡 IPv4 地址与掩码（兜底静态绑地址用）。 */
const TUN_INET4_ADDR = '172.19.0.1'
const TUN_INET4_MASK = '255.255.255.252'
const TUN_IF_NAME = 'mochi-tun'

/** TUN 配置/日志目录：放 userData 稳定目录，提权后的进程也能稳定读取（不依赖被清理/重定向的临时目录）。 */
function tunDir(): string {
  return path.join(app.getPath('userData'), 'mochi-tun')
}
function tunLogPath(): string {
  return path.join(tunDir(), 'sing-box.log')
}

/** TUN 主进程阶段日志（启动/清理/提权/网卡/地址绑定每一步），与 sing-box 自身日志分开落盘。 */
function setupLogPath(): string {
  return path.join(tunDir(), 'setup.log')
}

/** 写一条阶段日志：同时进主进程控制台（patchConsoleToFile 落 renderer-console.log）和 setup.log。不记录账密。 */
function tunLog(level: 'LOG' | 'WARN' | 'ERROR', msg: string): void {
  const line = `[${new Date().toISOString()}] [${level}] [tun] ${msg}`
  if (level === 'ERROR') console.error(line)
  else if (level === 'WARN') console.warn(line)
  else console.log(line)
  try {
    if (!existsSync(tunDir())) mkdirSync(tunDir(), { recursive: true })
    appendFileSync(setupLogPath(), line + '\n', 'utf8')
  } catch { /* 日志写入失败不阻断主流程 */ }
}

/**
 * 资源根目录口径（与 branding.ts / remote-input.ts 一致）：
 * 打包后 extraResources 落位 process.resourcesPath/resources；开发态取项目根 resources，兜底 cwd/resources。
 * 旧实现只认 process.resourcesPath，dev 态它指向 Electron 自带 resources 目录，导致项目 resources/sing-box 永远找不到。
 */
function resourceRoots(): string[] {
  const roots: string[] = []
  if (app.isPackaged) {
    roots.push(path.join(process.resourcesPath, 'resources'))
  } else {
    roots.push(path.join(app.getAppPath(), 'resources'))
    roots.push(path.join(process.cwd(), 'resources'))
  }
  return roots
}

/**
 * 定位当前平台 sing-box 二进制。磁盘目录口径：
 *   resources/sing-box/<win|linux|darwin>-<arch>/sing-box-<ver>-<windows|linux|darwin>-<arch>/<exe>
 * 注意：平台目录用 win（不是 win32），Windows 版本目录名用 windows（不是 win32）。
 */
function resolveSingBox(): string | null {
  const plat = process.platform
  const arch = process.arch === 'x64' ? 'amd64' : process.arch
  const platDir = plat === 'win32' ? 'win' : plat
  const verPlat = plat === 'win32' ? 'windows' : plat
  const exeName = plat === 'win32' ? 'sing-box.exe' : 'sing-box'
  const verDir = `sing-box-${SING_VERSION}-${verPlat}-${arch}`

  for (const root of resourceRoots()) {
    const base = path.join(root, 'sing-box', `${platDir}-${arch}`)
    const direct = [
      path.join(base, verDir, exeName),
      path.join(base, exeName)
    ]
    for (const c of direct) {
      if (existsSync(c)) return c
    }
    // 兜底：平台目录下任意版本子目录里找 exe（版本号升级后不必改代码）
    try {
      for (const sub of readdirSync(base, { withFileTypes: true })) {
        if (sub.isDirectory()) {
          const p = path.join(base, sub.name, exeName)
          if (existsSync(p)) return p
        }
      }
    } catch { /* base 不存在 */ }
    const rootExe = path.join(root, 'sing-box', exeName)
    if (existsSync(rootExe)) return rootExe
  }
  return null
}

/** 代理出站标签：route final、DNS remote detour 均引用该标签。 */
const PROXY_OUTBOUND_TAG = 'proxy'
/** 明文 DNS 默认端口（UDP）。 */
const DNS_UDP_PORT = 53

/** 生成 sing-box TUN 配置：TUN inbound（auto_route 接管全流量含 UDP）。
 *  sing-box http 出站原生支持 Basic 账密认证，TUN 直连远端代理即可，无需本地中间商转发
 * （中间商仅用于浏览器/系统代理场景：Chrome 不走系统凭据管理器，认证在本地无鉴权端口层完成）。
 *  DNS 分两阶段：
 *   1. 启动前：代理尚未建立，出站服务器入口若为域名，只能用 local 系统解析器前置解析（default_domain_resolver）；
 *   2. TUN 运行后：外网域名一律由下发的远程 DNS（明文 UDP 或加密 DoH）经代理出站隧道解析（dns.final），
 *      本机不做直连 DNS。私网地址走 direct 直连。
 *  DNS 上游由服务端容器环境变量下发，客户端不写死。
 *  必备规则：hijack-dns 接管 TUN 抓到的 53、私网直连、远程 DNS 走代理出站。 */

/** 解析 DoH 地址：支持完整 URL（https://host[:port]/path）或裸 host/IP；返回 server、可选端口与 path。 */
function splitDohAddr(addr: string): { host: string; port?: number; path: string } {
  let host = addr.trim()
  let path = '/dns-query'
  const m = addr.trim().match(/^https?:\/\/([^/]+)(\/[^?]*)?/)
  if (m) {
    host = m[1]
    path = m[2] || '/dns-query'
  }
  const hm = host.match(/^(.+):(\d+)$/)
  if (hm) return { host: hm[1], port: Number(hm[2]), path }
  return { host, path }
}

/** 按下发的 DNS 配置构造 dns.servers 与 final：local 前置解析；明文 UDP 主/备；可选 DoH 加密上游。 */
function buildDns(remote: TunTarget): { servers: Record<string, unknown>[]; final: string } {
  const servers: Record<string, unknown>[] = [{ type: 'local', tag: 'local' }]
  const primary = (remote.dnsPrimary || '').trim()
  const secondary = (remote.dnsSecondary || '').trim()
  const secureAddr = (remote.dnsSecureAddr || '').trim()
  const secure = !!remote.dnsSecure && secureAddr !== ''
  let final = 'local'

  if (primary) {
    servers.push({ type: 'udp', tag: 'primary', server: primary, server_port: DNS_UDP_PORT, detour: PROXY_OUTBOUND_TAG })
    final = 'primary'
  }
  if (secondary) {
    servers.push({ type: 'udp', tag: 'secondary', server: secondary, server_port: DNS_UDP_PORT, detour: PROXY_OUTBOUND_TAG })
  }
  if (secure) {
    const doh = splitDohAddr(secureAddr)
    const secureServer: Record<string, unknown> = { type: 'https', tag: 'secure', server: doh.host, path: doh.path, detour: PROXY_OUTBOUND_TAG }
    if (doh.port) secureServer.server_port = doh.port
    servers.push(secureServer)
    final = 'secure'
  }
  return { servers, final }
}

/** 按账号协议类型构造代理出站。socks5=TCP+UDP；http=明文隧道（隧道内承载 HTTP/HTTPS 目标）。 */
function proxyOutbound(remote: TunTarget): Record<string, unknown> {
  const auth = { username: remote.username || '', password: remote.password || '' }
  switch (remote.type) {
    case 'socks5':
      return {
        type: 'socks', tag: PROXY_OUTBOUND_TAG, server: remote.host, server_port: remote.port,
        version: '5', network: ['tcp', 'udp'], ...auth
      }
    default:
      return { type: 'http', tag: PROXY_OUTBOUND_TAG, server: remote.host, server_port: remote.port, ...auth }
  }
}

function buildConfig(remote: TunTarget): string {
  const tunAddr = [TUN_INET4]
  const dns = buildDns(remote)
  const config = {
    // 日志档位：sing-box 合法枚举为 trace/debug/info/warn/error/fatal/panic，无 verbose；
    // 「verbose 详细档」映射为最细的 trace（保留栈组装、路由命中、出站拨号细节，便于定位 TCP 不出站）。
    log: { level: 'trace', output: tunLogPath() },
    dns: {
      servers: dns.servers,
      final: dns.final,
      strategy: 'ipv4_only'
    },
    inbounds: [
      { type: 'tun', tag: 'tun-in', interface_name: TUN_IF_NAME, address: tunAddr, auto_route: true, strict_route: true, stack: 'system', mtu: 1500 }
    ],
    outbounds: [proxyOutbound(remote), { type: 'direct', tag: 'direct' }],
    route: {
      auto_detect_interface: true,
      default_domain_resolver: 'local',
      rules: [
        // 与官方基础 TUN 示例对齐：先嗅探协议；hijack-dns 必须限定 protocol:dns，
        // 否则无条件的 hijack-dns 会把非 DNS 的 TCP 会话一并劫持到 DNS 模块，导致 TCP 不出站。
        { action: 'sniff' },
        { protocol: 'dns', action: 'hijack-dns' },
        { ip_is_private: true, action: 'route', outbound: 'direct' }
      ],
      final: PROXY_OUTBOUND_TAG
    }
  }
  return JSON.stringify(config, null, 2)
}

/** 启动 TUN 全局代理（setup 阶段）：先完整 destroy 旧进程/残留网卡，再建网卡、启动进程、绑 IP。 */
export async function startTunProxy(t: TunTarget): Promise<{ ok: boolean; error?: string }> {
  const host = (t.host || '').trim()
  const port = Number(t.port)
  tunLog('LOG', `启动 TUN：目标 ${host}:${port} 协议=${t.type || 'http'}`)
  if (!host || !port) {
    tunLog('ERROR', '代理地址不完整，中止')
    return { ok: false, error: '代理地址不完整' }
  }

  // 步骤 1/6：完整 destroy——停止旧 sing-box 并删除残留 TUN 网卡；重连也先删后建，不复用旧设备。
  tunLog('LOG', '步骤 1/6：停止旧 TUN 进程与网卡')
  const destroyed = await stopTunProxy()
  if (!destroyed.ok) {
    tunLog('ERROR', '停止旧 TUN 失败：' + (destroyed.error || '未知错误'))
    return { ok: false, error: '停止旧 TUN 失败：' + (destroyed.error || '未知错误') }
  }
  tunLog('LOG', '旧 TUN 已停止' + (destroyed.skipped ? '（无残留，跳过清理）' : ''))

  // 步骤 2/6：兜底清理上次异常退出残留的 wintun 网卡，避免同名冲突。
  tunLog('LOG', '步骤 2/6：检查并清理残留 wintun 网卡')
  const leftover = await removeOursAdapter()
  if (!leftover.ok) {
    tunLog('ERROR', '残留网卡未释放：' + (leftover.detail || '未知'))
    return { ok: false, error: '残留 TUN 网卡未释放，无法创建虚拟网卡' + (leftover.detail ? '：' + leftover.detail : '，请重启电脑后重试') }
  }
  tunLog('LOG', '残留网卡检查通过' + (leftover.detail ? '（' + leftover.detail + '）' : ''))

  // 步骤 3/6：直连远端代理验证账密与连通性，失败则不写 TUN 配置。
  tunLog('LOG', '步骤 3/6：直连远端代理验证账密与连通性')
  const remote = await probeRemoteProxy(t)
  if (!remote.ok) {
    tunLog('ERROR', '远端代理验证失败：' + (remote.error || remote.status || '未知错误'))
    return { ok: false, error: '远端代理验证失败：' + (remote.error || remote.status || '未知错误') }
  }
  tunLog('LOG', '远端代理验证通过：' + (remote.status || 'OK'))

  // 步骤 4/6：定位内置二进制、写配置并离线校验。
  tunLog('LOG', '步骤 4/6：定位内置 sing-box 二进制并写配置')
  const exe = resolveSingBox()
  if (!exe) {
    tunLog('ERROR', '未找到内置 sing-box 二进制')
    return { ok: false, error: '未找到内置 sing-box 二进制，请确认随包资源完整' }
  }
  tunExePath = exe
  tunLog('LOG', 'sing-box 路径：' + exe)

  // 配置写到 userData 稳定目录（提权后的进程也能稳定读取），日志同目录落盘
  const dir = tunDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  tunConfigPath = path.join(dir, 'config.json')
  writeFileSync(tunConfigPath, buildConfig(t), 'utf8')
  tunLog('LOG', '配置已写入：' + tunConfigPath)

  // Linux 需可执行位
  if (process.platform !== 'win32') { try { chmodSync(exe, 0o755) } catch { /* ignore */ } }

  // 预检：先在当前进程内校验配置合法性，避免拉起一个启动即退出的死进程
  const chk = await checkConfig(exe, tunConfigPath)
  if (!chk.ok) {
    tunLog('ERROR', 'TUN 配置校验失败：' + chk.error)
    return { ok: false, error: 'TUN 配置校验失败：' + chk.error }
  }
  tunLog('LOG', '配置离线校验通过（sing-box check 退出码 0）')

  // 步骤 5/6：判断自身权限，有权限直接 spawn 保留句柄；无权限走三端统一提权弹窗后后台拉起。
  tunLog('LOG', '步骤 5/6：启动 sing-box 守护进程')
  let started: { ok: boolean; error?: string }
  try {
    started = await launchTunDaemon(exe, ['run', '-c', tunConfigPath])
  } catch (e) {
    tunLog('ERROR', '启动守护进程抛异常：' + String(e))
    return { ok: false, error: String(e) }
  }
  if (!started.ok) {
    tunLog('ERROR', '守护进程未启动：' + (started.error || '未知'))
    return started
  }

  // 步骤 6/6：确认 TUN 虚拟网卡已真正创建（网卡名出现 + 进程存活），再复核 IPv4 地址。
  tunLog('LOG', '步骤 6/6：等待 TUN 网卡就绪并复核地址')
  const up = await waitTunUp(4000)
  if (!up.ok) {
    const tail = readLogTail()
    await stopTunProxy()
    let why: string
    if (!up.alive) why = 'sing-box 进程未存活（提权未拉起或启动即退出）'
    else if (!up.adapter) why = '进程存活但 wintun 网卡未枚举（驱动加载/权限/接口名未命中）'
    else why = '网卡与进程状态异常'
    const parts = [
      why,
      `进程存活=${up.alive}`,
      `网卡出现=${up.adapter}`,
      `本次已提权=${lastElevated}`,
      tail ? 'sing-box 日志尾行：' + tail : '无 sing-box 日志输出'
    ]
    tunLog('ERROR', 'TUN 网卡未就绪：' + parts.join('；'))
    return { ok: false, error: 'TUN 虚拟网卡未创建：' + parts.join('；') }
  }
  tunLog('LOG', `TUN 网卡就绪（进程存活=${up.alive}，网卡出现=${up.adapter}）`)

  // 复核/兜底绑定 IPv4 地址：sing-box 自动配地址失败时，用 netsh 静态绑定，再复核地址是否落上接口。
  const addr = await ensureAdapterAddress()
  if (!(await oursAdapterPresent())) {
    const tail = readLogTail()
    await stopTunProxy()
    const parts = ['TUN 网卡未绑定 IPv4 地址', addr.detail ? '绑定结果：' + addr.detail : '', tail ? '日志：' + tail : ''].filter(Boolean)
    tunLog('ERROR', parts.join('；'))
    return { ok: false, error: parts.join('；') }
  }
  tunLog('LOG', 'IPv4 地址复核通过')

  // TUN 接管全流量：清掉本机可能残留的我方系统 HTTP 代理（第三方代理由系统代理守卫保留不动）。
  await clearSystemProxy().catch(() => {})
  tunLog('LOG', 'TUN 全局代理已接管，残留系统代理已清理')
  return started
}

/** 预检配置：在当前进程内跑 sing-box check，返回校验错误信息。 */
function checkConfig(exe: string, cfg: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(exe, ['check', '-c', cfg], { windowsHide: true }, (err, _stdout, stderr) => {
      if (err) return resolve({ ok: false, error: String(stderr || err.message || '').slice(0, 300) })
      resolve({ ok: true })
    })
  })
}

/** 读取 sing-box 日志末尾几行，便于把真实 FATAL 带回界面。 */
function readLogTail(): string {
  try {
    if (!existsSync(tunLogPath())) return ''
    const txt = readFileSync(tunLogPath(), 'utf8')
    const lines = txt.trim().split(/\r?\n/).filter(Boolean)
    return lines.slice(-3).join(' | ').slice(0, 300)
  } catch { return '' }
}

/** 统一启动守护进程：已有权限直接 spawn 留句柄；无权限走三端统一提权弹窗后后台拉起。 */
async function launchTunDaemon(exe: string, args: string[]): Promise<{ ok: boolean; error?: string }> {
  const elevated = isElevated()
  lastElevated = elevated
  if (elevated) {
    tunLog('LOG', '主进程已提权（isElevated=true），直通启动 sing-box，不再弹 UAC')
    return spawnDirect(exe, args)
  }
  tunLog('LOG', '主进程未提权（isElevated=false），走 RunAs 提权后台拉起 sing-box')
  const r = await spawnElevatedDetached(exe, args)
  if (r.alreadyElevated) {
    lastElevated = true
    tunLog('LOG', '提权工具回传已提权，直通启动 sing-box')
    return spawnDirect(exe, args)
  }
  if (!r.ok) {
    tunLog('ERROR', 'RunAs 提权启动失败：' + (r.cancelled ? '用户取消了管理员授权' : (r.error || '未知')))
    return { ok: false, error: r.cancelled ? '用户取消了管理员授权' : (r.error || '提权启动失败') }
  }
  tunLog('LOG', 'RunAs 提权命令已返回，等待网卡与进程就绪')
  return { ok: true }
}

/** 直接 spawn 并保持句柄（已有管理员/root 权限）。 */
function spawnDirect(exe: string, args: string[]): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const p = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let errBuf = ''
    p.stderr?.on('data', (d) => { errBuf += String(d) })
    p.once('error', (e) => {
      tunLog('ERROR', 'sing-box 启动失败：' + e.message + (errBuf ? ' / stderr: ' + errBuf.slice(0, 200) : ''))
      resolve({ ok: false, error: 'sing-box 启动失败：' + e.message + (errBuf ? ' / ' + errBuf.slice(0, 200) : '') })
    })
    setTimeout(() => {
      if (p.exitCode !== null && p.exitCode !== 0) {
        tunLog('ERROR', 'sing-box 退出码 ' + p.exitCode + (errBuf ? '：' + errBuf.slice(0, 200) : ''))
        resolve({ ok: false, error: 'sing-box 退出码 ' + p.exitCode + (errBuf ? '：' + errBuf.slice(0, 200) : '') }); return
      }
      if (p.exitCode === 0) {
        tunLog('ERROR', 'sing-box 立即退出' + (errBuf ? '：' + errBuf.slice(0, 200) : ''))
        resolve({ ok: false, error: 'sing-box 立即退出' + (errBuf ? '：' + errBuf.slice(0, 200) : '') }); return
      }
      tunProc = p
      tunLog('LOG', 'sing-box 进程已拉起 pid=' + p.pid)
      resolve({ ok: true })
    }, 2000)
    p.once('exit', () => { if (tunProc === p) tunProc = null })
  })
}

/** Windows：按接口名查询网卡是否存在（Get-NetAdapter 能列出 Disconnected 媒体断开的适配器，比 netsh show addresses 可靠）。 */
function winAdapterByName(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ps = `Get-NetAdapter -Name '${name}' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name`
    execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true }, (err, stdout) => {
      resolve(!err && stdout.trim() !== '')
    })
  })
}

/** Windows：扫 PnP Net 设备，找我方专属接口名命中的残留 wintun 设备。
 *  归属守卫：只认 mochi-tun 这个我方名字，第三方 wintun（Clash/Mullvad 等）名字不同，不误伤。 */
function winPnpOursDevices(): Promise<Array<{ id: string; name: string }>> {
  return new Promise((resolve) => {
    const ps = [
      `$devs = @(Get-PnpDevice -Class Net -ErrorAction SilentlyContinue)`,
      `$target = @($devs | Where-Object { $_.FriendlyName -eq '${TUN_IF_NAME}' -or $_.InstanceId -match [regex]::Escape('${TUN_IF_NAME}') })`,
      `$target | ForEach-Object { $_.InstanceId + '||' + $_.FriendlyName }`
    ].join('; ')
    execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve([])
      const list = stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => {
        const [id, name] = line.split('||')
        return { id: id || '', name: name || '' }
      })
      resolve(list)
    })
  })
}

/** 仅按我方专属接口名检测 TUN 网卡是否存在（不要求地址，兼容残留地址已丢失的场景）。
 *  Windows 双口径：Get-NetAdapter 名字 ∪ PnP 设备；孤儿 wintun 未被 NetAdapter 列出时，PnP 仍能兜底命中。 */
function adapterNamePresent(): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean) => resolve(ok)
    if (process.platform === 'win32') {
      winAdapterByName(TUN_IF_NAME).then(async (byName) => {
        if (byName) return done(true)
        const pnp = await winPnpOursDevices()
        done(pnp.length > 0)
      })
    } else if (process.platform === 'darwin') {
      const { exec } = require('node:child_process') as typeof import('node:child_process')
      exec('ifconfig', (err, stdout) => done(!err && stdout.includes(TUN_IF_NAME)))
    } else {
      const { exec } = require('node:child_process') as typeof import('node:child_process')
      exec('ip -4 addr show', (err, stdout) => done(!err && stdout.includes(TUN_IF_NAME)))
    }
  })
}

/** 删除我方残留 TUN 网卡（归属守卫：仅我方接口名）。
 *  分层清理：先确认进程在则强杀 → 禁用网卡/清地址 → PnP 卸载孤儿设备；回传真实报错。
 *  返回 ok=false 表示网卡仍残留，调用方应阻断启动，避免复用断开的旧设备误判就绪。 */
async function removeOursAdapter(): Promise<{ ok: boolean; detail: string }> {
  // Windows 双口径：先扫 PnP 找我方残留设备；NetAdapter 未列出的孤儿 wintun 也能命中。
  let pnpTargets: Array<{ id: string; name: string }> = []
  if (process.platform === 'win32') {
    pnpTargets = await winPnpOursDevices()
    if (pnpTargets.length === 0) { tunLog('LOG', '未发现残留我方 wintun 设备（PnP 扫描为空）'); return { ok: true, detail: '' } }
    tunLog('LOG', '检测到残留 TUN 网卡，先删除后重建：' + TUN_IF_NAME + '，PnP 设备：' + pnpTargets.map((d) => d.id).join('; '))
  } else {
    if (!(await adapterNamePresent())) return { ok: true, detail: '' }
    tunLog('LOG', '检测到残留 TUN 网卡，先删除后重建：' + TUN_IF_NAME)
  }

  let detail = ''
  if (process.platform === 'win32') {
    const ps = [
      `$name = '${TUN_IF_NAME}'`,
      `if (Get-Process sing-box -ErrorAction SilentlyContinue) { taskkill /F /IM sing-box.exe 2>$null }`,
      `$errs = @()`,
      `try { Disable-NetAdapter -Name $name -Confirm:$false -ErrorAction Stop } catch { $errs += $_.Exception.Message }`,
      `netsh interface set interface name="$name" admin=disable 2>$null`,
      `netsh interface ip delete address name="$name" addr=${TUN_INET4_ADDR} 2>$null`,
      `$devs = @(Get-PnpDevice -Class Net -ErrorAction SilentlyContinue)`,
      `$target = @($devs | Where-Object { $_.FriendlyName -eq $name -or $_.InstanceId -match [regex]::Escape($name) })`,
      `foreach ($d in $target) { try { pnputil /remove-device "$($d.InstanceId)" 2>$null } catch { $errs += $_.Exception.Message } }`,
      `$list = ($devs | ForEach-Object { $_.FriendlyName + ' [' + $_.InstanceId + ']' }) -join '; '`,
      `if (-not $target) { $errs += 'PnP 未匹配到 ' + $name + '；现有 Net 设备: ' + $list }`,
      `if ($errs.Count) { $errs -join ' | ' } else { $list }`
    ].join('; ')
    const r = await runElevatedCapture(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps])
    detail = (r.stderr || r.stdout || r.error || '').trim().slice(0, 300)
    if (!r.ok && !detail) detail = `清理命令退出码 ${r.exitCode ?? '未知'}`
  } else if (process.platform === 'linux') {
    const r = await runElevated(['ip', 'link', 'del', TUN_IF_NAME]).catch(() => ({ ok: false, error: 'ip link del 失败' }))
    detail = r.error || ''
  }

  // 轮询等待网卡消失，最多 ~3s
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 300))
    if (!(await adapterNamePresent())) { tunLog('LOG', '残留网卡已删除'); return { ok: true, detail: '' } }
  }
  tunLog('WARN', '残留网卡未能完全删除：' + detail)
  return { ok: false, detail }
}

/** 判断现有 TUN 网卡是否为本软件创建（我方接口名 + 我方内网地址同时命中才算）。 */
function oursAdapterPresent(): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean) => resolve(ok)
    if (process.platform === 'win32') {
      winAdapterByName(TUN_IF_NAME).then((byName) => {
        if (!byName) return done(false)
        const { execFile } = require('node:child_process') as typeof import('node:child_process')
        execFile('netsh', ['interface', 'ipv4', 'show', 'addresses'], (err, stdout) => {
          if (err) return done(false)
          done(stdout.includes(TUN_IF_NAME) && stdout.includes(TUN_INET4_ADDR))
        })
      })
    } else if (process.platform === 'darwin') {
      const { exec } = require('node:child_process') as typeof import('node:child_process')
      exec('ifconfig', (err, stdout) => done(!err && stdout.includes(TUN_IF_NAME) && stdout.includes(TUN_INET4_ADDR)))
    } else {
      const { exec } = require('node:child_process') as typeof import('node:child_process')
      exec('ip -4 addr show', (err, stdout) => done(!err && stdout.includes(TUN_IF_NAME) && stdout.includes(TUN_INET4_ADDR)))
    }
  })
}

/** 查询网卡上是否已绑定我方 IPv4 地址（Windows 走 netsh；非 Windows 视为已由 sing-box 配好）。 */
function adapterHasAddress(): Promise<boolean> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(true)
    const { execFile } = require('node:child_process') as typeof import('node:child_process')
    execFile('netsh', ['interface', 'ipv4', 'show', 'addresses'], (err, stdout) => {
      if (err) return resolve(false)
      resolve(stdout.includes(TUN_IF_NAME) && stdout.includes(TUN_INET4_ADDR))
    })
  })
}

/** 兜底绑定 TUN 网卡 IPv4 地址：接口已带我方地址则跳过；否则提权用 netsh 静态绑定。
 *  wintun 为点到点链路，不写网关（默认路由由 auto_route 路由表实现）。 */
async function ensureAdapterAddress(): Promise<{ ok: boolean; detail: string }> {
  if (process.platform !== 'win32') return { ok: true, detail: '' }
  if (await adapterHasAddress()) { tunLog('LOG', '网卡已绑定 IPv4 地址 ' + TUN_INET4_ADDR); return { ok: true, detail: '' } }
  tunLog('LOG', '网卡未绑定 IPv4 地址，兜底静态绑定 ' + TUN_INET4_ADDR)
  const r = await runElevatedCapture([
    'netsh', 'interface', 'ip', 'set', 'address',
    `name=${TUN_IF_NAME}`, 'static', TUN_INET4_ADDR, TUN_INET4_MASK
  ])
  const detail = (r.stderr || r.stdout || r.error || '').trim().slice(0, 200)
  tunLog(r.ok ? 'LOG' : 'ERROR', '兜底绑地址结果：' + (r.ok ? 'OK' : ('退出码 ' + (r.exitCode ?? '未知') + (detail ? '：' + detail : ''))))
  return { ok: r.ok, detail }
}

/** 等待结果：网卡是否出现、进程是否存活分别记录，供失败归因区分"进程没起来"与"网卡没枚举"。 */
interface WaitUpResult { ok: boolean; adapter: boolean; alive: boolean }

/** 轮询等待 TUN 网卡出现，超时（ms）内未出现网卡名或进程已退出则判定失败。
 *  就绪判定只要求网卡名在 + sing-box 进程存活；IPv4 地址由 ensureAdapterAddress 兜底绑定后单独复核。 */
async function waitTunUp(timeoutMs: number): Promise<WaitUpResult> {
  const start = Date.now()
  let lastAdapter = false
  let lastAlive = false
  let ticks = 0
  while (Date.now() - start < timeoutMs) {
    const iface = await adapterNamePresent()
    const alive = !!tunProc || (process.platform === 'win32' && await winSingBoxRunning())
    lastAdapter = iface
    lastAlive = alive
    ticks++
    tunLog('LOG', `等待就绪第 ${ticks} 次：网卡出现=${iface} 进程存活=${alive}`)
    if (iface && alive) return { ok: true, adapter: true, alive: true }
    await new Promise((r) => setTimeout(r, 300))
  }
  tunLog('WARN', `等待就绪超时（${timeoutMs}ms）：网卡出现=${lastAdapter} 进程存活=${lastAlive}`)
  return { ok: false, adapter: lastAdapter, alive: lastAlive }
}

/** Windows：检查 sing-box.exe 是否仍在运行（TUN 网卡随进程退出释放）。 */
function winSingBoxRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    const { execFile } = require('node:child_process') as typeof import('node:child_process')
    execFile('tasklist', ['/IM', 'sing-box.exe', '/FO', 'CSV'], (err, stdout) => {
      if (err) return resolve(false)
      resolve(/sing-box\.exe/i.test(stdout))
    })
  })
}

/** Unix：等待子进程退出，超时则不再等待。 */
function waitProcExit(p: ChildProcess | null, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (!p) return resolve()
    const timer = setTimeout(() => resolve(), ms)
    p.once('exit', () => { clearTimeout(timer); resolve() })
  })
}

/** destroy 阶段：停止 sing-box 进程并删除 TUN 网卡。
 *  分步存在性判断：先查进程在不在、再查网卡在不在；不存在的步骤直接跳过，不盲目 kill / 卸载设备。
 *  归属按我方专属接口名 mochi-tun 判定（不要求残留地址还在）；第三方网卡名字不同，不会误伤。 */
export async function stopTunProxy(): Promise<{ ok: boolean; error?: string; skipped?: boolean }> {
  const procAlive = !!tunProc || (process.platform === 'win32' && await winSingBoxRunning())
  const adapterPresent = await adapterNamePresent()
  if (!procAlive && !adapterPresent) {
    tunProc = null
    if (tunConfigPath && existsSync(tunConfigPath)) { try { rmSync(tunConfigPath, { force: true }) } catch { /* ignore */ } }
    tunLog('LOG', '未检测到我方 TUN 进程/网卡，跳过清理（保留第三方代理）')
    return { ok: true, skipped: true }
  }
  tunLog('LOG', `停止 TUN：进程存活=${procAlive} 网卡存在=${adapterPresent}`)
  try {
    if (process.platform === 'win32') {
      // 第一步：停进程（仅当进程确实在运行）
      if (procAlive) {
        const { execFile } = require('node:child_process') as typeof import('node:child_process')
        const kill = () => new Promise<void>((res) => { execFile('taskkill', ['/IM', 'sing-box.exe', '/F'], () => res()) })
        await kill()
        // 轮询等待进程退出，最多 ~1.6s；仍存活则再强杀一次
        for (let i = 0; i < 8; i++) {
          if (!(await winSingBoxRunning())) break
          await new Promise((r) => setTimeout(r, 200))
        }
        if (await winSingBoxRunning()) {
          await kill()
          await new Promise((r) => setTimeout(r, 200))
        }
        if (await winSingBoxRunning()) {
          tunProc = null
          if (tunConfigPath && existsSync(tunConfigPath)) { try { rmSync(tunConfigPath, { force: true }) } catch { /* ignore */ } }
          tunLog('ERROR', 'sing-box 进程仍在运行，TUN 网卡可能未释放')
          return { ok: false, error: 'sing-box 进程仍在运行，TUN 网卡可能未释放' }
        }
      }
      tunProc = null
      if (tunConfigPath && existsSync(tunConfigPath)) { try { rmSync(tunConfigPath, { force: true }) } catch { /* ignore */ } }
      // 第二步：删网卡（仅当网卡确实存在）；删不干净回传错误，由 setup 阶段阻断重建。
      if (adapterPresent) {
        const leftover = await removeOursAdapter()
        if (!leftover.ok) return { ok: false, error: '残留 TUN 网卡未释放' + (leftover.detail ? '：' + leftover.detail : '') }
      }
      tunLog('LOG', '已停止 TUN 代理，进程已退出')
      return { ok: true }
    }
    const p = tunProc
    if (p) {
      p.kill('SIGTERM')
      await waitProcExit(p, 1000)
      if (p.exitCode === null) p.kill('SIGKILL')
      await waitProcExit(p, 500)
    }
    tunProc = null
    if (tunConfigPath && existsSync(tunConfigPath)) { try { rmSync(tunConfigPath, { force: true }) } catch { /* ignore */ } }
    if (adapterPresent) {
      const leftover = await removeOursAdapter()
      if (!leftover.ok) return { ok: false, error: '残留 TUN 网卡未释放' + (leftover.detail ? '：' + leftover.detail : '') }
    }
    tunLog('LOG', '已停止 TUN 代理，进程已退出')
    return { ok: true }
  } catch (e) {
    tunLog('ERROR', '停止失败：' + String(e))
    return { ok: false, error: String(e) }
  }
}

export function getTunActive(): boolean { return !!tunProc }

/** 阶段化别名：tunSetup = 建网卡 / 启动进程 / 绑 IP；tunDestroy = 停进程 / 删网卡。 */
export const tunSetup = startTunProxy
export const tunDestroy = stopTunProxy
