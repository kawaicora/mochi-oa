<script setup lang="ts">
import { ref, nextTick, watch, computed, onMounted, onBeforeUnmount, type Directive } from 'vue'
import { useAppStore } from '../stores/app'
import { useServerStore } from '../stores/server'
import { useRtcStore } from '../stores/rtc'
import ModelPreview from './ModelPreview.vue'
import MediaPreview from './MediaPreview.vue'
import GroupSettings from './GroupSettings.vue'
import MsgVideo from './MsgVideo.vue'
import MsgAudio from './MsgAudio.vue'
import HistoryPanel from './HistoryPanel.vue'
import UserAvatar from './UserAvatar.vue'
import type { ServerChatMessage, ConversationItem, ServerGroupMember, EmojiItem, EmojiPacket } from '@shared/server-types'
import { convKey, type NotifyScope } from '../utils/notify-manager'
import { isNearBottom, readPositionToReport, mergeReadPosition } from '../utils/read-receipt'
import { fileNameOf } from '../utils/file-transfer'
import { setProxyDeepLink } from '../utils/proxy-deeplink'
import { setExpenseDeepLink } from '../utils/expense-deeplink'
import { setAdvanceDeepLink } from '../utils/advance-deeplink'
import { setAttendanceDeepLink } from '../utils/attendance-deeplink'
import {
  APPROVAL_CARD_TITLE, buildApprovalCard, detectApprovalCard, parseApprovalCard, isApprovalCardKind,
  type ApprovalCardKind, type ParsedApprovalCard
} from '../utils/approval-card'

const app = useAppStore()
const server = useServerStore()
const rtc = useRtcStore()

const draft = ref('')
const sending = ref(false)
const showMembers = ref(false)
const showMsgMenu = ref<{ id: string; x: number; y: number } | null>(null)
const showEmoji = ref(false)
const showHistory = ref(false)
/** 表情面板当前分组标签：unicode 为系统表情，其余为包 packetId */
const activeEmojiTab = ref('unicode')
const currentTabPack = computed<EmojiPacket | null>(() => {
  if (activeEmojiTab.value === 'unicode') return null
  return app.emojiPackets.find((p) => p.packetId === activeEmojiTab.value) ?? null
})
watch(() => app.emojiPackets.map((p) => p.packetId), (ids) => {
  if (activeEmojiTab.value !== 'unicode' && !ids.includes(activeEmojiTab.value)) {
    activeEmojiTab.value = 'unicode'
  }
})
const dlToast = ref('')
let dlToastTimer: ReturnType<typeof setTimeout> | undefined
function flashToast(msg: string): void {
  dlToast.value = msg
  if (dlToastTimer) clearTimeout(dlToastTimer)
  dlToastTimer = setTimeout(() => { dlToast.value = '' }, 6000)
}

/**
 * 下载到本地的进度卡片。
 * 右键「下载 / 打开文件所在路径 / 预览」在缓存未命中时都要先把文件从服务端拉下来，
 * 大文件要好几秒到几十秒；不给进度的话界面毫无反应，会被当成点了没反应的 bug。
 * 只显示「本次操作发起的那一个下载」（按 url 匹配），后台自动下载不打扰界面。
 */
const dlProgress = ref<{ url: string; name: string; received: number; total: number; percent: number } | null>(null)

/** 标记开始下载（返回 true 表示需要显示进度卡片） */
function beginDownload(url: string, name: string): void {
  dlProgress.value = { url, name, received: 0, total: 0, percent: -1 }
}
function endDownload(): void {
  dlProgress.value = null
}
function dlPercentText(): string {
  const p = dlProgress.value
  if (!p) return ''
  if (p.percent < 0) return p.received > 0 ? `${fmtSize(p.received)}（大小未知）` : '正在连接…'
  return `${p.percent}% · ${fmtSize(p.received)}${p.total > 0 ? ' / ' + fmtSize(p.total) : ''}`
}
function fmtSize(n: number): string {
  if (!n || n < 0) return '0 B'
  if (n < 1024) return n + ' B'
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB'
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB'
  return (n / 1073741824).toFixed(2) + ' GB'
}
// 订阅主进程的下载进度：只更新「本次操作发起的那一个下载」，后台自动下载不打扰界面
const offDownloadProgress = window.pantry.onDownloadProgress((d) => {
  const cur = dlProgress.value
  if (!cur || cur.url !== d.url) return
  cur.received = d.received
  cur.total = d.total
  cur.percent = d.percent
})
onBeforeUnmount(() => { offDownloadProgress() })

// 已读判定用的观察器与窗口可见性监听
onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange)
  ensureReadObserver()
  void app.loadEmojiPackets()
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (readTimer) clearTimeout(readTimer)
  readObserver?.disconnect()
  readObserver = null
  readRoot = null
  visibleRowIds.clear()
})

const selected = computed(() => app.selected)
const myId = computed(() => server.state.userId)
const canManageGroup = computed(()=> app.canManageGroup)



// 群成员弹窗与 @ 下拉共用的成员列表
const groupMembers = ref<ServerGroupMember[]>([])

// ─── @ 提及 ───
// 输入框里触发 @ 后弹出的成员下拉；选定后在光标处插入 @昵称，并把被提及的人随消息上送。
const mentionOpen = ref(false)
const mentionQuery = ref('')
const mentionIds = ref<number[]>([])
const mentionAll = ref(false)
const mentionEl = ref<HTMLTextAreaElement | null>(null)

// 下拉候选项：排除本人后按昵称关键词过滤（首项「全体成员」在模板里固定展示）
const mentionOptions = computed(() => {
  const q = mentionQuery.value.trim().toLowerCase()
  return groupMembers.value.filter(
    (m) => m.userId !== server.state.userId && (!q || (m.nick || '').toLowerCase().includes(q))
  )
})

// 触发 @：解析光标前最近一个 @ 与其后的查询串；@ 前须是开头或空白/标点（词边界）
function refreshMentionState(): void {
  const el = mentionEl.value
  if (!el) { mentionOpen.value = false; return }
  const pos = el.selectionStart ?? draft.value.length
  const before = draft.value.slice(0, pos)
  const at = before.lastIndexOf('@')
  if (at < 0) { mentionOpen.value = false; return }
  const prev = at > 0 ? draft.value[at - 1] : ''
  if (prev && !/[\s\p{P}]/u.test(prev)) { mentionOpen.value = false; return }
  mentionQuery.value = draft.value.slice(at + 1, pos)
  mentionOpen.value = true
  if (groupMembers.value.length === 0) void fetchMembers()
}

// 拉取当前群成员；成员弹窗与 @ 下拉共用同一份数据
async function fetchMembers(): Promise<void> {
  if (!selected.value?.groupId) return
  const ack = await window.pantry.serverGroupMembers(selected.value.groupId)
  const ms = (ack.data as { members?: ServerGroupMember[] } | undefined)?.members
  if (ack.ok && ms) groupMembers.value = ms
}

function chooseMention(userId: number, nick: string): void {
  const el = mentionEl.value
  const at = draft.value.lastIndexOf('@')
  const pos = el?.selectionStart ?? draft.value.length
  if (at >= 0) {
    const suffix = draft.value.slice(pos)
    draft.value = draft.value.slice(0, at) + `@${nick} ` + suffix
  }
  if (userId < 0) {
    mentionAll.value = true
  } else {
    if (!mentionIds.value.includes(userId)) mentionIds.value.push(userId)
  }
  mentionOpen.value = false
  mentionQuery.value = ''
  void nextTick(() => { el?.focus() })
}

function chooseMentionAll(): void {
  chooseMention(-1, '全体成员')
}

// 发送后清空本次已选提及
function resetMentions(): void {
  mentionIds.value = []
  mentionAll.value = false
  mentionOpen.value = false
  mentionQuery.value = ''
}


watch(
  () => app.messages.length,
  async (n, o) => {
    // 采样必须在 DOM 更新之前：只有本来就在底部才跟随新消息。
    // 否则会把正在翻历史的人硬拽到底部，那些其实没被看到的消息也不该算已读。
    // 自己发的消息永远跟随（发出去就想看到）。
    const stick = shouldStickToBottom()
    await nextTick()
    if (stick) {
      scrollBottom()
      newBelow.value = false
    } else if (n > (o ?? 0)) {
      newBelow.value = true
    }
  }
)
watch(
  () => selected.value?.conversationId,
  async () => {
    showMembers.value = false
    showMsgMenu.value = null
    showEmoji.value = false
    newBelow.value = false
    visibleRowIds.clear()
    sentRead = { convId: selected.value?.conversationId ?? 0, id: 0 }
    await nextTick()
    scrollBottom()
    scheduleReadFlush()
  }
)

/** 等待目标消息行上屏；命中返回该行，超时返回 null */
async function waitMessageRow(mid: string, tries: number, interval: number): Promise<HTMLElement | null> {
  for (let i = 0; i < tries; i++) {
    await nextTick()
    const row = msgListEl.value?.querySelector(`[data-mid="${CSS.escape(mid)}"]`)
    if (row) return row as HTMLElement
    await new Promise((r) => setTimeout(r, interval))
  }
  return null
}

// 通知点击定位到具体消息：先等首批上屏；不在首批则逐页向上翻更早消息，直到命中或到底
watch(
  () => app.focusMessageId,
  async (mid) => {
    if (!mid) return
    let row = await waitMessageRow(mid, 10, 120)
    let pages = 0
    while (!row && !app.historyNoMore && pages < 50) {
      const prepended = await app.loadEarlierHistory()
      pages += 1
      if (prepended === 0) break
      row = await waitMessageRow(mid, 6, 120)
    }
    if (row) {
      row.scrollIntoView({ behavior: 'smooth', block: 'center' })
      row.classList.add('msg-row-focus')
      setTimeout(() => row.classList.remove('msg-row-focus'), 2600)
    }
    app.focusMessageId = null
  }
)

const msgListEl = ref<HTMLElement | null>(null)
function scrollBottom(): void {
  if (msgListEl.value) msgListEl.value.scrollTop = msgListEl.value.scrollHeight
}
/** 距离底部多少 px 以内算「贴着底部」（跟随新消息） */
const NEAR_BOTTOM_PX = 80
/** 有新消息落在可视区下方（用户在看历史，没跟到底部） */
const newBelow = ref(false)
function nearBottom(): boolean {
  const el = msgListEl.value
  if (!el) return true
  return isNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight, NEAR_BOTTOM_PX)
}
function shouldStickToBottom(): boolean {
  const last = app.messages[app.messages.length - 1]
  const mine = !!last && last.fromId === myId.value
  return mine || nearBottom()
}
/** 距顶部多少 px 内触发加载更早消息 */
const TOP_THRESHOLD = 60
async function onListScroll(): Promise<void> {
  if (newBelow.value && nearBottom()) newBelow.value = false
  const el = msgListEl.value
  if (!el || el.scrollTop > TOP_THRESHOLD) return
  if (app.historyLoadingMore || app.historyNoMore) return
  const oldHeight = el.scrollHeight
  const prepended = await app.loadEarlierHistory()
  if (prepended > 0) {
    await nextTick()
    el.scrollTop = el.scrollHeight - oldHeight
  }
}
function jumpToBottom(): void {
  newBelow.value = false
  scrollBottom()
}

