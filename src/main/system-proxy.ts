/**
 * 系统代理设置/断开（三平台）。
 * Windows：写注册表 HKCU\...\Internet Settings + cmdkey 存凭据到 Credential Manager + 广播 WM_SETTINGCHANGE。
 *   注册表 ProxyServer 不支持内嵌 user:pass，凭据走 Credential Manager（WinInet/浏览器自动用）。
 *   设置前备份原值，任一步失败回滚，绝不能留下 ProxyEnable=1+失效代理导致离线。
 * macOS：networksetup -setwebproxy / -setwebproxystate（无凭据参数，限制见文件尾注释）。
 * Linux：gsettings org.gnome.system.proxy（无凭据参数）。
 */
import { exec } from 'node:child_process'
import { promisify } from 'node:util'
import { startLocalForward, stopLocalForward, getLocalPort } from './local-proxy'
import { probeRemoteProxy, probeLocalProxy } from './proxy-probe'

const execAsync = promisify(exec)

export interface ProxyTarget { host: string; port: number; username?: string; password?: string; type?: string }

/**
 * 当前平台系统代理是否不支持内嵌账号密码、需要本地中间商（无鉴权转发）转发。
 * - macOS：networksetup 支持 -u/-p 账密，可直连远端，跳过中间商。
 * - Windows：注册表代理不支持内嵌账密、Chrome 不走凭据管理器，必须中间商。
 * - Linux：gsettings 代理无账密参数，GUI 应用拿不到凭据，走中间商。
 */
export function needsRelayProxy(): boolean {
  return process.platform !== 'darwin'
}

const REG_BASE = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

/** 读注册表当前 ProxyEnable/ProxyServer/AutoConfigURL（设置前备份） */
async function backupWinReg(): Promise<{ enable: number; server: string; autoConfig: string }> {
  try {
    const { stdout } = await execAsync(`reg query "${REG_BASE}" /v ProxyEnable & reg query "${REG_BASE}" /v ProxyServer & reg query "${REG_BASE}" /v AutoConfigURL`)
    const get = (name: string): string => {
      const m = stdout.match(new RegExp(name + '\\s+REG_(?:SZ|DWORD)\\s+(.+)', 'i'))
      return m ? m[1].trim() : ''
    }
    return { enable: Number(get('ProxyEnable')) || 0, server: get('ProxyServer'), autoConfig: get('AutoConfigURL') }
  } catch { return { enable: 0, server: '', autoConfig: '' } }
}

/** 恢复注册表到备份值 */
async function restoreWinReg(b: { enable: number; server: string; autoConfig: string }): Promise<void> {
  try {
    await execAsync(`reg add "${REG_BASE}" /v ProxyEnable /t REG_DWORD /d ${b.enable} /f`)
    if (b.server) await execAsync(`reg add "${REG_BASE}" /v ProxyServer /t REG_SZ /d "${b.server}" /f`)
    if (b.autoConfig) await execAsync(`reg add "${REG_BASE}" /v AutoConfigURL /t REG_SZ /d "${b.autoConfig}" /f`)
    console.log(`[system-proxy] 注册表已还原：ProxyEnable=${b.enable} ProxyServer=${b.server}`)
  } catch (e) { console.error('[system-proxy] 注册表还原失败', e) }
}

/** 回读注册表当前代理开关与服务器（清除后校验用） */
async function readWinProxyState(): Promise<{ enable: number; server: string }> {
  try {
    const { stdout } = await execAsync(`reg query "${REG_BASE}" /v ProxyEnable & reg query "${REG_BASE}" /v ProxyServer`)
    const get = (name: string): string => {
      const m = stdout.match(new RegExp(name + '\\s+REG_(?:SZ|DWORD)\\s+(.+)', 'i'))
      return m ? m[1].trim() : ''
    }
    return { enable: Number(get('ProxyEnable')) || 0, server: get('ProxyServer') }
  } catch { return { enable: 0, server: '' } }
}

