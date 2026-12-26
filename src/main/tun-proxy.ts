/**
 * TUN 全局代理（sing-box）：创建虚拟网卡接管全部流量（含 UDP，解决游戏/授权不走代理的流量）。
 * 三端支持：Windows/Linux/macOS，二进制随包内置（resources/sing-box/<plat>-<arch>/）。
 * 需要管理员/root 权限创建 TUN 网卡与自动路由：
 *   - Windows：若当前非 elevated，用 Start-Process -Verb RunAs 提权启动（触发 UAC）；停止用 taskkill。
 *   - macOS：用 osascript administrator privileges 提权。
 *   - Linux：要求以 root/sudo 运行客户端；否则尝试 pkexec。
 */
import { spawn, ChildProcess } from 'node:child_process'
import { writeFileSync, mkdirSync, existsSync, rmSync, chmodSync, readdirSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { app } from 'electron'
import { startLocalForward, stopLocalForward } from './local-proxy'
import { probeRemoteProxy, probeLocalProxy } from './proxy-probe'

export interface TunTarget { host: string; port: number; username?: string; password?: string }

let tunProc: ChildProcess | null = null
let tunConfigPath = ''
let tunExePath = ''

const SING_VERSION = '1.14.3'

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

/** 生成 sing-box TUN 配置：TUN inbound（auto_route 接管全流量含 UDP）。
 *  Windows/Linux：出站挂本地中间商（无鉴权，认证在中间商层完成）。
 *  macOS：系统/出站支持账密直连，跳过中间商，出站直连远端带账密。 */
function buildConfig(remote: TunTarget, local: { host: string; port: number } | null): string {
  const tunAddr = ['172.19.0.1/30']
  const relayOutbound = local
    ? { type: 'http', tag: 'proxy', server: local.host, server_port: local.port }
    : {
        type: 'http', tag: 'proxy', server: remote.host, server_port: remote.port,
        username: remote.username || '', password: remote.password || ''
      }
  return JSON.stringify({
    log: { level: 'info' },
    inbounds: [
      { type: 'tun', tag: 'tun-in', address: tunAddr, auto_route: true, strict_route: true, stack: 'system', mtu: 1500 }
    ],
    outbounds: [relayOutbound, { type: 'direct', tag: 'direct' }],
    route: { final: 'proxy', auto_detect_interface: true }
  }, null, 2)
}

/** 启动 TUN 全局代理。Windows 提权（UAC），macOS 提权（osascript），Linux 需 root。 */
export async function startTunProxy(t: TunTarget): Promise<{ ok: boolean; error?: string }> {
  const host = (t.host || '').trim()
  const port = Number(t.port)
  if (!host || !port) return { ok: false, error: '代理地址不完整' }

  stopTunProxy() // 先停旧的

  // 第一步：直连远端代理验证账密与连通性，失败则不起中间商、不写 TUN 配置。
  const remote = await probeRemoteProxy(t)
  if (!remote.ok) return { ok: false, error: '远端代理验证失败：' + (remote.error || remote.status || '未知错误') }
  console.log('[tun] 远端代理验证通过', remote.status || '')

  const exe = resolveSingBox()
  if (!exe) return { ok: false, error: '未找到内置 sing-box 二进制，请确认随包资源完整' }
  tunExePath = exe

  // Windows/Linux：起本地无鉴权中间商，sing-box 出站只连 127.0.0.1，认证在中间商层完成。
  // macOS：出站支持账密直连，跳过中间商，直接连远端（由系统代理同一模式选择控制）。
  const useRelay = process.platform !== 'darwin'
  let localPort = 0
  if (useRelay) {
    try {
      localPort = await startLocalForward(host, port, t.username || '', t.password || '')
    } catch (e) {
      return { ok: false, error: '本地中间商启动失败：' + String(e) }
    }
    // 第三步：经中间商复测可上网，失败回滚中间商，不写 TUN 配置。
    const local = await probeLocalProxy(localPort)
    if (!local.ok) {
      stopLocalForward()
      return { ok: false, error: '本地中间商出口验证失败：' + (local.error || local.status || '未知错误') }
    }
    console.log('[tun] 中间商出口验证通过', local.status || '')
  }

  // 配置文件写到临时目录
  const confDir = path.join(os.tmpdir(), 'mochi-tun')
  if (!existsSync(confDir)) mkdirSync(confDir, { recursive: true })
  tunConfigPath = path.join(confDir, 'config.json')
  writeFileSync(tunConfigPath, buildConfig(t, useRelay ? { host: '127.0.0.1', port: localPort } : null), 'utf8')

  // Linux 需可执行位
  if (process.platform !== 'win32') { try { chmodSync(exe, 0o755) } catch { /* ignore */ } }

  try {
    if (process.platform === 'win32') {
      const elevated = await spawnElevatedWindows(exe, ['run', '-c', tunConfigPath])
      if (!elevated.ok) stopLocalForward()
      return elevated
    }
    if (process.platform === 'darwin') {
      const mac = await spawnElevatedMac(exe, ['run', '-c', tunConfigPath])
      if (!mac.ok) stopLocalForward()
      return mac
    }
    // Linux：直接 spawn；若无 root 权限，TUN 网卡创建失败会立即报错
    const direct = await spawnDirect(exe, ['run', '-c', tunConfigPath])
    if (!direct.ok) stopLocalForward()
    return direct
  } catch (e) {
    stopLocalForward()
    return { ok: false, error: String(e) }
  }
}

/** Windows：若当前非 elevated，用 Start-Process -Verb RunAs 提权（UAC）；否则直接 spawn。 */
function spawnElevatedWindows(exe: string, args: string[]): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const { execFile } = require('node:child_process') as typeof import('node:child_process')
    execFile('net', ['session'], (err) => {
      const isAdmin = !err
      if (isAdmin) {
        resolve(spawnDirect(exe, args))
        return
      }
      // 非 admin：提权启动（UAC），进程由用户确认；停止用 taskkill
      const argStr = [exe, ...args].map((a) => `"${a.replace(/"/g, '""')}"`).join(' ')
      const { exec } = require('node:child_process') as typeof import('node:child_process')
      exec(`powershell -NoProfile -Command "Start-Process -Verb RunAs -FilePath '${exe.replace(/'/g, "''")}' -ArgumentList 'run','-c','${tunConfigPath.replace(/'/g, "''")}'"`, (e) => {
        if (e) { console.error('[tun] 提权启动失败（用户可能取消 UAC）', e); resolve({ ok: false, error: '提权启动失败：' + e.message }) }
        else { console.log('[tun] 已发起 UAC 提权启动 sing-box'); resolve({ ok: true }) }
      })
    })
  })
}

