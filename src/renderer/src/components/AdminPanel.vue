<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'

interface Room {
  id: string
  type: string
  title?: string
  members?: number
}
interface Device {
  id: string
  name: string
  username: string
  os: string
  ip: string
  online: boolean
  remote: boolean
  sys?: { info?: Record<string, any>; perf?: Record<string, any>; ts?: number }
}
interface AssetLoginEntry {
  userId?: number
  username: string
  lastLoginDate: string
  ip?: string
}
interface AssetDisk {
  name: string
  vendor?: string
  sizeGB?: number
  type?: string
  interfaceType?: string
}
interface DeviceAsset {
  id: number
  machineCode: string
  hostname: string
  os: string
  board: string
  mem: string
  loginHistory: AssetLoginEntry[] | null
  cpus: any[] | null
  gpus: any[] | null
  macs: string[] | null
  diskList: AssetDisk[] | null
  netDevices: any[] | null
}

const emit = defineEmits<{ joinRoom: [roomId: string] }>()

const verified = ref(false)
const verifying = ref(true)
const authError = ref('')
const activeTab = ref<'rooms' | 'devices' | 'update' | 'assets'>('rooms')
const selectedDevice = ref<Device | null>(null)

const rooms = ref<Room[]>([])
const devices = ref<Device[]>([])
const assets = ref<DeviceAsset[]>([])
const selectedAsset = ref<DeviceAsset | null>(null)

function selectAsset(a: DeviceAsset): void { selectedAsset.value = a }
// dev:view 返回的完整 sys 数据（info + perf）
const devInfo = ref<Record<string, any> | null>(null)
const devPerf = ref<Record<string, any> | null>(null)
// 设备命令执行回显
const execOutput = ref('')

// 更新发布
const updateFile = ref<File | null>(null)
const uploadingUpdate = ref(false)
const updateProgress = ref(0)
const updateResult = ref<{ ok: boolean; version?: string; detail?: string; error?: string } | null>(null)

// 监听上传进度
let offUploadProgress: (() => void) | null = null
if (typeof window !== 'undefined' && window.pantry.onUploadUpdateProgress) {
  offUploadProgress = window.pantry.onUploadUpdateProgress((data) => {
    if (!data.done && data.percent != null) {
      updateProgress.value = data.percent
    }
  })
}

function onUpdateFile(e: Event): void {
  const input = e.target as HTMLInputElement
  updateFile.value = input.files?.[0] || null
  updateResult.value = null
}

async function uploadUpdate(): Promise<void> {
  if (!updateFile.value) return
  uploadingUpdate.value = true
  updateProgress.value = 0
  updateResult.value = null
  try {
    // 先把文件写入临时路径，再通过主进程 IPC 上传（避免 CORS）
    const arrayBuffer = await updateFile.value.arrayBuffer()
    const r = await window.pantry.writeTempFile({ name: updateFile.value.name, data: arrayBuffer })
    if (!r.ok || !r.path) {
      updateResult.value = { ok: false, error: '临时文件写入失败' }
      return
    }
    const resp = await window.pantry.serverUploadUpdate({ filePath: r.path, name: updateFile.value.name })
    if (resp.ok) {
      updateProgress.value = 100
      const detail = (resp.keys && resp.keys.length > 0) ? resp.keys.join(', ') : (resp.platform ?? '')
      updateResult.value = { ok: true, version: resp.version, detail }
    } else {
      updateResult.value = { ok: false, error: resp.error || '上传失败' }
    }
  } catch (err) {
    updateResult.value = { ok: false, error: String(err) }
  } finally {
    uploadingUpdate.value = false
  }
}

function openPreview(): void {
  if (!selectedDevice.value) return
  void window.pantry.openAdminDevPreview({
    deviceId: selectedDevice.value.id,
    deviceName: selectedDevice.value.name
  })
}

function openTerminal(): void {
  if (!selectedDevice.value) return
  void window.pantry.openAdminDevTerminal({
    deviceId: selectedDevice.value.id,
    deviceName: selectedDevice.value.name
  })
}

let refreshTimer: ReturnType<typeof setInterval> | undefined

async function doVerify(): Promise<void> {
  verifying.value = true
  authError.value = ''
  try {
    const ack = await window.pantry.serverAdminVerify()
    const data = ack.data as { token?: string } | undefined
    if (ack.ok && data?.token) {
      verified.value = true
      void loadRooms()
      void loadDevices()
      void loadAssets()
      startRefresh()
    } else {
      authError.value = ack.error || '无权限'
    }
  } catch (e: any) {
    authError.value = e?.message || '验证失败'
  } finally {
    verifying.value = false
  }
}

async function loadRooms(): Promise<void> {
  try {
    const ack = await window.pantry.serverAdminListRooms()
    const data = ack.data as { rooms?: Room[] } | undefined
    if (ack.ok && data?.rooms) rooms.value = data.rooms
  } catch (e) { console.warn('[admin] listRooms failed:', e) }
}

