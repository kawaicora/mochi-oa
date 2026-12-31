<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick } from 'vue'
import { useAppStore } from '../stores/app'
import { useServerStore } from '../stores/server'
import CompanyContactPicker from './CompanyContactPicker.vue'
import { toPlain } from '../utils/plain'
import { fmtHuman, fmtCountdown } from '../utils/time'
import { proxyDeepLinkId, clearProxyDeepLink } from '../utils/proxy-deeplink'
import { removePending, addPending } from '../utils/reminder'
import { canActApproval } from '../utils/approval'
import { buildApprovalCard } from '../utils/approval-card'

// 显式"停止提醒"：调服务端 proxy:request:notification:stop + 本地 removePending
// 本地记录已停止的条（Set 重新赋值以触发响应式）；服务端若返回 notifyStopped 同样展示"已停止"
const stoppedIds = ref<Set<number>>(new Set())
function isStopped(r: ProxyReq): boolean {
  return !!r.notifyStopped || stoppedIds.value.has(r.id)
}
async function snoozeRemind(r: ProxyReq): Promise<void> {
  err.value = ''; okMsg.value = ''
  try {
    const ack = await window.pantry.serverProxyNotifyStop(toPlain({ companyId: companyId.value, id: r.id }))
    if (!ack.ok) { console.error('[代理] 停止提醒失败', ack.error); err.value = '停止提醒失败：' + (ack.error || ''); return }
    removePending('proxy:' + r.id)
    stoppedIds.value = new Set(stoppedIds.value).add(r.id)
    okMsg.value = '已停止对该条的循环提醒'
  } catch (e) { console.error('[代理] 停止提醒异常', e); err.value = '停止提醒异常' }
}

/**
 * 网络申请（代理）：员工申请 + admin 审批。
 * 审批通过后显示账号信息，可一键设置/断开系统代理。
 */
interface ProxyReq {
  id: number
  companyId: number
  userId: number
  reason: string
  durationDays: number
  status: 'pending' | 'approved' | 'rejected' | 'renew_pending'
  approverId: number | null
  rejectReason?: string
  createdAt: string
  approvedAt?: string
  expiresAt?: string
  nick?: string
  username?: string
  ccIds?: number[]
  ccViewedIds?: number[]
  viewed?: boolean
  account?: { host: string; port: number; username: string; password?: string | null; type?: 'http' | 'socks5'; httpPort?: number; socks5Port?: number; dnsPrimary?: string; dnsSecondary?: string; dnsSecure?: boolean; dnsSecureAddr?: string } | null
  notifyStopped?: boolean // 服务端：该条循环提醒已被停止（审批处理自动停止或用户主动停止）
}

const app = useAppStore()
const server = useServerStore()
const companyId = computed(() => app.activeCompanyId)
const meId = computed(() => server.state.userId ?? 0)
const meIsServerAdmin = computed(() => app.members.find((m) => m.userId === meId.value)?.serverAdmin === true)
// 卡片 byNick：当前用户昵称（失败兜底用 username）
const myNick = computed(() => app.members.find((m) => m.userId === meId.value)?.nick || server.state.username || '我')

// 表单
const reason = ref('')
const durationDays = ref(7)
const approverIds = ref<number[]>([])
const ccIds = ref<number[]>([])
// 公司审批人名单（审批人候选白名单；owner/admin/serverAdmin 豁免）
const approverList = ref<number[]>([])
const approverOpen = ref(false)
const ccOpen = ref(false)
const card = ref(false) // 以消息发送
const err = ref('')
const okMsg = ref('')

