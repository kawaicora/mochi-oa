import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, net, protocol, screen, session, shell, webContents } from 'electron'
import { existsSync, mkdirSync, appendFileSync, statSync } from 'node:fs'
import { join, normalize } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerServerIpcHandlers } from './server-ipc'
import { registerPermissionHandlers } from './permissions'
import { remoteInputStart, remoteInputDispatch, remoteInputStop, remoteInputReleaseStuck, remoteInputShutdown, remoteInputListDisplays, remoteInputSwitchDisplay, remoteInputActiveDisplay } from './remote-input'
import { clearSystemProxy } from './system-proxy'
import { stopTunProxy } from './tun-proxy'
import { IpcChannels, IpcEvents, type NotifTarget } from '../shared/ipc'
import { hotkey } from './hotkey'
import { loadHotkeyConfig, saveHotkeyConfig, detectInternalConflicts } from './hotkey-config'
import type { HotkeyAction, HotkeyConfig, HotkeyItem } from '../shared/hotkey'
import { serverClient } from './net/server-client'
import { loadServerConfig } from './server-config'
import { setupTray, destroyTray, stopFlashTray } from './tray'
import { notify as notifyManager, initNotifManager } from './notif'
import { readBranding, brandingIconPath } from './branding'
import { getAutoLaunch, setAutoLaunch, launchedHidden } from './auto-launch'
import { isElevated, relaunchSelfElevated } from './elevate'
import { logMainError, logRendererConsole, patchConsoleToFile } from './log-helper'
import { checkUpdateJoin } from './check-update'
import { resolveStartupServer } from './server-probe'
/**
 * Linux 沙箱兜底（必须在 app ready 之前、越早越好）。
 *
 * 打包出来的 chrome-sandbox 需要 root 属主 + 4755 才能用。AppImage 是挂载到用户目录的
 * squashfs，里面的文件属主是当前用户、且挂载时保留不了 setuid 位，于是直接双击运行时
 * Chromium 会 FATAL 退出：
 *   setuid_sandbox_host.cc ... The SUID sandbox helper binary was found, but is not configured correctly
 * 或（内核禁了非特权 user namespace 时）
 *   Failed to move to new namespace: Operation not permitted
 * electron-builder 里配的 executableArgs 只在 .desktop 启动项（菜单/自启动）生效，
 * 直接跑 AppImage 文件不经过它，所以这里再兜一层：只在确实用不了沙箱时才关。
 * 想强制保留沙箱：MOCHI_KEEP_SANDBOX=1。
 */
function applyLinuxSandboxFallback(): void {
  if (process.platform !== 'linux') return
  if (process.argv.includes('--no-sandbox')) return
  if (process.env['MOCHI_KEEP_SANDBOX'] === '1') {
    console.log('[sandbox] MOCHI_KEEP_SANDBOX=1 → 保留沙箱（若启动闪退请去掉该环境变量）')
    return
  }
  let need = false
  let why = ''
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1
    if (uid === 0) {
      need = true
      why = '以 root 运行'
    } else {
      const sandbox = join(process.resourcesPath, 'chrome-sandbox')
      if (!existsSync(sandbox)) {
        need = true
        why = '未找到 chrome-sandbox'
      } else {
        const st = statSync(sandbox)
        if (st.uid !== 0 || (st.mode & 0o4000) === 0) {
          need = true
          why = `chrome-sandbox 权限不满足要求（uid=${st.uid} 应为 0，mode=${(st.mode & 0o7777).toString(8)} 需含 4755）`
        }
      }
    }
  } catch (e) {
    need = true
    why = `检查 chrome-sandbox 失败：${e instanceof Error ? e.message : String(e)}`
  }
  if (need) {
    console.warn(`[sandbox] Linux 沙箱不可用（${why}）→ 本次以 --no-sandbox 启动；如需保留沙箱请执行：sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`)
    app.commandLine.appendSwitch('no-sandbox')
  }
}
applyLinuxSandboxFallback()
patchConsoleToFile()
process.on('uncaughtException', (e) => { logMainError('uncaughtException', e) })
process.on('unhandledRejection', (r) => { logMainError('unhandledRejection', r) })

app.on('web-contents-created', (_e, contents) => {
  logRendererConsole(contents)
})