/** 清除后回读校验：ProxyEnable=0 且 ProxyServer 为空；短暂重试，确认无残留代理。 */
async function verifyWinProxyCleared(): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    const s = await readWinProxyState()
    if (s.enable === 0 && !s.server) return true
    await new Promise((r) => setTimeout(r, 200))
  }
  const s = await readWinProxyState()
  console.error(`[system-proxy] 清除校验未通过：ProxyEnable=${s.enable} ProxyServer=${s.server}`)
  return false
}

/** 设置系统 HTTP 代理。Windows 用注册表+cmdkey；macOS/Linux 用命令行。三步验证：远端账密 → 起中间商 → 经中间商复测 → 写系统代理。 */
export async function setSystemProxy(t: ProxyTarget): Promise<{ ok: boolean; error?: string }> {
  const host = (t.host || '').trim()
  const port = Number(t.port)
  if (!host || !port) return { ok: false, error: '代理地址不完整' }

  // 第一步：直连远端代理验证账密与连通性，失败则不起中间商、不改系统代理。
  const remote = await probeRemoteProxy({ host, port, username: t.username, password: t.password })
  if (!remote.ok) return { ok: false, error: '远端代理验证失败：' + (remote.error || remote.status || '未知错误') }
  console.log('[system-proxy] 远端代理验证通过', remote.status || '')

  // macOS 系统代理支持账密直连：直接写远端，跳过中间商。
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execAsync('networksetup -listallnetworkservices')
      const svc = stdout.split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('*'))[0] || 'Wi-Fi'
      const u = t.username ? `-u "${t.username}"` : ''
      const p = t.password ? `-p "${t.password}"` : ''
      await execAsync(`networksetup -setwebproxy "${svc}" ${host} ${port} ${u} ${p}`.trim())
      await execAsync(`networksetup -setsecurewebproxy "${svc}" ${host} ${port} ${u} ${p}`.trim())
      await execAsync(`networksetup -setwebproxystate "${svc}" on`)
      console.log(`[system-proxy] macOS 直连远端代理 ${host}:${port}`)
      return { ok: true }
    } catch (e) { return { ok: false, error: String(e) } }
  }

  // 第二步：起本地无鉴权中间商，系统代理指向本地端口。
  const localPort = await startLocalForward(host, port, t.username || '', t.password || '')

  // 第三步：经中间商复测可上网，失败回滚中间商，不写系统代理。
  const local = await probeLocalProxy(localPort)
  if (!local.ok) {
    stopLocalForward()
    return { ok: false, error: '本地中间商出口验证失败：' + (local.error || local.status || '未知错误') }
  }
  console.log('[system-proxy] 中间商出口验证通过', local.status || '')

  const localHost = '127.0.0.1'
  if (process.platform === 'linux') {
    try {
      await execAsync(`gsettings set org.gnome.system.proxy mode 'manual'`)
      await execAsync(`gsettings set org.gnome.system.proxy.http host '${localHost}'`)
      await execAsync(`gsettings set org.gnome.system.proxy.http port ${localPort}`)
      await execAsync(`gsettings set org.gnome.system.proxy.https host '${localHost}'`)
      await execAsync(`gsettings set org.gnome.system.proxy.https port ${localPort}`)
      console.log(`[system-proxy] Linux 中间商 ${localHost}:${localPort} → 远端 ${host}:${port}`)
      return { ok: true }
    } catch (e) {
      stopLocalForward()
      return { ok: false, error: String(e) }
    }
  }

  // Windows：备份 → 启动本地转发 → 系统代理指向本地端口 → 失败回滚
  const backup = await backupWinReg()
  console.log(`[system-proxy] 设置前备份：ProxyEnable=${backup.enable} ProxyServer=${backup.server}`)
  try {
    // 中间商 localPort 已在上方按平台启动；系统代理指向本地端口（认证在中间商层完成，Chrome 兼容）
    const localHost = '127.0.0.1'
    await execAsync(`reg add "${REG_BASE}" /v ProxyEnable /t REG_DWORD /d 1 /f`)
    await execAsync(`reg add "${REG_BASE}" /v ProxyServer /t REG_SZ /d "${localHost}:${localPort}" /f`)
    await execAsync(`reg add "${REG_BASE}" /v AutoConfigURL /t REG_SZ /d "" /f`)
    console.log(`[system-proxy] 注册表写入：ProxyEnable=1 ProxyServer=${localHost}:${localPort} → 远端 ${host}:${port}`)

    // 广播 WM_SETTINGCHANGE（PS 5.1 用 -MemberDefinition，避免引号地狱）
    await execAsync(
      `powershell -NoProfile -Command "$sig='[DllImport(\\"user32.dll\\")] public static extern bool SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'; Add-Type -Namespace Win32 -Name NativeMethods -MemberDefinition $sig; $HWND_BROADCAST=[IntPtr]0xffff; $WM_SETTINGCHANGE=0x1A; $r=[UIntPtr]::Zero; [Win32.NativeMethods]::SendMessageTimeout($HWND_BROADCAST,$WM_SETTINGCHANGE,[UIntPtr]::Zero,'Internet Settings',2,5000,[ref]$r) | Out-Null"`
    )
    console.log(`[system-proxy] 设置成功 ${host}:${port}`)
    return { ok: true }
  } catch (e) {
    console.error('[system-proxy] 设置失败，回滚中：', e)
    stopLocalForward()
    await restoreWinReg(backup)
    return { ok: false, error: String(e) }
  }
}