// 列表：四标签口径——我的审批（自己发起·进行中）/ 审批历史（自己·已终态）/ 待审批（别人提交·待处理）/ 抄送（收到抄送）
const list = ref<ProxyReq[]>([])
const ccUnviewed = ref<ProxyReq[]>([])
const ccViewed = ref<ProxyReq[]>([])
const myTab = ref<'mine' | 'history' | 'todo' | 'cc'>('mine')
// 待审批（别人的）可见性：公司管理员 / 服务器管理员 / 公司审批人名单成员
const canSeeTodo = computed(() => app.isAdmin || meIsServerAdmin.value || approverList.value.includes(meId.value))
const PENDING_STATUS = ['pending', 'renew_pending']
const TERMINAL_STATUS = ['approved', 'rejected']
const mineList = computed(() => list.value.filter((r) => r.userId === meId.value && PENDING_STATUS.includes(r.status)))
const historyList = computed(() => list.value.filter((r) => r.userId === meId.value && TERMINAL_STATUS.includes(r.status)))
const todoList = computed(() => list.value.filter((r) => r.userId !== meId.value && r.status === 'pending'))
const shownList = computed(() => {
  if (myTab.value === 'todo') return todoList.value
  if (myTab.value === 'history') return historyList.value
  if (myTab.value === 'cc') return [...ccUnviewed.value, ...ccViewed.value]
  return mineList.value
})
async function loadCc(): Promise<void> {
  if (!companyId.value) return
  try {
    const ack = await window.pantry.serverProxyCc({ companyId: companyId.value })
    if (!ack.ok) { console.error('[上网申请] 抄送加载失败', ack.error); return }
    const d = (ack.data as { unviewed?: ProxyReq[]; viewed?: ProxyReq[] }) ?? {}
    ccUnviewed.value = d.unviewed ?? []
    ccViewed.value = d.viewed ?? []
  } catch (e) { console.error('[上网申请] 抄送加载异常', e) }
}
// 点开抄送：未查看 → 标记已读并刷新分组
async function openCc(r: ProxyReq): Promise<void> {
  selected.value = r
  if (!r.viewed) {
    try {
      await window.pantry.serverProxyCcView({ companyId: companyId.value, requestId: r.id })
      await loadCc()
    } catch (e) { console.error('[上网申请] 抄送标记查看失败', e) }
  }
}
// 需求 7.2：待审批项不再在行内直接渲染通过/拒绝；点卡片打开详情弹窗，弹窗内按 canAct 显示审批信息与按钮。
const selected = ref<ProxyReq | null>(null)
// 审批操作可见性（纯逻辑见 utils/approval）：pending 且（管理员 或 我是单人审批人 approverId）
function canAct(r: ProxyReq): boolean {
  return canActApproval({ status: r.status, meId: meId.value, approverId: r.approverId, isAdmin: app.isAdmin, isServerAdmin: meIsServerAdmin.value, approverListIds: approverList.value })
}
function openDetail(r: ProxyReq): void { selected.value = r }
// 拉取公司审批人名单（审批人候选白名单；失败/空则不限制候选范围）
async function prefetchApprovers(): Promise<void> {
  if (!companyId.value) return
  try {
    const ack = await window.pantry.serverApproverListGet(companyId.value)
    const ids = (ack.data as { userIds?: number[] })?.userIds
    if (ack.ok && Array.isArray(ids)) approverList.value = ids
  } catch (e) { console.error('[上网申请] 读取审批人名单失败', e) }
}
// 发起审批时默认带出公司默认抄送人（仅当用户尚未选择抄送时预填；可替换/清空，非强制）
async function prefetchDefaultCc(): Promise<void> {
  if (ccIds.value.length || !companyId.value) return
  try {
    const ack = await window.pantry.serverApprovalSettingsGet(companyId.value)
    const ids = (ack.data as { userIds?: number[] })?.userIds
    if (ack.ok && Array.isArray(ids) && ids.length && !ccIds.value.length) ccIds.value = ids
  } catch (e) { console.error('[上网申请] 读取默认抄送失败', e) }
}
const proxyOn = ref(!!localStorage.getItem('mochi:proxyActive'))
const proxyMode = ref<'proxy' | 'tun'>('proxy') // 1 纯代理 / 2 TUN(sing-box)
const lastProxy = ref<{ host: string; port: number } | null>(null)
// 当前平台系统代理是否需要中间商（macOS 支持账密直连 → false，不显示中间商状态）。
const needsRelay = ref(true)