// ─── 已读判定：窗口可见 + 这条消息真的滚进可视区域，才算已读 ───
//
// 旧行为：打开会话就把整个会话标记已读、在会话里收到新消息也立刻标记已读——
// 对方可能根本没看（窗口在后台、消息还在可视区外），发送方看到的却是「已读」。
// 现在由 IntersectionObserver 盯着消息行：只有落在可视区内的行才计入，
// 上报它们之中最大的消息 id（已读位置单向：读到第 10 条即前 10 条都读过）。
const READ_FLUSH_MS = 400
const visibleRowIds = new Map<Element, number>()
let readObserver: IntersectionObserver | null = null
let readRoot: HTMLElement | null = null
let readTimer: ReturnType<typeof setTimeout> | undefined
/** 已上报的位置（按会话），避免滚动过程中重复上报同一个位置 */
let sentRead = { convId: 0, id: 0 }
const screenshot = ref(false)
/** 输入框待发送文件（截图/粘贴后先预览，点发送才发出） */
interface PendingFile { path: string; dataUrl?: string; name: string; isImage: boolean }
const pendingFiles = ref<PendingFile[]>([])
/** 未选会话时截下的图：待用户从选择器里挑一个聊天对象再发送；也可仅保存不发 */
const showRecipientPicker = ref(false)
const shotRecipient = ref<{ path: string; dataUrl?: string; name: string } | null>(null)
/** 待发送图片右键菜单位置 */
const pendingImgMenu = ref<{ x: number; y: number; idx: number } | null>(null)
function onPendingImgCtx(e: MouseEvent, idx: number): void {
  e.preventDefault()
  const menuW = 120, menuH = 80
  let x = e.clientX, y = e.clientY
  if (x + menuW > window.innerWidth) x -= menuW
  if (y + menuH > window.innerHeight) y -= menuH
  pendingImgMenu.value = { x, y, idx }
}

/** 右键待发送图片：保存到下载目录 */
async function savePendingImage(): Promise<void> {
  const idx = pendingImgMenu.value?.idx
  if (idx === undefined || !pendingFiles.value[idx]) return
  const f = pendingFiles.value[idx]
  if (!f.isImage || !f.dataUrl) { flashToast('仅图片可保存预览'); return }
  const r = await window.pantry.appSaveRecording(`截图_${Date.now()}.png`, f.dataUrl.split(',')[1] || '')
  if (r.ok) flashToast('已保存')
  else flashToast('保存失败')
}
/** 右键待发送图片：复制到剪贴板 */
async function copyPendingImage(): Promise<void> {
  const idx = pendingImgMenu.value?.idx
  if (idx === undefined || !pendingFiles.value[idx]) return
  const f = pendingFiles.value[idx]
  if (!f.isImage || !f.dataUrl) { flashToast('仅图片可复制'); return }
  try {
    const blob = await (await fetch(f.dataUrl)).blob()
    await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })])
    flashToast('已复制')
  } catch { flashToast('复制失败') }
}
function ensureReadObserver(): void {
  const root = msgListEl.value
  if (!root) return
  if (readObserver && readRoot === root) return
  // 列表元素被重建（空态↔会话切换）后旧观察根已脱离文档，必须重建
  readObserver?.disconnect()
  visibleRowIds.clear()
  readRoot = root
  readObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const id = Number((e.target as HTMLElement).dataset.mid)
        if (!Number.isFinite(id) || id <= 0) continue // 本地临时消息（local-xxx）没有服务端 id
        if (e.isIntersecting) visibleRowIds.set(e.target, id)
        else visibleRowIds.delete(e.target)
      }
      scheduleReadFlush()
    },
    // 底部留 8px 余量：只从底部露出个边不算「滚到可视区域」
    { root, threshold: 0, rootMargin: '0px 0px -8px 0px' }
  )
}

/** v-read-row：消息行挂载/卸载时登记与注销观察 */
const vReadRow: Directive<HTMLElement> = {
  mounted(el) {
    ensureReadObserver()
    readObserver?.observe(el)
  },
  unmounted(el) {
    visibleRowIds.delete(el)
    readObserver?.unobserve(el)
  }
}

function scheduleReadFlush(): void {
  if (readTimer) clearTimeout(readTimer)
  readTimer = setTimeout(flushRead, READ_FLUSH_MS)
}

/** 我在该会话的已读位置（会话列表带回的 readReceipts 里包含自己） */
function myReadPos(convId: number): number {
  const sel = selected.value
  if (!sel || sel.conversationId !== convId) return 0
  const mine = (sel.readReceipts ?? []).find((r) => r.userId === myId.value)
  return mine?.lastReadMessageId && mine.lastReadMessageId > 0 ? mine.lastReadMessageId : 0
}

function flushRead(): void {
  readTimer = undefined
  const sel = selected.value
  if (!sel || sel.conversationId <= 0) return
  // 窗口被最小化/遮挡时 Chromium 会把页面标成 hidden：这时不算「看过」
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  const known = Math.max(sentRead.convId === sel.conversationId ? sentRead.id : 0, myReadPos(sel.conversationId))
  const pos = readPositionToReport(visibleRowIds.values(), known)
  if (pos == null) return
  sentRead = { convId: sel.conversationId, id: pos }
  void app.markRead(sel.conversationId, pos)
}

/** 窗口重新可见（最小化/遮挡后回来）不会有新的 intersection 回调，需主动补一次判定 */
function onVisibilityChange(): void {
  if (document.visibilityState === 'visible') scheduleReadFlush()
}

function fmtTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

interface ResolvedCard { kind: ApprovalCardKind; data: ParsedApprovalCard }

/**
 * 解析一条消息对应的审批卡片：优先用消息 kind；kind 缺失/被降级时按 content 内容兜底识别。
 * 不是审批卡片返回 null，气泡再走普通文本/文件分支。
 */
function resolveCard(m: ServerChatMessage): ResolvedCard | null {
  if (isApprovalCardKind(m.kind)) {
    return { kind: m.kind, data: parseApprovalCard(m.content) }
  }
  return detectApprovalCard(m.content)
}

/** 消息是否为某类审批卡片（含内容兜底） */
function cardOf(m: ServerChatMessage): ApprovalCardKind | null {
  return resolveCard(m)?.kind ?? null
}

/** 卡片摘要：申请人：正文（标题 · 状态）；解析失败回退原文 */
function cardSummary(m: ServerChatMessage): string {
  const r = resolveCard(m)
  if (!r) return m.content
  const { data, kind } = r
  const st = data.status === 'approved' ? '已通过' : data.status === 'rejected' ? '已驳回' : ''
  const suffix = kind === 'attendance_card'
    ? `（${data.title || APPROVAL_CARD_TITLE[kind]}${st ? ' · ' + st : ''}）`
    : `（${data.title || APPROVAL_CARD_TITLE[kind]}）`
  return `${data.byNick || ''}：${data.body || ''}${suffix}`
}

/** 点击卡片：按解析出的类型深链到对应审批 View 并定位申请单 */
function openCard(m: ServerChatMessage): void {
  const r = resolveCard(m)
  if (!r || r.data.requestId == null) return
  const rid = Number(r.data.requestId)
  switch (r.kind) {
    case 'proxy_card': setProxyDeepLink(rid); break
    case 'expense_card': setExpenseDeepLink(rid); break
    case 'advance_card': setAdvanceDeepLink(rid); break
    case 'attendance_card': setAttendanceDeepLink(rid); break
  }
}

/** 卡片解析数据（无卡片返回 null） */
function cardData(m: ServerChatMessage): ParsedApprovalCard | null {
  return resolveCard(m)?.data ?? null
}

/** 待审批卡片：未携带结果状态（approved/rejected）即视为待处理 */
function isPendingCard(m: ServerChatMessage): boolean {
  const d = cardData(m)
  return !!d && !d.status
}

/** 考勤卡片审批中（防重复点击）的消息 id 列表 */
const actingCard = ref<string[]>([])
/** 各卡片驳回原因（考勤驳回原因为可选） */
const rejectNotes = ref<Record<string, string>>({})

/** 审批成功后本地把卡片状态翻成已通过/已驳回，按钮不再重复出现 */
function applyCardStatus(m: ServerChatMessage, status: 'approved' | 'rejected'): void {
  const d = cardData(m)
  const kind = cardOf(m)
  if (!d || !kind || d.requestId == null) return
  m.content = buildApprovalCard(kind, {
    requestId: d.requestId,
    title: d.title,
    body: d.body,
    byNick: d.byNick,
    status
  })
}

/** 聊天内考勤卡片直接通过/驳回；后端按 approverIds/角色做最终权限校验 */
async function actAttendance(m: ServerChatMessage, approve: boolean): Promise<void> {
  const d = cardData(m)
  if (!d || d.requestId == null || actingCard.value.includes(m.id)) return
  const rid = Number(d.requestId)
  const note = (rejectNotes.value[m.id] ?? '').trim()
  actingCard.value = [...actingCard.value, m.id]
  try {
    const payload: Record<string, unknown> = { id: rid, companyId: app.activeCompanyId }
    if (!approve) payload.note = note
    const ack = approve
      ? await window.pantry.serverAttendanceApprove(payload)
      : await window.pantry.serverAttendanceReject(payload)
    if (!ack.ok) {
      flashToast(ack.error || '操作失败')
      return
    }
    applyCardStatus(m, approve ? 'approved' : 'rejected')
    delete rejectNotes.value[m.id]
    flashToast(approve ? '已通过' : '已驳回')
    window.dispatchEvent(new CustomEvent('mochi:checkin:refresh'))
  } catch (e) {
    console.error('[考勤] 卡片审批异常', e)
    flashToast('操作异常')
  } finally {
    actingCard.value = actingCard.value.filter((x) => x !== m.id)
  }
}

/** 消息已读回执标记：仅自己发出的消息；私聊=对方是否已读，群聊=已读人数 */
function readLabelOf(m: ServerChatMessage): string {
  const sel = selected.value
  if (!sel || m.fromId !== myId.value) return ''
  const id = Number(m.id)
  if (!Number.isFinite(id)) return ''
  const receipts = sel.readReceipts ?? []
  if (sel.kind === 'dm') {
    const peer = receipts.find((r) => r.userId !== myId.value)
    return peer && peer.lastReadMessageId && peer.lastReadMessageId >= id ? '已读' : '未读'
  }
  let n = 0
  for (const r of receipts) {
    if (r.userId !== myId.value && r.lastReadMessageId && r.lastReadMessageId >= id) n++
  }
  return n > 0 ? `已读 ${n}` : ''
}

async function onSend(): Promise<void> {
  const text = draft.value.trim()
  const hasFiles = pendingFiles.value.length > 0
  if ((!text && !hasFiles) || sending.value) return
  sending.value = true
  try {
    if (text) {
      const mentionIdsCopy = mentionIds.value.slice()
      const mentionAllFlag = mentionAll.value
      draft.value = ''
      await app.sendText(text, mentionIdsCopy, mentionAllFlag)
    }
    if (pendingFiles.value.length) {
      const items = pendingFiles.value.slice()
      pendingFiles.value = []
      for (const f of items) await app.sendFile(f.path, '', f.name)
    }
  } finally {
    sending.value = false
    resetMentions()
  }
}

