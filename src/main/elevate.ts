/**
 * 跨平台管理员/root 提权：在需要高权限时弹出系统级授权提示。
 *
 * - Windows：用 PowerShell Start-Process -Verb RunAs 弹 UAC
 * - Linux：用 pkexec（桌面环境 Polkit），无桌面时退回 sudo
 * - macOS：用 osascript 弹系统授权对话框
 *
 * 用法：
 *   const r = await runElevated(['reg', 'add', ...])
 *   if (!r.ok) // 用户取消或失败
 */
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { writeFileSync, unlinkSync, readFileSync } from 'node:fs'

const execFileAsync = promisify(execFile)

export interface ElevatedResult {
  ok: boolean
  stdout?: string
  stderr?: string
  /** 用户取消了 UAC / 认证对话框 */
  cancelled?: boolean
  error?: string
}

/** 提权执行结果（带回传子进程输出与退出码，用于诊断清理失败原因）。 */
export interface ElevatedCaptureResult extends ElevatedResult {
  exitCode?: number
}

/** 检查当前进程是否已有管理员/root 权限 */
export function isElevated(): boolean {
  if (process.platform === 'win32') {
    try {
      // net session 只有管理员能跑（用完整路径避免 PATH 缺失）
      const netExe = process.env.SystemRoot
        ? `${process.env.SystemRoot}\\System32\\net.exe`
        : 'net.exe'
      execFileSync(netExe, ['session'], { windowsHide: true, stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  }
  // Linux / macOS：uid 0 即 root
  return process.getuid?.() === 0
}

/**
 * 以管理员/root 权限执行命令。
 * 返回 Promise，不阻塞主进程。
 */
export async function runElevated(args: string[], opts?: { cwd?: string }): Promise<ElevatedResult> {
  if (process.platform === 'win32') return winElevated(args, opts)
  if (process.platform === 'darwin') return macElevated(args, opts)
  return linuxElevated(args, opts)
}

export interface SpawnDetachedResult extends ElevatedResult {
  /** 当前进程已具备权限，未走提权；由调用方自行直接 spawn 并保留句柄。 */
  alreadyElevated?: boolean
}

/** shell 单引号转义（macOS/Linux 用）。 */
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * 以管理员/root 权限后台启动一个常驻进程（不等待其退出）。
 * 用于 TUN 这类需要高权限、长期运行的守护进程：
 * - 已具备权限：返回 alreadyElevated=true，调用方直接 spawn 保留句柄；
 * - 未具备权限：按平台走原生授权弹窗（Windows UAC / macOS 密码框 / Linux pkexec·sudo），拉起后立即返回。
 */
export async function spawnElevatedDetached(exe: string, args: string[], opts?: { cwd?: string }): Promise<SpawnDetachedResult> {
  if (isElevated()) return { ok: true, alreadyElevated: true }
  if (process.platform === 'win32') return winSpawnDetached(exe, args, opts)
  if (process.platform === 'darwin') return macSpawnDetached(exe, args, opts)
  return linuxSpawnDetached(exe, args, opts)
}

// ─── Windows：PowerShell Start-Process -Verb RunAs ──────
async function winElevated(args: string[], opts?: { cwd?: string }): Promise<ElevatedResult> {
  // 主进程已提权：直接同上下文执行，不再 Start-Process RunAs 重复弹 UAC。
  if (isElevated()) {
    return new Promise((resolve) => {
      execFile(args[0], args.slice(1), { windowsHide: true, cwd: opts?.cwd, timeout: 30000 }, (err) => {
        resolve(err ? { ok: false, error: err.message } : { ok: true })
      })
    })
  }
  // 把命令包装成 PowerShell 脚本，用 -Verb RunAs 提权
  // Start-Process -Wait 等待结束，-PassThru 返回进程对象
  const quoted = args.map((a) => `'${a.replace(/'/g, "''")}'`).join(',')
  const psScript = `
$p = Start-Process -FilePath '${args[0]}' -ArgumentList ${quoted} -Verb RunAs -Wait -PassThru -WindowStyle Hidden
exit $p.ExitCode
`.trim()
  try {
    await execFileAsync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
      cwd: opts?.cwd,
      windowsHide: true,
      timeout: 30000
    })
    return { ok: true }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // 用户点了"否"取消 UAC
    if (/cancel|操作已被用户取消|running this command/i.test(msg)) {
      return { ok: false, cancelled: true, error: '用户取消了管理员授权' }
    }
    return { ok: false, error: msg }
  }
}

/** Windows：提权执行目标命令并回传子进程 stdout/stderr/退出码（诊断清理失败原因用）。 */
async function winElevatedCapture(args: string[], opts?: { cwd?: string }): Promise<ElevatedCaptureResult> {
  // 主进程已提权：直接同上下文执行，不再 Start-Process RunAs 重复弹 UAC。
  if (isElevated()) {
    return new Promise((resolve) => {
      execFile(args[0], args.slice(1), { windowsHide: true, cwd: opts?.cwd }, (err, stdout, stderr) => {
        const code = err && typeof err === 'object' && 'code' in err ? Number((err as { code?: number | string }).code) : 0
        resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), exitCode: code, error: err ? err.message : undefined })
      })
    })
  }
  const quoted = args.map((a) => `'${a.replace(/'/g, "''")}'`).join(',')
  const outFile = tmpdir() + '\\mochi-oa-elev-out.txt'
  const errFile = tmpdir() + '\\mochi-oa-elev-err.txt'
  try { unlinkSync(outFile) } catch { /* ignore */ }
  try { unlinkSync(errFile) } catch { /* ignore */ }
  const psScript = `
$p = Start-Process -FilePath '${args[0]}' -ArgumentList ${quoted} -Verb RunAs -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput '${outFile}' -RedirectStandardError '${errFile}'
exit $p.ExitCode
`.trim()
  try {
    const code = await new Promise<number | null>((resolve) => {
      execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], { cwd: opts?.cwd, windowsHide: true, timeout: 30000 }, (err) => {
        resolve(err && typeof err === 'object' && 'code' in err ? Number((err as { code?: number | string }).code) : 0)
      })
    })
    let stdout = ''; let stderr = ''
    try { stdout = readFileSync(outFile, 'utf8') } catch { /* ignore */ }
    try { stderr = readFileSync(errFile, 'utf8') } catch { /* ignore */ }
    return { ok: code === 0, stdout, stderr, exitCode: code ?? 0 }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (/cancel|操作已被用户取消|running this command/i.test(msg)) return { ok: false, cancelled: true, error: '用户取消了管理员授权' }
    return { ok: false, error: msg }
  }
}

