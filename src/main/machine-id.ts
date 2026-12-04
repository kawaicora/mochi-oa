/**
 * 设备稳定机器码采集（客户端本地生成，后端只存结果）。
 *
 * 标识口径：主板 ID/SN（system.uuid + baseboard.serial）+ CPU 型号/品牌混合哈希。
 * 主板与 CPU 一般不更换，因此重装系统、更换网卡/内存条后仍能归并到同一台设备；
 * 不使用网卡 MAC / 磁盘序列号这类易随硬件更换的标识。
 *
 * 哈希在本地计算（sha256 取前 16 位 hex），只把机器码结果与原料摘要上报，
 * 原始序列号不进入业务日志。结果落 userData 缓存，避免每次登录重复采集。
 */
import { app } from 'electron'
import * as os from 'node:os'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash } from 'node:crypto'

// systeminformation 为 CommonJS，主进程 require 取 module.exports 最稳（同 sys-report 口径）。
const si: any = require('systeminformation')

export interface MachineId {
  /** 混合机器码（sha256 前 16 位 hex），后端按此去重建档 */
  code: string
  /** 主板摘要：厂商 + 型号（无可读型号时回落序列号） */
  board: string
  /** CPU 摘要：厂商 + 型号 */
  cpu: string
  /** 主机名 */
  hostname: string
  /** 全部非空物理网卡 MAC（小写、去重），辅助识别，不参与机器码哈希 */
  macs: string[]
}

let cached: MachineId | null = null
let pending: Promise<MachineId> | null = null

const str = (v: unknown): string => (v == null ? '' : String(v).trim())

// 主板/CPU 序列号在大量品牌机与虚拟机上是占位串，需剔除后再参与哈希。
function realSerial(v: string): string {
  const s = str(v)
  if (!s) return ''
  if (/to be filled|default string|system serial|none|unknown|o\.e\.m\.|oem|^0+$|^-$/i.test(s)) return ''
  return s
}

function hash(...parts: string[]): string {
  const h = createHash('sha256')
  h.update(parts.filter(Boolean).join('|'))
  return h.digest('hex').slice(0, 16)
}

// 取连接外网的主出口网卡（默认网关网卡）MAC；取不到时回落第一个非内网物理网卡。
async function collectMacs(): Promise<string[]> {
  const valid = (mac: string): boolean =>
    /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) && mac !== '00:00:00:00:00:00'
  try {
    const def: any = await si.networkInterfaces('default')
    if (def && !def.internal && valid(str(def.mac).toLowerCase())) {
      return [str(def.mac).toLowerCase()]
    }
  } catch { /* 回落本地枚举 */ }
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) {
      const mac = str(n.mac).toLowerCase()
      if (!n.internal && valid(mac)) return [mac]
    }
  }
  return []
}

function cacheFile(): string {
  return path.join(app.getPath('userData'), 'machine-id.json')
}

function readCached(): MachineId | null {
  try {
    const f = cacheFile()
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8')) as MachineId
      if (j && j.code) return j
    }
  } catch {
    /* 缓存不可用则现算 */
  }
  return null
}

function writeCached(m: MachineId): void {
  try {
    fs.writeFileSync(cacheFile(), JSON.stringify(m), 'utf8')
  } catch {
    /* 缓存写失败不影响主流程 */
  }
}

async function compute(): Promise<MachineId> {
  let sys: any = {}
  let bb: any = {}
  let cpu: any = {}
  await Promise.allSettled([
    si.system().then((r: any) => { sys = r || {} }),
    si.baseboard().then((r: any) => { bb = r || {} }),
    si.cpu().then((r: any) => { cpu = r || {} }),
  ])

  const boardSerial = realSerial(bb.serial) || realSerial(sys.uuid)
  const boardModel = [str(bb.manufacturer), str(bb.model)].filter(Boolean).join(' ').trim()
  const cpuModel = [str(cpu.manufacturer), str(cpu.brand || cpu.model)].filter(Boolean).join(' ').trim()
  const hostname = os.hostname()

  // 原料齐全：主板序列号/UUID + 主板型号 + CPU 型号混合；
  // 关键硬件取不到时回落 主机名 + 架构 + CPU 型号，保证机器码非空。
  const code =
    hash(boardSerial, boardModel, cpuModel, realSerial(sys.uuid)) ||
    hash(hostname, os.arch(), cpuModel)

  return {
    code,
    board: boardModel || boardSerial,
    cpu: cpuModel,
    hostname,
    macs: await collectMacs(),
  }
}

/** 获取机器码（异步，首次采集硬件，后续命中内存/磁盘缓存）。 */
export function getMachineId(): Promise<MachineId> {
  if (cached) return Promise.resolve(cached)
  if (pending) return pending
  pending = (async () => {
    const fromCache = readCached()
    let m: MachineId | null = fromCache
    if (!m) {
      m = await compute()
      writeCached(m)
    }
    cached = m
    pending = null
    return m
  })()
  return pending
}

/** 已就绪的机器码（同步读，未采集完成返回 null）。供上报链路在不阻塞的前提下透传。 */
export function currentMachineId(): MachineId | null {
  return cached
}