// 倒计时：每秒刷新一次当前时间；到期时间取自本地激活记录（自动连接时随凭据一并落盘）
const nowTick = ref(Date.now())
const activeExpires = ref('')
let tickTimer: number | undefined
function refreshActiveExpiry(): void {
  try {
    const raw = localStorage.getItem('mochi:proxyActive')
    activeExpires.value = (raw ? (JSON.parse(raw) as { expiresAt?: string }).expiresAt : '') || ''
  } catch { activeExpires.value = '' }
}

async function load(): Promise<void> {
  if (!companyId.value) return
  try {
    const ack = await window.pantry.serverProxyList(toPlain({ companyId: companyId.value, mine: myTab.value === 'mine' }))
    if (ack.ok) {
      list.value = (ack.data as { requests?: ProxyReq[] })?.requests ?? []
      // 待审批项注册进 1h 循环提醒集合；服务端已标记 notifyStopped 或本地已停止的不重新注册
      const stopped = new Set(stoppedIds.value)
      for (const r of list.value) {
        if (r.notifyStopped) stopped.add(r.id)
        if (r.status !== 'pending' || isStopped(r)) removePending('proxy:' + r.id)
        else addPending('proxy:' + r.id)
      }
      stoppedIds.value = stopped
    }
    else console.error('[代理] 列表加载失败', ack.error)
  } catch (e) { console.error('[代理] 列表加载异常', e) }
}

async function submit(): Promise<void> {
  err.value = ''; okMsg.value = ''
  if (!companyId.value) return
  if (!reason.value.trim()) { err.value = '请填写申请理由'; return }
  if (!approverIds.value.length) { err.value = '请选择审批人'; return }
  try {
    const ack = await window.pantry.serverProxyCreate(toPlain({
      companyId: companyId.value,
      reason: reason.value.trim(),
      durationDays: Number(durationDays.value) || 7,
      approverIds: approverIds.value,
      ccIds: ccIds.value,
      sendCard: card.value
    }))
    if (!ack.ok) { err.value = ack.error || '申请失败'; return }
    okMsg.value = '申请已提交'
    // 需求 7.3：勾选「以消息卡片发送」→ 给每个审批人发 proxy_card 私聊卡片（与考勤/报销/备用金同一链路）
    const reqId = Number((ack.data as { request?: { id?: number } })?.request?.id)
    if (card.value && Number.isFinite(reqId)) {
      const body = `${reason.value.trim()} · 时长 ${Number(durationDays.value) || 7} 天`
      for (const aid of approverIds.value) {
        try {
          await window.pantry.serverDmSend(aid, buildApprovalCard('proxy_card', { requestId: reqId, title: '上网申请', body, byNick: myNick.value }), 'proxy_card')
        } catch (e) { console.error('[上网] 申请卡片发送失败', e) }
      }
    }
    reason.value = ''; approverIds.value = []; ccIds.value = []; card.value = false
    // 提交成功后重新带出默认抄送，供下一次发起
    void prefetchDefaultCc()
    await load()
  } catch (e) { console.error('[代理] 提交异常', e); err.value = '提交异常' }
}

async function approve(r: ProxyReq): Promise<void> {
  try {
    const ack = await window.pantry.serverProxyApprove(toPlain({ companyId: companyId.value, id: r.id }))
    if (ack.ok) { removePending('proxy:' + r.id); selected.value = null; await load(); } else console.error('[代理] 审批失败', ack.error)
  } catch (e) { console.error('[代理] 审批异常', e) }
}
async function reject(r: ProxyReq): Promise<void> {
  try {
    const ack = await window.pantry.serverProxyReject(toPlain({ companyId: companyId.value, id: r.id }))
    if (ack.ok) { removePending('proxy:' + r.id); selected.value = null; await load(); } else console.error('[代理] 拒绝失败', ack.error)
  } catch (e) { console.error('[代理] 拒绝异常', e) }
}