async function onPickFile(): Promise<void> {
  const path = await window.pantry.pickFile()
  if (!path) return
  sending.value = true
  try {
    await app.sendFile(path)
  } finally {
    sending.value = false
  }
}

async function onPickImage(): Promise<void> {
  const path = await window.pantry.pickFile('image')
  if (!path) return
  sending.value = true
  try {
    await app.sendFile(path)
  } finally {
    sending.value = false
  }
}

async function onPickVideo(): Promise<void> {
  const path = await window.pantry.pickFile('video')
  if (!path) return
  sending.value = true
  try {
    await app.sendFile(path)
  } finally {
    sending.value = false
  }
}

async function onPickAudio(): Promise<void> {
  const path = await window.pantry.pickFile('audio')
  if (!path) return
  sending.value = true
  try {
    await app.sendFile(path)
  } finally {
    sending.value = false
  }
}

async function onScreenshot(): Promise<void> {
  if (sending.value) return
  // 先把主窗口最小化，避免主窗口被采进截图；截图窗关闭时主进程兜底恢复主窗
  await window.pantry.screenshotSessionBegin()
  // 等主窗口最小化重绘完成，避免主窗口仍留在画面里被采进截图
  await new Promise((r) => setTimeout(r, 120))
  const shot = await window.pantry.captureScreen()
  console.log(`[screenshot] 截屏完成，dataUrl 长度=${shot?.dataUrl.length ?? 0} width=${shot?.width ?? 0} height=${shot?.height ?? 0}`)
  if (!shot) {
    await window.pantry.screenshotSessionRestore()
    flashToast('截屏失败')
    return
  }
  // 打开独立全屏截屏窗口；保存后主进程会回传临时 PNG 路径，由下方监听发送
  await window.pantry.openScreenshotWindow({ dataUrl: shot.dataUrl, width: shot.width, height: shot.height })
  console.log(`[screenshot] 截屏窗口已打开`)
}
// 独立截屏窗口保存完成 → 把临时 PNG 发送到当前会话
// 必须保存退订函数并在 onBeforeUnmount 移除，否则组件每次重新挂载都会叠加一个监听，
// 保存截图时各监听各自 sendFile 一次 → 同一张截图被重复发送（ipcRenderer.on 不受发送窗口生命周期约束）。
let offScreenshotSaved: (() => void) | null = null
let offHotkeyAction: (() => void) | null = null
onMounted(() => {
  offScreenshotSaved = window.pantry.onScreenshotSaved(async ({ path, dataUrl }) => {
    if (!path || sending.value) return
    const name = `截图_${Date.now()}.png`
    if (selected.value) {
      // 情况二：在聊天框内截屏 → 进待发送预览，点发送才发出（不自动发送）
      pendingFiles.value.push({ path, dataUrl, name, isImage: true })
      return
    }
    // 情况一：未选聊天对象 → 弹出选择器，选定后再发送；也可仅保存不发
    shotRecipient.value = { path, dataUrl, name }
    showRecipientPicker.value = true
  })
  // 全局快捷键：截图发送 → 打开截图编辑器（保存后仍走上面的分流）
  offHotkeyAction = window.pantry.onHotkeyAction((action) => {
    if (action === 'screenshot') void onScreenshot()
  })
})
onBeforeUnmount(() => {
  offScreenshotSaved?.()
  offScreenshotSaved = null
  offHotkeyAction?.()
  offHotkeyAction = null
})

/** 选择聊天对象 → 切到该会话并把截好的图发出 */
async function pickRecipient(item: ConversationItem): Promise<void> {
  const shot = shotRecipient.value
  showRecipientPicker.value = false
  if (!shot) return
  await app.openConversation(item)
  sending.value = true
  try {
    await app.sendFile(shot.path, '', shot.name)
  } finally {
    sending.value = false
    shotRecipient.value = null
  }
}
/** 关闭选择器：截图已落盘，仅保存不发送 */
function dismissRecipientPicker(): void {
  showRecipientPicker.value = false
  shotRecipient.value = null
}

// ─── 拖放上传 ───
/** 是否正处于拖放悬停状态（用于显示投放遮罩） */
const dragActive = ref(false)
/** dragenter/dragleave 会在子元素间反复触发，用计数器避免遮罩闪烁 */
let dragDepth = 0

interface DropItem {
  path: string
  isDir: boolean
  name: string
}

/** 拖拽内容里是否含文件（拖动选中文字时不含 Files）。
 * 注意：dragover 阶段 dataTransfer.files 常为空，优先看 types（大小写不敏感），再退到 items.kind。 */
function dragHasFiles(e: DragEvent): boolean {
  const dt = e.dataTransfer
  if (!dt) return false
  const types = Array.prototype.map.call(dt.types ?? [], (t: unknown) => String(t).toLowerCase())
  if (types.indexOf('files') >= 0) return true
  const items = dt.items ? Array.from(dt.items) : []
  return items.some((it) => it.kind === 'file')
}

function onDragEnter(e: DragEvent): void {
  if (!dragHasFiles(e)) return
  // 先阻止默认行为，把面板变成有效投放目标（避免被浏览器/Electron 默认导航吞掉）
  e.preventDefault()
  console.log('[drop] dragenter', { types: Array.from(e.dataTransfer?.types ?? []), items: e.dataTransfer?.items?.length ?? 0 })
  if (!selected.value) return
  dragDepth += 1
  dragActive.value = true
}

function onDragOver(e: DragEvent): void {
  if (!dragHasFiles(e)) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  if (selected.value && !dragActive.value) dragActive.value = true
}

function onDragLeave(e: DragEvent): void {
  if (!dragActive.value) return
  e.preventDefault()
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragActive.value = false
}

/** 优先从 File 对象取操作系统磁盘路径（Electron webUtils / 旧版 File.path），拿不到返回空串。 */
function resolveDropOsPath(f: File): string {
  try {
    const r = window.pantry.pathForFile(f)
    if (typeof r === 'string' && r) return r
  } catch {
    /* 落到旧版 File.path 兜底 */
  }
  const legacy = (f as File & { path?: string }).path
  return typeof legacy === 'string' && legacy ? legacy : ''
}

/** 从拖放事件收集待发送项：文件取绝对路径，文件夹标记出来交给 sendFolder。
 * OS 路径拿不到时，普通文件退回与粘贴一致的临时文件落盘兜底（缓冲经 IPC 写临时文件再上传）。 */
async function collectDropItems(e: DragEvent): Promise<DropItem[]> {
  const dt = e.dataTransfer
  if (!dt) return []
  const files = Array.from(dt.files ?? [])
  if (files.length === 0) return []
  // File 对象拿不到 isDirectory，用 webkitGetAsEntry 判断（与 files 顺序一一对应）
  const dirFlags: boolean[] = []
  const items = dt.items ? Array.from(dt.items) : []
  for (let i = 0; i < files.length; i++) {
    let isDir = false
    const it = items[i]
    if (it && it.kind === 'file' && typeof it.webkitGetAsEntry === 'function') {
      try {
        isDir = it.webkitGetAsEntry()?.isDirectory === true
      } catch {
        isDir = false
      }
    }
    dirFlags.push(isDir)
  }
  const out: DropItem[] = []
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    const isDir = dirFlags[i] === true
    let path = resolveDropOsPath(f)
    // 普通文件拿不到 OS 路径时，落临时文件兜底；文件夹不做缓冲兜底（后端需要真实目录路径枚举）
    if (!path && !isDir) {
      try {
        const r = await window.pantry.writeTempFile({ name: f.name || `drop_${Date.now()}`, data: await f.arrayBuffer() })
        if (r.ok && r.path) path = r.path
      } catch {
        path = ''
      }
    }
    if (!path) {
      console.warn('[drop] 无法解析拖放条目的路径', f.name, { type: f.type, isDir })
      continue
    }
    out.push({ path, isDir, name: f.name })
  }
  return out
}

async function onDrop(e: DragEvent): Promise<void> {
  if (dragActive.value) e.preventDefault()
  dragDepth = 0
  dragActive.value = false
  if (!selected.value || sending.value) return
  e.preventDefault()
  const items = await collectDropItems(e)
  console.log('[drop] drop', { collected: items.length, names: items.map((i) => i.name) })
  if (items.length === 0) {
    flashToast('未识别到可发送的文件')
    return
  }
  sending.value = true
  try {
    for (const it of items) {
      // 文件夹走 sendFolder（整目录打包上传），文件走 sendFile
      if (it.isDir) await app.sendFolder(it.path)
      else await app.sendFile(it.path, '', it.name)
    }
  } finally {
    sending.value = false
  }
}

/** 拖到聊天区以外时阻止 Electron 默认「打开该文件」的导航行为 */
function preventWindowDrop(e: DragEvent): void {
  if (!dragHasFiles(e)) return
  e.preventDefault()
  if (e.type === 'drop') {
    dragDepth = 0
    dragActive.value = false
  }
}

onMounted(() => {
  window.addEventListener('dragover', preventWindowDrop)
  window.addEventListener('drop', preventWindowDrop)
  // 粘贴剪贴板图片：挂在 window 上，焦点在聊天区任意位置都能直接粘图发送
  window.addEventListener('paste', onPaste)
})
onBeforeUnmount(() => {
  window.removeEventListener('dragover', preventWindowDrop)
  window.removeEventListener('drop', preventWindowDrop)
  window.removeEventListener('paste', onPaste)
})

const emojiList = [
  '😀', '😁', '😂', '🤣', '😊', '😍', '😘', '😜', '🤔', '😭', '😅', '😇', '🙃', '😎', '🤩', '🥳', '😴', '🤯', '🥺', '😤',
  '👍', '👎', '👏', '🙏', '💪', '🤝', '✌️', '🤞', '👀', '❤️', '💔', '🎉', '🎊', '🔥', '✨', '⭐', '🌈', '🍺', '☕', '🍰',
  '💯', '✅', '❌', '⚠️', '🚀', '🐱', '🐶', '🌹', '🍀', '🎈'
]
function insertEmoji(e: string): void {
  draft.value += e
  showEmoji.value = false
}

/** 自定义表情消息（图片承载 + 表情 key/包引用） */
function isEmojiMsg(m: ServerChatMessage): boolean {
  return m.kind === 'image' && !!m.emojiPacketId
}

/** 把右键选中的聊天图片收藏到个人表情包 */
async function onFavoriteEmoji(): Promise<void> {
  const m = menuMsg.value
  closeMsgMenu()
  if (!m) return
  const res = await app.favoriteFromMessage(m)
  if (res.ok) {
    activeEmojiTab.value = `emoji_${server.state.userId}`
    flashToast(res.duplicated ? '已添加过该表情' : '已添加到表情')
  } else {
    flashToast('收藏失败')
  }
}

/** 选择本地 zip 表情包安装到服务端 */
async function onInstallPackage(): Promise<void> {
  const path = await window.pantry.pickFile()
  if (!path) return
  const r = await app.installEmojiPackage(path)
  flashToast(r.ok ? (r.duplicated ? '该表情包已存在，已跳过' : '表情包安装成功') : `安装失败：${r.error || '未知错误'}`)
}