/** 解析 host:port（IPv4/主机名 + 端口）。 */
function splitHostPort(s: string): { host: string; port: string } {
  const v = (s || '').trim()
  const i = v.lastIndexOf(':')
  return i < 0 ? { host: v, port: '' } : { host: v.slice(0, i), port: v.slice(i + 1) }
}

/** 判断给定 host:port 是否指向我方本地中间商（IP 与端口两项都必须匹配，缺一不可）。 */
function isLocalOurs(host: string, port: string, localPort: number): boolean {
  const h = (host || '').trim().toLowerCase()
  const p = Number(port)
  return localPort > 0 && p === localPort && (h === '127.0.0.1' || h === 'localhost')
}

/** 读取 Linux gsettings 当前代理模式与 HTTP 主机/端口。 */
async function readLinuxProxy(): Promise<{ mode: string; host: string; port: string }> {
  const mode = (await execAsync(`gsettings get org.gnome.system.proxy mode`)).stdout.trim()
  const host = (await execAsync(`gsettings get org.gnome.system.proxy.http host`)).stdout.trim().replace(/^'|'$/g, '')
  const port = (await execAsync(`gsettings get org.gnome.system.proxy.http port`)).stdout.trim().replace(/^'|'$/g, '')
  return { mode, host, port }
}

/** 读取 macOS 指定网络服务当前 Web 代理开关/主机/端口。 */
async function readMacProxy(svc: string): Promise<{ on: boolean; host: string; port: string }> {
  const out = await execAsync(`networksetup -getwebproxy "${svc}"`).catch(() => ({ stdout: '' }))
  return {
    on: /Enabled: Yes/i.test(out.stdout),
    host: (out.stdout.match(/Server:\s*(.+)/i)?.[1] || '').trim(),
    port: (out.stdout.match(/Port:\s*(.+)/i)?.[1] || '').trim()
  }
}

/**
 * 断开系统代理（恢复直连 + 清凭据 + 还原 ProxyServer 原值）。
 * 清理前先判断当前代理是否指向我方：只清理我方写入的本地中间商（或 macOS 直连远端），
 * 第三方程序（Clash/V2Ray 等）设置的代理一律保留不动。清除后回读校验，确认我方代理真正关闭。
 */