/** macOS：用 osascript 以管理员权限运行。 */
function spawnElevatedMac(exe: string, args: string[]): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const argStr = [exe, ...args].map((a) => `"${a.replace(/"/g, '\\"')}"`).join(' ')
    const { exec } = require('node:child_process') as typeof import('node:child_process')
    exec(`osascript -e 'do shell script "${argStr}" with administrator privileges'`, (e) => {
      if (e) { console.error('[tun] macOS 提权失败', e); resolve({ ok: false, error: 'macOS 提权失败：' + e.message }) }
      else { console.log('[tun] macOS sing-box 已提权启动'); resolve({ ok: true }) }
    })
  })
}

/** 直接 spawn 并保持句柄（Linux 直连、Windows 已 admin）。 */
function spawnDirect(exe: string, args: string[]): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const p = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let errBuf = ''
    p.stderr?.on('data', (d) => { errBuf += String(d) })
    p.once('error', (e) => { console.error('[tun] sing-box 启动失败', e, errBuf); resolve({ ok: false, error: 'sing-box 启动失败：' + e.message + (errBuf ? ' / ' + errBuf.slice(0, 200) : '') }) })
    setTimeout(() => {
      if (p.exitCode !== null && p.exitCode !== 0) { resolve({ ok: false, error: 'sing-box 退出码 ' + p.exitCode + (errBuf ? '：' + errBuf.slice(0, 200) : '') }); return }
      if (p.exitCode === 0) { resolve({ ok: false, error: 'sing-box 立即退出' + (errBuf ? '：' + errBuf.slice(0, 200) : '') }); return }
      tunProc = p
      console.log('[tun] sing-box TUN 已启动 pid=' + p.pid)
      resolve({ ok: true })
    }, 1500)
    p.once('exit', () => { if (tunProc === p) tunProc = null })
  })
}

/** 停止 TUN 代理：kill sing-box（Windows 用 taskkill，含提权启动的无句柄进程）。 */
export async function stopTunProxy(): Promise<{ ok: boolean; error?: string }> {
  try {
    if (process.platform === 'win32') {
      const { execFile } = require('node:child_process') as typeof import('node:child_process')
      await new Promise<void>((res) => { execFile('taskkill', ['/IM', 'sing-box.exe', '/F'], () => res()) })
    } else {
      tunProc?.kill('SIGTERM')
    }
    tunProc = null
    if (tunConfigPath && existsSync(tunConfigPath)) { try { rmSync(tunConfigPath, { force: true }) } catch { /* ignore */ } }
    console.log('[tun] 已停止 TUN 代理')
    return { ok: true }
  } catch (e) {
    console.error('[tun] 停止失败', e)
    return { ok: false, error: String(e) }
  }
}

export function getTunActive(): boolean { return !!tunProc }