async function setProxy(r: ProxyReq): Promise<void> {
  if (!r.account) return
  const mode = proxyMode.value
  try {
    // 切到纯代理模式：先停旧 TUN，再清旧系统代理。
    // 切到 TUN 全局接管：先清残留系统代理与本地中间商，避免旧系统代理指向已回收端口。
    if (mode === 'proxy') {
      await window.pantry.tunProxyClear()
      await window.pantry.systemProxyClear(toPlain({ host: lastProxy.value?.host, port: lastProxy.value?.port }))
    } else {
      await window.pantry.systemProxyClear(toPlain({ host: lastProxy.value?.host, port: lastProxy.value?.port }))
    }
    const acc = r.account
    // TUN(sing-box) 固定走 SOCKS5（承载 UDP）；系统代理固定走 HTTP/HTTPS（系统代理不支持 SOCKS5）。
    const httpPort = acc.httpPort && acc.httpPort > 0 ? acc.httpPort : acc.port
    const socks5Port = acc.socks5Port && acc.socks5Port > 0 ? acc.socks5Port : acc.port
    const dns = { dnsPrimary: acc.dnsPrimary || '', dnsSecondary: acc.dnsSecondary || '', dnsSecure: !!acc.dnsSecure, dnsSecureAddr: acc.dnsSecureAddr || '' }
    const target = mode === 'tun'
      ? { host: acc.host, port: socks5Port, username: acc.username || '', password: acc.password || '', type: 'socks5' as const, httpPort, socks5Port, ...dns }
      : { host: acc.host, port: httpPort, username: acc.username || '', password: acc.password || '', type: 'http' as const, httpPort, socks5Port, ...dns }
    const ack = mode === 'tun'
      ? await window.pantry.tunProxySet(toPlain(target))
      : await window.pantry.systemProxySet(toPlain(target))
    if (ack.ok) {
      proxyOn.value = true
      lastProxy.value = { host: target.host, port: target.port }
      // 持久化代理信息（含 type、expiresAt 与模式），供启动检查/到期自动断开
      try { localStorage.setItem('mochi:proxyActive', JSON.stringify({ mode, host: target.host, port: target.port, username: target.username, password: target.password, type: target.type, expiresAt: r.expiresAt || '' })) } catch { console.warn("设置代理配置到本地存储失败") }
      refreshActiveExpiry()
      // TUN 是全局接管，纯代理走系统代理——提示当前模式
      console.log('[代理] 已开启', mode === 'tun' ? 'TUN(sing-box) 全局代理' : '系统纯代理', target.host + ':' + target.port)
    } else alert('设置' + (mode === 'tun' ? 'TUN' : '代理') + '失败：' + (ack.error || ''))
  } catch (e) { console.error('[代理] 设置失败', e); alert('设置代理异常') }
}
/** 已连接状态下切换连接模式：走与自动连接同一套归属判断/创建流程；失败回退选择。 */
async function onModeChange(): Promise<void> {
  if (!proxyOn.value) return // 未连接：模式选择留待设置代理时生效
  const mode = proxyMode.value
  const revert = (): void => { proxyMode.value = mode === 'tun' ? 'proxy' : 'tun' }
  try {
    const ok = await app.switchProxyMode(mode)
    if (!ok) { revert(); alert('切换' + (mode === 'tun' ? 'TUN' : '代理') + '失败') }
  } catch (e) {
    revert()
    console.error('[代理] 切换模式异常', e)
    alert('切换模式异常')
  }
}
async function clearProxy(): Promise<void> {
  try {
    // 两条链路都清：先停 TUN（sing-box 进程），再清系统代理并释放本地中间商
    await window.pantry.tunProxyClear()
    const ack = await window.pantry.systemProxyClear(toPlain({ host: lastProxy.value?.host, port: lastProxy.value?.port }))
    if (ack.ok) { proxyOn.value = false; refreshActiveExpiry(); try { localStorage.removeItem('mochi:proxyActive') } catch { /* ignore */ } } else alert('断开失败：' + (ack.error || ''))
  } catch (e) { console.error('[代理] 断开异常', e) }
}

const statusLabel: Record<string, string> = { pending: '待审批', approved: '已通过', rejected: '已拒绝', renew_pending: '续期中' }