/** 点击面板自定义表情 → 直接发送 */
async function onSendEmoji(item: EmojiItem, packetId: string): Promise<void> {
  await app.sendEmoji(item, packetId)
  showEmoji.value = false
}

/** 面板内删除单条收藏/包内表情 */
async function onRemoveEmojiItem(item: EmojiItem): Promise<void> {
  await app.removeEmojiItem(item.id)
}

async function loadMembers(): Promise<void> {
  await fetchMembers()
  showMembers.value = true
}

async function onPin(): Promise<void> {
  if (!selected.value || selected.value.conversationId <= 0) return
  await app.togglePin(selected.value.conversationId, !selected.value.pinned)
}

function startDmVideo(): void {
  if (selected.value?.dmUserId) void rtc.startDmCall(selected.value.dmUserId, 'video')
}
// 远程控制：主叫发起；对方设了密码 → 弹密码输入框重试
const remotePwOpen = ref(false)
const remotePw = ref('')
const remoteReqUserId = ref(0)
async function startDmRemote(): Promise<void> {
  if (!selected.value?.dmUserId) return
  const id = selected.value.dmUserId
  try {
    const r = await rtc.startDmCall(id, 'remote')
    if (r.needPassword) {
      remoteReqUserId.value = id
      remotePw.value = ''
      remotePwOpen.value = true
    } else if (rtc.error) {
      flashToast(rtc.error)
    }
  } catch (e) {
    console.error('[chat] 发起远程控制失败', e)
    flashToast(String(e))
  }
}
async function submitRemotePw(): Promise<void> {
  const id = remoteReqUserId.value
  const pw = remotePw.value
  remotePwOpen.value = false
  try {
    const r = await rtc.startDmCall(id, 'remote', pw)
    if (r.needPassword) {
      remotePw.value = ''
      remotePwOpen.value = true
    } else if (rtc.error) {
      flashToast(rtc.error)
    }
  } catch (e) {
    console.error('[chat] 提交远程控制密码失败', e)
    flashToast(String(e))
  }
}
function startGroupVoice(): void {
  if (selected.value?.groupId) void rtc.startGroupCall(selected.value.groupId, 'voice')
}
function startGroupVideo(): void {
  if (selected.value?.groupId) void rtc.startGroupCall(selected.value.groupId, 'video')
}

const msgMenuEl = ref<HTMLElement | null>(null)
function openMsgMenu(e: MouseEvent, id: string): void {
  e.preventDefault()
  showMsgMenu.value = { id, x: e.clientX, y: e.clientY }
  // teleport 渲染后测量实际尺寸再翻转
  nextTick(() => {
    requestAnimationFrame(() => {
      const el = msgMenuEl.value
      if (!el) return
      const rect = el.getBoundingClientRect()
      let x = e.clientX
      let y = e.clientY
      if (x + rect.width > window.innerWidth) x = e.clientX - rect.width
      if (y + rect.height > window.innerHeight) y = e.clientY - rect.height
      showMsgMenu.value = { id, x: Math.max(0, x), y: Math.max(0, y) }
    })
  })
}

function closeMsgMenu(): void {
  showMsgMenu.value = null
  showEmoji.value = false
}

// 菜单 teleport 到 body 后，点击外部需手动关闭
watch(showMsgMenu, (open) => {
  if (open) setTimeout(() => document.addEventListener('click', closeMsgMenu, { once: true }), 0)
})

// 撤回消息确认弹窗
const recallConfirmId = ref<string | null>(null)

async function onDelete(messageId: string): Promise<void> {
  closeMsgMenu()
  recallConfirmId.value = messageId
}
async function confirmRecall(): Promise<void> {
  const id = recallConfirmId.value
  recallConfirmId.value = null
  if (id) await app.deleteMessage(id)
}


/** 当前右键菜单对应的消息 */
const menuMsg = computed(() => (showMsgMenu.value ? app.messages.find((x) => x.id === showMsgMenu.value!.id) : undefined))

/** 消息是否已下载到本地（图片/视频/文件/音频自动预览缓存；文件夹下载后写入 destDir） */
function isCached(m: ServerChatMessage | undefined): boolean {
  return !!m && !!app.localCache[m.id]?.path
}

/** 下载当前右键文件/文件夹到配置的下载目录 */
async function onDownload(): Promise<void> {
  const id = showMsgMenu.value?.id
  closeMsgMenu()
  if (!id) return
  const m = app.messages.find((x) => x.id === id)
  if (!m) return
  // 自动下载开关开着时收到即已下载到本地；避免右键重复下载（不生成 xxx (1) 副本）。
  // 缓存路径可能已被用户移动/删除，先校验仍存在才视为已下载，否则继续走下载。
  const cached = await app.resolveValidCache(id)
  if (cached?.path) {
    flashToast(`已下载 → ${cached.path}`)
    return
  }
  if (m.kind === 'folder') {
    const r = await app.downloadFolder(m.content)
    if (r.ok && r.destDir) {
      app.localCache[m.id] = { fileUrl: m.content, path: r.destDir }
      flashToast(`已下载 ${r.count ?? 0} 个文件 → ${r.destDir}`)
    } else flashToast(`下载失败：${r.error || '未知错误'}`)
  } else {
    // 需用绝对 URL（相对 /files/... 传下载接口会报 Invalid URL）
    const url = server.absFileUrl(m.content)
    beginDownload(url, fileNameOf(m.content))
    const r = await window.pantry.serverDownloadFile(url)
    endDownload()
    if (r.ok && r.path) flashToast(`已下载 → ${r.path}`)
    else flashToast(`下载失败：${r.error || '未知错误'}`)
  }
}

/** 打开本地文件所在路径（视频/图片/文件/3D/文件夹） */
async function onOpenFileLocation(): Promise<void> {
  const id = showMsgMenu.value?.id
  closeMsgMenu()
  if (!id) return
  const m = app.messages.find((x) => x.id === id)
  if (!m) return
  const cached = await app.resolveValidCache(id)
  let path = cached?.path
  if (!path) {
    if (m.kind === 'folder') {
      const r = await app.downloadFolder(m.content)
      if (r.ok && r.destDir) {
        path = r.destDir
        app.localCache[m.id] = { fileUrl: m.content, path: r.destDir }
      }
    } else {
      const url = server.absFileUrl(m.content)
      beginDownload(url, fileNameOf(m.content))
      const r = await window.pantry.serverDownloadFile(url)
      endDownload()
      if (r.ok && r.path) path = r.path
    }
  }
  if (!path) {
    flashToast('未找到本地文件，请先下载')
    return
  }
  const loc = await window.pantry.openFileLocation(path)
  if (!loc.ok) flashToast(loc.error || '无法打开所在目录')
}

/** 复制文本消息内容（表情消息同为 kind='text'，内容是 emoji 字符，一并覆盖） */
async function onCopyText(): Promise<void> {
  const id = showMsgMenu.value?.id
  closeMsgMenu()
  if (!id) return
  const m = app.messages.find((x) => x.id === id)
  if (!m || !m.content) return
  const r = await window.pantry.writeClipboardText(m.content)
  flashToast(r.ok ? '已复制' : `复制失败：${r.error || '未知错误'}`)
}

/** 复制图片消息：先把图片落到本地（缓存命中则直接用），再把图片本身写进剪贴板 */
async function onCopyImage(): Promise<void> {
  const id = showMsgMenu.value?.id
  closeMsgMenu()
  if (!id) return
  const m = app.messages.find((x) => x.id === id)
  if (!m) return
  const path = await ensureLocalPath(m) // 需要下载时会显示下载进度卡片
  if (!path) {
    flashToast('图片下载失败，无法复制')
    return
  }
  const r = await window.pantry.writeClipboardImage(path)
  flashToast(r.ok ? '图片已复制到剪贴板' : `复制失败：${r.error || '未知错误'}`)
}

/**
 * 粘贴剪贴板图片到输入框并发送。
 * 剪贴板图片在渲染层只是 blob，而上传链路（serverUploadChunked）按本地文件路径走，
 * 所以先经主进程落成临时文件，再复用 sendFile 的格式检查与上传进度。
 * 剪贴板里没有图片时直接返回，不影响正常粘贴文字。
 */
async function onPaste(e: ClipboardEvent): Promise<void> {
  const items = e.clipboardData?.items
  if (!items) return
  const files: File[] = []
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it && it.kind === 'file') {
      const f = it.getAsFile()
      if (f) files.push(f)
    }
  }
  if (!files.length) return
  e.preventDefault()
  for (const f of files) {
    const isImage = f.type.startsWith('image/')
    const origName = (f.name || '').trim()
    // 有原名就原样保留，不按 MIME 猜/补扩展名（无后缀文件保持无后缀）；仅原名缺失才用生成名兜底。
    const mimeExt = (f.type.split('/')[1] || 'bin').replace('jpeg', 'jpg')
    const tempName = origName || `粘贴文件_${Date.now()}.${mimeExt}`
    const r = await window.pantry.writeTempFile({ name: tempName, data: await f.arrayBuffer() })
    if (!r.ok || !r.path) {
      flashToast(`粘贴文件失败：${r.error || '未知错误'}`)
      continue
    }
    let dataUrl: string | undefined
    if (isImage) {
      dataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as string)
        reader.readAsDataURL(f)
      })
    }
    pendingFiles.value.push({ path: r.path, dataUrl, name: origName || tempName, isImage })
  }
}

/** 取文件名用于展示 */
function shortName(p: string): string {
  return p.split(/[\\/]/).pop() || p
}

/** 当前会话的本地设置 key（group:<id> / dm:<id>），免打扰用它 */
const currentConvKey = computed(() => convKey(selected.value?.kind ?? 'group', selected.value?.conversationId ?? 0))

/** 当前会话的音效归属范围（个人/群）；公司审批类在公司设置里配 */
const currentScope = computed<NotifyScope | undefined>(() => {
  const s = selected.value
  if (!s) return undefined
  if (s.kind === 'group' && s.groupId) return { kind: 'group', id: s.groupId }
  if (s.kind === 'dm' && s.dmUserId) return { kind: 'dm', id: s.dmUserId }
  return undefined
})

/** 为本会话挑选专属来电铃声（选空文件不生效；想清除用再次点选取消） */
async function pickConvRing(): Promise<void> {
  const scope = currentScope.value
  if (!scope) return
  const cur = app.scopeSoundOf(scope, 'ring')
  const p = await window.pantry.pickFile()
  if (!p) return
  if (p === cur) {
    await app.setScopeSound(scope, 'ring', '') // 再选一次同一个文件 = 取消专属铃声
    flashToast('已取消本会话专属铃声')
    return
  }
  await app.setScopeSound(scope, 'ring', p)
  flashToast(`本会话铃声：${shortName(p)}`)
}

function isImageUrl(url: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|svg)(\?|$)/i.test(url)
}


