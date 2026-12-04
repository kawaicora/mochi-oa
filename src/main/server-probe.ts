/**
 * 启动前服务器连通性探测。
 *
 * 候选地址顺序（去重保序）：
 *   1. 用户已在设置里保存的服务器地址
 *   2. 品牌默认地址 defaultServerUrl
 *   3. 品牌备用地址 fallbackServerUrl
 *
 * 逐条 GET `<地址>/`，单条超时 1 秒；任一可达即采用并落盘为当前服务器地址；
 * 全部不可达返回失败，由主进程弹窗等待用户重试。
 */
import { readBranding } from './branding'
import { loadServerConfig, saveServerConfig } from './server-config'

/** 单条探测超时（毫秒） */
const PROBE_TIMEOUT_MS = 1000

/** 去掉末尾斜杠，规整为可拼接路径的基地址 */
function normalizeBase(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/** 按规则生成去重保序的候选地址列表 */
export function candidateUrls(): string[] {
  const cfg = loadServerConfig()
  const b = readBranding()
  const raw = [cfg.serverUrl, b.defaultServerUrl ?? '', b.fallbackServerUrl ?? '']
  const out: string[] = []
  for (const u of raw) {
    const base = normalizeBase(u)
    if (base && !out.includes(base)) out.push(base)
  }
  return out
}

/** 探测单条地址：GET `<base>/`，2xx 视为可达 */
async function probeOne(base: string): Promise<boolean> {
  try {
    const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    return res.ok
  } catch (err) {
    console.warn(`[probe] 地址不可用 ${base}：`, err instanceof Error ? err.message : String(err))
    return false
  }
}

/**
 * 顺序探测候选地址，返回首个可达地址；全部不可达返回 null。
 * 每条探测结果均记录日志。
 */
export async function probeReachableServer(): Promise<string | null> {
  const urls = candidateUrls()
  if (!urls.length) return null
  for (const base of urls) {
    console.log(`[probe] 测试服务器地址 ${base}`)
    if (await probeOne(base)) {
      console.log(`[probe] 服务器地址可达：${base}`)
      return base
    }
    console.warn(`[probe] 服务器地址不可用，切换下一条：${base}`)
  }
  return null
}

/**
 * 启动预检：探测出可达地址并落盘为当前服务器地址。
 * 全部不可达返回空串；探测成功后更新配置，供后续更新检查与 socket 连接使用。
 */
export async function resolveStartupServer(): Promise<string> {
  const reachable = await probeReachableServer()
  if (!reachable) return ''
  const cur = loadServerConfig()
  if (cur.serverUrl !== reachable) saveServerConfig({ serverUrl: reachable })
  return reachable
}