async function loadDevices(): Promise<void> {
  try {
    const ack = await window.pantry.serverAdminListDevices()
    const data = ack.data as { devices?: Device[] } | undefined
    if (ack.ok && data?.devices) devices.value = data.devices
  } catch (e) { console.warn('[admin] listDevices failed:', e) }
}

async function loadAssets(): Promise<void> {
  try {
    const ack = await window.pantry.serverAdminListDeviceAssets()
    const data = ack.data as { devices?: DeviceAsset[] } | undefined
    if (ack.ok && data?.devices) assets.value = data.devices
  } catch (e) { console.warn('[admin] listDeviceAssets failed:', e) }
}

function fmtTime(v?: string): string {
  if (!v) return '—'
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? v : d.toLocaleString()
}

function startRefresh(): void {
  if (refreshTimer) clearInterval(refreshTimer)
  refreshTimer = setInterval(() => {
    void loadRooms()
    void loadDevices()
    void loadAssets()
    // 如果已选中设备，刷新其 sys 数据
    if (selectedDevice.value) void loadDeviceSys(selectedDevice.value)
  }, 5000)
}

function goBack(): void {
  selectedDevice.value = null
  devInfo.value = null
  devPerf.value = null
  execOutput.value = ''
  activeTab.value = 'devices'
}

async function loadDeviceSys(d: Device): Promise<void> {
  if (d.id === 'local') {
    try {
      const [infoAck, perfAck] = await Promise.all([
        window.pantry.serverAdminSysInfo(),
        window.pantry.serverAdminSysPerf()
      ])
      if (infoAck.ok) devInfo.value = infoAck.data as Record<string, any> | null
      if (perfAck.ok) devPerf.value = perfAck.data as Record<string, any> | null
    } catch (e) { console.warn('[admin] devView failed:', e) }
  } else {
    try {
      const ack = await window.pantry.serverAdminDevView(d.id)
      console.log('[admin] dev:view response:', ack)
      const data = ack.data as {
        sys?: { info?: Record<string, any>; perf?: Record<string, any> }
        name?: string
        os?: string
        ip?: string
      } | undefined
      if (ack.ok && data?.sys) {
        const s = data.sys
        if (s.info) devInfo.value = s.info
        if (s.perf) devPerf.value = s.perf
      } else if (ack.ok) {
        // sys 为空：用 ack 里的基础信息填充，避免永远"加载中"
        devInfo.value = {
          hostname: data?.name || d.name,
          type: data?.os || d.os,
          ips: [{ address: data?.ip || d.ip }],
        }
      }
    } catch (e) {
      console.warn('[admin] dev:view failed:', e)
    }
  }
}

async function selectDevice(d: Device): Promise<void> {
  selectedDevice.value = d
  execOutput.value = ''
  // 先用列表快照里携带的 sys 填充，避免卡在“加载中”；后台再 dev:view 拉最新
  const snapInfo = d.sys?.info
  const snapPerf = d.sys?.perf
  devInfo.value = snapInfo ? { ...snapInfo } : {
    hostname: d.name,
    type: d.os,
    ips: [{ address: d.ip }],
    username: d.username,
  }
  devPerf.value = snapPerf ? { ...snapPerf } : null
  await loadDeviceSys(d)
}

function fmtUptime(sec: number): string {
  if (!sec || sec < 0) return '—'
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return d > 0 ? `${d}天 ${h}时 ${m}分` : `${h}时 ${m}分`
}
function fmtBytes(b: number): string {
  if (!b) return '—'
  const gb = b / (1024 * 1024 * 1024)
  return gb >= 100 ? gb.toFixed(0) + ' GB' : gb.toFixed(1) + ' GB'
}

// ─── 结构化硬件明细（资产管理）──────────────────────────────
const hw = computed<Record<string, any> | null>(() => devInfo.value?.hardware ?? null)
const hwCpu = computed<any[]>(() => hw.value?.cpu ?? [])
const hwMemory = computed<any[]>(() => hw.value?.memory ?? [])
const hwGpus = computed<any[]>(() => hw.value?.gpus ?? [])
const hwDisplays = computed<any[]>(() => hw.value?.displays ?? [])
const hwAudio = computed<any[]>(() => hw.value?.audio ?? [])
const hwNet = computed<any[]>(() => hw.value?.networks ?? [])

const joinNonEmpty = (...parts: Array<string | number | null | undefined>): string =>
  parts.map((p) => (p == null ? '' : String(p).trim())).filter(Boolean).join(' ') || '—'