/**
 * Windows：以管理员重启当前应用（RunAs），作为非提权实例的自我提权兜底。
 * 打包后 process.execPath 为主 exe；dev 下为 electron.exe，argv[1] 为入口脚本。
 * 成功拉起返回 true；用户取消 UAC / 失败返回 false。
 */
export function relaunchSelfElevated(): boolean {
  if (process.platform !== 'win32') return false
  const exe = process.execPath
  const args = process.argv.slice(1)
  const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`
  const argLine = args.map(psQuote).join(',')
  const ps = `Start-Process -FilePath ${psQuote(exe)} -ArgumentList ${argLine} -Verb RunAs`
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true })
    return true
  } catch {
    return false
  }
}

/** 提权执行并回传子进程输出与退出码；非 Windows 沿用提权结果（不捕获输出）。 */
export async function runElevatedCapture(args: string[], opts?: { cwd?: string }): Promise<ElevatedCaptureResult> {
  if (process.platform === 'win32') return winElevatedCapture(args, opts)
  const r = await runElevated(args, opts)
  return { ok: r.ok, stdout: r.stdout, stderr: r.stderr, error: r.error, cancelled: r.cancelled }
}

// ─── Linux：pkexec（桌面 Polkit）/ sudo ──────────────────
async function linuxElevated(args: string[], opts?: { cwd?: string }): Promise<ElevatedResult> {
  // 优先 pkexec（有图形授权对话框）
  try {
    await execFileAsync('pkexec', args, { cwd: opts?.cwd, timeout: 30000 })
    return { ok: true }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (/authentication cancelled|没在策略中/i.test(msg)) {
      return { ok: false, cancelled: true, error: '用户取消了授权' }
    }
    // 没有 pkexec，退回 sudo
    try {
      await execFileAsync('sudo', args, { cwd: opts?.cwd, timeout: 30000 })
      return { ok: true }
    } catch (e2) {
      const msg2 = e2 instanceof Error ? e2.message : String(e2)
      return { ok: false, error: msg2 || msg }
    }
  }
}

// ─── macOS：osascript with administrator privileges ──────
async function macElevated(args: string[], opts?: { cwd?: string }): Promise<ElevatedResult> {
  // osascript -e 'do shell script "..." with administrator privileges'
  // 会弹出系统密码对话框
  const cmd = args.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(' ')
  const cwdPart = opts?.cwd ? `cd "${opts.cwd}" && ` : ''
  const script = `do shell script "${cwdPart}${cmd.replace(/"/g, '\\"')}" with administrator privileges`
  try {
    await execFileAsync('osascript', ['-e', script], { timeout: 30000 })
    return { ok: true }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (/User canceled|127/i.test(msg)) {
      return { ok: false, cancelled: true, error: '用户取消了授权' }
    }
    return { ok: false, error: msg }
  }
}