onMounted(async () => {
  tickTimer = window.setInterval(() => { nowTick.value = Date.now() }, 1000)
  try {
    const n = await window.pantry.systemProxyNeedsRelay()
    needsRelay.value = (n.data as { needsRelay?: boolean } | undefined)?.needsRelay !== false
  } catch { needsRelay.value = true }
  await load()
  await loadCc()
  void prefetchApprovers()
  void prefetchDefaultCc()
  // 自动创建本地中间商并接入已开通账号（账号密码不在界面展示）
  await app.ensureAutoProxy()
  proxyOn.value = !!localStorage.getItem('mochi:proxyActive')
  refreshActiveExpiry()
  // 恢复上次连接模式（纯代理 / TUN），与本地存储记录一致
  try {
    const saved = localStorage.getItem('mochi:proxyActive')
    if (saved && (JSON.parse(saved) as { mode?: string }).mode === 'tun') proxyMode.value = 'tun'
  } catch { /* ignore */ }
  // 深链：若来自消息卡片，按条目归属切到对应标签并高亮
  if (proxyDeepLinkId.value) {
    const id = proxyDeepLinkId.value
    clearProxyDeepLink()
    await Promise.all([load(), loadCc()])
    const hit = list.value.find((r) => r.id === id)
    if (hit) {
      if (hit.userId !== meId.value) myTab.value = 'todo'
      else if (TERMINAL_STATUS.includes(hit.status)) myTab.value = 'history'
      else myTab.value = 'mine'
    } else if ([...ccUnviewed.value, ...ccViewed.value].some((r) => r.id === id)) {
      myTab.value = 'cc'
    }
    await nextTick()
    const el = document.querySelector(`[data-req-id="${id}"]`)
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }
})

onUnmounted(() => {
  if (tickTimer !== undefined) window.clearInterval(tickTimer)
})
</script>

