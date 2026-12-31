/**
 * 应用主 store（Pinia setup store）。
 * 集中管理：公司/部门/成员/群/好友/会话/消息、本地预览缓存、群设置、上传进度、聊天与通知。
 * 注意：本文件是从构建产物（out/renderer）逆编译重建，逻辑与方法签名与源码一致。
 */

import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { useServerStore } from './server'
import type {
  Ack,
  CompanyInvitation,
  CompanyMembership,
  Department,
  Group,
  GroupInvitation,
  ServerGroupMember,
  ConversationItem,
  ReadReceipt,
  FriendItem,
  OrgMember,
  ServerChatMessage,
  MessageKind,
  EmojiItem,
  EmojiPacket
} from '../../../shared/server-types'
import type { NotifTarget } from '../../../shared/ipc'
import {
  convKey,
  notifyEvent,
  notifyCfg,
  loadNotifyCfg,
  saveNotifyCfg,
  isConvMuted,
  setConvMuted,
  setConvRing,
  convRingOf,
  setScopeSound,
  scopeSoundOf,
  currentNotify,
  pushNotify,
  resolveNotify,
  type NotifyButton,
  type NotifyScope
} from '../utils/notify-manager'
import { startReminder, pendingIds, REMINDER_HOUR } from '../utils/reminder'
import { toPlain } from '../utils/plain'
import { mergeReadPosition } from '../utils/read-receipt'
import { baseNameOf, fileKindOf, resolveFileName } from '../utils/file-transfer'
// 需求 7.3：审批卡片深链（系统通知点击 → 打开对应审批 View 并定位申请单）
import { setAttendanceDeepLink } from '../utils/attendance-deeplink'
import { setExpenseDeepLink } from '../utils/expense-deeplink'
import { setAdvanceDeepLink } from '../utils/advance-deeplink'
import { setProxyDeepLink } from '../utils/proxy-deeplink'
import { isApprovalCardKind, parseApprovalCard, detectApprovalCard, APPROVAL_CARD_TITLE, type ApprovalCardKind } from '../utils/approval-card'

/** 从 ack 提取 data 载荷 */
function d<T>(ack: unknown): T | undefined {
  const a = ack as { data?: T } | null
  return a?.data ?? undefined
}

/** 本地乐观消息/选中的会话 */
export interface SelectedChat {
  conversationId: number
  kind: 'group' | 'dm'
  groupId?: number
  dmUserId?: number
  name: string
  pinned: boolean
  readReceipts?: ReadReceipt[]
}

/** 待处理好友申请 */
export interface FriendRequestItem {
  id: number
  fromId: number
  fromName: string
  fromNick: string
  fromAvatar: string
  status: string
  createdAt: string
}

/** 申请/邀请提醒类型 */
export type RequestAlertKind = 'friend' | 'company' | 'group' | 'companyInvite' | 'groupInvite'

/** 通用请求面板按钮 */
export interface RequestPanelButton {
  label: string
  role?: 'primary' | 'danger' | 'default'
  /** 点击后执行；面板在回调触发后关闭 */
  run?: () => Promise<unknown> | unknown
}

/** 通用请求面板条目：标题 + 内容 + 按钮列表 */
export interface RequestPanelItem {
  id: number
  kind: RequestAlertKind
  title: string
  body: string
  /** 触发方用户 id */
  fromId?: number
  /** 音效归属范围（个人/群/公司） */
  scope?: NotifyScope
  buttons: RequestPanelButton[]
}