/** 文件类型图标（Font Awesome），供文件消息/上传卡片使用 */
function fileIcon(url: string): string {
  const n = url.toLowerCase()
  if (/\.(png|jpe?g|gif|webp|bmp|svg)(\?|$)/i.test(n)) return 'fas fa-file-image'
  if (/\.(mp4|webm|mov|mkv|avi|m4v|flv)(\?|$)/i.test(n)) return 'fas fa-file-video'
  if (/\.pdf(\?|$)/i.test(n)) return 'fas fa-file-pdf'
  if (/\.docx?(\?|$)/i.test(n)) return 'fas fa-file-word'
  if (/\.(xlsx?|csv)(\?|$)/i.test(n)) return 'fas fa-file-excel'
  if (/\.pptx?(\?|$)/i.test(n)) return 'fas fa-file-powerpoint'
  if (/\.(zip|rar|7z|tar|gz)(\?|$)/i.test(n)) return 'fas fa-file-archive'
  if (/\.(mp3|wav|flac|aac|ogg|m4a)(\?|$)/i.test(n)) return 'fas fa-file-audio'
  return 'fas fa-file'
}

async function onPickFolder(): Promise<void> {
  const path = await window.pantry.pickFolder()
  if (!path) return
  sending.value = true
  try {
    await app.sendFolder(path)
  } finally {
    sending.value = false
  }
}

/** 文件夹名：取文件夹相对路径（如 6/p20260921_merge）最后一段 */
function folderNameOf(content: string): string {
  return decodeURIComponent(content.split('/').pop() || '文件夹')
}

/** 点击文件夹卡片：命中缓存直接打开目录；未下载则先下载再打开所在目录 */
async function onOpenFolder(m: ServerChatMessage): Promise<void> {
  const cached = await app.resolveValidCache(m.id)
  let dir = cached?.path
  if (!dir) {
    const r = await app.downloadFolder(m.content)
    if (r.ok && r.destDir) {
      dir = r.destDir
      app.localCache[m.id] = { fileUrl: m.content, path: r.destDir }
    } else {
      flashToast(`下载失败：${r.error || '未知错误'}`)
      return
    }
  }
  const loc = await window.pantry.openFileLocation(dir)
  if (!loc.ok) flashToast(loc.error || '无法打开所在目录')
}

// ─── 本地预览（自动下载） + 3D 模型预览 ───

/** 3D 模型扩展名（FBX/OBJ/GLTF/GLB/STL/DAE） */
function is3dModelUrl(url: string): boolean {
  return /\.(fbx|obj|stl|glb|gltf|dae)(\?|$)/i.test(url)
}

/** 聊天内可预览的 Office 文档类型 */
type OfficePreviewKind = 'pdf' | 'word' | 'excel'

/** 按扩展名判断可预览类型：PDF / Word(.docx) / Excel(.xlsx/.xls/.csv)；旧版二进制 .doc 不支持 */
function officePreviewKind(url: string): OfficePreviewKind | null {
  if (/\.pdf(\?|$)/i.test(url)) return 'pdf'
  if (/\.docx(\?|$)/i.test(url)) return 'word'
  if (/\.(xlsx|xls|csv)(\?|$)/i.test(url)) return 'excel'
  return null
}

/** 取消息对应的本地绝对路径：优先自动下载缓存，其次按需下载（失败返回 null） */
async function ensureLocalPath(m: { content: string; id: string }): Promise<string | null> {
  const cached = await app.resolveValidCache(m.id)
  if (cached) return cached.path
  // 需用绝对 URL（相对 /files/... 传下载接口会报 Invalid URL）
  const url = server.absFileUrl(m.content)
  beginDownload(url, fileNameOf(m.content))
  const r = await window.pantry.serverDownloadFile(url)
  endDownload()
  if (r.ok && r.path) {
    app.localCache[m.id] = { fileUrl: r.fileUrl ?? url, path: r.path }
    return r.path
  }
  return null
}

/**
 * 用系统默认程序打开文件（不能内嵌预览的 txt/zip/exe/… 都走这里）。
 * 以前是把 app-file:// 链接直接 target=_blank 丢给浏览器，结果只会弹
 * 「获取打开此"about"的应用」——因为 app-file 是自定义协议，浏览器没法导航。
 * 现在按需下载到本地后交给 shell.openPath：Windows/macOS/Linux 通用，
 * 没有关联程序时由系统自己弹「选择打开方式」，与双击文件行为一致。
 */
async function openWithSystemApp(m: ServerChatMessage): Promise<void> {
  const path = await ensureLocalPath(m)
  if (!path) {
    flashToast('文件下载失败')
    return
  }
  const r = await window.pantry.openPath(path)
  if (!r.ok) flashToast(`无法打开：${r.error || '系统没有可用的打开方式'}`)
}

/** 3D 预览弹窗 */
const previewModel = ref<{ path: string; name: string } | null>(null)
/** 单独窗口预览：图片大图 / 视频全屏播放 */
const previewMedia = ref<{ kind: 'image' | 'video'; m: ServerChatMessage } | null>(null)

async function openModelPreview(m: { content: string; id: string }): Promise<void> {
  const path = await ensureLocalPath(m)
  if (!path) {
    flashToast('模型文件下载失败')
    return
  }
  previewModel.value = { path, name: fileNameOf(m.content) }
}

/** 打开聊天内 Office 文档预览（PDF / Word / Excel）：按需下载到本地后交给独立预览窗口（复用同一套预览组件） */
async function openOfficePreview(m: { content: string; id: string }): Promise<void> {
  const kind = officePreviewKind(m.content)
  if (!kind) return
  const label = kind === 'pdf' ? 'PDF' : kind === 'word' ? 'Word' : 'Excel'
  const path = await ensureLocalPath(m)
  if (!path) {
    flashToast(`${label} 文件下载失败`)
    return
  }
  const r = await window.pantry.openPreviewWindow({ kind, path, name: fileNameOf(m.content) })
  if (!r.ok) flashToast(r.error || `${label} 预览窗口打开失败`)
}
</script>