<template>
  <div class="pv">
    <div class="pv-tabs">
      <button :class="{ on: myTab === 'mine' }" @click="myTab = 'mine'">我的审批</button>
      <button :class="{ on: myTab === 'history' }" @click="myTab = 'history'">审批历史</button>
      <button v-if="canSeeTodo" :class="{ on: myTab === 'todo' }" @click="myTab = 'todo'">待审批</button>
      <button :class="{ on: myTab === 'cc' }" @click="myTab = 'cc'; loadCc()">抄送</button>
    </div>

    <!-- 申请表单（员工） -->
    <div v-if="myTab === 'mine'" class="pv-form">
      <div class="pv-t">申请网络代理</div>
      <div class="pv-row"><label>理由</label><textarea v-model="reason" rows="2" placeholder="申请代理的用途"></textarea></div>
      <div class="pv-row"><label>时长（天）</label><input type="number" v-model.number="durationDays" min="1" /></div>
      <div class="pv-row"><label>审批人</label>
        <button class="pv-pick" @click="approverOpen = true">{{ approverIds.length ? `已选 ${approverIds.length} 人` : '选择审批人' }}</button>
      </div>
      <div class="pv-row"><label>抄送人</label>
        <button class="pv-pick" @click="ccOpen = true">{{ ccIds.length ? `已选 ${ccIds.length} 人` : '选择抄送人' }}</button>
      </div>
      <div class="pv-row"><label><input type="checkbox" v-model="card" /> 以消息卡片发送给审批人</label></div>
      <div v-if="err" class="pv-err">{{ err }}</div>
      <div v-if="okMsg" class="pv-ok">{{ okMsg }}</div>
      <div class="pv-row"><button class="pv-submit" @click="submit">提交申请</button></div>
      <div v-if="proxyOn" class="pv-on">
        <span :class="['pv-state', 'on']">{{ needsRelay ? '中间代理已连接' : '代理已连接' }}</span>
        <span v-if="fmtCountdown(activeExpires, nowTick)" class="pv-cd">剩余 {{ fmtCountdown(activeExpires, nowTick) }}</span>
        <button @click="clearProxy">断开代理</button>
      </div>
    </div>

    <CompanyContactPicker v-model="approverIds" :allowed-user-ids="approverList" :open="approverOpen" @update:open="approverOpen = $event" controlled title="选择审批人" />
    <CompanyContactPicker v-model="ccIds" :open="ccOpen" @update:open="ccOpen = $event" controlled title="选择抄送人" />

    <!-- 列表 -->
    <div class="pv-list">
      <!-- 需求 7.2：待审批(todo)项不再在行内直接渲染通过/拒绝；点卡片打开详情弹窗，弹窗内显示审批信息与按钮 -->
      <div v-for="r in shownList" :key="r.id" class="pv-item" :class="[r.status, { 'pv-clickable': myTab === 'todo' || myTab === 'cc' }]" :data-req-id="r.id" @click="myTab === 'todo' ? openDetail(r) : myTab === 'cc' && openCc(r)">
        <div class="pv-item-head">
          <span>#{{ r.id }} {{ r.nick || r.username }}</span>
          <span>
            <span v-if="isStopped(r)" class="pv-stopped-badge"><i class="fas fa-bell-slash"></i> 已停止提醒</span>
            <span class="pv-status">{{ statusLabel[r.status] }}</span>
          </span>
        </div>
        <div class="pv-reason">{{ r.reason }}</div>
        <div class="pv-meta">{{ fmtHuman(r.createdAt) }}　时长 {{ r.durationDays }} 天</div>
        <div v-if="r.account && myTab !== 'cc'" class="pv-acc">
          <div class="pv-row">
            <span :class="['pv-state', proxyOn ? 'on' : 'off']">{{ proxyOn ? (needsRelay ? '中间代理已连接' : '代理已连接') : (needsRelay ? '中间代理未连接' : '代理未连接') }}</span>
            <span v-if="fmtCountdown(r.expiresAt, nowTick)" class="pv-cd">剩余 {{ fmtCountdown(r.expiresAt, nowTick) }}</span>
          </div>
          <div class="pv-mode">
            <span class="pv-mode-t">连接模式：</span>
            <label><input type="radio" :value="'proxy'" v-model="proxyMode" @change="onModeChange" /> 纯代理</label>
            <label><input type="radio" :value="'tun'" v-model="proxyMode" @change="onModeChange" /> TUN（sing-box 全局，含 UDP）</label>
            <span v-if="proxyOn" class="pv-mode-on">当前：{{ proxyMode === 'tun' ? 'TUN 全局' : '系统纯代理' }}</span>
          </div>
          <div class="pv-acc-btns">
            <button v-if="!proxyOn" @click="setProxy(r)">设置代理</button>
            <button v-else @click="clearProxy">断开代理</button>
          </div>
        </div>
      </div>
      <div v-if="!shownList.length" class="pv-empty">{{ myTab === 'todo' ? '无待审批' : myTab === 'history' ? '暂无审批历史' : myTab === 'cc' ? '暂无抄送' : '暂无申请' }}</div>
    </div>

    <!-- 需求 7.2：审批详情弹窗（点击待审批卡片后打开；内含审批信息 + 通过/拒绝按钮） -->
    <div v-if="selected" class="modal-mask" @click.self="selected = null">
      <div class="modal" style="width:460px">
        <div class="modal-head">上网申请 · {{ selected.nick || selected.username }} · {{ statusLabel[selected.status] }}</div>
        <div class="modal-body">
          <div class="pv-meta">申请人：{{ selected.nick || selected.username }}　提交时间：{{ fmtHuman(selected.createdAt) }}　时长：{{ selected.durationDays }} 天</div>
          <div class="pv-reason">{{ selected.reason }}</div>
          <div v-if="selected.status === 'rejected' && selected.rejectReason" class="pv-reject-note">拒绝原因：{{ selected.rejectReason }}</div>
        </div>
        <div class="modal-foot">
          <button v-if="canAct(selected)" class="dt-btn" @click="approve(selected)"><i class="fas fa-check"></i> 通过</button>
          <button v-if="canAct(selected)" class="dt-btn danger" @click="reject(selected)"><i class="fas fa-times"></i> 拒绝</button>
          <button v-if="canAct(selected) && !isStopped(selected)" class="dt-btn" title="不再循环提醒本条" @click="snoozeRemind(selected)"><i class="fas fa-bell-slash"></i> 停止提醒</button>
          <button class="dt-btn" @click="selected = null">关闭</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pv { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 12px 18px; overflow: auto; }