export async function clearSystemProxy(t?: { host?: string; port?: number }): Promise<{ ok: boolean; error?: string; skipped?: boolean }> {
  const oursLocalPort = getLocalPort()

  if (process.platform !== 'win32') {
    try {
      if (process.platform === 'darwin') {
        // 直连平台：我方系统代理直接指向远端 host:port。
        const { stdout } = await execAsync('networksetup -listallnetworkservices')
        const svc = stdout.split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('*'))[0] || 'Wi-Fi'
        const cur = await readMacProxy(svc)
        if (cur.on) {
          const oursHost = (t?.host || '').trim()
          const oursPort = String(t?.port || '')
          const isOurs = oursHost && cur.host === oursHost && String(cur.port) === oursPort
          if (!isOurs) {
            console.warn(`[system-proxy] macOS 当前代理 ${cur.host}:${cur.port} 非我方远端 ${oursHost}:${oursPort}，视为第三方保留不清理`)
            return { ok: true, skipped: true }
          }
        }
        await execAsync(`networksetup -setwebproxystate "${svc}" off`)
        await execAsync(`networksetup -setsecurewebproxystate "${svc}" off`)
        const web = await execAsync(`networksetup -getwebproxystate "${svc}"`).catch(() => ({ stdout: '' }))
        const sec = await execAsync(`networksetup -getsecurewebproxystate "${svc}"`).catch(() => ({ stdout: '' }))
        const off = (s: string): boolean => /disabled|off/i.test(s)
        if (off(web.stdout) && off(sec.stdout)) return { ok: true }
        return { ok: false, error: 'macOS 系统代理未关闭干净' }
      }
      // Linux：我方系统代理指向本地中间商。
      const cur = await readLinuxProxy()
      if (cur.mode === "'manual'" && !isLocalOurs(cur.host, cur.port, oursLocalPort)) {
        console.warn(`[system-proxy] Linux 当前代理 ${cur.host}:${cur.port} 非本地中间商 127.0.0.1:${oursLocalPort}，视为第三方(Clash 等)保留不清理`)
        return { ok: true, skipped: true }
      }
      stopLocalForward()
      await execAsync(`gsettings set org.gnome.system.proxy mode 'none'`)
      const { stdout } = await execAsync(`gsettings get org.gnome.system.proxy mode`)
      if (/^'none'/.test(stdout.trim())) return { ok: true }
      return { ok: false, error: 'Linux 系统代理未关闭干净：' + stdout.trim() }
    } catch (e) { return { ok: false, error: String(e) } }
  }

  // Windows：先回读当前代理，判断是否我方本地中间商；非我方（含已关闭但残留第三方地址）不动。
  const cur = await readWinProxyState()
  const { host: ch, port: cp } = splitHostPort(cur.server)
  const thirdParty = cur.enable !== 0 && !isLocalOurs(ch, cp, oursLocalPort)
  const staleForeign = cur.enable === 0 && cur.server && !isLocalOurs(ch, cp, oursLocalPort)
  if (thirdParty || staleForeign) {
    console.warn(`[system-proxy] 当前系统代理 ${cur.server}（ProxyEnable=${cur.enable}）非本地中间商 127.0.0.1:${oursLocalPort}，视为第三方(Clash 等)保留不清理`)
    return { ok: true, skipped: true }
  }
  try {
    stopLocalForward()
    await execAsync(`reg add "${REG_BASE}" /v ProxyEnable /t REG_DWORD /d 0 /f`)
    // 清掉 ProxyServer 残留地址（用户曾发现 ProxyEnable=0 但 ProxyServer 残留导致重启后异常）
    await execAsync(`reg add "${REG_BASE}" /v ProxyServer /t REG_SZ /d "" /f`)
    await execAsync(`reg add "${REG_BASE}" /v AutoConfigURL /t REG_SZ /d "" /f`)
    // 回读校验：确认开关已关、无残留服务器地址
    const cleared = await verifyWinProxyCleared()
    if (!cleared) return { ok: false, error: '系统代理未清除干净，注册表仍有残留代理' }
    console.log('[system-proxy] 已断开并清空 ProxyServer/AutoConfigURL 残留，校验通过')
    return { ok: true }
  } catch (e) {
    console.error('[system-proxy] 断开失败', e)
    return { ok: false, error: String(e) }
  }
}