export const useAppStore = defineStore('app', () => {
  const server = useServerStore()

  // ─── 基础状态 ───
  const ready = ref(false)
  const loading = ref(false)
  const companies = ref<CompanyMembership[]>([])
  const activeCompanyId = ref(0)
  const departments = ref<Department[]>([])
  const members = ref<OrgMember[]>([])
  const groups = ref<Group[]>([])
  const friends = ref<FriendItem[]>([])
  const conversations = ref<ConversationItem[]>([])
  const selected = ref<SelectedChat | null>(null)
  const messages = ref<ServerChatMessage[]>([])
  /** 当前用户可用的表情包（收藏包 + 已安装 zip 包） */
  const emojiPackets = ref<EmojiPacket[]>([])
  /** 向上流式加载更早消息的分页游标：当前最早一条的自增 id；0 表示尚未初始化 */
  const historyBeforeId = ref(0)
  /** 更早消息是否已加载完 */
  const historyNoMore = ref(false)
  /** 是否正在加载更早消息（防重入） */
  const historyLoadingMore = ref(false)
  const onlineMap = ref<Record<number, boolean>>({})
  const localCache = ref<Record<string, { fileUrl: string; path: string }>>({})
  /** 通知点击后需要滚动定位并高亮的消息 id；ChatWindow 消费后置空 */
  const focusMessageId = ref<string | null>(null)
  const failedLocalCache = ref<Set<string>>(new Set())
  const pendingUploads = ref<{ clientId: string; fileName: string; kind: string; percent: number; error?: string }[]>([])

  // ─── 本地预览（图片/视频/文件自动下载） ───
  function isAutoPreviewKind(kind: string): boolean {
    return kind === 'image' || kind === 'video' || kind === 'file' || kind === 'audio'
  }
  function autoDownloadEnabled(): boolean {
    return server.settings.autoDownload !== false
  }
  async function ensureLocalPreview(msg: ServerChatMessage): Promise<void> {
    if (!autoDownloadEnabled()) return
    if (!isAutoPreviewKind(msg.kind)) return
    if (localCache.value[msg.id]) return
    if (failedLocalCache.value.has(msg.id)) return
    const abs = server.absFileUrl(msg.content)
    console.log(`[cache] 下载预览 msg=${msg.id} kind=${msg.kind} url=${abs}`)
    const t0 = Date.now()
    try {
      const r = await window.pantry.serverDownloadFile(abs)
      if (r.ok && r.path && r.fileUrl && !failedLocalCache.value.has(msg.id)) {
        localCache.value[msg.id] = { fileUrl: r.fileUrl, path: r.path }
        console.log(`[cache] 缓存完成 msg=${msg.id} -> ${r.path} ${Date.now() - t0}ms`)
      } else {
        console.log(`[cache] 下载失败 msg=${msg.id} err=${r.error ?? ''} ${Date.now() - t0}ms`)
        failedLocalCache.value.add(msg.id)
      }
    } catch (err) {
      console.log(`[cache] 下载异常 msg=${msg.id} ${err instanceof Error ? err.message : String(err)} ${Date.now() - t0}ms`)
      failedLocalCache.value.add(msg.id)
    }
  }
  function localPreviewUrl(msg: ServerChatMessage): string {
    const c = localCache.value[msg.id]
    const u = c ? c.fileUrl : server.absFileUrl(msg.content)
    console.log(`[cache] 取预览 msg=${msg.id} ${c ? '本地缓存' : '服务端URL'} -> ${u}`)
    return u
  }
  function fallbackPreview(msg: ServerChatMessage): void {
    const had = !!localCache.value[msg.id]
    if (had) delete localCache.value[msg.id]
    console.log(`[cache] 回退清除 msg=${msg.id} hadCache=${had} -> 标记失败`)
    failedLocalCache.value.add(msg.id)
  }
  /**
   * 校验缓存路径在磁盘上是否仍存在。文档/文件夹是用户可移动的特殊路径，
   * 被移走或删除后不能再按旧路径（默认下载目录）臆造本地副本：校验失败即清缓存，
   * 由调用方回退到服务端重新下载。
   */
  async function resolveValidCache(id: string): Promise<{ fileUrl: string; path: string } | null> {
    const c = localCache.value[id]
    if (!c || !c.path) return null
    try {
      const r = await window.pantry.pathExists(c.path)
      if (r.exists) return c
    } catch (e) {
      console.log(`[cache] 路径校验异常 id=${id} ${e instanceof Error ? e.message : String(e)}`)
    }
    delete localCache.value[id]
    return null
  }
  function ensureLocalForAll(list: ServerChatMessage[]): void {
    for (const m of list) void ensureLocalPreview(m)
  }

  // ─── 上传进度 ───
  window.pantry.onUploadProgress(({ clientId, percent }) => {
    const p = pendingUploads.value.find((x) => x.clientId === clientId)
    if (p) p.percent = percent
  })
  // 通知管理器：点击消息通知 → 定位到该会话（可附带具体消息 id 滚动定位）
  window.pantry.onNavigateToConversation(({ conversationId, messageId }) => {
    void navigateToConversation(conversationId, messageId)
  })
  // 需求 7.3：审批卡片系统通知被点击 → 主窗口唤起后，深链到对应审批 View 并定位申请单
  window.pantry.onOpenApprovalCard(({ cardKind, requestId }) => {
    applyApprovalCard(cardKind, requestId)
  })

  // ─── 群设置（owner/admin） ───
  const groupSettingsOpen = ref(false)
  const groupSettingsId = ref(0)
  const groupSettingsName = ref('')
  const groupSettingsMembers = ref<ServerGroupMember[]>([])
  const groupSettingsLoading = ref(false)

  function openGroupSettings(groupId: number, name: string): void {
    groupSettingsId.value = groupId
    groupSettingsName.value = name
    groupSettingsOpen.value = true
    void loadGroupSettings()
  }
  function closeGroupSettings(): void {
    groupSettingsOpen.value = false
    groupSettingsMembers.value = []
  }
  async function loadGroupSettings(): Promise<void> {
    const gid = groupSettingsId.value
    if (!gid) return
    groupSettingsLoading.value = true
    const ack = await window.pantry.serverGroupMembers(gid)
    if (ack.ok && ack.data) groupSettingsMembers.value = (ack.data as { members: ServerGroupMember[] }).members
    groupSettingsLoading.value = false
  }
  /** 重拉群/会话列表后，把当前打开的群设置标题快照同步为最新群名 */
  function syncGroupSettingsName(): void {
    const gid = groupSettingsId.value
    if (!gid) return
    const g = groups.value.find((x) => x.id === gid)
    if (g) { groupSettingsName.value = g.name; return }
    const c = conversations.value.find((x) => x.groupId === gid)
    if (c) groupSettingsName.value = c.name
  }
  const groupSettingsMyRole = computed(() => groupSettingsMembers.value.find((m) => m.userId === server.state.userId)?.role)
  const canManageGroup = computed(() => groupSettingsMyRole.value === 'owner' || groupSettingsMyRole.value === 'admin')
  const isGroupOwner = computed(() => groupSettingsMyRole.value === 'owner')

  async function setGroupAdmin(userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverGroupSetAdmin(groupSettingsId.value, userId)
    if (ack.ok) await loadGroupSettings()
    return { ok: ack.ok, error: ack.error }
  }
  async function unsetGroupAdmin(userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverGroupUnsetAdmin(groupSettingsId.value, userId)
    if (ack.ok) await loadGroupSettings()
    return { ok: ack.ok, error: ack.error }
  }
  async function muteGroupMember(userId: number, seconds: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverGroupMute(groupSettingsId.value, userId, seconds)
    if (ack.ok) await loadGroupSettings()
    return { ok: ack.ok, error: ack.error }
  }
  async function addGroupMember(userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverGroupAdd(groupSettingsId.value, userId)
    if (ack.ok) await loadGroupSettings()
    return { ok: ack.ok, error: ack.error }
  }
  async function inviteGroupMember(userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverGroupInvite(groupSettingsId.value, userId)
    return { ok: ack.ok, error: ack.error }
  }
  async function kickGroupMemberUi(userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverKickGroupMember(groupSettingsId.value, userId)
    if (ack.ok) await loadGroupSettings()
    return { ok: ack.ok, error: ack.error }
  }

  /** 设置/清除我在该群的个人昵称 */
  async function setGroupNick(nick: string): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverGroupSetNick(groupSettingsId.value, nick)
    if (ack.ok) await loadGroupSettings()
    return { ok: ack.ok, error: ack.error }
  }

  /** 群主/管理员修改群名 */
  async function renameGroup(name: string): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverGroupRename(groupSettingsId.value, name)
    if (ack.ok) {
      const gid = groupSettingsId.value
      for (const c of conversations.value) {
        if (c.type === 'group' && c.groupId === gid) c.name = name
      }
      for (const g of groups.value) {
        if (g.id === gid) g.name = name
      }
      if (selected.value?.kind === 'group' && selected.value.groupId === gid) {
        selected.value.name = name
      }
      await Promise.all([refreshConversations(), refreshGroups()])
      void loadGroupSettings()
      syncGroupSettingsName()
    }
    return { ok: ack.ok, error: ack.error }
  }

  window.pantry.onGroupMembersUpdated(({ groupId }) => {
    if (groupSettingsOpen.value && groupSettingsId.value === groupId) void loadGroupSettings()
  })

  window.pantry.onGroupNickUpdated(({ groupId }) => {
    if (groupSettingsOpen.value && groupSettingsId.value === groupId) void loadGroupSettings()
  })

  window.pantry.onGroupRenamed(({ groupId, name }) => {
    if (!groupId || !name) return
    // 本地即时补丁：会话标签列表、群列表、当前打开会话顶部名，先上屏再兜底重拉
    for (const c of conversations.value) {
      if (c.type === 'group' && c.groupId === groupId) c.name = name
    }
    for (const g of groups.value) {
      if (g.id === groupId) g.name = name
    }
    if (selected.value?.kind === 'group' && selected.value.groupId === groupId) {
      selected.value.name = name
    }
    void (async () => {
      await Promise.all([refreshConversations(), refreshGroups()])
      if (groupSettingsOpen.value && groupSettingsId.value === groupId) {
        void loadGroupSettings()
        syncGroupSettingsName()
      }
    })()
  })

  window.pantry.onGroupInvite((ev) => {
    notifyRequest('groupInvite', '群邀请', `${ev.from.nick} 邀请你加入群「${ev.groupName}」`)
    void refreshGroupInvites()
    const invId = ev.invitationId ?? 0
    if (!invId) return
    pushRequestPanel({
      kind: 'groupInvite',
      title: '群邀请',
      body: `${ev.from.nick} 邀请你加入群「${ev.groupName}」`,
      fromId: ev.from.userId,
      scope: { kind: 'group', id: ev.groupId },
      buttons: [
        { label: '拒绝', role: 'default', run: () => respondGroupInvite(invId, false) },
        { label: '同意', role: 'primary', run: () => respondGroupInvite(invId, true) }
      ]
    })
  })

  async function transferGroupOwner(userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverGroupTransfer(groupSettingsId.value, userId)
    if (ack.ok) await loadGroupSettings()
    return { ok: ack.ok, error: ack.error }
  }
  async function dissolveGroup(): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverGroupDissolve(groupSettingsId.value)
    if (ack.ok) {
      closeGroupSettings()
      conversations.value = conversations.value.filter((c) => !(c.type === 'group' && c.groupId === groupSettingsId.value))
      void refreshConversations()
    }
    return { ok: ack.ok, error: ack.error }
  }

  // ─── 公司 owner 操作 ───
  async function transferCompanyOwner(companyId: number, userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverCompanyTransfer(companyId, userId)
    if (ack.ok) void refreshCompanies()
    return { ok: ack.ok, error: ack.error }
  }
  async function setCompanyJobEnabled(companyId: number, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverCompanyJobEnabledSet({ companyId, enabled })
    if (ack.ok) void refreshCompanies()
    return { ok: ack.ok, error: ack.error }
  }
  async function dissolveCompany(companyId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverCompanyDissolve(companyId)
    if (ack.ok) {
      companies.value = companies.value.filter((m) => m.company.id !== companyId)
      groups.value = groups.value.filter((g) => g.companyId !== companyId)
      if (activeCompanyId.value === companyId) {
        const rest = companies.value
        if (rest.length) {
          await switchCompany(rest[0].company.id)
          await refreshGroups()
        } else {
          activeCompanyId.value = 0
          departments.value = []
          members.value = []
          groups.value = []
        }
      }
      void refreshCompanies()
      void refreshConversations()
    }
    return { ok: ack.ok, error: ack.error }
  }

  // ─── 服务端事件：组织/好友变化 ───
  window.pantry.onGroupDissolved(({ groupId }) => {
    if (groupSettingsOpen.value && groupSettingsId.value === groupId) closeGroupSettings()
    if (selected.value?.kind === 'group' && selected.value.groupId === groupId) selected.value = null
    conversations.value = conversations.value.filter((c) => !(c.type === 'group' && c.groupId === groupId))
    void refreshConversations()
  })
  window.pantry.onCompanyDissolved(({ companyId }) => {
    companies.value = companies.value.filter((m) => m.company.id !== companyId)
    groups.value = groups.value.filter((g) => g.companyId !== companyId)
    if (activeCompanyId.value === companyId) {
      const rest = companies.value
      if (rest.length) {
        void switchCompany(rest[0].company.id)
        void refreshGroups()
      } else {
        activeCompanyId.value = 0
        departments.value = []
        members.value = []
        groups.value = []
      }
    }
    void refreshCompanies()
    void refreshGroups()
    void refreshConversations()
  })
  window.pantry.onCompanyUpdated(({ companyId }) => {
    void refreshCompanies()
    if (activeCompanyId.value === companyId) {
      void refreshDepartments()
      void refreshMembers()
      void refreshGroups()
      void refreshConversations()
    }
  })
  window.pantry.onCompanyRemoved(({ companyId }) => {
    companies.value = companies.value.filter((m) => m.company.id !== companyId)
    groups.value = groups.value.filter((g) => g.companyId !== companyId)
    if (activeCompanyId.value === companyId) {
      const rest = companies.value
      if (rest.length) {
        void switchCompany(rest[0].company.id)
        void refreshGroups()
      } else {
        activeCompanyId.value = 0
        departments.value = []
        members.value = []
        groups.value = []
      }
    }
    void refreshCompanies()
    void refreshGroups()
    void refreshConversations()
  })
  window.pantry.onCompanyAdded(({ companyId }) => {
    void refreshCompanies()
  })
  window.pantry.onGroupAdded(({ groupId }) => {
    void refreshGroups()
    void refreshConversations()
  })
  window.pantry.onGroupRemoved(({ groupId }) => {
    groups.value = groups.value.filter((g) => g.id !== groupId)
    conversations.value = conversations.value.filter((c) => !(c.type === 'group' && c.groupId === groupId))
    if (selected.value?.kind === 'group' && selected.value.groupId === groupId) selected.value = null
    void refreshConversations()
  })
  window.pantry.onFriendsUpdated(() => {
    void refreshFriends()
  })
  window.pantry.onFriendRequest((raw) => {
    const p = (raw ?? {}) as { requestId?: number; fromId?: number; fromNick?: string; fromName?: string; refresh?: boolean }
    void refreshFriendRequests()
    const who = p.fromNick || p.fromName
    // { refresh: true } 这类仅刷新列表的回包不带发起人，不弹通知
    if (p.fromId == null && !who) return
    notifyRequest('friend', '好友申请', `${who || '对方'} 请求添加你为好友`)
    if (p.requestId != null) {
      const reqId = p.requestId
      pushRequestPanel({
        kind: 'friend',
        title: '好友申请',
        body: `${who || '对方'} 请求添加你为好友`,
        fromId: p.fromId,
        scope: p.fromId != null ? { kind: 'dm', id: p.fromId } : undefined,
        buttons: [
          { label: '拒绝', role: 'default', run: () => respondFriendRequest(reqId, false) },
          { label: '同意', role: 'primary', run: () => respondFriendRequest(reqId, true) }
        ]
      })
    }
  })
  // 收到公司入司邀请（被邀请人）
  window.pantry.onCompanyInviteReceived((d) => {
    const inv = d?.invitation ?? {}
    const who = inv.inviterNick || inv.username || '对方'
    const company = inv.companyName || '公司'
    notifyRequest('companyInvite', '企业邀请', `${who} 邀请你加入「${company}」`)
    void refreshCompanyInvites()
    const invId = Number(inv.id) || 0
    if (!invId) return
    pushRequestPanel({
      kind: 'companyInvite',
      title: '企业邀请',
      body: `${who} 邀请你加入「${company}」`,
      fromId: inv.invitedBy ?? inv.userId,
      scope: { kind: 'company', id: inv.companyId ?? 0 },
      buttons: [
        { label: '拒绝', role: 'default', run: () => respondCompanyInvite(invId, false) },
        { label: '同意', role: 'primary', run: () => respondCompanyInvite(invId, true) }
      ]
    })
  })
  // 收到加入公司申请（公司 owner/管理员）
  window.pantry.onCompanyJoinRequest((d) => {
    const who = d.fromNick || d.fromName || '对方'
    const company = d.companyName || '公司'
    notifyRequest(
      'company',
      '公司加入申请',
      `${who} 申请加入「${company}」`,
      d.companyId != null ? { kind: 'company', id: d.companyId } : undefined,
      d.fromId
    )
    void refreshCompanies()
    if (d.companyId != null && activeCompanyId.value === d.companyId) void refreshMembers()
  })
  // 收到加入群申请（群主/管理员）
  window.pantry.onGroupJoinRequest((d) => {
    const who = d.fromNick || d.fromName || '对方'
    const group = d.groupName || '群聊'
    notifyRequest(
      'group',
      '加群申请',
      `${who} 申请加入群「${group}」`,
      d.groupId != null ? { kind: 'group', id: d.groupId } : undefined,
      d.fromId
    )
    void refreshGroups()
  })
  window.pantry.onUserProfileUpdated(() => {
    void refreshFriends()
    if (activeCompanyId.value) void refreshMembers()
    void refreshConversations()
  })
  // 业务通知（proxy/attendance 审批推送）→ 弹窗 + 消息铃声
  window.pantry.onCompanyNotified((d) => {
    try {
      const p = (d ?? {}) as { title?: string; body?: string; requestId?: number; type?: string; companyId?: number; account?: (ProxyAccountView & { expiresAt?: string }) }
      // 上网申请审批通过：自动创建中间商并接入新账号（凭据不展示到界面）
      if (p.type === 'proxy_request_approved') void ensureAutoProxy(p.account ?? undefined)
      const cid = p.companyId ?? activeCompanyId.value
      // 审批类通知：携带审批卡片深链，点击通知直接跳到对应审批 View 并定位申请单
      const approvalCard = approvalCardOfType(p.type, p.requestId)
      void notifyEvent({
        kind: 'company',
        title: p.title || '业务通知',
        body: p.body || '您有新的审批待处理',
        force: true,
        fromId: cid,
        scope: cid != null ? { kind: 'company', id: cid } : undefined,
        target: approvalCard ? { kind: 'main', approvalCard } : undefined
      })
    } catch (e) { console.error('[app] 业务通知处理失败', e) }
  })
  // 会话已读/置顶他端同步：增量更新指定会话，避免全量刷新覆盖本地新消息未读自增
  window.pantry.onServerConversationsUpdated((d) => {
    const p = (d ?? {}) as { conversationId?: number; unread?: number; pinned?: boolean }
    const id = Number(p.conversationId)
    if (!Number.isInteger(id) || id <= 0) return
    const item = conversations.value.find((c) => c.conversationId === id)
    if (!item) return
    if (typeof p.unread === 'number') item.unread = Math.max(0, p.unread)
    if (typeof p.pinned === 'boolean') {
      item.pinned = p.pinned
      conversations.value.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
    }
  })

  // 已读回执：他端读到某条消息 → 更新本地该会话/当前会话的已读位置，供消息"已读"标记渲染。
  // 位置只前进不后退：乱序/重复回执不会把「已读」打回「未读」。
  const mergeReceipt = (list: ReadReceipt[], userId: number, lastReadMessageId: number | null): void => {
    const uid = Number(userId)
    const i = list.findIndex((r) => r.userId === uid)
    if (i < 0) {
      list.push({ userId: uid, lastReadMessageId: mergeReadPosition(null, lastReadMessageId) })
      return
    }
    list[i]!.lastReadMessageId = mergeReadPosition(list[i]!.lastReadMessageId, lastReadMessageId)
  }
  window.pantry.onServerChatReadReceipt((ev) => {
    const id = Number(ev.conversationId)
    const item = conversations.value.find((c) => c.conversationId === id)
    if (item) {
      if (!Array.isArray(item.readReceipts)) item.readReceipts = []
      mergeReceipt(item.readReceipts, ev.userId, ev.lastReadMessageId)
    }
    if (selected.value && selected.value.conversationId === id) {
      if (!Array.isArray(selected.value.readReceipts)) selected.value.readReceipts = []
      mergeReceipt(selected.value.readReceipts, ev.userId, ev.lastReadMessageId)
    }
  })

  // ─── 计算属性 ───
  const activeCompany = computed(() => {
    const m = companies.value.find((c) => c.company.id === activeCompanyId.value)
    return m ? m.company : null
  })
  const activeRole = computed(() => {
    const m = companies.value.find((c) => c.company.id === activeCompanyId.value)
    return m ? m.role : ''
  })
  const isAdmin = computed(() => activeRole.value === 'owner' || activeRole.value === 'admin')
  const isOwner = computed(() => activeCompany.value?.ownerId === server.state.userId)
  const jobEnabled = computed(() => activeCompany.value?.jobEnabled === true)
  function roleLabel(role: string): string {
    if (role === 'owner' || role === 'admin') return '管理员'
    return '员工'
  }
  const unreadTotal = computed(() => conversations.value.reduce((s, c) => s + c.unread, 0))

  // ─── 数据刷新 ───
  async function refreshCompanies(): Promise<void> {
    const ack = await window.pantry.serverListCompanies()
    companies.value = d<{ companies: CompanyMembership[] }>(ack)?.companies ?? []
  }
  async function refreshDepartments(): Promise<void> {
    if (!activeCompanyId.value) {
      departments.value = []
      return
    }
    const ack = await window.pantry.serverDepartments(activeCompanyId.value)
    departments.value = d<{ departments: Department[] }>(ack)?.departments ?? []
  }
  async function refreshMembers(): Promise<void> {
    if (!activeCompanyId.value) {
      members.value = []
      return
    }
    const ack = await window.pantry.serverMembers(activeCompanyId.value)
    const ms = d<{ members: OrgMember[] }>(ack)?.members ?? []
    members.value = ms
    for (const m of ms) onlineMap.value[m.userId] = !!m.online
  }
  async function refreshGroups(): Promise<void> {
    const ack = await window.pantry.serverListGroups()
    groups.value = d<{ groups: Group[] }>(ack)?.groups ?? []
  }
  async function refreshFriends(): Promise<void> {
    const ack = await window.pantry.serverListFriends()
    friends.value = d<{ friends: FriendItem[] }>(ack)?.friends ?? []
  }
  async function refreshConversations(): Promise<void> {
    const ack = await window.pantry.serverConversations()
    conversations.value = d<{ conversations: ConversationItem[] }>(ack)?.conversations ?? []
    if (selected.value) {
      const cur = conversations.value.find((c) => c.conversationId === selected.value?.conversationId)
      if (cur && selected.value) {
        selected.value.pinned = cur.pinned
        selected.value.name = cur.name
      }
    }
  }

  // ─── 出网代理：本地中间商（无鉴权转发）自动创建并连接，账号密码只用于自动配置，不在界面展示 ───
  type ProxyProtocol = 'http' | 'socks5'
  interface ProxyAccountView {
    host: string
    port: number
    username: string
    password?: string | null
    type?: ProxyProtocol
    httpPort?: number
    socks5Port?: number
    dnsPrimary?: string
    dnsSecondary?: string
    dnsSecure?: boolean
    dnsSecureAddr?: string
  }
  interface ProxyActiveRecord {
    mode: 'proxy' | 'tun'
    host: string
    port: number
    username: string
    password: string
    type?: ProxyProtocol
    httpPort?: number
    socks5Port?: number
    expiresAt?: string
    dnsPrimary?: string
    dnsSecondary?: string
    dnsSecure?: boolean
    dnsSecureAddr?: string
  }

  /** 按连接模式解析出站目标：TUN(sing-box) 固定走 SOCKS5（承载 UDP）；系统代理固定走 HTTP（系统代理不支持 SOCKS5）。 */
  function resolveProxyTarget(acc: ProxyAccountView, mode: 'proxy' | 'tun', expiresAt?: string) {
    const password = acc.password || ''
    const httpPort = acc.httpPort && acc.httpPort > 0 ? acc.httpPort : acc.port
    const socks5Port = acc.socks5Port && acc.socks5Port > 0 ? acc.socks5Port : acc.port
    const dns = {
      dnsPrimary: acc.dnsPrimary || '',
      dnsSecondary: acc.dnsSecondary || '',
      dnsSecure: !!acc.dnsSecure,
      dnsSecureAddr: acc.dnsSecureAddr || '',
    }
    if (mode === 'tun') {
      return { host: acc.host, port: socks5Port, username: acc.username, password, type: 'socks5' as ProxyProtocol, httpPort, socks5Port, expiresAt: expiresAt || '', ...dns }
    }
    return { host: acc.host, port: httpPort, username: acc.username, password, type: 'http' as ProxyProtocol, httpPort, socks5Port, expiresAt: expiresAt || '', ...dns }
  }

  function readStoredProxy(): ProxyActiveRecord | null {
    try {
      const raw = localStorage.getItem('mochi:proxyActive')
      if (!raw) return null
      const info = JSON.parse(raw) as ProxyActiveRecord
      if (!info.host || !info.port) return null
      if (info.expiresAt && new Date(info.expiresAt).getTime() < Date.now()) {
        try { localStorage.removeItem('mochi:proxyActive') } catch { /* ignore */ }
        return null
      }
      return info
    } catch { return null }
  }

  async function applyProxyTarget(target: { host: string; port: number; username: string; password: string; type?: ProxyProtocol; httpPort?: number; socks5Port?: number; expiresAt?: string; dnsPrimary?: string; dnsSecondary?: string; dnsSecure?: boolean; dnsSecureAddr?: string }, mode: 'proxy' | 'tun'): Promise<boolean> {
    // 切到纯代理模式：先停旧 TUN，再清旧系统代理。
    // 切到 TUN 全局接管：先清掉残留的系统代理与本地中间商，避免旧系统代理指向已回收端口；
    // TUN 是否已在运行（复用/沿用）由主进程归属判断决定。
    if (mode === 'proxy') {
      await window.pantry.tunProxyClear()
      await window.pantry.systemProxyClear(toPlain({ host: target.host, port: target.port }))
    } else {
      await window.pantry.systemProxyClear(toPlain({ host: target.host, port: target.port }))
    }
    const ack = mode === 'tun'
      ? await window.pantry.tunProxySet(toPlain(target))
      : await window.pantry.systemProxySet(toPlain(target))
    if (ack.ok) {
      try {
        localStorage.setItem('mochi:proxyActive', JSON.stringify({ mode, host: target.host, port: target.port, username: target.username, password: target.password, type: target.type, httpPort: target.httpPort, socks5Port: target.socks5Port, expiresAt: target.expiresAt || '', dnsPrimary: target.dnsPrimary, dnsSecondary: target.dnsSecondary, dnsSecure: target.dnsSecure, dnsSecureAddr: target.dnsSecureAddr }))
      } catch { /* ignore */ }
      console.log('[proxy] 中间商代理已自动连接', target.host + ':' + target.port)
      return true
    }
    console.error('[proxy] 自动连接失败', ack.error)
    return false
  }

  /** 自动创建本地中间商并接入本人已开通且未过期的代理账号；凭据不展示到界面。
   *  有效期以服务端最新 expiresAt 为准（续期叠加后时间顺延，本地缓存可能滞后）；
   *  通知随附账号凭据时直接接入，否则回拉列表；离线时用本地未过期记录兜底重连。 */
  async function ensureAutoProxy(hint?: ProxyAccountView & { expiresAt?: string }): Promise<void> {
    if (!activeCompanyId.value) return
    // 0) 审批通知随附账号凭据：直接写入本地中间商并接入，无需再回拉列表
    if (hint && hint.host && hint.port) {
      await applyProxyTarget(resolveProxyTarget(hint, 'proxy', hint.expiresAt), 'proxy')
      return
    }
    // 1) 优先拉服务端本人申请，找 approved 未过期账号自动接入（含续期叠加后的最新到期时间）
    const ack = await window.pantry.serverProxyList({ companyId: activeCompanyId.value, mine: true })
    if (ack.ok) {
      const reqs = (ack.data as { requests?: Array<{ status: string; expiresAt?: string; account?: ProxyAccountView | null }> } | undefined)?.requests ?? []
      for (const r of reqs) {
        if (r.status !== 'approved' || !r.account) continue
        const acc = r.account
        if (!acc.host || !acc.port) continue
        if (r.expiresAt && new Date(r.expiresAt).getTime() < Date.now()) continue
        await applyProxyTarget(resolveProxyTarget(acc, 'proxy', r.expiresAt), 'proxy')
        return
      }
      return
    }
    // 2) 离线兜底：本地已有未过期记录才重连
    const saved = readStoredProxy()
    if (saved) {
      await applyProxyTarget(saved, saved.mode === 'tun' ? 'tun' : 'proxy')
      return
    }
  }

  /** 已连接状态下切换连接模式（纯代理 ↔ TUN）：复用本地已存凭据，按目标模式重选端口与协议，走同一套归属判断/创建流程。 */
  async function switchProxyMode(mode: 'proxy' | 'tun'): Promise<boolean> {
    const saved = readStoredProxy()
    if (!saved) return false
    const tun = mode === 'tun'
    const port = tun
      ? (saved.socks5Port && saved.socks5Port > 0 ? saved.socks5Port : saved.port)
      : (saved.httpPort && saved.httpPort > 0 ? saved.httpPort : saved.port)
    const target = {
      host: saved.host,
      port,
      username: saved.username || '',
      password: saved.password || '',
      type: (tun ? 'socks5' : 'http') as ProxyProtocol,
      httpPort: saved.httpPort,
      socks5Port: saved.socks5Port,
      expiresAt: saved.expiresAt,
      dnsPrimary: saved.dnsPrimary,
      dnsSecondary: saved.dnsSecondary,
      dnsSecure: saved.dnsSecure,
      dnsSecureAddr: saved.dnsSecureAddr,
    }
    return applyProxyTarget(target, mode)
  }

  async function bootstrap(): Promise<void> {
    loading.value = true
    try {
      await loadNotifyCfg() // 通知/免打扰设置随启动一起载入，消息到达前就绪
      await refreshCompanies()
      if (companies.value.length === 0) {
        await Promise.all([refreshGroups(), refreshFriends(), refreshConversations(), refreshGroupInvites(), refreshCompanyInvites()])
        ready.value = true
        return
      }
      const saved = server.state.activeCompanyId
      const first = companies.value.some((c) => c.company.id === saved) ? saved : companies.value[0].company.id
      await switchCompany(first)
      await Promise.all([refreshGroups(), refreshFriends(), refreshConversations(), refreshGroupInvites(), refreshCompanyInvites()])
      ready.value = true
      // 启动兜底：先清掉上次异常退出残留的 TUN 进程/网卡，再按已开通账号模式接入；无账号记录时也不留孤儿网卡。
      await window.pantry.tunProxyClear().catch(() => {})
      // 启动后自动创建本地中间商并接入本人已开通且未过期的代理账号（凭据不落地到界面）
      void ensureAutoProxy()
      // 启动 1h 循环提醒：定时复查仍 pending 的审批，重新弹业务通知
      startReminder(async () => {
        try {
          if (!activeCompanyId.value) return
          // 重新拉 proxy 待审批 + attendance 收到审批 pending
          const [pAck, aAck] = await Promise.all([
            window.pantry.serverProxyList({ companyId: activeCompanyId.value, mine: false }),
            window.pantry.serverAttendanceReceived({ companyId: activeCompanyId.value })
          ])
          const stillPending = new Set<string>()
          if (pAck.ok) {
            for (const r of ((pAck.data as { requests?: any[] })?.requests ?? [])) {
              if (r.status === 'pending') stillPending.add('proxy:' + r.id)
            }
          }
          if (aAck.ok) {
            for (const r of (((aAck.data as any)?.pending) ?? [])) {
              stillPending.add('att:' + r.id)
            }
          }
          // 对仍在 pendingIds 且仍 pending 的项重新弹通知
          for (const key of pendingIds.value) {
            if (stillPending.has(key)) {
              await notifyEvent({
                kind: 'company',
                title: '业务提醒',
                body: '您有审批待处理已超过 1 小时，请尽快处理',
                force: true,
                fromId: activeCompanyId.value ?? undefined,
                scope: activeCompanyId.value != null ? { kind: 'company', id: activeCompanyId.value } : undefined
              })
              break // 一轮只弹一次，避免刷屏
            }
          }
        } catch (e) { console.error('[reminder] 复查异常', e) }
      }, REMINDER_HOUR)
    } finally {
      loading.value = false
    }
  }
  async function switchCompany(companyId: number): Promise<void> {
    activeCompanyId.value = companyId
    server.setActiveCompany(companyId)
    await Promise.all([refreshDepartments(), refreshMembers()])
  }

  // ─── 公司操作 ───
  async function createCompany(name: string, code?: string): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverCreateCompany(name, code)
    if (ack.ok) {
      await refreshCompanies()
      const c = d<{ company: CompanyMembership['company'] }>(ack)?.company
      if (c?.id) {
        await switchCompany(c.id)
        await refreshGroups()
      }
    }
    return { ok: ack.ok, error: ack.error }
  }
  async function joinCompany(code: string): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverJoinCompany(code)
    if (ack.ok) {
      await refreshCompanies()
      const c = d<{ company: CompanyMembership['company'] }>(ack)?.company
      if (c?.id && activeCompanyId.value !== c.id) await switchCompany(c.id)
    }
    return { ok: ack.ok, error: ack.error }
  }
  async function leaveCompany(companyId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverLeaveCompany(companyId)
    if (ack.ok) {
      await refreshCompanies()
      groups.value = groups.value.filter((g) => g.companyId !== companyId)
      if (activeCompanyId.value === companyId) {
        if (companies.value.length) {
          await switchCompany(companies.value[0].company.id)
          await refreshGroups()
        } else {
          activeCompanyId.value = 0
          departments.value = []
          members.value = []
          groups.value = []
        }
      }
    }
    return { ok: ack.ok, error: ack.error }
  }
  async function setMemberRole(userId: number, role: string): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverSetCompanyRole(activeCompanyId.value, userId, role as 'owner' | 'admin' | 'member')
    if (ack.ok) await refreshMembers()
    return { ok: ack.ok, error: ack.error }
  }
  async function kickMember(userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverKickCompanyMember(activeCompanyId.value, userId)
    if (ack.ok) await refreshMembers()
    return { ok: ack.ok, error: ack.error }
  }
  async function searchUsers(keyword: string): Promise<Array<{ id: number; username: string; nick?: string; avatar?: string }>> {
    const ack = await window.pantry.serverSearchUsers(keyword)
    return d<{ users: Array<{ id: number; username: string; nick?: string; avatar?: string }> }>(ack)?.users ?? []
  }
  type HolidayItem = { id: number; date: string; name: string; type: string; createdAt: string }
  async function fetchHolidays(year?: number): Promise<HolidayItem[]> {
    const ack = await window.pantry.serverHolidays(year)
    return d<{ holidays: HolidayItem[] }>(ack)?.holidays ?? []
  }
  async function addHoliday(date: string, name: string, type: 'legal' | 'workday' | 'custom'): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverHolidayAdd(date, name, type)
    return { ok: ack.ok, error: ack.error }
  }
  async function removeHoliday(date: string): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverHolidayRemove(date)
    return { ok: ack.ok, error: ack.error }
  }
  async function addHolidays(items: Array<{ date: string; name: string; type: 'legal' | 'workday' | 'custom' }>): Promise<{ ok: boolean; error?: string; added?: number }> {
    const ack = await window.pantry.serverHolidayAddMany(items)
    const data = d<{ added: number }>(ack)
    return { ok: ack.ok, error: ack.error, added: data?.added }
  }
  async function removeHolidays(dates: string[]): Promise<{ ok: boolean; error?: string; removed?: number }> {
    const ack = await window.pantry.serverHolidayRemoveMany(dates)
    const data = d<{ removed: number }>(ack)
    return { ok: ack.ok, error: ack.error, removed: data?.removed }
  }
  async function resetHolidays(): Promise<{ ok: boolean; error?: string; count?: number }> {
    const ack = await window.pantry.serverHolidayReset()
    const data = d<{ count: number }>(ack)
    return { ok: ack.ok, error: ack.error, count: data?.count }
  }

  // ─── 任务流程系统 ───
  type TaskStatusStr = 'created' | 'in_progress' | 'completed' | 'pending_extension' | 'extended' | 'overdue'
  type TaskProject = { id: number; companyId: number; name: string; pmId: number; createdAt: string }
  type TaskProjectMember = { projectId: number; userId: number; role: string; joinedAt: string }
  type TaskItem = { id: number; companyId: number; projectId: number | null; title: string; description: string; startTime: string; dueTime: string; completedTime: string | null; status: TaskStatusStr; isOverdue: boolean; reminderYellow: number; reminderRed: number; images: string[]; createdBy: number; createdAt: string; updatedAt: string }
  type TaskAssignment = { id: number; taskId: number; userId: number; content: string; status: 'created' | 'in_progress' | 'completed'; completedAt: string | null; username?: string; nick?: string; avatar?: string }
  type TaskAttachment = { kind: 'image' | 'video' | 'audio' | 'folder' | 'file'; url: string; name: string }
  type TaskComment = { id: number; taskId: number; userId: number; content: string; attachments: TaskAttachment[]; createdAt: string; username?: string; nick?: string; avatar?: string }
  type TaskIssue = { id: number; taskId: number; userId: number; title: string; content: string; status: 'open' | 'resolved'; resolvedAt: string | null; createdAt: string; username?: string; nick?: string; avatar?: string }
  type TaskExtension = { id: number; taskId: number; userId: number; requestedDueTime: string; reason: string; status: 'pending' | 'approved' | 'rejected'; decidedBy: number | null; decidedAt: string | null; createdAt: string; username?: string; nick?: string }
  type TaskLog = { id: number; taskId: number; userId: number; fromStatus: string; toStatus: TaskStatusStr; note: string; createdAt: string; username?: string; nick?: string }
  type TaskDetail = { task: TaskItem; assignments: TaskAssignment[]; comments: TaskComment[]; issues: TaskIssue[]; extensions: TaskExtension[]; logs: TaskLog[] }
  async function fetchProjects(): Promise<TaskProject[]> {
    const ack = await window.pantry.serverTaskListProjects(activeCompanyId.value)
    return d<{ projects: TaskProject[] }>(ack)?.projects ?? []
  }
  async function createProject(name: string): Promise<{ ok: boolean; error?: string; project?: TaskProject }> {
    const ack = await window.pantry.serverTaskCreateProject(activeCompanyId.value, name)
    return { ok: ack.ok, error: ack.error, project: d<{ project: TaskProject }>(ack)?.project }
  }
  async function deleteProject(projectId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverTaskDeleteProject(activeCompanyId.value, projectId)
    return { ok: ack.ok, error: ack.error }
  }
  async function setProjectRole(projectId: number, userId: number, role: string): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverTaskSetProjectRole(activeCompanyId.value, projectId, userId, role)
    return { ok: ack.ok, error: ack.error }
  }
  async function projectMembers(projectId: number): Promise<TaskProjectMember[]> {
    const ack = await window.pantry.serverTaskProjectMembers(projectId)
    return d<{ members: TaskProjectMember[] }>(ack)?.members ?? []
  }
  async function fetchTasks(projectId?: number): Promise<TaskItem[]> {
    const ack = await window.pantry.serverTaskList(activeCompanyId.value, projectId)
    return d<{ tasks: TaskItem[] }>(ack)?.tasks ?? []
  }
  async function fetchTaskDetail(taskId: number): Promise<TaskDetail | null> {
    const ack = await window.pantry.serverTaskDetail(taskId)
    return d<{ detail: TaskDetail }>(ack)?.detail ?? null
  }
  async function createTask(input: { companyId?: number; projectId?: number; title: string; description?: string; startTime: string; dueTime: string; images?: string[]; assignments?: Array<{ userId: number; content: string }> }): Promise<{ ok: boolean; error?: string; task?: TaskItem }> {
    const payload = {
      companyId: Number(input.companyId ?? activeCompanyId.value) || 0,
      projectId: input.projectId && input.projectId > 0 ? Number(input.projectId) : null,
      title: String(input.title ?? ''),
      description: String(input.description ?? ''),
      startTime: String(input.startTime ?? ''),
      dueTime: String(input.dueTime ?? ''),
      images: Array.isArray(input.images) ? input.images.map((x) => String(x)).slice(0, 9) : [],
      assignments: Array.isArray(input.assignments)
        ? input.assignments.map((a) => ({ userId: Number(a?.userId) || 0, content: String(a?.content ?? '') }))
        : []
    }
    const ack = await window.pantry.serverTaskCreate(payload)
    return { ok: ack.ok, error: ack.error, task: d<{ task: TaskItem }>(ack)?.task }
  }
  async function updateTask(input: { taskId: number; title?: string; description?: string; startTime?: string; dueTime?: string; images?: string[] }): Promise<{ ok: boolean; error?: string; task?: TaskItem }> {
    const ack = await window.pantry.serverTaskUpdate({ taskId: input.taskId, title: input.title, description: input.description, startTime: input.startTime, dueTime: input.dueTime, images: input.images })
    return { ok: ack.ok, error: ack.error, task: d<{ task: TaskItem }>(ack)?.task }
  }
  async function deleteTask(taskId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverTaskDelete(taskId)
    return { ok: ack.ok, error: ack.error }
  }
  async function setTaskStatus(taskId: number, status: TaskStatusStr, note: string): Promise<{ ok: boolean; error?: string; task?: TaskItem }> {
    const ack = await window.pantry.serverTaskSetStatus(taskId, status, note)
    return { ok: ack.ok, error: ack.error, task: d<{ task: TaskItem }>(ack)?.task }
  }
  async function setTaskReminder(taskId: number, reminderYellow: number, reminderRed: number): Promise<{ ok: boolean; error?: string; task?: TaskItem }> {
    const ack = await window.pantry.serverTaskSetReminder(taskId, reminderYellow, reminderRed)
    return { ok: ack.ok, error: ack.error, task: d<{ task: TaskItem }>(ack)?.task }
  }
  async function addAssignment(taskId: number, userId: number, content: string): Promise<{ ok: boolean; error?: string; assignment?: TaskAssignment }> {
    const ack = await window.pantry.serverTaskAddAssignment(taskId, userId, content)
    return { ok: ack.ok, error: ack.error, assignment: d<{ assignment: TaskAssignment }>(ack)?.assignment }
  }
  async function removeAssignment(id: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverTaskRemoveAssignment(id)
    return { ok: ack.ok, error: ack.error }
  }
  async function setAssignmentStatus(id: number, status: 'created' | 'in_progress' | 'completed'): Promise<{ ok: boolean; error?: string; assignment?: TaskAssignment }> {
    const ack = await window.pantry.serverTaskSetAssignmentStatus(id, status)
    return { ok: ack.ok, error: ack.error, assignment: d<{ assignment: TaskAssignment }>(ack)?.assignment }
  }
  async function addTaskComment(taskId: number, content: string, attachments?: TaskAttachment[]): Promise<{ ok: boolean; error?: string; comment?: TaskComment }> {
    const ack = await window.pantry.serverTaskComment(taskId, content, (attachments ?? []).map((a) => ({ kind: a.kind, url: a.url, name: a.name })))
    return { ok: ack.ok, error: ack.error, comment: d<{ comment: TaskComment }>(ack)?.comment }
  }
  async function addTaskIssue(taskId: number, title: string, content: string): Promise<{ ok: boolean; error?: string; issue?: TaskIssue }> {
    const ack = await window.pantry.serverTaskAddIssue(taskId, title, content)
    return { ok: ack.ok, error: ack.error, issue: d<{ issue: TaskIssue }>(ack)?.issue }
  }
  async function resolveTaskIssue(issueId: number): Promise<{ ok: boolean; error?: string; issue?: TaskIssue }> {
    const ack = await window.pantry.serverTaskResolveIssue(issueId)
    return { ok: ack.ok, error: ack.error, issue: d<{ issue: TaskIssue }>(ack)?.issue }
  }
  async function requestExtension(taskId: number, requestedDueTime: string, reason: string): Promise<{ ok: boolean; error?: string; extension?: TaskExtension }> {
    const ack = await window.pantry.serverTaskRequestExtension(taskId, requestedDueTime, reason)
    return { ok: ack.ok, error: ack.error, extension: d<{ extension: TaskExtension }>(ack)?.extension }
  }
  async function decideExtension(taskId: number, extensionId: number, approved: boolean): Promise<{ ok: boolean; error?: string; extension?: TaskExtension }> {
    const ack = await window.pantry.serverTaskDecideExtension(activeCompanyId.value, taskId, extensionId, approved)
    return { ok: ack.ok, error: ack.error, extension: d<{ extension: TaskExtension }>(ack)?.extension }
  }

  // ─── TAPD 项目管理 ───
  type ReqCategory = 'uncategorized' | 'product' | 'tech'
  type ReqPriority = 'nth' | 'middle' | 'high'
  type ReqStatus = 'planning' | 'in_progress' | 'done' | 'closed'
  type RequirementItem = { id: number; companyId: number; projectId: number | null; code: string; title: string; description: string; category: ReqCategory; priority: ReqPriority; status: ReqStatus; handlerId: number | null; creatorId: number; startTime: string; dueTime: string; completedTime: string | null; linkedTaskIds: number[]; createdAt: string; updatedAt: string; handlerName?: string; creatorName?: string }
  type BugSeverityStr = 'minor' | 'normal' | 'major' | 'critical'
  type BugPriorityStr = 'low' | 'middle' | 'high'
  type BugStatusStr = 'pending' | 'processing' | 'verified' | 'closed'
  type BugItem = { id: number; companyId: number; projectId: number | null; requirementId: number | null; code: string; title: string; description: string; severity: BugSeverityStr; priority: BugPriorityStr; status: BugStatusStr; handlerId: number | null; creatorId: number; foundVersion: string; createdAt: string; updatedAt: string; handlerName?: string; creatorName?: string }
  type PlanItem = { id: number; companyId: number; projectId: number | null; name: string; description: string; startTime: string; dueTime: string; status: string; creatorId: number; createdAt: string; updatedAt: string }
  type DocItem = { id: number; companyId: number; projectId: number | null; title: string; content: string; creatorId: number; createdAt: string; updatedAt: string }
  type WikiItem = DocItem
  type DashboardItem = { newRequirement30d: number; overdueRequirement: number; bugResolveRate: number; unresolvedBug: number; requirementByStatus: Record<string, number>; bugBySeverity: Record<string, number> }
  type MemberTrackItem = { userId: number; nick: string; username: string; total: number; completed: number; inProgress: number; overdue: number }

  async function fetchRequirements(projectId?: number): Promise<RequirementItem[]> {
    const ack = await window.pantry.serverReqList(activeCompanyId.value, projectId)
    return d<{ requirements: RequirementItem[] }>(ack)?.requirements ?? []
  }
  async function createRequirement(input: { projectId?: number; title: string; description?: string; category?: string; priority?: string; handlerId?: number; startTime: string; dueTime: string; taskIds?: number[] }): Promise<{ ok: boolean; error?: string; requirement?: RequirementItem }> {
    const ack = await window.pantry.serverReqCreate({ companyId: activeCompanyId.value, projectId: input.projectId && input.projectId > 0 ? Number(input.projectId) : null, title: String(input.title ?? ''), description: String(input.description ?? ''), category: String(input.category ?? ''), priority: String(input.priority ?? ''), handlerId: Number(input.handlerId ?? 0) || null, startTime: String(input.startTime ?? ''), dueTime: String(input.dueTime ?? ''), taskIds: Array.isArray(input.taskIds) ? input.taskIds.map((x) => Number(x)) : [] })
    return { ok: ack.ok, error: ack.error, requirement: d<{ requirement: RequirementItem }>(ack)?.requirement }
  }
  async function updateRequirement(input: { id: number; title?: string; description?: string; category?: string; priority?: string; handlerId?: number | null; startTime?: string; dueTime?: string }): Promise<{ ok: boolean; error?: string; requirement?: RequirementItem }> {
    const ack = await window.pantry.serverReqUpdate({ id: input.id, title: input.title, description: input.description, category: input.category, priority: input.priority, handlerId: input.handlerId, startTime: input.startTime, dueTime: input.dueTime })
    return { ok: ack.ok, error: ack.error, requirement: d<{ requirement: RequirementItem }>(ack)?.requirement }
  }
  async function setRequirementStatus(id: number, status: ReqStatus): Promise<{ ok: boolean; error?: string; requirement?: RequirementItem }> {
    const ack = await window.pantry.serverReqStatus(id, status)
    return { ok: ack.ok, error: ack.error, requirement: d<{ requirement: RequirementItem }>(ack)?.requirement }
  }
  async function deleteRequirement(id: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverReqDelete(id)
    return { ok: ack.ok, error: ack.error }
  }
  async function linkRequirementTasks(id: number, taskIds: number[]): Promise<{ ok: boolean; error?: string; linkedTaskIds?: number[] }> {
    const ack = await window.pantry.serverReqLinkTasks(id, taskIds)
    return { ok: ack.ok, error: ack.error, linkedTaskIds: d<{ linkedTaskIds: number[] }>(ack)?.linkedTaskIds }
  }

  async function fetchBugs(projectId?: number): Promise<BugItem[]> {
    const ack = await window.pantry.serverBugList(activeCompanyId.value, projectId)
    return d<{ bugs: BugItem[] }>(ack)?.bugs ?? []
  }
  async function createBug(input: { projectId?: number; requirementId?: number; title: string; description?: string; severity?: string; priority?: string; handlerId?: number; foundVersion?: string }): Promise<{ ok: boolean; error?: string; bug?: BugItem }> {
    const ack = await window.pantry.serverBugCreate({ companyId: activeCompanyId.value, projectId: input.projectId && input.projectId > 0 ? Number(input.projectId) : null, requirementId: input.requirementId && input.requirementId > 0 ? Number(input.requirementId) : null, title: String(input.title ?? ''), description: String(input.description ?? ''), severity: String(input.severity ?? ''), priority: String(input.priority ?? ''), handlerId: Number(input.handlerId ?? 0) || null, foundVersion: String(input.foundVersion ?? '') })
    return { ok: ack.ok, error: ack.error, bug: d<{ bug: BugItem }>(ack)?.bug }
  }
  async function updateBug(input: { id: number; title?: string; description?: string; severity?: string; priority?: string; handlerId?: number | null; foundVersion?: string }): Promise<{ ok: boolean; error?: string; bug?: BugItem }> {
    const ack = await window.pantry.serverBugUpdate({ id: input.id, title: input.title, description: input.description, severity: input.severity, priority: input.priority, handlerId: input.handlerId, foundVersion: input.foundVersion })
    return { ok: ack.ok, error: ack.error, bug: d<{ bug: BugItem }>(ack)?.bug }
  }
  async function setBugStatus(id: number, status: BugStatusStr): Promise<{ ok: boolean; error?: string; bug?: BugItem }> {
    const ack = await window.pantry.serverBugStatus(id, status)
    return { ok: ack.ok, error: ack.error, bug: d<{ bug: BugItem }>(ack)?.bug }
  }
  async function deleteBug(id: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverBugDelete(id)
    return { ok: ack.ok, error: ack.error }
  }

  async function fetchPlans(projectId?: number): Promise<PlanItem[]> {
    const ack = await window.pantry.serverPlanList(activeCompanyId.value, projectId)
    return d<{ plans: PlanItem[] }>(ack)?.plans ?? []
  }
  async function createPlan(input: { projectId?: number; name: string; description?: string; startTime: string; dueTime: string }): Promise<{ ok: boolean; error?: string; plan?: PlanItem }> {
    const ack = await window.pantry.serverPlanCreate({ companyId: activeCompanyId.value, projectId: input.projectId && input.projectId > 0 ? Number(input.projectId) : null, name: String(input.name ?? ''), description: String(input.description ?? ''), startTime: String(input.startTime ?? ''), dueTime: String(input.dueTime ?? '') })
    return { ok: ack.ok, error: ack.error, plan: d<{ plan: PlanItem }>(ack)?.plan }
  }
  async function updatePlan(input: { id: number; name?: string; description?: string; startTime?: string; dueTime?: string; status?: string }): Promise<{ ok: boolean; error?: string; plan?: PlanItem }> {
    const ack = await window.pantry.serverPlanUpdate({ id: input.id, name: input.name, description: input.description, startTime: input.startTime, dueTime: input.dueTime, status: input.status })
    return { ok: ack.ok, error: ack.error, plan: d<{ plan: PlanItem }>(ack)?.plan }
  }
  async function deletePlan(id: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverPlanDelete(id)
    return { ok: ack.ok, error: ack.error }
  }

  async function fetchDocs(projectId?: number): Promise<DocItem[]> {
    const ack = await window.pantry.serverDocList(activeCompanyId.value, projectId)
    return d<{ docs: DocItem[] }>(ack)?.docs ?? []
  }
  async function createDoc(input: { projectId?: number; title: string; content?: string }): Promise<{ ok: boolean; error?: string; doc?: DocItem }> {
    const ack = await window.pantry.serverDocCreate({ companyId: activeCompanyId.value, projectId: input.projectId && input.projectId > 0 ? Number(input.projectId) : null, title: String(input.title ?? ''), content: String(input.content ?? '') })
    return { ok: ack.ok, error: ack.error, doc: d<{ doc: DocItem }>(ack)?.doc }
  }
  async function updateDoc(input: { id: number; title?: string; content?: string }): Promise<{ ok: boolean; error?: string; doc?: DocItem }> {
    const ack = await window.pantry.serverDocUpdate({ id: input.id, title: input.title, content: input.content })
    return { ok: ack.ok, error: ack.error, doc: d<{ doc: DocItem }>(ack)?.doc }
  }
  async function deleteDoc(id: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverDocDelete(id)
    return { ok: ack.ok, error: ack.error }
  }

  async function fetchWiki(projectId?: number): Promise<WikiItem[]> {
    const ack = await window.pantry.serverWikiList(activeCompanyId.value, projectId)
    return d<{ pages: WikiItem[] }>(ack)?.pages ?? []
  }
  async function createWiki(input: { projectId?: number; title: string; content?: string }): Promise<{ ok: boolean; error?: string; page?: WikiItem }> {
    const ack = await window.pantry.serverWikiCreate({ companyId: activeCompanyId.value, projectId: input.projectId && input.projectId > 0 ? Number(input.projectId) : null, title: String(input.title ?? ''), content: String(input.content ?? '') })
    return { ok: ack.ok, error: ack.error, page: d<{ page: WikiItem }>(ack)?.page }
  }
  async function updateWiki(input: { id: number; title?: string; content?: string }): Promise<{ ok: boolean; error?: string; page?: WikiItem }> {
    const ack = await window.pantry.serverWikiUpdate({ id: input.id, title: input.title, content: input.content })
    return { ok: ack.ok, error: ack.error, page: d<{ page: WikiItem }>(ack)?.page }
  }
  async function deleteWiki(id: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverWikiDelete(id)
    return { ok: ack.ok, error: ack.error }
  }

  async function fetchDashboard(projectId?: number): Promise<DashboardItem | null> {
    const ack = await window.pantry.serverPmDashboard(activeCompanyId.value, projectId)
    return d<{ stats: DashboardItem }>(ack)?.stats ?? null
  }
  async function fetchMemberTracking(projectId?: number): Promise<MemberTrackItem[]> {
    const ack = await window.pantry.serverPmMemberTracking(activeCompanyId.value, projectId)
    return d<{ members: MemberTrackItem[] }>(ack)?.members ?? []
  }
  async function addCompanyMember(target: number | string, departmentId?: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverAddCompanyMember(activeCompanyId.value, target, departmentId ?? undefined)
    if (ack.ok) await refreshMembers()
    return { ok: ack.ok, error: ack.error }
  }
  async function deleteDepartment(departmentId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverDeleteDepartment(activeCompanyId.value, departmentId)
    if (ack.ok) await refreshDepartments()
    return { ok: ack.ok, error: ack.error }
  }
  async function loadDepartmentMembers(departmentId: number): Promise<OrgMember[]> {
    const ack = await window.pantry.serverDepartmentMembers(departmentId)
    return d<{ members: OrgMember[] }>(ack)?.members ?? []
  }
  async function createDepartment(name: string, parentId?: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverCreateDepartment(activeCompanyId.value, name, parentId)
    if (ack.ok) await refreshDepartments()
    return { ok: ack.ok, error: ack.error }
  }
  async function assignToDepartment(departmentId: number, userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverAssignDepartment(departmentId, userId)
    if (ack.ok) {
      await refreshDepartments()
      await refreshMembers()
    }
    return { ok: ack.ok, error: ack.error }
  }
  async function removeFromDepartment(departmentId: number, userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverRemoveDepartmentMember(departmentId, userId)
    if (ack.ok) {
      await refreshDepartments()
      await refreshMembers()
    }
    return { ok: ack.ok, error: ack.error }
  }

  // ─── 群操作 ───
  async function createGroup(name: string, departmentId?: number, memberIds?: number[]): Promise<{ ok: boolean; error?: string; groupId?: number }> {
    const ack = await window.pantry.serverCreateGroup(activeCompanyId.value, name, departmentId)
    const g = d<{ group: Group }>(ack)?.group
    if (ack.ok) {
      // 批量拉人入群
      if (g?.id && memberIds?.length) {
        for (const uid of memberIds) {
          try { await window.pantry.serverGroupAdd(g.id, uid) } catch { /* 逐个失败不阻断 */ }
        }
      }
      await refreshGroups()
      await refreshConversations()
      if (g?.id) await openGroup(g.id, g.name)
    }
    return { ok: ack.ok, error: ack.error, groupId: g?.id }
  }
  async function joinGroup(code: string): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverJoinGroup(code)
    const g = d<{ group: Group }>(ack)?.group
    if (ack.ok) {
      await refreshGroups()
      await refreshConversations()
      if (g?.id) await openGroup(g.id, g.name)
    }
    return { ok: ack.ok, error: ack.error }
  }
  async function leaveGroup(groupId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverLeaveGroup(groupId)
    if (ack.ok) {
      await refreshGroups()
      await refreshConversations()
      if (selected.value?.groupId === groupId) {
        selected.value = null
        messages.value = []
      }
    }
    return { ok: ack.ok, error: ack.error }
  }
  async function kickGroupMember(groupId: number, userId: number): Promise<{ ok: boolean; error?: string }> {
    return window.pantry.serverKickGroupMember(groupId, userId)
  }

  // ─── 好友 ───
  async function addFriend(userId: number): Promise<{ ok: boolean; error?: string; direct?: boolean }> {
    const ack = await window.pantry.serverAddFriend(userId)
    const direct = Boolean((ack.data as { direct?: boolean })?.direct)
    if (ack.ok && direct) await refreshFriends()
    return { ok: ack.ok, error: ack.error, direct }
  }
  async function removeFriend(userId: number): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverRemoveFriend(userId)
    if (ack.ok) await refreshFriends()
    return { ok: ack.ok, error: ack.error }
  }

  // 好友申请
  const friendRequests = ref<FriendRequestItem[]>([])
  async function refreshFriendRequests(): Promise<void> {
    const ack = await window.pantry.serverFriendRequests()
    friendRequests.value = d<{ requests: FriendRequestItem[] }>(ack)?.requests ?? []
  }

  // 待处理群邀请
  const groupInvites = ref<GroupInvitation[]>([])
  async function refreshGroupInvites(): Promise<void> {
    const ack = await window.pantry.serverGroupMyInvites()
    groupInvites.value = d<{ invites: GroupInvitation[] }>(ack)?.invites ?? []
  }

  // 待处理公司邀请
  const companyInvites = ref<CompanyInvitation[]>([])
  async function refreshCompanyInvites(): Promise<void> {
    const ack = await window.pantry.serverCompanyMyInvites()
    companyInvites.value = d<{ invitations: CompanyInvitation[] }>(ack)?.invitations ?? []
  }
  async function respondCompanyInvite(invitationId: number, accept: boolean): Promise<{ ok: boolean; error?: string }> {
    const ack = accept
      ? await window.pantry.serverCompanyAcceptInvite(invitationId)
      : await window.pantry.serverCompanyDeclineInvite(invitationId)
    if (ack.ok) {
      await refreshCompanyInvites()
      if (accept) await refreshCompanies()
    }
    return { ok: ack.ok, error: ack.error }
  }

  // ─── 申请/邀请提醒（系统通知 + 应用内卡片） ───
  /** 申请/邀请到达：系统通知 + 消息提示音；应用内卡片由后续带按钮的面板条目承接 */
  function notifyRequest(kind: RequestAlertKind, title: string, body: string, scope?: NotifyScope, fromId?: number): void {
    void notifyEvent({ kind: 'message', title, body, force: true, panel: false, scope, fromId, target: { kind: 'main' } })
  }

  // ─── 通用请求面板（委托管理器统一队列） ───
  const currentPanel = computed(() => currentNotify.value)
  function pushRequestPanel(item: Omit<RequestPanelItem, 'id'>): void {
    pushNotify({
      kind: 'message',
      title: item.title,
      body: item.body,
      fromId: item.fromId,
      scope: item.scope,
      force: true,
      target: { kind: 'main' },
      buttons: item.buttons.map((b): NotifyButton => ({ text: b.label, role: b.role, onClick: b.run }))
    })
  }
  function resolveRequestPanel(id: number, buttonIndex: number): void {
    resolveNotify(id, buttonIndex)
  }
  async function respondFriendRequest(requestId: number, accept: boolean): Promise<{ ok: boolean; error?: string }> {
    const ack = await window.pantry.serverFriendRespond(requestId, accept)
    if (ack.ok) {
      await refreshFriendRequests()
      if (accept) await refreshFriends()
    }
    return { ok: ack.ok, error: ack.error }
  }

  async function respondGroupInvite(invitationId: number, accept: boolean): Promise<{ ok: boolean; error?: string }> {
    const ack = accept
      ? await window.pantry.serverGroupAcceptInvite(invitationId)
      : await window.pantry.serverGroupDeclineInvite(invitationId)
    if (ack.ok) {
      await refreshGroupInvites()
      if (accept) {
        await refreshGroups()
        await refreshConversations()
      }
    }
    return { ok: ack.ok, error: ack.error }
  }

  // ─── 会话/消息 ───
  // 打开会话不再直接标记已读：已读由 ChatWindow 按「窗口可见 + 消息真的滚进可视区域」上报，
  // 否则对方只是点开窗口（甚至消息在屏幕外）就变成已读，发送方看到的是假回执。
  async function openGroup(groupId: number, name: string): Promise<void> {
    selected.value = { conversationId: 0, kind: 'group', groupId, name, pinned: false, readReceipts: [] }
    const conv = conversations.value.find((c) => c.groupId === groupId)
    if (conv && selected.value) {
      selected.value.conversationId = conv.conversationId
      selected.value.pinned = conv.pinned
      selected.value.readReceipts = conv.readReceipts ? [...conv.readReceipts] : []
    }
    await loadGroupHistory(groupId)
  }
  async function openDm(userId: number, name: string): Promise<void> {
    selected.value = { conversationId: 0, kind: 'dm', dmUserId: userId, name, pinned: false, readReceipts: [] }
    const conv = conversations.value.find((c) => c.dmUserId === userId)
    if (conv && selected.value) {
      selected.value.conversationId = conv.conversationId
      selected.value.pinned = conv.pinned
      selected.value.readReceipts = conv.readReceipts ? [...conv.readReceipts] : []
    }
    await loadDmHistory(userId)
  }
  async function openConversation(item: ConversationItem): Promise<void> {
    if (item.type === 'group' && item.groupId) await openGroup(item.groupId, item.name)
    else if (item.type === 'dm' && item.dmUserId) await openDm(item.dmUserId, item.name)
  }
  /** 通知管理器：按 conversationId 定位到对应会话（找不到则刷新列表）；messageId 存在时滚动定位到具体消息 */
  async function navigateToConversation(conversationId: number, messageId?: string | null): Promise<void> {
    if (!conversationId || conversationId <= 0) return
    let item = conversations.value.find((c) => c.conversationId === conversationId)
    if (!item) {
      const ack = await window.pantry.serverConversations()
      conversations.value = d<{ conversations: ConversationItem[] }>(ack)?.conversations ?? []
      item = conversations.value.find((c) => c.conversationId === conversationId)
    }
    if (item) {
      focusMessageId.value = messageId ?? null
      await openConversation(item)
    }
  }

  /** 审批卡片深链：按卡片类型跳到对应审批 View 并定位申请单 */
  function applyApprovalCard(cardKind: 'attendance_card' | 'expense_card' | 'advance_card' | 'proxy_card', requestId: number): void {
    if (cardKind === 'attendance_card') setAttendanceDeepLink(requestId)
    else if (cardKind === 'expense_card') setExpenseDeepLink(requestId)
    else if (cardKind === 'advance_card') setAdvanceDeepLink(requestId)
    else if (cardKind === 'proxy_card') setProxyDeepLink(requestId)
  }

  /** 服务端公司审批通知 type（如 proxy_request_created）→ 审批卡片深链载荷；无法识别返回 null */
  function approvalCardOfType(type: string | undefined, requestId: number | undefined): { cardKind: ApprovalCardKind; requestId: number } | null {
    if (!type || requestId == null || !Number.isFinite(Number(requestId))) return null
    const rid = Number(requestId)
    if (/^proxy_request/.test(type)) return { cardKind: 'proxy_card', requestId: rid }
    if (/^attendance_request/.test(type)) return { cardKind: 'attendance_card', requestId: rid }
    if (/^expense_request/.test(type)) return { cardKind: 'expense_card', requestId: rid }
    if (/^advance_request/.test(type)) return { cardKind: 'advance_card', requestId: rid }
    return null
  }

  /** 通知/面板目标跳转：会话消息 → 定位会话并加载历史；审批卡片 → 深链到申请单 */
  function resolvePanelTarget(target?: NotifTarget): void {
    if (!target) return
    if (target.kind === 'main') {
      if (target.approvalCard) applyApprovalCard(target.approvalCard.cardKind, target.approvalCard.requestId)
      else if (target.conversationId) void navigateToConversation(target.conversationId, target.messageId)
    }
  }

  const HISTORY_PAGE = 80

  /** 切换会话时重置向上分页状态 */
  function resetHistoryPaging(): void {
    historyBeforeId.value = 0
    historyNoMore.value = false
    historyLoadingMore.value = false
  }

  /** 首批历史：最新在前的接口结果转成时间正序，初始化分页游标 */
  function applyFirstHistory(list: ServerChatMessage[]): void {
    const arr = list.slice().reverse()
    messages.value = arr
    ensureLocalForAll(messages.value)
    historyBeforeId.value = arr.length ? Number(arr[0].id) : 0
    historyNoMore.value = arr.length < HISTORY_PAGE
  }

  async function loadGroupHistory(groupId: number): Promise<void> {
    resetHistoryPaging()
    const ack = await window.pantry.serverChatHistory(groupId, undefined, HISTORY_PAGE)
    applyFirstHistory(d<{ messages: ServerChatMessage[] }>(ack)?.messages ?? [])
  }
  async function loadDmHistory(withUserId: number): Promise<void> {
    resetHistoryPaging()
    const ack = await window.pantry.serverDmHistory(withUserId, undefined, HISTORY_PAGE)
    applyFirstHistory(d<{ messages: ServerChatMessage[] }>(ack)?.messages ?? [])
  }

  /** 向上加载更早一批，前置到列表头部；返回本次新插入条数（供组件做滚动位置补偿） */
  async function loadEarlierHistory(): Promise<number> {
    const s = selected.value
    if (!s || historyLoadingMore.value || historyNoMore.value || !historyBeforeId.value) return 0
    historyLoadingMore.value = true
    try {
      const ack = s.kind === 'group'
        ? await window.pantry.serverChatHistory(s.groupId ?? 0, historyBeforeId.value, HISTORY_PAGE)
        : await window.pantry.serverDmHistory(s.dmUserId ?? 0, historyBeforeId.value, HISTORY_PAGE)
      const list = d<{ messages: ServerChatMessage[] }>(ack)?.messages ?? []
      if (!list.length) {
        historyNoMore.value = true
        return 0
      }
      const arr = list.slice().reverse()
      const seen = new Set(messages.value.map((m) => m.id))
      const prepend = arr.filter((m) => !seen.has(m.id))
      messages.value = [...prepend, ...messages.value]
      ensureLocalForAll(prepend)
      historyBeforeId.value = messages.value.length ? Number(messages.value[0].id) : 0
      if (list.length < HISTORY_PAGE) historyNoMore.value = true
      return prepend.length
    } finally {
      historyLoadingMore.value = false
    }
  }
  function appendLocal(kind: MessageKind, content: string, id?: string, emojiKey?: string, emojiPacketId?: string): void {
    const s = selected.value
    if (!s) return
    const msgId = id ?? `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    if (messages.value.some((m) => m.id === msgId)) return
    messages.value.push({
      id: msgId,
      conversationId: s.conversationId,
      type: s.kind,
      fromId: server.state.userId ?? 0,
      nick: server.state.username ?? '',
      kind,
      content,
      emojiKey,
      emojiPacketId,
      ts: Date.now()
    })
  }
  function failUpload(clientId: string, reason?: string): void {
    const p = pendingUploads.value.find((x) => x.clientId === clientId)
    if (p) {
      p.error = reason || '上传失败'
      p.percent = -1
    }
    setTimeout(() => {
      pendingUploads.value = pendingUploads.value.filter((x) => x.clientId !== clientId)
    }, 4000)
  }
  /** 判断是否本地音频文件路径（粘贴发送时识别为 audio，而非纯文本） */
  function isAudioFilePath(s: string): boolean {
    if (!/\\.(mp3|wav|flac|aac|ogg|oga|opus|weba|m4a|m4b|wma|ac3|aiff|aif|au|amr|alac|mka|mid|midi|cda|cue)$/i.test(s)) return false
    if (/^file:\/\//i.test(s)) return true
    if (/^[a-zA-Z]:[\\/]/.test(s)) return true
    if (/^\/[^/]/.test(s)) return true
    return false
  }
  async function sendText(text: string, mentions?: number[], mentionAll?: boolean): Promise<boolean> {
    const s = selected.value
    if (!s || !text.trim()) return false
    // 粘贴的是本地音频文件路径（而非纯文本）→ 走 sendFile 格式检查并记为对应音频格式
    if (isAudioFilePath(text.trim())) return sendFile(text.trim())
    const ack =
      s.kind === 'group' && s.groupId
        ? await window.pantry.serverChatSend(s.groupId, text.trim(), 'text', mentions, mentionAll === true)
        : s.dmUserId
          ? await window.pantry.serverDmSend(s.dmUserId, text.trim(), 'text')
          : null
    if (!ack) return false
    if (ack.ok) appendLocal('text', text.trim(), (ack.data as { id?: string } | undefined)?.id)
    return ack.ok
  }
  async function sendFile(filePath: string, relativePath = '', originalName = ''): Promise<boolean> {
    const s = selected.value
    if (!s) return false
    const kind = fileKindOf(filePath)
    const clientId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const fileName = resolveFileName(originalName, filePath)
    pendingUploads.value.push({ clientId, fileName, kind, percent: 0 })
    let up: { ok: boolean; error?: string; url?: string; uuid?: string; fileName?: string; size?: number }
    try {
      up = await window.pantry.serverUploadChunked(filePath, clientId, activeCompanyId.value, relativePath, originalName.trim() || '')
    } catch (e) {
      failUpload(clientId, e instanceof Error ? e.message : '上传调用异常')
      return false
    }
    if (!up.ok || !up.url) {
      failUpload(clientId, up.error || '上传失败')
      return false
    }
    const url = up.url
    const ack =
      s.kind === 'group' && s.groupId
        ? await window.pantry.serverChatSend(s.groupId, url, kind)
        : s.dmUserId
          ? await window.pantry.serverDmSend(s.dmUserId, url, kind)
          : null
    if (ack && ack.ok) {
      pendingUploads.value = pendingUploads.value.filter((x) => x.clientId !== clientId)
      appendLocal(kind, url, (ack.data as { id?: string } | undefined)?.id)
      return true
    }
    failUpload(clientId, ack?.error || '发送消息失败')
    return false
  }

  /** 拉取当前用户表情包（收藏包 + 已安装 zip 包）。 */
  async function loadEmojiPackets(): Promise<void> {
    const ack = await window.pantry.serverEmojiList()
    if (ack.ok) {
      const data = ack.data as { packets?: EmojiPacket[] } | undefined
      emojiPackets.value = data?.packets ?? []
    } else {
      emojiPackets.value = []
    }
  }

  /** 发送一张自定义表情（以图片消息承载，带表情 key/包 id 引用）。 */
  async function sendEmoji(item: EmojiItem, packetId: string): Promise<boolean> {
    const s = selected.value
    if (!s || !item.url) return false
    const ack =
      s.kind === 'group' && s.groupId
        ? await window.pantry.serverChatSend(s.groupId, item.url, 'image', undefined, undefined, item.key, packetId)
        : s.dmUserId
          ? await window.pantry.serverDmSend(s.dmUserId, item.url, 'image', item.key, packetId)
          : null
    if (ack && ack.ok) {
      appendLocal('image', item.url, (ack.data as { id?: string } | undefined)?.id, item.key, packetId)
      return true
    }
    return false
  }

  /** 把聊天里的一张图片收藏到个人表情包。 */
  async function favoriteFromMessage(msg: ServerChatMessage): Promise<{ ok: boolean; duplicated?: boolean }> {
    const ack = await window.pantry.serverEmojiFavorite({ url: msg.content, fileId: msg.fileId })
    if (ack.ok) {
      await loadEmojiPackets()
      const data = ack.data as { duplicated?: boolean } | undefined
      return { ok: true, duplicated: !!data?.duplicated }
    }
    return { ok: false }
  }

  /** 删除单条收藏/包内表情（仅本人）。 */
  async function removeEmojiItem(emojiId: number): Promise<boolean> {
    const ack = await window.pantry.serverEmojiDelete(emojiId)
    if (ack.ok) {
      await loadEmojiPackets()
      return true
    }
    return false
  }

  /** 卸载整包（仅本人）。 */
  async function removeEmojiPacket(packetId: string): Promise<boolean> {
    const ack = await window.pantry.serverEmojiPacketDelete(packetId)
    if (ack.ok) {
      await loadEmojiPackets()
      return true
    }
    return false
  }

  /** 上传 zip 表情包安装；checksum 命中由服务端跳过并返回已有包。 */
  async function installEmojiPackage(zipPath: string): Promise<{ ok: boolean; duplicated?: boolean; error?: string }> {
    const ack = await window.pantry.serverEmojiPackage(zipPath)
    if (ack.ok) {
      await loadEmojiPackets()
      const data = ack.data as { duplicated?: boolean } | undefined
      return { ok: true, duplicated: !!data?.duplicated }
    }
    return { ok: false, error: ack.error || '安装失败' }
  }

  async function uploadOnly(filePath: string, relativePath: string, clientId: string): Promise<{ ok: boolean; url?: string; error?: string }> {
    try {
      const up = await window.pantry.serverUploadChunked(filePath, clientId, activeCompanyId.value, relativePath)
      if (!up.ok || !up.url) return { ok: false, error: up.error || '上传失败' }
      return { ok: true, url: up.url }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : '上传调用异常' }
    }
  }
  async function sendFolder(folderPath: string): Promise<boolean> {
    const s = selected.value
    if (!s) return false
    const files = await window.pantry.serverListFolderFiles(folderPath)
    if (!files.length) return false
    const clientId = `folder-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const root = folderPath.replace(/\\/g, '/').replace(/\/+$/, '')
    const folderName = root.split('/').pop() ?? ''
    pendingUploads.value.push({ clientId, fileName: folderName, kind: 'folder', percent: 0 })
    let done = 0
    for (const f of files) {
      const rel = f.replace(/\\/g, '/')
      const relDir = rel.startsWith(root) ? rel.slice(root.length).replace(/^\/+/, '') : ''
      const dirOnly = relDir.split('/').slice(0, -1).join('/')
      const relPath = folderName ? [folderName, dirOnly].filter(Boolean).join('/') : dirOnly
      const up = await uploadOnly(f, relPath, clientId)
      if (!up.ok) {
        failUpload(clientId, up.error || '上传失败')
        return false
      }
      done += 1
      const p = pendingUploads.value.find((x) => x.clientId === clientId)
      if (p) p.percent = Math.round((done / files.length) * 100)
    }
    const companyKey = activeCompanyId.value > 0 ? String(activeCompanyId.value) : 'default'
    const folderPathRel = `${companyKey}/${folderName}`
    const ack =
      s.kind === 'group' && s.groupId
        ? await window.pantry.serverChatSend(s.groupId, folderPathRel, 'folder')
        : s.dmUserId
          ? await window.pantry.serverDmSend(s.dmUserId, folderPathRel, 'folder')
          : null
    if (ack && ack.ok) {
      pendingUploads.value = pendingUploads.value.filter((x) => x.clientId !== clientId)
      appendLocal('folder', folderPathRel, (ack.data as { id?: string } | undefined)?.id)
      return true
    }
    failUpload(clientId, ack?.error || '发送文件夹消息失败')
    return false
  }
  async function downloadFolder(content: string): Promise<{ ok: boolean; error?: string; destDir?: string; count?: number }> {
    const ack = await window.pantry.serverDownloadFolder(content)
    // 主进程 IPC 直接返回顶层 { ok, destDir, count, error }，不经 ack.data 包装
    return { ok: ack.ok, error: ack.error, destDir: ack.destDir, count: ack.count }
  }
  async function togglePin(conversationId: number, pinned: boolean): Promise<void> {
    const ack = await window.pantry.serverConversationPin(conversationId, pinned)
    if (ack.ok) await refreshConversations()
  }
  /**
   * 上报已读位置（由 ChatWindow 的「滚动到可视区域」判定触发）。
   *
   * 这里不本地清零未读：服务端按位置重算真实未读并通过 conversations:updated 推回来，
   * 因为只滚到会话中间时下方消息仍然是未读，不能像以前那样一律清 0。
   */
  async function markRead(conversationId: number, lastMessageId?: number | null): Promise<void> {
    if (conversationId <= 0) return
    await window.pantry.serverConversationRead(conversationId, lastMessageId && lastMessageId > 0 ? lastMessageId : null)
  }
  async function deleteMessage(messageId: string): Promise<{ ok: boolean; error?: string }> {
    const s = selected.value
    if (!s || !s.conversationId) return { ok: false, error: '未在会话中' }
    const target = messages.value.find((m) => m.id === messageId)

    const myId = server.state.userId ?? 0
    const primission = canManageGroup &&  target ? target.fromId === (server.state.userId ?? 0) : true
    const ack = await window.pantry.serverMessageDelete(s.conversationId, messageId, target?.content ?? '')
    // 撤回：自己的消息本地兜底移除（含本地临时消息）；若存在同内容重复条目（同一图片本地+服务端各一条）一并移除
    if (ack.ok || primission || !target) {
      messages.value = messages.value.filter((m) => {
        if (m.id === messageId) return false
        if (ack.ok && target && primission && m.fromId === myId && m.kind === target.kind && m.content === target.content) return false
        return true
      })
      return { ok: true }
    }
    return { ok: false, error: ack.error || '撤回失败' }
  }
  async function hardDeleteMessage(messageId: string): Promise<{ ok: boolean; error?: string }> {
    const s = selected.value
    if (!s || !s.conversationId) return { ok: false, error: '未在会话中' }
    const ack = await window.pantry.serverMessageHardDelete(s.conversationId, messageId)
    if (ack.ok) messages.value = messages.value.filter((m) => m.id !== messageId)
    return { ok: ack.ok, error: ack.error }
  }
  // ─── 通知设置 ───
  // 通知的「弹不弹 / 响不响 / 响哪个音」、静音/免打扰、铃声选择与持久化
  // 全部由 utils/notify-manager.ts 统一管理；这里仅把管理器导出的状态/方法转发给组件。

  function onServerMessage(msg: ServerChatMessage): void {
    const idx = messages.value.findIndex((m) => m.id === msg.id)
    const inConv =
      !!selected.value &&
      ((msg.type === 'group' && msg.conversationId === selected.value.conversationId) ||
        (msg.type === 'dm' && msg.conversationId === selected.value.conversationId))
    if (selected.value && selected.value.conversationId === 0 && msg.fromId === server.state.userId) {
      selected.value.conversationId = msg.conversationId
    }
    if (selected.value && (inConv || idx >= 0)) {
      if (idx >= 0) messages.value[idx] = msg
      else messages.value.push(msg)
      void ensureLocalPreview(msg)
      // 这里不再标记已读：由 ChatWindow 观察消息是否真的滚进可视区域再上报
    }
    const conv = conversations.value.find((c) => c.conversationId === msg.conversationId)
    // 需求 7.3：审批卡片消息 → 会话预览与通知正文都用卡片内容（标题/申请人/摘要），不再是笼统的 [文件]
    const detected = isApprovalCardKind(msg.kind)
      ? { kind: msg.kind as ApprovalCardKind, data: parseApprovalCard(msg.content) }
      : detectApprovalCard(msg.content)
    const cardK: ApprovalCardKind | null = detected?.kind ?? null
    const cardC = detected?.data ?? null
    const preview = cardK
      ? `[${APPROVAL_CARD_TITLE[cardK]}] ${cardC?.byNick || ''}：${cardC?.body || ''}`
      : msg.kind === 'text' ? msg.content : msg.kind === 'image' ? '[图片]' : msg.kind === 'video' ? '[视频]' : msg.kind === 'folder' ? '[文件夹]' : '[文件]'
    // 提及分流：mentionAll → 全员强提醒；mentions 含本人 → 本人强提醒；
    // 消息带了提及但未命中本人 → 不打扰（不弹通知、不响铃），仅更新未读/预览。
    const myId = server.state.userId ?? 0
    const mentionAll = msg.mentionAll === true
    const mentionList = Array.isArray(msg.mentions) ? msg.mentions : []
    const mentionedMe = mentionAll || mentionList.includes(myId)
    const hasMention = mentionAll || mentionList.length > 0
    if (msg.fromId !== server.state.userId) {
      // 统一走通知管理器：它按类型（消息/来电/会议/闹钟）决定弹不弹通知、响不响、响哪个音，
      // 并统一处理全局免打扰、会话级免打扰、以及「正在看这个会话就不打扰」。
      // 审批卡片：通知标题=卡片标题，正文=申请人+摘要；点击通知 → approvalCard 深链（见 onOpenApprovalCard）。
      const baseTarget = { kind: 'main' as const, conversationId: msg.conversationId, messageId: msg.id }
      const notifTarget: NotifTarget = cardK && cardC?.requestId
        ? { ...baseTarget, approvalCard: { cardKind: cardK, requestId: cardC.requestId } }
        : baseTarget
      // 被 @ 强提醒：强制弹通知（不受「正在看该会话」抑制），随后定位会话并把窗口前置。
      if (mentionedMe) {
        void notifyEvent({
          kind: 'message',
          title: cardK ? (cardC?.title || APPROVAL_CARD_TITLE[cardK]) : conv?.name ? `有人@你：${conv.name}` : '有人@你',
          body: cardK ? (cardC?.byNick ? `${cardC.byNick}：${cardC.body}` : (cardC?.body || '')) : preview,
          fromId: msg.fromId,
          scope: msg.type === 'dm'
            ? { kind: 'dm', id: conv?.dmUserId ?? msg.fromId }
            : { kind: 'group', id: conv?.groupId ?? msg.conversationId },
          convKey: convKey(msg.type, msg.conversationId),
          inCurrentConv: inConv,
          target: notifTarget,
          force: true,
          panel: !!cardK
        })
        // 强提醒②：直接定位到对应会话；③：窗口前置（最小化/压后时还原置顶聚焦）
        void navigateToConversation(msg.conversationId, msg.id)
        void window.pantry.focusWindow()
      } else if (!hasMention) {
        // 无提及：维持现有全员普通通知
        void notifyEvent({
          kind: 'message',
          title: cardK ? (cardC?.title || APPROVAL_CARD_TITLE[cardK]) : conv?.name ? `新消息：${conv.name}` : '新消息',
          body: cardK ? (cardC?.byNick ? `${cardC.byNick}：${cardC.body}` : (cardC?.body || '')) : preview,
          fromId: msg.fromId,
          scope: msg.type === 'dm'
            ? { kind: 'dm', id: conv?.dmUserId ?? msg.fromId }
            : { kind: 'group', id: conv?.groupId ?? msg.conversationId },
          convKey: convKey(msg.type, msg.conversationId),
          inCurrentConv: inConv,
          target: notifTarget,
          panel: !!cardK
        })
      }
      // 带提及但未命中本人：不弹通知、不响铃，仅继续更新未读与预览
    }
    if (conv) {
      const isSelf = msg.fromId === server.state.userId
      if (!isSelf) conv.unread += 1
      conv.lastPreview = preview
      conv.lastMessageAt = msg.ts
    } else {
      void refreshConversations()
    }
    conversations.value.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
  }
  function onServerMessageDeleted(ev: { conversationId: number; messageId: string }): void {
    if (selected.value && ev.conversationId === selected.value.conversationId) {
      messages.value = messages.value.filter((m) => m.id !== ev.messageId)
    }
  }
  function onServerPresence(p: { userId: number; online: boolean }): void {
    onlineMap.value[p.userId] = p.online
  }

  return {
    // 通知 / 免打扰（本地设置，统一由 utils/notify-manager.ts 决策）
    notifyCfg,
    loadNotifyCfg,
    saveNotifyCfg,
    isConvMuted,
    setConvMuted,
    setConvRing,
    convRingOf,
    setScopeSound,
    scopeSoundOf,
    ready,
    loading,
    companies,
    activeCompanyId,
    activeCompany,
    activeRole,
    isAdmin,
    isOwner,
    jobEnabled,
    roleLabel,
    departments,
    members,
    groups,
    friends,
    conversations,
    selected,
    messages,
    onlineMap,
    pendingUploads,
    localCache,
    focusMessageId,
    historyBeforeId,
    historyNoMore,
    historyLoadingMore,
    unreadTotal,
    ensureLocalPreview,
    localPreviewUrl,
    fallbackPreview,
    resolveValidCache,
    failUpload,
    bootstrap,
    ensureAutoProxy,
    switchProxyMode,
    refreshCompanies,
    refreshDepartments,
    refreshMembers,
    refreshGroups,
    refreshFriends,
    refreshConversations,
    switchCompany,
    createCompany,
    joinCompany,
    leaveCompany,
    setMemberRole,
    kickMember,
    addCompanyMember,
    loadDepartmentMembers,
    searchUsers,
    fetchHolidays,
    addHoliday,
    removeHoliday,
    addHolidays,
    removeHolidays,
    resetHolidays,
    fetchProjects,
    createProject,
    deleteProject,
    setProjectRole,
    projectMembers,
    fetchTasks,
    fetchTaskDetail,
    createTask,
    updateTask,
    deleteTask,
    setTaskStatus,
    setTaskReminder,
    addAssignment,
    removeAssignment,
    setAssignmentStatus,
    addTaskComment,
    addTaskIssue,
    resolveTaskIssue,
    requestExtension,
    decideExtension,
    fetchRequirements,
    createRequirement,
    updateRequirement,
    setRequirementStatus,
    deleteRequirement,
    linkRequirementTasks,
    fetchBugs,
    createBug,
    updateBug,
    setBugStatus,
    deleteBug,
    fetchPlans,
    createPlan,
    updatePlan,
    deletePlan,
    fetchDocs,
    createDoc,
    updateDoc,
    deleteDoc,
    fetchWiki,
    createWiki,
    updateWiki,
    deleteWiki,
    fetchDashboard,
    fetchMemberTracking,
    createDepartment,
    deleteDepartment,
    assignToDepartment,
    removeFromDepartment,
    createGroup,
    joinGroup,
    leaveGroup,
    kickGroupMember,
    addFriend,
    removeFriend,
    friendRequests,
    refreshFriendRequests,
    respondFriendRequest,
    groupInvites,
    refreshGroupInvites,
    respondGroupInvite,
    companyInvites,
    refreshCompanyInvites,
    respondCompanyInvite,
    currentPanel,
    pushRequestPanel,
    resolveRequestPanel,
    openGroup,
    openDm,
    openConversation,
    navigateToConversation,
    resolvePanelTarget,
    loadGroupHistory,
    loadDmHistory,
    loadEarlierHistory,
    sendText,
    sendFile,
    sendFolder,
    emojiPackets,
    loadEmojiPackets,
    sendEmoji,
    favoriteFromMessage,
    removeEmojiItem,
    removeEmojiPacket,
    installEmojiPackage,
    downloadFolder,
    togglePin,
    markRead,
    deleteMessage,
    hardDeleteMessage,
    openGroupSettings,
    closeGroupSettings,
    loadGroupSettings,
    groupSettingsOpen,
    groupSettingsId,
    groupSettingsName,
    groupSettingsMembers,
    groupSettingsLoading,
    groupSettingsMyRole,
    canManageGroup,
    isGroupOwner,
    setGroupAdmin,
    unsetGroupAdmin,
    muteGroupMember,
    addGroupMember,
    inviteGroupMember,
    kickGroupMemberUi,
    setGroupNick,
    renameGroup,
    transferGroupOwner,
    dissolveGroup,
    transferCompanyOwner,
    dissolveCompany,
    setCompanyJobEnabled,
    onServerMessage,
    onServerMessageDeleted,
    onServerPresence
  }
})