<template>
  <section
    class="chat-panel"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <!-- 拖放投放遮罩 -->
    <div v-if="dragActive" class="drop-mask">
      <div class="drop-box">
        <i class="fas fa-cloud-upload-alt"></i>
        <p>松手即可发送到「{{ selected?.name }}」</p>
        <span>支持文件与文件夹，可一次拖入多个</span>
      </div>
    </div>

    <!-- 空态 -->
    <template v-if="!selected">
      <div class="chat-empty">
        <i class="far fa-comments"></i>
        <p>选择一个会话开始聊天</p>
      </div>
    </template>

    <template v-else>
      <!-- 会话头部 -->
      <header class="chat-head">
        <div class="chat-title">{{ selected.name }}</div>
        <div class="chat-actions">
          <!-- 本会话免打扰（群/个人都适用，只影响这一个会话） -->
          <button
            v-if="selected.conversationId > 0"
            class="chat-act"
            :class="{ on: app.isConvMuted(currentConvKey) }"
            :title="app.isConvMuted(currentConvKey) ? '已免打扰（点击恢复提醒）' : '对本会话开启免打扰'"
            @click="app.setConvMuted(currentConvKey, !app.isConvMuted(currentConvKey))"
          >
            <i :class="app.isConvMuted(currentConvKey) ? 'fas fa-bell-slash' : 'far fa-bell'"></i>
          </button>
          <!-- 本会话自定义来电铃声（个人/群各自不同） -->
          <button
            v-if="selected.conversationId > 0"
            class="chat-act"
            :class="{ on: !!currentScope && !!app.scopeSoundOf(currentScope, 'ring') }"
            :title="currentScope && app.scopeSoundOf(currentScope, 'ring') ? '本会话铃声：' + shortName(app.scopeSoundOf(currentScope, 'ring')) : '为本会话设置专属铃声'"
            @click="pickConvRing"
          >
            <i class="fas fa-music"></i>
          </button>
          <button v-if="selected.kind === 'group' && selected.groupId" class="chat-act" title="群设置" @click="app.openGroupSettings(selected.groupId!, selected.name)">
            <i class="fas fa-cog"></i>
          </button>
          <button v-if="selected.kind === 'dm' && selected.dmUserId" class="chat-act" title="通话" @click="startDmVideo">
            <i class="fas fa-video"></i>
          </button>
          <button v-if="selected.kind === 'dm' && selected.dmUserId" class="chat-act" title="远程控制" @click="startDmRemote">
            <i class="fas fa-desktop"></i>
          </button>
          <button v-if="selected.kind === 'group' && selected.groupId" class="chat-act" title="通话" @click="startGroupVideo">
            <i class="fas fa-video"></i>
          </button>
          <button v-if="selected.kind === 'group'" class="chat-act" title="群成员" @click="loadMembers">
            <i class="fas fa-users"></i>
          </button>
          <button v-if="selected.conversationId > 0" class="chat-act" :class="{ on: selected.pinned }" title="置顶" @click="onPin">
            <i class="fas fa-thumbtack"></i>
          </button>
        </div>
      </header>

      <!-- 消息列表 -->
      <div ref="msgListEl" class="chat-list" @click="closeMsgMenu" @scroll.passive="onListScroll">
        <div v-if="app.historyLoadingMore" class="chat-earlier-tip">加载更早…</div>
        <div v-else-if="app.historyNoMore && app.messages.length" class="chat-earlier-tip">没有更早的消息了</div>
        <div
          v-for="m in app.messages"
          :key="m.id"
          v-read-row
          :data-mid="m.id"
          class="msg-row"
          :class="{ me: m.fromId === myId }"
        >
          <UserAvatar :nick="m.nick" :avatar="m.avatar" :size="36" />
          <div class="msg-body">
            <div class="msg-meta">
              <span class="msg-nick">{{ m.fromId === myId ? '我' : m.nick || '' }}</span>
              <span class="msg-time">{{ fmtTime(m.ts) }}</span>
              <span v-if="m.fromId === myId && readLabelOf(m)" class="msg-read" :class="{ unread: readLabelOf(m) === '未读' }">{{ readLabelOf(m) }}</span>
            </div>
            <div class="msg-bubble" @contextmenu.prevent="openMsgMenu($event, m.id)">
              <span v-if="m.kind === 'text'">{{ m.content }}</span>
              <!-- 代理申请卡片 -->
              <div v-else-if="cardOf(m) === 'proxy_card'" class="msg-card" @click="openCard(m)">
                <div class="msg-card-t">上网申请</div>
                <div class="msg-card-b">{{ cardSummary(m) }}</div>
                <div class="msg-card-btn">查看/处理</div>
              </div>
              <!-- 报销申请卡片 -->
              <div v-else-if="cardOf(m) === 'expense_card'" class="msg-card" @click="openCard(m)">
                <div class="msg-card-t">报销申请</div>
                <div class="msg-card-b">{{ cardSummary(m) }}</div>
                <div class="msg-card-btn">查看/处理</div>
              </div>
              <!-- 备用金申请卡片 -->
              <div v-else-if="cardOf(m) === 'advance_card'" class="msg-card" @click="openCard(m)">
                <div class="msg-card-t">备用金申请</div>
                <div class="msg-card-b">{{ cardSummary(m) }}</div>
                <div class="msg-card-btn">查看/处理</div>
              </div>
              <!-- 考勤申请卡片 -->
              <div v-else-if="cardOf(m) === 'attendance_card'" class="msg-card" @click="openCard(m)">
                <div class="msg-card-t">考勤申请</div>
                <div class="msg-card-b">{{ cardSummary(m) }}</div>
                <template v-if="isPendingCard(m)">
                  <input
                    v-model="rejectNotes[m.id]"
                    class="card-reject-input"
                    placeholder="驳回原因（可选）"
                    @click.stop
                  />
                  <div class="msg-card-actions" @click.stop>
                    <button class="card-btn ok" :disabled="actingCard.includes(m.id)" @click="actAttendance(m, true)">
                      <i class="fas fa-check"></i>&nbsp;通过
                    </button>
                    <button class="card-btn danger" :disabled="actingCard.includes(m.id)" @click="actAttendance(m, false)">
                      <i class="fas fa-times"></i>&nbsp;驳回
                    </button>
                  </div>
                </template>
                <div v-else class="msg-card-btn">查看/处理</div>
              </div>
              <!-- 视频：FLV 走 flv.js；rm/avi/mkv/3gp/rmvb 走服务端 ffmpeg 转码；其余原生 Blob 播放 -->
              <MsgVideo
                v-else-if="m.kind === 'video'"
                :src="app.localPreviewUrl(m)"
                :path="app.localCache[m.id]?.path"
                :content="m.content"
                :name="m.content"
                :server-url="server.settings.serverUrl"
                @dblclick="previewMedia = { kind: 'video', m }"
              />
              <img v-else-if="m.kind === 'image' && isImageUrl(m.content)" :src="app.localPreviewUrl(m)" :class="isEmojiMsg(m) ? 'msg-emoji' : 'msg-img'" @error="app.fallbackPreview(m)" @click="previewMedia = { kind: 'image', m }" />
              <!-- 音频：内联播放控件 -->
              <MsgAudio v-else-if="m.kind === 'audio'" :m="m" />
              <!-- 文件：3D 模型 / Office 文档（PDF、Word、Excel）显示预览按钮，否则普通文件链接 -->
              <template v-else-if="m.kind === 'file' || m.kind === 'image'">
                <div v-if="m.kind === 'file' && is3dModelUrl(m.content)" class="msg-model">
                  <i class="fas fa-cube msg-model-icon"></i>
                  <span class="msg-model-name" :title="fileNameOf(m.content)">{{ fileNameOf(m.content) }}</span>
                  <button class="msg-folder-dl" @click="openModelPreview(m)">
                    <i class="fas fa-cube"></i>&nbsp;3D 预览
                  </button>
                </div>
                <div v-else-if="m.kind === 'file' && officePreviewKind(m.content)" class="msg-model">
                  <i :class="[fileIcon(m.content), 'msg-model-icon', 'msg-office-' + officePreviewKind(m.content)]"></i>
                  <span class="msg-model-name" :title="fileNameOf(m.content)">{{ fileNameOf(m.content) }}</span>
                  <button class="msg-folder-dl" @click="openOfficePreview(m)">
                    <i class="far fa-eye"></i>&nbsp;预览
                  </button>
                </div>
                <a v-else href="#" class="msg-file" title="用系统默认程序打开" @click.prevent="openWithSystemApp(m)">
                  <i :class="fileIcon(m.content)"></i>&nbsp;{{ fileNameOf(m.content) }}
                </a>
              </template>
              <div v-else-if="m.kind === 'folder'" class="msg-folder" @click="onOpenFolder(m)">
                <i class="fas fa-folder msg-folder-icon"></i>
                <span class="msg-folder-name" :title="folderNameOf(m.content)">{{ folderNameOf(m.content) }}</span>
              </div>
            </div>
          </div>
        </div>
        <div v-if="app.messages.length === 0" class="chat-none">暂无消息，发一条吧</div>
        <!-- 新消息在可视区下方（没跟随到底部）：点一下回到最新，未读也才算读到 -->
        <button v-if="newBelow" class="chat-newbelow" @click="jumpToBottom">
          <i class="fas fa-arrow-down"></i>&nbsp;新消息
        </button>
      </div>

      <!-- 输入区 -->
      <div class="chat-input-wrap">
        <!-- 上传/发送中卡片（圆圈进度 + 中间百分比 + 文件/文件夹图标） -->
        <div v-if="app.pendingUploads.length" class="up-list">
          <div v-for="p in app.pendingUploads" :key="p.clientId" class="up-card" :class="{ 'up-card-err': p.error }">
            <template v-if="!p.error">
              <i :class="p.kind === 'folder' ? 'fas fa-folder up-folder' : fileIcon(p.fileName || 'a.bin')"></i>
              <span class="up-name" :title="p.fileName">{{ p.fileName }}</span>
              <div class="up-ring" :style="{ background: `conic-gradient(var(--dt-primary) ${p.percent * 3.6}deg, #e6e9ee 0deg)` }">
                <span class="up-ring-inner">{{ p.percent }}%</span>
              </div>
            </template>
            <template v-else>
              <i class="fas fa-exclamation-triangle"></i>
              <span class="up-name up-err-text" :title="p.error">{{ p.fileName }}：{{ p.error }}</span>
            </template>
          </div>
        </div>
        <div class="chat-toolbar">
          <button class="chat-tool" title="表情" @click="showEmoji = !showEmoji"><i class="far fa-smile"></i></button>
          <button class="chat-tool" title="发送图片" @click="onPickImage"><i class="far fa-image"></i></button>
          <button class="chat-tool" title="发送视频" @click="onPickVideo"><i class="far fa-file-video"></i></button>
          <button class="chat-tool" title="发送音频" @click="onPickAudio"><i class="far fa-file-audio"></i></button>
          <button class="chat-tool" title="截屏发送" @click="onScreenshot"><i class="far fa-camera"></i></button>
          <button class="chat-tool" title="发送文件" @click="onPickFile"><i class="fas fa-paperclip"></i></button>
          <button class="chat-tool" title="发送文件夹" @click="onPickFolder"><i class="far fa-folder-open"></i></button>
          <button class="chat-tool" title="历史消息" @click="showHistory = true"><i class="far fa-clock"></i></button>
        </div>
        <div v-if="showEmoji" class="emoji-panel">
          <div class="emoji-tabs">
            <button class="emoji-tab" :class="{ active: activeEmojiTab === 'unicode' }" title="系统表情" @click="activeEmojiTab = 'unicode'">
              <i class="far fa-smile"></i>
            </button>
            <button v-for="pkg in app.emojiPackets" :key="pkg.packetId" class="emoji-tab" :class="{ active: activeEmojiTab === pkg.packetId }" :title="pkg.packetName" @click="activeEmojiTab = pkg.packetId">
              <i v-if="pkg.source === 'favorite'" class="far fa-heart"></i>
              <i v-else class="fas fa-folder"></i>
              <i v-if="pkg.source !== 'favorite'" class="emoji-tab-del" @click.stop="app.removeEmojiPacket(pkg.packetId)"><i class="fas fa-times"></i></i>
            </button>
            <button class="emoji-tab emoji-tab-install" title="安装 zip 表情包" @click="onInstallPackage"><i class="fas fa-plus"></i></button>
          </div>
          <div class="emoji-section">
            <template v-if="activeEmojiTab === 'unicode'">
              <button v-for="e in emojiList" :key="e" class="emoji-item" @click="insertEmoji(e)">{{ e }}</button>
            </template>
            <template v-else-if="currentTabPack">
              <button v-for="item in currentTabPack.emojis" :key="item.id" class="emoji-img" :title="item.key" @click="onSendEmoji(item, currentTabPack.packetId)">
                <img :src="server.absFileUrl(item.url)" :alt="item.key" />
                <i class="emoji-img-del" @click.stop="onRemoveEmojiItem(item)"><i class="fas fa-times"></i></i>
              </button>
              <div v-if="!currentTabPack.emojis.length" class="emoji-empty">暂无收藏表情</div>
            </template>
          </div>
        </div>
        <!-- 待发送文件预览（截图/粘贴） -->
        <div v-if="pendingFiles.length" class="pending-list">
          <div v-for="(f, idx) in pendingFiles" :key="idx" class="pending-item" @contextmenu.prevent="onPendingImgCtx($event, idx)">
            <img v-if="f.isImage && f.dataUrl" :src="f.dataUrl" :alt="f.name" />
            <div v-else class="pending-file-icon"><i :class="fileIcon(f.name)"></i><span>{{ f.name }}</span></div>
            <button class="pending-img-close" @click="pendingFiles.splice(idx, 1)"><i class="fas fa-times"></i></button>
          </div>
        </div>
        <div v-if="pendingImgMenu" class="ctx-menu" :style="{ left: pendingImgMenu.x + 'px', top: pendingImgMenu.y + 'px' }">
          <button class="ctx-item" @click="savePendingImage(); pendingImgMenu = null"><i class="fas fa-save"></i> 保存</button>
          <button class="ctx-item" @click="copyPendingImage(); pendingImgMenu = null"><i class="far fa-copy"></i> 复制</button>
        </div>
        <div v-if="mentionOpen && selected?.kind !== 'dm'" class="mention-pop">
          <button class="mention-item mention-all" @click="chooseMentionAll">
            <i class="fas fa-at"></i>
            <span>全体成员</span>
          </button>
          <button
            v-for="mem in mentionOptions"
            :key="mem.userId"
            class="mention-item"
            @click="chooseMention(mem.userId, mem.nick || String(mem.userId))"
          >
            <UserAvatar :nick="mem.nick" :avatar="mem.avatar" :size="28" />
            <span class="mention-name">{{ mem.nick || mem.userId }}</span>
            <span v-if="mem.role === 'owner'" class="member-tag">群主</span>
          </button>
          <div v-if="!mentionOptions.length" class="mention-empty">无匹配成员</div>
        </div>
        <textarea
          ref="mentionEl"
          v-model="draft"
          class="chat-textarea"
          placeholder="输入消息，Enter 发送"
          @input="refreshMentionState"
          @keydown.enter.exact.prevent="onSend"
        ></textarea>
        <div class="chat-send-row">
          <button class="chat-send" :disabled="(!draft.trim() && !pendingFiles.length) || sending" @click="onSend">
            {{ sending ? '发送中…' : '发送' }}
          </button>
        </div>
      </div>
    </template>

    <!-- 群成员弹窗 -->
    <div v-if="showMembers" class="modal-mask" @click.self="showMembers = false">
      <div class="modal members-modal">
        <div class="modal-head">
          <span>群成员（{{ groupMembers.length }}）</span>
          <button class="modal-x" @click="showMembers = false"><i class="fas fa-times"></i></button>
        </div>
        <div class="modal-body members-body">
          <div v-for="mem in groupMembers" :key="mem.userId" class="member-row">
            <UserAvatar :nick="mem.nick" :avatar="mem.avatar" :size="34" />
            <span class="member-name">{{ mem.nick || mem.userId }}</span>
            <span v-if="mem.role === 'owner'" class="member-tag">群主</span>
            <span class="member-online" :class="{ off: !mem.online }">{{ mem.online ? '在线' : '离线' }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 截图发送：选择聊天对象（未在会话内截屏时） -->
    <div v-if="showRecipientPicker" class="modal-mask" @click.self="dismissRecipientPicker">
      <div class="modal recipient-modal">
        <div class="modal-head">选择发送对象</div>
        <div class="modal-body recipient-body">
          <button v-for="c in app.conversations" :key="c.conversationId" class="recipient-item" @click="pickRecipient(c)">
            <span class="recipient-name">{{ c.name }}</span>
            <i class="fas fa-chevron-right"></i>
          </button>
          <div v-if="!app.conversations.length" class="recipient-empty">暂无会话</div>
        </div>
        <div class="modal-foot">
          <button class="dt-btn" @click="dismissRecipientPicker">仅保存，不发送</button>
        </div>
      </div>
    </div>

    <!-- 消息右键菜单（teleport 到 body 避免父级定位影响） -->
    <Teleport to="body">
    <div v-if="showMsgMenu" ref="msgMenuEl" class="ctx-menu" :style="{ left: showMsgMenu.x + 'px', top: showMsgMenu.y + 'px' }">
      <!-- 文本消息：复制文字（表情消息也是 kind='text'，内容是 emoji，所以一并覆盖） -->
      <button v-if="menuMsg && menuMsg.kind === 'text'" class="ctx-item" @click="onCopyText"><i class="far fa-copy"></i> 复制</button>
      <!-- 图片消息：把图片本身写进剪贴板（可直接粘贴到微信/Word 等） -->
      <button v-if="menuMsg && menuMsg.kind === 'image'" class="ctx-item" @click="onCopyImage"><i class="far fa-copy"></i> 复制图片</button>
      <button v-if="menuMsg && menuMsg.kind === 'image'" class="ctx-item" @click="onFavoriteEmoji"><i class="far fa-heart"></i> 添加到表情</button>
      <button v-if="menuMsg && menuMsg.kind !== 'text' && !isCached(menuMsg)" class="ctx-item" @click="onDownload"><i class="fas fa-download"></i> 下载</button>
      <button v-if="menuMsg && menuMsg.kind !== 'text'" class="ctx-item" @click="onOpenFileLocation"><i class="far fa-folder-open"></i> 打开文件所在路径</button>
      <button v-if="menuMsg && menuMsg.kind !== 'text'" class="ctx-item" @click="openWithSystemApp(menuMsg)"><i class="fas fa-external-link-alt"></i> 以系统默认方式打开</button>
      <button v-if="menuMsg?.fromId == myId || 
                    (canManageGroup && menuMsg?.type == 'group')" class="ctx-item" @click="onDelete(showMsgMenu!.id)"><i class="far fa-trash-alt"></i> 撤回消息</button>
    </div>
    </Teleport>

    <!-- 下载进度卡片：大文件下载期间给出明确反馈，避免"点了没反应"的错觉 -->
    <div v-if="dlProgress" class="dl-progress">
      <div class="dl-progress-name">
        <i class="fas fa-download"></i>&nbsp;正在下载 {{ dlProgress.name }}
      </div>
      <div class="dl-progress-bar">
        <div
          class="dl-progress-fill"
          :class="{ indet: dlProgress.percent < 0 }"
          :style="dlProgress.percent >= 0 ? { width: dlProgress.percent + '%' } : undefined"
        ></div>
      </div>
      <div class="dl-progress-meta">{{ dlPercentText() }}<span class="dl-progress-hint">下载完成后自动继续</span></div>
    </div>

    <!-- 下载结果提示 -->
    <div v-if="dlToast" class="dl-toast">{{ dlToast }}</div>

    <!-- 远程控制密码输入（对方设置了远程控制密码） -->
    <Teleport to="body">
      <div v-if="remotePwOpen" class="remote-pw-overlay" @click.self="remotePwOpen = false">
        <div class="remote-pw-box">
          <div class="remote-pw-title"><i class="fas fa-desktop"></i> 远程控制</div>
          <div class="remote-pw-desc">对方设置了远程控制密码，请输入后继续：</div>
          <input v-model="remotePw" class="remote-pw-input" type="password" placeholder="远程控制密码" @keydown.enter="submitRemotePw" autofocus />
          <div class="remote-pw-actions">
            <button class="remote-pw-cancel" @click="remotePwOpen = false">取消</button>
            <button class="remote-pw-ok" @click="submitRemotePw">确认连接</button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 3D 模型预览 -->
    <ModelPreview v-if="previewModel" :path="previewModel.path" :name="previewModel.name" @close="previewModel = null" />

    <!-- 图片/视频单独预览 -->
    <MediaPreview v-if="previewMedia" :kind="previewMedia.kind" :m="previewMedia.m" @close="previewMedia = null" />

    <!-- 群设置 -->
    <GroupSettings v-if="app.groupSettingsOpen" />

    <!-- 历史消息面板 -->
    <HistoryPanel v-if="showHistory" @close="showHistory = false" />

    <!-- 撤回消息确认 -->
    <div v-if="recallConfirmId" class="recall-mask" @click.self="recallConfirmId = null">
      <div class="recall-box">
        <div class="recall-title">确认撤回消息？</div>
        <div class="recall-desc">撤回后对方将看不到这条消息，此操作不可恢复。</div>
        <div class="recall-btns">
          <button class="dt-btn" @click="recallConfirmId = null">取消</button>
          <button class="dt-btn dt-btn-danger" @click="confirmRecall">确认撤回</button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.remote-pw-overlay {
  position: fixed;
  inset: 0;
  z-index: 9990;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
}
.remote-pw-box {
  background: #161b22;
  border-radius: 14px;
  padding: 24px 28px;
  width: 340px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
}
.remote-pw-title {
  font-size: 16px;
  font-weight: 600;
  color: #e6edf3;
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.remote-pw-desc {
  font-size: 13px;
  color: #8b949e;
  margin-bottom: 14px;
}
.remote-pw-input {
  width: 100%;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid #30363d;
  background: #0d1117;
  color: #e6edf3;
  font-size: 14px;
  box-sizing: border-box;
}
.remote-pw-input:focus {
  outline: none;
  border-color: #6b7bff;
}
.remote-pw-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 16px;
}
.remote-pw-cancel {
  background: #30363d;
  color: #e6edf3;
  border: none;
  border-radius: 8px;
  padding: 8px 16px;
  cursor: pointer;
}
.remote-pw-ok {
  background: #6b7bff;
  color: #fff;
  border: none;
  border-radius: 8px;
  padding: 8px 16px;
  cursor: pointer;
}
.chat-panel {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: #fff;
  position: relative;
}
/* 拖放投放遮罩 */
.drop-mask {
  position: absolute;
  inset: 0;
  z-index: 200;
  background: rgba(0, 137, 255, 0.06);
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
.drop-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 26px 38px;
  border: 2px dashed var(--dt-primary);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.92);
}
.drop-box > .fas {
  font-size: 34px;
  color: var(--dt-primary);
}
.drop-box p {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  color: var(--dt-text);
}
.drop-box span {
  font-size: 12px;
  color: var(--dt-text-4);
}
.chat-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: var(--dt-text-4);
  font-size: 44px;
}
.chat-empty p {
  font-size: 13px;
  margin-top: 10px;
}
.chat-head {
  height: 52px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  border-bottom: 1px solid var(--dt-border-light);
}
.chat-title {
  font-size: 16px;
  font-weight: 600;
}
.chat-actions {
  display: flex;
  gap: 6px;
}
.chat-act {
  width: 32px;
  height: 32px;
  border-radius: 6px;
  color: var(--dt-text-3);
  font-size: 15px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.chat-act:hover {
  background: var(--dt-hover);
  color: var(--dt-text);
}
.chat-act.on {
  color: var(--dt-primary);
}
.chat-list {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
  background: #f7f8fa;
}
.msg-row {
  display: flex;
  gap: 10px;
  margin-bottom: 16px;
}
.msg-row.me {
  flex-direction: row-reverse;
}
.msg-row-focus .msg-bubble {
  outline: 2px solid var(--dt-primary);
  outline-offset: 2px;
  border-radius: 10px;
}
.msg-avatar {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  background: linear-gradient(135deg, #0089ff, #5cb6ff);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  flex-shrink: 0;
}
.msg-body {
  max-width: 70%;
}
.msg-meta {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 4px;
}
.msg-row.me .msg-meta {
  flex-direction: row-reverse;
}
.msg-nick {
  font-size: 12px;
  color: var(--dt-text-3);
}
.msg-time {
  font-size: 11px;
  color: var(--dt-text-4);
}
.msg-read {
  font-size: 10px;
  color: #52c41a;
  white-space: nowrap;
}
.msg-read.unread {
  color: var(--dt-text-4);
}
.msg-bubble {
  padding: 9px 12px;
  border-radius: 10px;
  background: #fff;
  border: 1px solid var(--dt-border-light);
  font-size: 14px;
  line-height: 1.5;
  word-break: break-word;
  white-space: pre-wrap;
}
.msg-row.me .msg-bubble {
  background: var(--dt-active);
  border-color: transparent;
}
.msg-card { min-width: 220px; max-width: 280px; cursor: pointer; }
.msg-card-t { font-size: 13px; font-weight: 700; color: var(--dt-primary); margin-bottom: 4px; }
.msg-card-b { font-size: 13px; color: var(--dt-text); margin-bottom: 6px; }
.msg-card-btn { font-size: 12px; color: var(--dt-primary); text-decoration: underline; }
.msg-card-actions { display: flex; gap: 8px; margin-top: 8px; }
.card-btn {
  height: 28px;
  padding: 0 14px;
  border: none;
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
  color: #fff;
}
.card-btn.ok { background: #2fbb6b; }
.card-btn.ok:hover { background: #27a35c; }
.card-btn.danger { background: #d92b3a; }
.card-btn.danger:hover { background: #c22533; }
.card-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.card-reject-input {
  width: 100%;
  box-sizing: border-box;
  margin-top: 8px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid #d9dee5;
  border-radius: 6px;
  font-size: 12px;
  background: #fff;
}
.msg-img {
  max-width: 240px;
  max-height: 240px;
  border-radius: 8px;
  display: block;
}
.msg-video {
  max-width: 300px;
  max-height: 220px;
  border-radius: 8px;
  display: block;
  background: #000;
}
/* 视频点击播放：封面 + 播放按钮覆盖层 */
.msg-video-wrap {
  position: relative;
  display: inline-block;
  border-radius: 8px;
  overflow: hidden;
  cursor: pointer;
  line-height: 0;
}
.msg-video-play {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.35);
  color: #fff;
  font-size: 34px;
  pointer-events: none;
}
/* 3D 模型文件：立方体图标 + 文件名 + 预览按钮 */
.msg-model {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 200px;
}
.msg-model-icon {
  font-size: 22px;
  color: #7b6bf0;
  flex-shrink: 0;
}
.msg-office-pdf {
  color: #e2574c;
}
.msg-office-word {
  color: #2b579a;
}
.msg-office-excel {
  color: #217346;
}
.msg-model-name {
  flex: 1;
  min-width: 0;
  font-size: 14px;
  color: var(--dt-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.msg-file {
  color: var(--dt-primary);
  text-decoration: none;
}
/* 文件夹消息：文件夹图标 + 名称 + 下载按钮 */
.msg-folder {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 180px;
  cursor: pointer;
}
.msg-folder-icon {
  font-size: 22px;
  color: #f0a63a;
  flex-shrink: 0;
}
.msg-folder-name {
  flex: 1;
  min-width: 0;
  font-size: 14px;
  color: var(--dt-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.msg-folder-dl {
  flex-shrink: 0;
  height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  background: var(--dt-primary);
  color: #fff;
  font-size: 12px;
}
.msg-folder-dl:hover {
  background: var(--dt-primary-hover);
}
/* 下载进度卡片（大文件下载期间） */
.dl-progress {
  position: absolute;
  left: 50%;
  bottom: 16px;
  transform: translateX(-50%);
  width: min(420px, 80%);
  background: rgba(20, 24, 33, 0.94);
  color: #fff;
  font-size: 13px;
  padding: 12px 16px;
  border-radius: 10px;
  z-index: 131;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28);
}
.dl-progress-name {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.dl-progress-bar {
  height: 6px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.16);
  overflow: hidden;
}
.dl-progress-fill {
  height: 100%;
  border-radius: 3px;
  background: var(--dt-primary, #0089ff);
  transition: width 0.15s linear;
}
/* 服务端没给 content-length 时：不确定进度，来回滑动 */
.dl-progress-fill.indet {
  width: 35%;
  animation: dl-indet 1.1s ease-in-out infinite;
}
@keyframes dl-indet {
  0% { margin-left: -35%; }
  100% { margin-left: 100%; }
}
.dl-progress-meta {
  margin-top: 7px;
  display: flex;
  justify-content: space-between;
  gap: 10px;
  color: rgba(255, 255, 255, 0.75);
  font-size: 12px;
}
.dl-progress-hint { flex-shrink: 0; opacity: 0.7; }

/* 下载结果提示 */
.dl-toast {
  position: absolute;
  left: 50%;
  bottom: 16px;
  transform: translateX(-50%);
  background: rgba(20, 24, 33, 0.92);
  color: #fff;
  font-size: 13px;
  padding: 10px 18px;
  border-radius: 8px;
  z-index: 130;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.2);
  max-width: 80%;
}
/* 「新消息」提示：贴在列表底部（sticky），只在没跟到底部时出现 */
.chat-newbelow {
  position: sticky;
  bottom: 12px;
  display: block;
  width: fit-content;
  margin: 0 auto;
  padding: 6px 14px;
  border: none;
  border-radius: 14px;
  background: var(--dt-primary);
  color: #fff;
  font-size: 12px;
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
}
.chat-newbelow:hover {
  filter: brightness(1.06);
}
.chat-none {
  text-align: center;
  color: var(--dt-text-4);
  font-size: 13px;
  padding: 20px 0;
}
.chat-earlier-tip {
  text-align: center;
  color: var(--dt-text-4);
  font-size: 12px;
  padding: 8px 0;
}

/* 输入区 */
.chat-input-wrap {
  flex-shrink: 0;
  border-top: 1px solid var(--dt-border-light);
  background: #fff;
  padding: 8px 14px 12px;
  position: relative;
}
/* 上传/发送中卡片 */
.up-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
}
.up-card {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--dt-border-light);
  border-radius: 8px;
  background: #f7f8fa;
  max-width: 260px;
}
.up-card > .fa-folder, .up-card > .fas {
  color: var(--dt-primary);
  font-size: 18px;
  flex-shrink: 0;
}
.up-card > .fa-folder {
  color: #f0a63a;
}
.up-card-err {
  border-color: var(--dt-danger);
}
.up-card-err > .fas.fa-exclamation-triangle {
  color: var(--dt-danger);
}
.up-err-text {
  color: var(--dt-danger);
}
.up-name {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  color: var(--dt-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.up-ring {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.up-ring-inner {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 600;
  color: var(--dt-text-2);
}
.chat-toolbar {
  display: flex;
  gap: 4px;
  margin-bottom: 4px;
}
.chat-tool {
  width: 32px;
  height: 32px;
  border-radius: 6px;
  color: var(--dt-text-3);
  font-size: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.chat-tool:hover {
  background: var(--dt-hover);
  color: var(--dt-text);
}
.emoji-panel {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  max-width: 340px;
  padding: 8px;
  margin-bottom: 6px;
  background: #f7f8fa;
  border: 1px solid var(--dt-border-light);
  border-radius: 8px;
  height: 220px;
  overflow: hidden;
}
.emoji-item {
  font-size: 20px;
  width: 34px;
  height: 34px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.emoji-item:hover {
  background: #eef1f5;
}
.emoji-section {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  align-content: flex-start;
}
.emoji-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  flex-shrink: 0;
  padding: 2px 0 8px;
  border-bottom: 1px solid var(--dt-border-light);
  margin-bottom: 8px;
}
.emoji-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  color: var(--dt-text);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  width: 32px;
  height: 32px;
  flex-shrink: 0;
}
.emoji-tab.active {
  background: #eef1f5;
  border-color: var(--dt-border-light);
  color: var(--dt-primary);
}
.emoji-tab-del {
  position: absolute;
  top: -4px;
  right: -4px;
  font-size: 10px;
  color: #999;
  background: #f7f8fa;
  border-radius: 50%;
  line-height: 1;
}
.emoji-tab-del:hover {
  color: var(--dt-danger, #d33);
}
.emoji-tab-install {
  margin-left: auto;
  border-style: dashed;
  border-color: var(--dt-border-light);
  color: var(--dt-primary);
}
.emoji-tab-install:hover {
  background: #eef1f5;
}
.emoji-img {
  position: relative;
  width: 42px;
  height: 42px;
  border-radius: 6px;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.emoji-img img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}
.emoji-img-del {
  position: absolute;
  top: 0;
  right: 0;
  width: 16px;
  height: 16px;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  font-size: 9px;
  display: none;
  align-items: center;
  justify-content: center;
  border-bottom-left-radius: 6px;
}
.emoji-img:hover .emoji-img-del {
  display: inline-flex;
}
.emoji-empty {
  font-size: 12px;
  color: #999;
  padding: 8px 2px;
}
.msg-emoji {
  max-width: 88px;
  max-height: 88px;
  border-radius: 8px;
  cursor: pointer;
  object-fit: contain;
}
/* @ 成员下拉 */
.mention-pop {
  position: absolute;
  left: 14px;
  right: 14px;
  bottom: 64px;
  background: #fff;
  border: 1px solid var(--dt-border-light);
  border-radius: 10px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.12);
  max-height: 220px;
  overflow-y: auto;
  z-index: 30;
  padding: 4px 0;
}
.mention-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 12px;
  background: transparent;
  border: none;
  text-align: left;
  font-size: 13px;
  cursor: pointer;
}
.mention-item:hover { background: #f2f5f9; }
.mention-all { color: var(--dt-primary); font-weight: 600; }
.mention-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mention-empty { padding: 10px 12px; font-size: 12px; color: #9aa1ab; text-align: center; }
.pending-list { display: flex; gap: 8px; flex-wrap: wrap; margin: 4px 0; }
.pending-item { position: relative; display: inline-block; max-width: 200px; }
.pending-item img { max-width: 200px; max-height: 150px; border-radius: 8px; border: 1px solid #ddd; display: block; }
.pending-file-icon { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-radius: 8px; border: 1px solid #ddd; background: #f8f9fa; font-size: 12px; max-width: 200px; }
.pending-file-icon span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pending-img-close { position: absolute; top: -6px; right: -6px; width: 20px; height: 20px; border-radius: 50%; background: #333; color: #fff; border: none; cursor: pointer; font-size: 10px; display: flex; align-items: center; justify-content: center; }
.chat-textarea {
  width: 100%;
  height: 64px;
  border: none;
  outline: none;
  resize: none;
  font-size: 14px;
  font-family: inherit;
  color: var(--dt-text);
  line-height: 1.5;
}
.chat-send-row {
  display: flex;
  justify-content: flex-end;
}
.chat-send {
  height: 32px;
  padding: 0 20px;
  border-radius: 6px;
  background: var(--dt-primary);
  color: #fff;
  font-size: 14px;
  font-weight: 500;
}
.chat-send:hover:not(:disabled) {
  background: var(--dt-primary-hover);
}
.chat-send:disabled {
  background: #a0cfff;
  cursor: not-allowed;
}

/* 弹窗 / 菜单 */
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
}
.modal {
  background: #fff;
  border-radius: 8px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.15);
  overflow: hidden;
}
.members-modal {
  width: min(560px, 90vw);
  height: min(72vh, 600px);
}
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  font-size: 15px;
  font-weight: 600;
  border-bottom: 1px solid var(--dt-border-light);
  flex-shrink: 0;
}
.modal-x {
  width: 28px;
  height: 28px;
  border-radius: 6px;
  color: var(--dt-text-3);
  font-size: 14px;
}
.modal-x:hover {
  background: var(--dt-hover);
  color: var(--dt-text);
}
.modal-body {
  padding: 12px 16px;
}
.members-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.member-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 4px;
  border-radius: 6px;
}
.member-row:hover {
  background: var(--dt-hover);
}
.recipient-modal {
  width: min(520px, 90vw);
  height: min(70vh, 560px);
}
.recipient-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.recipient-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 6px;
  font-size: 13px;
  color: var(--dt-text);
  text-align: left;
}
.recipient-item:hover {
  background: var(--dt-hover);
}
.recipient-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.recipient-item i {
  color: var(--dt-text-4);
}
.recipient-empty {
  padding: 24px 0;
  text-align: center;
  color: var(--dt-text-4);
  font-size: 13px;
}
.modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding: 12px 16px;
  border-top: 1px solid var(--dt-border-light);
}
.dt-btn {
  height: 34px;
  padding: 0 16px;
  border-radius: 6px;
  font-size: 13px;
  border: 1px solid var(--dt-border);
  background: #fff;
  color: var(--dt-text-2);
  cursor: pointer;
}
.dt-btn:hover {
  border-color: var(--dt-primary);
  color: var(--dt-primary);
}
.member-av {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: linear-gradient(135deg, #6b7bff, #9aa5ff);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
}
.member-name {
  flex: 1;
  font-size: 14px;
}
.member-tag {
  font-size: 11px;
  color: var(--dt-danger);
  border: 1px solid currentColor;
  border-radius: 4px;
  padding: 0 4px;
}
.member-online {
  font-size: 12px;
  color: var(--dt-success);
}
.member-online.off {
  color: var(--dt-text-4);
}
.ctx-menu {
  position: fixed;
  background: #fff;
  border: 1px solid var(--dt-border-light);
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.14);
  padding: 4px;
  z-index: 120;
}
.ctx-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-radius: 6px;
  font-size: 13px;
  color: var(--dt-danger);
  width: 100%;
  text-align: left;
}
.ctx-item:hover {
  background: var(--dt-hover);
}

/* 撤回消息确认弹窗 */
.recall-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 300;
}
.recall-box {
  width: 340px;
  background: #fff;
  border-radius: 12px;
  padding: 20px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.18);
}
.recall-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--dt-text);
  margin-bottom: 8px;
}
.recall-desc {
  font-size: 13px;
  color: var(--dt-text-3);
  line-height: 1.5;
  margin-bottom: 16px;
}
.recall-btns {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}
</style>