/** 应用图标：优先打包目录(resourcesPath)，其次开发目录(项目根 resources/)。任务栏/窗口用。 */
function resolveAppIcon(): string | undefined {
  const candidates = [
    join(process.resourcesPath, 'resources', 'icon_256.png'), // 打包后 extraResources 落位
    join(process.resourcesPath, 'icon_256.png'),
    join(app.getAppPath(), 'resources', 'icon_256.png'), // 开发模式
    join(app.getAppPath(), 'resources', 'icon_64.png')
  ]
  for (const c of candidates) if (existsSync(c)) return c
  return undefined
}

// 本地文件协议：渲染层可通过 app-file:///绝对路径 加载磁盘文件（规避 file:// 被渲染进程拒绝）
protocol.registerSchemesAsPrivileged([
  { scheme: 'app-file', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

let mainWindow: BrowserWindow | null = null
let trayEnabled = false
let isQuitting = false
let shuttingDown = false

// 单实例锁：避免重复启动（用户数据隔离靠 PANTRY_USER_DATA 环境变量）
// Windows 通知中心需 AppUserModelID 才能显示系统通知（远程控制/来电/闹钟等），必须在创建窗口前设置
app.setAppUserModelId('com.kawaicora.mochi-oa')
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  })
}

function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

function showMainWindow(): void {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  mainWindow.moveTop()
  stopFlashTray()
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    // 登录窗口：固定 480x638，不可缩放、可拖动、圆角
    width: 480,
    height: 638,
    resizable: false,
    maximizable: false,
    // 开机自启（--hidden）：静默启动到托盘，不弹窗
    show: false,
    autoHideMenuBar: true,
    frame: false,
    roundedCorners: true,
    backgroundColor: '#ffffff',
    icon: brandingIconPath() ?? resolveAppIcon(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    // 开机自启（--hidden）：只常驻托盘，不弹窗；点托盘图标再显示
    if (launchedHidden()) {
      console.log('[auto-launch] 以 --hidden 启动：静默驻留托盘，不显示主窗口')
      return
    }
    mainWindow?.show()
  })
  mainWindow.setTitle(readBranding().name)
  // 窗口聚焦 → 停止托盘闪动
  mainWindow.on('focus', () => stopFlashTray())
  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // 关窗：有托盘则最小化到托盘，否则退出
  mainWindow.on('close', (e) => {
    if (!isQuitting && trayEnabled) {
      e.preventDefault()
      mainWindow?.hide()
    }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/** 登录成功 → 切换为主窗口模式：可缩放、恢复大尺寸、居中 */
function switchToMainMode(): void {
  if (!mainWindow) return
  mainWindow.setResizable(true)
  mainWindow.setMaximizable(true)
  mainWindow.setMinimumSize(900, 620)
  mainWindow.setSize(1180, 760)
  mainWindow.center()
}

/**
 * 启动预检：探测可达服务器，全部不可达时弹窗等待用户重试；选择退出则关闭应用。
 * 探测成功后可达地址已落盘，供后续更新检查与 socket 连接使用。
 */
async function ensureStartupServerReachable(): Promise<void> {
  for (;;) {
    const reachable = await resolveStartupServer()
    if (reachable) return
    const choice = await dialog.showMessageBox({
      type: 'error',
      title: '服务器连接失败',
      message: '所有服务器地址均无法连接，是否重试？',
      buttons: ['重试', '退出'],
      defaultId: 0,
      cancelId: 1
    })
    if (choice.response === 1) {
      app.quit()
      return
    }
  }
}

app.whenReady().then(() => {
  // 强制管理员兜底：Windows 下当前实例非提权时，RunAs 重启为管理员实例后退出。
  // 打包清单 requestedExecutionLevel 已在安装时要求管理员，此为 dev / 清单未生效场景的兜底。
  if (process.platform === 'win32' && !isElevated()) {
    if (relaunchSelfElevated()) {
      app.exit(0)
      return
    }
    console.warn('[elevated] 自我提权重起未生效，继续以普通权限运行')
  }

  // 媒体/通知权限：macOS / Linux 明确放行摄像头、麦克风、通知等，其余拒绝并记日志；Windows 保持默认行为不动。
  // 不注册处理器时，非 Windows 端 getUserMedia 可能被 Electron 默认拦截，到不了系统授权弹窗。
  registerPermissionHandlers()

  // WebRTC 屏幕共享：让渲染层 navigator.mediaDevices.getDisplayMedia 走系统桌面源采集
  // （Electron 渲染进程默认不接 desktopCapturer，直接调用会抛错）
  session.defaultSession.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen', 'window'],
          thumbnailSize: { width: 0, height: 0 }
        })
        const activeId = remoteInputActiveDisplay().id
        const primaryId = String(screen.getPrimaryDisplay().id)
        const match =
          sources.find((s) => s.display_id === activeId) ||
          sources.find((s) => s.display_id === primaryId && s.name.toLowerCase().includes('screen')) ||
          sources.find((s) => s.display_id === primaryId) ||
          sources[0]
        if (match) callback({ video: match, audio: 'loopback' })
        else callback({})
      } catch {
        callback({})
      }
    }
    // 注：不使用 useSystemPicker（跨版本兼容），默认共享主屏画面
  )

  // app-file:///C:/Users/... → 磁盘文件（解码 pathname 后去掉盘符前导 /；兼容旧版 Electron 用 registerFileProtocol）
  protocol.registerFileProtocol('app-file', (request, callback) => {
    try {
      console.log('[app-file] request.url =', request.url)
      const u = new URL(request.url)
      let p = u.pathname
      if (p.startsWith('/')) p = p.slice(1)
      // normalize 统一三端分隔符：Windows 还原盘符反斜杠，Linux/macOS 保留 '/' 绝对路径。
      const path = normalize(decodeURIComponent(p))
      console.log('[app-file] path =', path, 'exists =', require('node:fs').existsSync(path))
      callback({ path })
    } catch (e) {
      console.error('[app-file] error =', e)
      callback({ error: -2 })
    }
  })

  // 通知管理器：所有通知进这里，托盘闪动 + Windows 通知；点击 → 按目标打开对应窗口
  ipcMain.handle(IpcChannels.notify, (_e, opts: { title: string; body: string; target?: NotifTarget; tray?: boolean }) => {
    const fromWin = BrowserWindow.fromWebContents(_e.sender)
    if (fromWin && !fromWin.isDestroyed() && fromWin.isFocused()) return
    notifyManager({ title: opts.title ?? '', body: opts.body ?? '', target: opts.target ?? { kind: 'main' }, tray: opts.tray ?? true })
    return { ok: true }
  })
  // 品牌配置：软件名/图标（随安装包打包，运行时只读）
  ipcMain.handle(IpcChannels.brandingGet, () => readBranding())
  // 开机自启：三平台各自的原生做法（Windows 注册表 Run / Linux XDG 自启动项+systemd 用户服务 / macOS 登录项）
  ipcMain.handle(IpcChannels.getAutoLaunch, async () => {
    const st = await getAutoLaunch()
    console.log(`[auto-launch] IPC getAutoLaunch: enabled=${st.enabled}, ok=${st.ok}`)
    return st.enabled
  })
  ipcMain.handle(IpcChannels.isElevated, () => {
    const elevated = isElevated()
    console.log(`[auto-launch] IPC isElevated: ${elevated}`)
    return elevated
  })
  ipcMain.handle(IpcChannels.setAutoLaunch, async (_e, openAtLogin: unknown) => {
    console.log(`[auto-launch] IPC setAutoLaunch: ${openAtLogin}`)
    const st = await setAutoLaunch(!!openAtLogin)
    console.log(`[auto-launch] IPC setAutoLaunch result: ok=${st.ok}, enabled=${st.enabled}, error=${st.error}`)
    return { ok: st.ok, openAtLogin: st.enabled, method: st.method, error: st.error }
  })
  ipcMain.handle(IpcChannels.getWindowState, (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    return {
      focused: w ? w.isFocused() : false,
      visible: w ? w.isVisible() : false,
      minimized: w ? w.isMinimized() : false
    }
  })
  ipcMain.handle(IpcChannels.focusWindow, (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (w && !w.isDestroyed()) {
      if (w.isMinimized()) w.restore()
      w.show()
      w.focus()
      w.moveTop()
    }
    return { ok: true }
  })

  // 远程控制输入注入（被控端）：start 选后端+设键鼠模式（并返回能力描述）/ event 分发控制指令 / stop 复位+结束
  ipcMain.handle(IpcChannels.remoteInputStart, async (_e, mode: unknown, screen: unknown) => {
    const sc = (screen ?? {}) as { w?: unknown; h?: unknown }
    const cap = await remoteInputStart(mode === 'local' ? 'local' : 'remote', {
      w: Number(sc.w) || 0,
      h: Number(sc.h) || 0
    })
    return { ok: cap.ok, capability: cap }
  })
  ipcMain.handle(IpcChannels.remoteInputEvent, (_e, evt: unknown) => {
    remoteInputDispatch((evt ?? {}) as Record<string, unknown>)
    return { ok: true }
  })
  ipcMain.handle(IpcChannels.remoteInputStop, () => {
    remoteInputStop()
    return { ok: true }
  })
  ipcMain.handle(IpcChannels.remoteInputListDisplays, () => {
    return { ok: true, displays: remoteInputListDisplays() }
  })
  ipcMain.handle(IpcChannels.remoteInputSwitchDisplay, (_e, id: unknown) => {
    return remoteInputSwitchDisplay(typeof id === 'string' ? id : '')
  })

  // ── 全局快捷键 ──
  function dispatchHotkey(action: HotkeyAction): void {
    if (action === 'remoteRelease') {
      // 释放卡住的鼠标/按键（补发抬起事件）；不锁定鼠标边界，不改光标可见性
      remoteInputReleaseStuck()
      return
    }
    if (action === 'screenshot') {
      const w = getMainWindow()
      if (w && !w.isDestroyed()) w.webContents.send(IpcEvents.hotkeyAction, { action })
    }
  }
  ipcMain.handle(IpcChannels.hotkeyGet, () => {
    const config: HotkeyConfig = loadHotkeyConfig()
    return { ok: true, config, conflicts: detectInternalConflicts(config) }
  })
  ipcMain.handle(IpcChannels.hotkeySet, (_e, patch: unknown) => {
    const p = (patch ?? {}) as Partial<Record<HotkeyAction, Partial<HotkeyItem>>>
    const config = saveHotkeyConfig(p)
    const { conflicts } = hotkey.registerAll(config, dispatchHotkey)
    return { ok: conflicts.length === 0, config, conflicts }
  })

  registerServerIpcHandlers(getMainWindow)

  // 启动预检：先探测可达服务器（用户设置 → 默认 → 备用），全部不可达弹窗重试；通过后再检查更新与建连
  void ensureStartupServerReachable().then(() => {
    checkUpdateJoin("startup").catch((err) => {
      console.error("自动更新失败", err)
    })
    const active = loadServerConfig()
    if (active.serverUrl) {
      console.log(`serverClient.connect url=${active.serverUrl} token=${active.token ? '有' : '无'}`)
      serverClient.connect({ serverUrl: active.serverUrl, token: active.token })
    }
  })
  createWindow()
  initNotifManager(showMainWindow, getMainWindow)
  // 启动时按配置注册全局快捷键（缺失则生成默认值落盘）
  hotkey.registerAll(loadHotkeyConfig(), dispatchHotkey)

  // 托盘常驻
  trayEnabled = setupTray({
    showWindow: showMainWindow,
    quit: () => {
      isQuitting = true
      app.quit()
    }
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    } else {
      showMainWindow()
    }
  })
})

app.on('before-quit', (e) => {
  if (shuttingDown) return
  // 退出前必须先收尾代理链路：先停 TUN（释放虚拟网卡/进程），再清系统代理并回读校验，
  // 避免进程退出后残留失效代理或 TUN 网卡导致离线。异步清理完成后再真正退出。
  e.preventDefault()
  shuttingDown = true
  isQuitting = true
  void (async () => {
    try { await stopTunProxy() } catch (err) { console.error('[quit] 停止 TUN 失败', err) }
    try { await clearSystemProxy() } catch (err) { console.error('[quit] 清理系统代理失败', err) }
    remoteInputShutdown()
    app.quit()
  })()
})

app.on('window-all-closed', () => {
  // 有托盘时关窗已隐藏，不触发；若托盘不可用则直接退出
  if (!trayEnabled) app.quit()
})

app.on('will-quit', () => {
  hotkey.unbindAll()
  destroyTray()
})
