/**
 * 客户端时间展示统一工具：一律 new Date(iso) 后按系统本地时区格式化。
 * 服务端返回带偏移无 Z 的 ISO（如 2026-10-18T14:39:08+08:00），new Date 正确解析。
 * 禁止用 toISOString() 做展示（强制 UTC 带 Z）。
 */
const pad = (n: number): string => String(n).padStart(2, '0')

/** 日期时间：yyyy-MM-dd HH:mm */
export function fmtLocal(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 日期时间（带秒）：yyyy-MM-dd HH:mm:ss */
export function fmtLocalSec(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 仅日期：yyyy-MM-dd */
export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 仅时间：HH:mm */
export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 人性化：今天 HH:mm / 昨天 HH:mm / 昨天之前 yyyy-MM-dd HH:mm；入参支持 ISO 字符串或毫秒时间戳 */
export function fmtHuman(iso: string | number | null | undefined): string {
  if (iso === null || iso === undefined || iso === '') return ''
  const d = new Date(iso as string | number)
  if (Number.isNaN(d.getTime())) return String(iso)
  const now = new Date()
  const startOfDay = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const today = startOfDay(now)
  const that = startOfDay(d)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const diffDays = Math.round((today - that) / 86400000)
  if (diffDays === 0) return `今天 ${hm}`
  if (diffDays === 1) return `昨天 ${hm}`
  if (diffDays === -1) return `明天 ${hm}`
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`
}

/** 倒计时：到期时间 - 当前时间；剩余为 0 或无效时返回空串。
 *  格式：≥1 天显示 `X天 HH:mm:ss`，不足 1 天显示 `HH:mm:ss`。 */
export function fmtCountdown(iso: string | null | undefined, now: number): string {
  if (!iso) return ''
  const end = new Date(iso).getTime()
  if (Number.isNaN(end)) return ''
  let ms = end - now
  if (ms <= 0) return ''
  const day = Math.floor(ms / 86400000); ms -= day * 86400000
  const h = Math.floor(ms / 3600000); ms -= h * 3600000
  const m = Math.floor(ms / 60000); ms -= m * 60000
  const s = Math.floor(ms / 1000)
  const hm = `${pad(h)}:${pad(m)}:${pad(s)}`
  return day > 0 ? `${day}天 ${hm}` : hm
}