function resText(d: any): string {
  const r = d.resX && d.resY ? `${d.resX}×${d.resY}` : ''
  const hz = d.refreshHz ? `@${d.refreshHz}Hz` : ''
  return joinNonEmpty(r, hz)
}
function netTypeLabel(n: any): string {
  if (n.wireless) return 'WiFi'
  if (n.virtual) return '虚拟'
  if (n.internal) return '回环'
  return n.type || '网卡'
}
function macList(macs: string[] | null): string {
  return Array.isArray(macs) && macs.length ? macs.join('、') : '—'
}
function lastLogin(a: DeviceAsset): string {
  return a.loginHistory && a.loginHistory.length ? a.loginHistory[a.loginHistory.length - 1].lastLoginDate : ''
}
function diskSize(d: AssetDisk): string {
  return d.sizeGB ? `${d.sizeGB}G` : '—'
}
const roomTypeLabel = (t: string) => ({ conf: '会议', dm: '私聊', group: '群聊' } as Record<string, string>)[t] || t

onMounted(() => { void doVerify() })
onUnmounted(() => { if (refreshTimer) clearInterval(refreshTimer); offUploadProgress?.(); offUploadProgress = null })
</script>

<template>
  <div class="ap">
    <div v-if="verifying" class="ap-center"><i class="fas fa-spinner fa-spin"></i> 验证管理员权限…</div>
    <div v-else-if="!verified" class="ap-center ap-err">
      <i class="fas fa-shield-alt"></i><p>{{ authError }}</p>
      <button class="ap-btn" @click="doVerify">重新验证</button>
    </div>

    <template v-else>
      <div class="ap-tabs">
        <button :class="{ on: activeTab === 'rooms' && !selectedDevice }" @click="activeTab = 'rooms'; selectedDevice = null">
          <i class="fas fa-video"></i> 房间列表 <span class="ap-badge">{{ rooms.length }}</span>
        </button>
        <button :class="{ on: activeTab === 'devices' && !selectedDevice }" @click="activeTab = 'devices'">
          <i class="fas fa-desktop"></i> 在线设备 <span class="ap-badge">{{ devices.filter(d => d.online).length }}</span>
        </button>
        <button :class="{ on: activeTab === 'assets' && !selectedDevice }" @click="activeTab = 'assets'; selectedDevice = null">
          <i class="fas fa-history"></i> 登录历史 <span class="ap-badge">{{ assets.length }}</span>
        </button>
        <button :class="{ on: activeTab === 'update' && !selectedDevice }" @click="activeTab = 'update'; selectedDevice = null">
          <i class="fas fa-upload"></i> 更新发布
        </button>
        <button v-if="selectedDevice" class="ap-back" @click="goBack">
          <i class="fas fa-arrow-left"></i> 返回设备列表
        </button>
      </div>

      <!-- 房间列表 -->
      <div v-if="activeTab === 'rooms' && !selectedDevice" class="ap-list">
        <div v-if="rooms.length === 0" class="ap-empty">暂无进行中的房间</div>
        <div v-for="r in rooms" :key="r.id" class="ap-row" @click="emit('joinRoom', r.id)">
          <span class="ap-tag" :class="r.type">{{ roomTypeLabel(r.type) }}</span>
          <span class="ap-title">{{ r.title || r.id }}</span>
          <span class="ap-meta">{{ r.members || 0 }} 人</span>
          <button class="ap-btn-sm">加入</button>
        </div>
      </div>

      <!-- 设备列表 -->
      <div v-else-if="activeTab === 'devices' && !selectedDevice" class="ap-grid">
        <div v-if="devices.length === 0" class="ap-empty">暂无在线设备</div>
        <div v-for="d in devices" :key="d.id" class="ap-card" :class="{ off: !d.online }" @click="selectDevice(d)">
          <i class="fas fa-desktop ap-card-icon"></i>
          <div class="ap-card-name">{{ d.name }}</div>
          <div class="ap-card-sub">{{ d.username }} · {{ d.os.split(' ')[0] }}</div>
          <span class="ap-status" :class="d.online ? 'on' : 'off'">{{ d.online ? '在线' : '离线' }}</span>
        </div>
      </div>

      <!-- 设备登录历史（含离线，按机器码去重） -->
      <div v-else-if="activeTab === 'assets' && !selectedDevice" class="ap-asset">
        <div v-if="assets.length === 0" class="ap-empty">暂无登录记录</div>
        <template v-else>
          <table class="ap-asset-table">
            <thead>
              <tr>
                <th>主机名</th><th>机器码</th><th>系统</th><th>主板</th><th>MAC</th><th>最近登录</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="a in assets" :key="a.id" :class="{ sel: selectedAsset?.id === a.id }" @click="selectAsset(a)">
                <td>{{ a.hostname || '—' }}</td>
                <td class="mono">{{ a.machineCode }}</td>
                <td>{{ a.os || '—' }}</td>
                <td>{{ a.board || '—' }}</td>
                <td class="mono">{{ macList(a.macs) }}</td>
                <td class="ap-sub">{{ lastLogin(a) ? fmtTime(lastLogin(a)) : '—' }}</td>
              </tr>
            </tbody>
          </table>

          <div v-if="selectedAsset" class="ap-asset-detail">
            <div class="ap-asset-detail-head">
              <span class="ap-asset-detail-title">{{ selectedAsset.hostname || selectedAsset.machineCode }}</span>
              <button class="ap-btn-sm" @click="selectedAsset = null">关闭</button>
            </div>
            <div class="ap-asset-grid">
              <div><label>机器码</label><span class="mono">{{ selectedAsset.machineCode }}</span></div>
              <div><label>系统</label><span>{{ selectedAsset.os || '—' }}</span></div>
              <div><label>主板</label><span>{{ selectedAsset.board || '—' }}</span></div>
              <div><label>内存</label><span>{{ selectedAsset.mem ? fmtBytes(Number(selectedAsset.mem)) : '—' }}</span></div>
              <div><label>出口 MAC</label><span class="mono">{{ macList(selectedAsset.macs) }}</span></div>
            </div>

            <div class="ap-asset-section" v-if="selectedAsset.loginHistory && selectedAsset.loginHistory.length">
              <div class="ap-asset-section-title">登录历史</div>
              <div v-for="(h, i) in selectedAsset.loginHistory" :key="i" class="ap-history-row">
                <span class="mono">{{ h.username || '—' }}</span>
                <span v-if="h.userId" class="ap-sub">ID {{ h.userId }}</span>
                <span class="mono ap-sub">{{ h.ip || '—' }}</span>
                <span class="ap-sub">{{ fmtTime(h.lastLoginDate) }}</span>
              </div>
            </div>

            <div class="ap-asset-section" v-if="selectedAsset.cpus && selectedAsset.cpus.length">
              <div class="ap-asset-section-title">CPU</div>
              <div v-for="(c, i) in selectedAsset.cpus" :key="i" class="ap-asset-line">
                {{ joinNonEmpty(c.manufacturer, c.brand || c.model) }}<span v-if="c.cores" class="ap-sub"> · {{ c.cores }} 核</span><span v-if="c.speedGHz" class="ap-sub"> · {{ c.speedGHz }}GHz</span>
              </div>
            </div>

            <div class="ap-asset-section" v-if="selectedAsset.gpus && selectedAsset.gpus.length">
              <div class="ap-asset-section-title">显卡</div>
              <div v-for="(g, i) in selectedAsset.gpus" :key="i" class="ap-asset-line">
                {{ joinNonEmpty(g.vendor, g.model) }}<span v-if="g.vramGB" class="ap-sub"> · {{ g.vramGB }}GB</span><span v-if="g.driver" class="ap-sub"> · {{ g.driver }}</span>
              </div>
            </div>

            <div class="ap-asset-section" v-if="selectedAsset.diskList && selectedAsset.diskList.length">
              <div class="ap-asset-section-title">磁盘</div>
              <div v-for="(d, i) in selectedAsset.diskList" :key="i" class="ap-asset-line">
                {{ d.name }}<span class="ap-sub"> · {{ diskSize(d) }}</span><span v-if="d.interfaceType" class="ap-sub"> · {{ d.interfaceType }}</span>
              </div>
            </div>

            <div class="ap-asset-section" v-if="selectedAsset.netDevices && selectedAsset.netDevices.length">
              <div class="ap-asset-section-title">网卡</div>
              <div v-for="(n, i) in selectedAsset.netDevices" :key="i" class="ap-asset-line">
                {{ netTypeLabel(n) }}<span class="mono ap-sub"> · {{ n.mac || '—' }}</span><span class="ap-sub"> · {{ n.ip4 || '—' }}</span>
              </div>
            </div>

          </div>
        </template>
      </div>

      <!-- 更新发布 -->
      <div v-else-if="activeTab === 'update' && !selectedDevice" class="ap-update">
        <div class="ap-update-card">
          <h3><i class="fas fa-upload"></i> 发布更新包</h3>
          <p class="ap-update-desc">上传 exe / AppImage / dmg / zip，自动识别平台、与版本号，按「平台」发布到 /files/version</p>
          <div class="ap-update-row">
            <input type="file" accept=".exe,.appimage,.AppImage,.dmg,.zip" ref="updateFileInput" @change="onUpdateFile" />
          </div>
          <div v-if="updateFile" class="ap-update-info">
            <i class="fas fa-file-excel"></i> {{ updateFile.name }} ({{ fmtBytes(updateFile.size) }})
          </div>
          <div v-if="uploadingUpdate" class="ap-update-progress">
            <div class="ap-update-progress-bar" :style="{ width: updateProgress + '%' }"></div>
            <span class="ap-update-progress-text">{{ updateProgress }}%</span>
          </div>
          <div v-if="updateResult" class="ap-update-result" :class="{ ok: updateResult.ok, err: !updateResult.ok }">
            {{ updateResult.ok ? `发布成功！版本 ${updateResult.version}${updateResult.detail ? ' · ' + updateResult.detail : ''}` : updateResult.error }}
          </div>
          <button class="ap-update-btn" :disabled="!updateFile || uploadingUpdate" @click="uploadUpdate">
            {{ uploadingUpdate ? '上传中…' : '发布更新' }}
          </button>
        </div>
      </div>

      <!-- 设备详情 -->
      <div v-else-if="selectedDevice" class="ap-detail">
        <h3>{{ selectedDevice.name }} <span class="ap-detail-sub">{{ selectedDevice.username }} · {{ selectedDevice.os }} · {{ selectedDevice.ip }}</span></h3>

        <!-- 系统信息网格 -->
        <div v-if="devInfo" class="ap-info-grid">
          <div v-if="devInfo.hostname"><label>主机名</label><span>{{ devInfo.hostname }}</span></div>
          <div v-if="devInfo.ips?.length"><label>IP 地址</label><span>{{ devInfo.ips.map((i: any) => i.address || i.ip4).filter(Boolean).join(', ') }}</span></div>
          <div v-if="devInfo.type || devInfo.release"><label>操作系统</label><span>{{ devInfo.type }} {{ devInfo.release || '' }} {{ devInfo.arch || '' }}</span></div>
          <div v-if="devInfo.cpuModel"><label>CPU</label><span>{{ devInfo.cpuModel }} · {{ devInfo.cpuCores }} 核</span></div>
          <div v-if="devInfo.totalMem"><label>内存总量</label><span>{{ fmtBytes(devInfo.totalMem) }}</span></div>
          <div v-if="devInfo.board"><label>主板</label><span>{{ typeof devInfo.board === 'string' ? devInfo.board : (devInfo.board?.manufacturer || '') + ' ' + (devInfo.board?.model || '') }}</span></div>
          <div v-if="devInfo.gpuInfo || devInfo.gpu"><label>显卡</label><span>{{ typeof devInfo.gpu === 'string' ? devInfo.gpu : (devInfo.gpuInfo?.[0]?.name || devInfo.gpuInfo?.[0]?.vendor || '') }}</span></div>
          <div v-if="devInfo.uptime"><label>运行时长</label><span>{{ fmtUptime(devInfo.uptime) }}</span></div>
        </div>
        <div v-else class="ap-empty">正在加载系统信息…</div>

        <!-- 专业硬件明细（资产管理） -->
        <div v-if="hw" class="ap-hw">
          <!-- CPU -->
          <div v-if="hwCpu.length" class="ap-hw-section">
            <label class="ap-hw-title"><i class="fas fa-microchip"></i> CPU（{{ hwCpu.length }}）</label>
            <div v-for="(c, i) in hwCpu" :key="'cpu' + i" class="ap-hw-row">
              <span class="ap-hw-name">{{ joinNonEmpty(c.manufacturer, c.brand, c.model) }}</span>
              <span class="ap-hw-meta">
                {{ c.speedGHz ? c.speedGHz + ' GHz' : '' }} · {{ c.physicalCores || c.cores }} 核{{ c.sockets > 1 ? ' · ' + c.sockets + ' 颗' : '' }}
              </span>
            </div>
          </div>

          <!-- 内存条 -->
          <div v-if="hwMemory.length" class="ap-hw-section">
            <label class="ap-hw-title"><i class="fas fa-memory"></i> 内存（{{ hwMemory.length }} 条）</label>
            <div v-for="(m, i) in hwMemory" :key="'mem' + i" class="ap-hw-row">
              <span class="ap-hw-name">{{ m.sizeGB ? m.sizeGB + ' GB' : '—' }}{{ m.type ? ' · ' + m.type : '' }}</span>
              <span class="ap-hw-meta">
                {{ m.clockSpeedMHz ? m.clockSpeedMHz + ' MHz' : '' }}{{ m.manufacturer ? ' · ' + m.manufacturer : '' }}{{ m.partNum ? ' · ' + m.partNum : '' }}{{ m.bank ? ' · 插槽 ' + m.bank : '' }}
              </span>
            </div>
          </div>

          <!-- 显卡 -->
          <div v-if="hwGpus.length" class="ap-hw-section">
            <label class="ap-hw-title"><i class="fas fa-film"></i> 显卡（{{ hwGpus.length }}）</label>
            <div v-for="(g, i) in hwGpus" :key="'gpu' + i" class="ap-hw-row">
              <span class="ap-hw-name">{{ joinNonEmpty(g.vendor, g.model) }}</span>
              <span class="ap-hw-meta">
                {{ g.vramGB ? g.vramGB + ' GB' : '' }}{{ g.driver ? ' · 驱动 ' + g.driver : '' }}{{ g.cores ? ' · ' + g.cores + ' 核' : '' }}
              </span>
            </div>
          </div>

          <!-- 显示器 -->
          <div v-if="hwDisplays.length" class="ap-hw-section">
            <label class="ap-hw-title"><i class="fas fa-desktop"></i> 显示器（{{ hwDisplays.length }}）</label>
            <div v-for="(d, i) in hwDisplays" :key="'disp' + i" class="ap-hw-row">
              <span class="ap-hw-name">
                {{ joinNonEmpty(d.vendor, d.model) }}
                <em v-if="d.main" class="ap-hw-tag">主显示器</em>
                <em v-if="d.builtin" class="ap-hw-tag">内置</em>
              </span>
              <span class="ap-hw-meta">{{ resText(d) }}{{ d.connection ? ' · ' + d.connection : '' }}{{ d.serial ? ' · SN ' + d.serial : '' }}</span>
            </div>
          </div>

          <!-- 音频输入 / 输出 -->
          <div v-if="hwAudio.length" class="ap-hw-section">
            <label class="ap-hw-title"><i class="fas fa-volume-up"></i> 音频设备（{{ hwAudio.length }}）</label>
            <div v-for="(a, i) in hwAudio" :key="'au' + i" class="ap-hw-row">
              <span class="ap-hw-name">
                {{ joinNonEmpty(a.name, a.manufacturer) }}
                <em v-if="a.default" class="ap-hw-tag">默认</em>
                <em v-if="a.input" class="ap-hw-tag">输入</em>
                <em v-if="a.output" class="ap-hw-tag">输出</em>
              </span>
              <span class="ap-hw-meta">{{ [a.type, a.status].filter(Boolean).join(' · ') || '—' }}</span>
            </div>
          </div>

          <!-- 网卡（含 WiFi） -->
          <div v-if="hwNet.length" class="ap-hw-section">
            <label class="ap-hw-title"><i class="fas fa-network-wired"></i> 网卡（{{ hwNet.length }}）</label>
            <div v-for="(n, i) in hwNet" :key="'net' + i" class="ap-hw-row">
              <span class="ap-hw-name">
                {{ joinNonEmpty(n.ifaceName, n.iface) }}
                <em class="ap-hw-tag">{{ netTypeLabel(n) }}</em>
              </span>
              <span class="ap-hw-meta">
                {{ [n.ip4, n.ip6].filter(Boolean).join(' / ') || '无 IP' }}{{ n.mac ? ' · MAC ' + n.mac : '' }}{{ n.speedMbps ? ' · ' + n.speedMbps + ' Mbps' : '' }} · {{ n.operstate || '—' }}
              </span>
            </div>
          </div>
        </div>

        <!-- 实时图表 + 磁盘 -->
        <div class="ap-charts-row">
          <div v-if="devPerf" class="ap-charts">
            <div class="ap-chart">
              <label>CPU 使用率</label>
              <div class="ap-bar"><div class="ap-bar-fill cpu" :style="{ width: (devPerf.cpu || 0) + '%' }"></div></div>
              <span>{{ devPerf.cpu || 0 }}%</span>
            </div>
            <div class="ap-chart">
              <label>内存</label>
              <div class="ap-bar"><div class="ap-bar-fill mem" :style="{ width: (devPerf.memPercent || 0) + '%' }"></div></div>
              <span>{{ devPerf.memPercent || 0 }}%（{{ fmtBytes(devPerf.memUsed) }} / {{ fmtBytes(devPerf.memTotal) }}）</span>
            </div>
          </div>

          <!-- 磁盘信息 -->
          <div v-if="devInfo?.disk" class="ap-disk">
            <label>磁盘</label>
            <div v-if="Array.isArray(devInfo.disk) || typeof devInfo.disk === 'string'">
              <pre>{{ typeof devInfo.disk === 'string' ? devInfo.disk : JSON.stringify(devInfo.disk, null, 2) }}</pre>
            </div>
            <div v-else-if="Array.isArray(devInfo.disk)" class="ap-disk-list">
              <div v-for="(p, i) in devInfo.disk" :key="i" class="ap-disk-row">
                <span>{{ p.mount || p.mountpoint }}</span>
                <div class="ap-bar"><div class="ap-bar-fill mem" :style="{ width: (p.use || 0) + '%' }"></div></div>
                <span>{{ p.used }} / {{ p.size }} ({{ p.use }}%)</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 进程列表（客户端已采集） -->
        <div v-if="devInfo?.processes?.length" class="ap-process">
          <label>进程数（前30）</label>
          <div class="ap-proc-list">
            <div v-for="p in devInfo.processes.slice(0, 30)" :key="p.pid" class="ap-proc">
              <span>{{ p.pid }}</span><span>{{ p.name }}</span><span v-if="p.cpu">{{ p.cpu }}%</span>
            </div>
          </div>
        </div>

        <!-- 操作按钮 -->
        <div class="ap-actions">
          <button class="ap-btn" @click="openTerminal">
            <i class="fas fa-terminal"></i> 终端
          </button>
          <button class="ap-btn" @click="openPreview">
            <i class="fas fa-video"></i> 远程预览
          </button>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.ap { height: 100%; width: 100%; display: flex; flex-direction: column; background: #f5f6f8; }
.ap-center { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; color: #888; }
.ap-err { color: #d92b3a; }
.ap-btn { padding: 8px 16px; border-radius: 8px; border: none; background: var(--dt-primary); color: #fff; cursor: pointer; font-size: 13px; }
.ap-actions { display: flex; gap: 10px; padding: 4px 0; }
.ap-btn-sm { padding: 4px 10px; border-radius: 6px; border: 1px solid #ddd; background: #fff; cursor: pointer; font-size: 12px; }
.ap-btn-sm:hover { border-color: var(--dt-primary); color: var(--dt-primary); }

.ap-tabs { display: flex; gap: 4px; padding: 10px 14px; background: #fff; border-bottom: 1px solid var(--dt-border-light); align-items: center; }
.ap-tabs button { padding: 6px 14px; border-radius: 8px; border: none; background: transparent; cursor: pointer; font-size: 13px; color: var(--dt-text-2); }
.ap-tabs button.on { background: #e3edff; color: var(--dt-primary); }
.ap-tabs .ap-back { margin-left: auto; color: #888; }
.ap-badge { background: #ddd; border-radius: 10px; padding: 0 6px; font-size: 11px; margin-left: 4px; }

.ap-list { flex: 1; overflow-y: auto; padding: 12px; }
.ap-empty { text-align: center; color: #aaa; padding: 40px; }
.ap-row { display: flex; align-items: center; gap: 10px; padding: 10px 14px; background: #fff; border-radius: 8px; margin-bottom: 6px; cursor: pointer; }
.ap-row:hover { box-shadow: 0 1px 4px rgba(0,0,0,.08); }
.ap-tag { font-size: 11px; padding: 2px 8px; border-radius: 4px; color: #fff; }
.ap-tag.conf { background: #4a90d9; } .ap-tag.dm { background: #67b26f; } .ap-tag.group { background: #d9a44a; }
.ap-title { flex: 1; font-size: 13px; }
.ap-meta { font-size: 12px; color: #999; }

.ap-grid { flex: 1; overflow-y: auto; padding: 14px; display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 10px; align-content: start; }
.ap-card { background: #fff; border-radius: 10px; padding: 16px; text-align: center; cursor: pointer; position: relative; }
.ap-card:hover { box-shadow: 0 2px 8px rgba(0,0,0,.1); }
.ap-card.off { opacity: .5; }
.ap-card-icon { font-size: 28px; color: #4a90d9; margin-bottom: 8px; }
.ap-card-name { font-size: 13px; font-weight: 600; }
.ap-card-sub { font-size: 11px; color: #999; margin-top: 2px; }
.ap-status { position: absolute; top: 8px; right: 8px; font-size: 10px; padding: 1px 6px; border-radius: 4px; }
.ap-status.on { background: #e6f9e6; color: #2a9d3a; }
.ap-status.off { background: #f0f0f0; color: #999; }

.ap-asset { flex: 1; overflow: auto; padding: 14px; }
.ap-asset-table { width: 100%; border-collapse: collapse; font-size: 12px; background: #fff; border-radius: 10px; overflow: hidden; }
.ap-asset-table th, .ap-asset-table td { padding: 8px 10px; border-bottom: 1px solid var(--dt-border-light); text-align: left; white-space: nowrap; }
.ap-asset-table th { color: var(--dt-text-2); font-weight: 600; background: #f7f9fc; }
.ap-asset-table tr.off { opacity: .55; }
.ap-asset-table tr.sel { background: #e3edff; }
.ap-asset-table .mono { font-family: ui-monospace, SFMono-Regular, monospace; }
.ap-asset-table .ap-status { position: static; }
.ap-asset-detail { margin-top: 14px; background: #fff; border-radius: 10px; padding: 14px 16px; }
.ap-asset-detail-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
.ap-asset-detail-title { font-weight: 600; font-size: 14px; }
.ap-asset-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px 18px; }
.ap-asset-grid > div { display: flex; gap: 8px; font-size: 12px; }
.ap-asset-grid label { color: var(--dt-text-2); min-width: 72px; }
.ap-asset-section { margin-top: 14px; }
.ap-asset-section-title { font-weight: 600; font-size: 12px; color: var(--dt-text-2); margin-bottom: 6px; }
.ap-asset-line { font-size: 12px; padding: 3px 0; }
.ap-history-row { display: flex; gap: 12px; align-items: center; font-size: 12px; padding: 4px 0; border-bottom: 1px dashed var(--dt-border-light); }
.ap-asset-meta { margin-top: 12px; display: flex; gap: 16px; font-size: 11px; color: var(--dt-text-2); }
.ap-sub { color: var(--dt-text-2); }

.ap-detail { flex: 1; overflow-y: auto; padding: 16px 20px; width: 100%; box-sizing: border-box; }
.ap-detail h3 { margin: 0 0 14px; font-size: 16px; }
.ap-detail-sub { font-size: 12px; color: #999; font-weight: normal; margin-left: 8px; }
.ap-info-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 10px 20px; background: #fff; padding: 16px 18px; border-radius: 10px; margin-bottom: 12px; }
.ap-info-grid > div { font-size: 12px; }
.ap-info-grid label { display: block; color: #999; margin-bottom: 2px; }
.ap-info-grid span { color: var(--dt-text); }
.ap-hw { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; margin-bottom: 12px; }
.ap-hw-section { background: #fff; padding: 14px 16px; border-radius: 10px; }
.ap-hw-title { display: flex; align-items: center; gap: 6px; color: var(--dt-text); font-size: 13px; font-weight: 600; margin-bottom: 8px; }
.ap-hw-title i { color: var(--dt-primary); }
.ap-hw-row { padding: 6px 0; border-top: 1px dashed #eee; font-size: 12px; }
.ap-hw-row:first-of-type { border-top: none; }
.ap-hw-name { display: block; color: var(--dt-text); margin-bottom: 2px; }
.ap-hw-meta { display: block; color: #999; font-size: 11px; }
.ap-hw-tag { font-style: normal; background: #eef3ff; color: var(--dt-primary); border-radius: 6px; padding: 0 6px; font-size: 10px; margin-left: 6px; }

.ap-charts-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 12px; }
.ap-charts { background: #fff; padding: 14px; border-radius: 10px; display: flex; flex-direction: column; gap: 10px; }
.ap-chart { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.ap-chart label { width: 80px; color: #666; }
.ap-bar { flex: 1; height: 10px; background: #eee; border-radius: 5px; overflow: hidden; }
.ap-bar-fill { height: 100%; border-radius: 5px; transition: width .5s; }
.ap-bar-fill.cpu { background: #4a90d9; } .ap-bar-fill.mem { background: #67b26f; }

.ap-disk { background: #fff; padding: 14px; border-radius: 10px; }
.ap-disk label { display: block; color: #999; margin-bottom: 6px; font-size: 12px; }
.ap-disk pre { margin: 0; white-space: pre-wrap; font-family: inherit; font-size: 12px; }
.ap-disk-row { display: flex; align-items: center; gap: 8px; font-size: 11px; margin-bottom: 4px; }
.ap-disk-row .ap-bar { flex: 2; }

.ap-process { background: #fff; padding: 14px; border-radius: 10px; margin-bottom: 12px; }
.ap-process label { display: block; color: #999; font-size: 12px; margin-bottom: 6px; }
.ap-proc-list { max-height: 200px; overflow-y: auto; }
.ap-proc { display: flex; gap: 12px; padding: 3px 0; font-size: 11px; font-family: monospace; }

.ap-exec { background: #fff; padding: 14px; border-radius: 10px; margin-bottom: 12px; }
.ap-exec label { display: block; font-size: 12px; color: #666; margin-bottom: 6px; }
.ap-exec-row { display: flex; gap: 8px; }
.ap-exec-row input { flex: 1; padding: 6px 10px; border: 1px solid #ddd; border-radius: 6px; font-size: 13px; }
.ap-exec-out { background: #1e1e1e; color: #d4d4d4; padding: 10px; border-radius: 6px; font-size: 12px; max-height: 200px; overflow-y: auto; margin-top: 8px; white-space: pre-wrap; }

.ap-remote { text-align: center; padding: 10px; }

.ap-update { padding: 20px; }
.ap-update-card { background: #fff; border-radius: 12px; padding: 24px; max-width: 500px; }
.ap-update-card h3 { margin: 0 0 8px; font-size: 16px; }
.ap-update-desc { color: #888; font-size: 13px; margin: 0 0 16px; }
.ap-update-row { display: flex; align-items: center; gap: 16px; margin-bottom: 12px; }
.ap-update-row input[type=file] { font-size: 13px; }
.ap-update-info { display: flex; align-items: center; gap: 8px; padding: 10px; background: #f5f6f8; border-radius: 8px; font-size: 13px; margin-bottom: 12px; }
.ap-update-result { padding: 10px; border-radius: 8px; font-size: 13px; margin-bottom: 12px; }
.ap-update-result.ok { background: #e8f5e9; color: #2e7d32; }
.ap-update-result.err { background: #ffebee; color: #c62828; }
.ap-update-progress { position: relative; height: 24px; background: #e9ecef; border-radius: 12px; overflow: hidden; margin-bottom: 12px; }
.ap-update-progress-bar { position: absolute; left: 0; top: 0; bottom: 0; background: #4a90d9; transition: width 0.2s; }
.ap-update-progress-text { position: absolute; right: 10px; top: 50%; transform: translateY(-50%); font-size: 12px; color: #333; font-weight: 500; }
.ap-update-btn { padding: 8px 20px; border: none; border-radius: 8px; background: var(--dt-primary); color: #fff; cursor: pointer; font-size: 14px; }
.ap-update-btn:disabled { opacity: 0.6; cursor: not-allowed; }
</style>