/**
 * 以管理员权限写注册表值（Windows 专用）。
 * 直接生成一个临时 .reg 文件并提权导入，比拼 reg.exe 命令更可靠。
 */
export async function winElevatedRegAdd(keyPath: string, valueName: string, valueData: string): Promise<ElevatedResult> {
  // 生成 .reg 文件内容
  const escapedKey = keyPath.replace(/\\/g, '\\\\')
  const regContent = `Windows Registry Editor Version 5.00\r\n\r\n[${escapedKey}]\r\n"${valueName}"="${valueData.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\r\n`
  const tmpFile = tmpdir() + '\\mochi-oa-elevate.reg'
  writeFileSync(tmpFile, regContent, 'utf8')
  // 提权导入 reg 文件
  const r = await runElevated(['reg', 'import', tmpFile])
  // 清理临时文件
  try { unlinkSync(tmpFile) } catch { /* 忽略 */ }
  return r
}

/** 以管理员权限删除注册表值（Windows 专用） */
export async function winElevatedRegDelete(keyPath: string, valueName: string): Promise<ElevatedResult> {
  return runElevated(['reg', 'delete', keyPath, '/v', valueName, '/f'])
}

// ─── 常驻进程：后台提权启动（不等待退出） ──────────────────

/** Windows：Start-Process -Verb RunAs 拉起常驻进程，不等退出。 */
async function winSpawnDetached(exe: string, args: string[], opts?: { cwd?: string }): Promise<ElevatedResult> {
  const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`
  const argLine = args.map(psQuote).join(',')
  const ps = `Start-Process -FilePath ${psQuote(exe)} -ArgumentList ${argLine} -Verb RunAs -WindowStyle Hidden`
  try {
    await execFileAsync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      cwd: opts?.cwd, windowsHide: true, timeout: 30000
    })
    return { ok: true }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (/cancel|操作已被用户取消|running this command/i.test(msg)) {
      return { ok: false, cancelled: true, error: '用户取消了管理员授权' }
    }
    return { ok: false, error: msg }
  }
}

/** macOS：osascript 提权后后台拉起常驻进程（nohup + 后台，立即返回）。 */
async function macSpawnDetached(exe: string, args: string[], opts?: { cwd?: string }): Promise<ElevatedResult> {
  const inner = [exe, ...args].map(shQuote).join(' ')
  const bg = `nohup ${inner} >/dev/null 2>&1 &`
  const cwdPart = opts?.cwd ? `cd ${shQuote(opts.cwd)} && ` : ''
  const script = `do shell script "${cwdPart}${bg.replace(/"/g, '\\"')}" with administrator privileges`
  try {
    await execFileAsync('osascript', ['-e', script], { timeout: 30000 })
    return { ok: true }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (/User canceled|127/i.test(msg)) return { ok: false, cancelled: true, error: '用户取消了授权' }
    return { ok: false, error: msg }
  }
}

/** Linux：优先 pkexec（Polkit 图形授权），退回 sudo；后台拉起常驻进程。 */
async function linuxSpawnDetached(exe: string, args: string[], opts?: { cwd?: string }): Promise<ElevatedResult> {
  const inner = [exe, ...args].map(shQuote).join(' ')
  const bg = `nohup ${inner} >/dev/null 2>&1 &`
  const runWith = async (tool: string) => {
    await execFileAsync(tool, ['/bin/sh', '-c', bg], { cwd: opts?.cwd, timeout: 30000 })
  }
  try {
    await runWith('pkexec')
    return { ok: true }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (/authentication cancelled/i.test(msg)) return { ok: false, cancelled: true, error: '用户取消了授权' }
    try {
      await runWith('sudo')
      return { ok: true }
    } catch (e2) {
      const msg2 = e2 instanceof Error ? e2.message : String(e2)
      return { ok: false, error: msg2 || msg }
    }
  }
}