.pv-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--dt-border-light); margin-bottom: 10px; }
.pv-tabs button { border: none; background: transparent; padding: 8px 14px; cursor: pointer; color: var(--dt-text-3); border-bottom: 2px solid transparent; }
.pv-tabs button.on { color: var(--dt-primary); font-weight: 700; border-bottom-color: var(--dt-primary); }
.pv-form { background: #fff; border: 1px solid var(--dt-border-light); border-radius: 8px; padding: 14px; margin-bottom: 12px; }
.pv-t { font-size: 14px; font-weight: 700; margin-bottom: 10px; }
.pv-row { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; font-size: 13px; }
.pv-row label { min-width: 90px; color: var(--dt-text-3); }
.pv-row textarea, .pv-row input { flex: 1; border: 1px solid var(--dt-border); border-radius: 4px; padding: 6px; font-size: 13px; }
.pv-pick { border: 1px solid var(--dt-border); background: #fff; padding: 6px 12px; border-radius: 4px; cursor: pointer; font-size: 13px; }
.pv-err { color: #d92b3a; font-size: 13px; margin: 6px 0; }
.pv-ok { color: #2fbb6b; font-size: 13px; margin: 6px 0; }
.pv-submit { background: var(--dt-primary); color: #fff; border: none; padding: 8px 20px; border-radius: 4px; cursor: pointer; }
.pv-on { margin-top: 8px; color: #2fbb6b; font-size: 13px; display: flex; align-items: center; gap: 10px; }
.pv-state { font-weight: 600; font-size: 13px; }
.pv-state.on { color: #2fbb6b; }
.pv-state.off { color: #8a94a6; }
.pv-submit:disabled, .pv-acc-btns button:disabled { opacity: .45; cursor: not-allowed; }
.pv-list { display: flex; flex-direction: column; gap: 8px; }
.pv-item { background: #fff; border: 1px solid var(--dt-border-light); border-radius: 8px; padding: 10px 14px; }
.pv-item.pv-clickable { cursor: pointer; }
.pv-item.pv-clickable:hover { background: #f6f8fb; }
.pv-reject-note { margin-top: 8px; color: #d92b3a; font-size: 13px; }
.pv-item.approved { border-color: #2fbb6b; }
.pv-item.rejected { border-color: #d92b3a; }
.pv-item-head { display: flex; justify-content: space-between; font-size: 13px; font-weight: 600; }
.pv-status { font-size: 12px; color: var(--dt-text-3); }
.pv-stopped-badge { margin-right: 6px; padding: 1px 8px; border-radius: 20px; font-size: 11px; font-weight: 600; background: #f3f4f6; color: #9ca3af; }
.pv-reason { font-size: 13px; margin: 6px 0; }
.pv-meta { font-size: 12px; color: var(--dt-text-3); }
.pv-acc { margin-top: 8px; padding: 8px; background: #f6f8fb; border-radius: 4px; font-size: 13px; }
.pv-mode { margin-top: 6px; display: flex; align-items: center; gap: 12px; font-size: 13px; flex-wrap: wrap; }
.pv-mode-t { color: var(--dt-text-3); }
.pv-mode label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
.pv-mode input { margin: 0; }
.pv-mode-on { color: #2fbb6b; font-weight: 600; }
.pv-cd { color: var(--dt-text-3); font-size: 12px; font-variant-numeric: tabular-nums; }
.pv-acc-btns { margin-top: 6px; }
.pv-acc-btns button, .pv-acts button { margin-right: 8px; padding: 4px 12px; border-radius: 4px; cursor: pointer; }
.pv-approve { background: #2fbb6b; color: #fff; border: none; }
.pv-reject { background: #d92b3a; color: #fff; border: none; }
.pv-mute { background: #fff; color: #8a94a6; border: 1px solid #d1d5db; }
.pv-acts { margin-top: 8px; }
.pv-empty { color: var(--dt-text-4); text-align: center; padding: 20px; font-size: 13px; }
</style>
