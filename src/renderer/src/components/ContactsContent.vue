<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useAppStore } from '../stores/app'
import { useServerStore } from '../stores/server'
import { useRtcStore } from '../stores/rtc'
import UserAvatar from './UserAvatar.vue'
import DeptAdmin from './DeptAdmin.vue'
import CompanyContactPicker from './CompanyContactPicker.vue'
import type { OrgMember, Group, FriendItem } from '@shared/server-types'
import type { ContactsScope } from './ContactsNav.vue'
const props = defineProps<{ scope: ContactsScope; deptId: number | null }>()
const emit = defineEmits<{ (e: 'change-scope', v: ContactsScope): void }>()

const app = useAppStore()
const srv = useServerStore()
const rtc = useRtcStore()
const myId = computed(() => srv.state.userId)

const promptMsg = ref('')
const showJoinCode = ref(false)
const companyTransferPick = ref(false)

async function doTransferCompany(u: OrgMember): Promise<void> {
  const c = app.activeCompany
  if (!c) return
  if (!window.confirm(`确定将「${c.name}」转让给 ${u.nick || u.username}？转让后你将成为管理员。`)) return
  companyTransferPick.value = false
  await run(() => app.transferCompanyOwner(c.id, u.userId))
}
async function doDissolveCompany(): Promise<void> {
  const c = app.activeCompany
  if (!c) return
  if (!window.confirm('解散该公司将删除其所有部门、群与消息且不可恢复，确定解散？')) return
  companyMenu.value = false
  await run(() => app.dissolveCompany(c.id))
}

// ── 审批设置：管理公司默认审批抄送人（owner/admin 可）──
const showApprovalSettings = ref(false)
const approvalCc = ref<number[]>([])
async function openApprovalSettings(): Promise<void> {
  companyMenu.value = false
  const c = app.activeCompany
  if (!c) return
  approvalCc.value = []
  showApprovalSettings.value = true
  try {
    const ack = await window.pantry.serverApprovalSettingsGet(c.id)
    const ids = (ack.data as { userIds?: number[] })?.userIds
    if (ack.ok && Array.isArray(ids)) approvalCc.value = ids
  } catch (e) { console.error('[审批设置] 加载默认抄送失败', e) }
}
async function saveApprovalSettings(): Promise<void> {
  const c = app.activeCompany
  if (!c) return
  try {
    const ack = await window.pantry.serverApprovalSettingsSet({ companyId: c.id, userIds: JSON.parse(JSON.stringify(approvalCc.value)) })
    if (!ack.ok) { promptMsg.value = ack.error || '保存失败'; return }
    promptMsg.value = '默认抄送人已保存'
    showApprovalSettings.value = false
  } catch (e) { console.error('[审批设置] 保存失败', e); promptMsg.value = '保存失败' }
}

// ── 审批人名单：管理公司所有审批通用的可审批人员（owner/admin 可）──
const showApproverList = ref(false)
const approverList = ref<number[]>([])
async function openApproverList(): Promise<void> {
  companyMenu.value = false
  const c = app.activeCompany
  if (!c) return
  approverList.value = []
  showApproverList.value = true
  try {
    const ack = await window.pantry.serverApproverListGet(c.id)
    const ids = (ack.data as { userIds?: number[] })?.userIds
    if (ack.ok && Array.isArray(ids)) approverList.value = ids
  } catch (e) { console.error('[审批人名单] 加载失败', e) }
}
async function saveApproverList(): Promise<void> {
  const c = app.activeCompany
  if (!c) return
  try {
    const ack = await window.pantry.serverApproverListSet({ companyId: c.id, userIds: JSON.parse(JSON.stringify(approverList.value)) })
    if (!ack.ok) { promptMsg.value = ack.error || '保存失败'; return }
    promptMsg.value = '审批人名单已保存'
    showApproverList.value = false
  } catch (e) { console.error('[审批人名单] 保存失败', e); promptMsg.value = '保存失败' }
}

// 公司审批提示音：按公司范围覆盖，缺省回退全局消息音
const companyScope = computed(() => app.activeCompany ? { kind: 'company' as const, id: app.activeCompany.id } : undefined)
function companySoundPath(): string {
  return companyScope.value ? app.scopeSoundOf(companyScope.value, 'message') : ''
}
function shortSoundName(p: string): string {
  return p.split(/[\\/]/).pop() || p
}
async function pickCompanySound(): Promise<void> {
  const scope = companyScope.value
  if (!scope) return
  const p = await window.pantry.pickFile()
  if (!p) return
  await app.setScopeSound(scope, 'message', p)
}
async function clearCompanySound(): Promise<void> {
  const scope = companyScope.value
  if (!scope) return
  await app.setScopeSound(scope, 'message', '')
}

// 职位模块开关（owner/admin）：按公司维度启用/关闭职位功能
async function toggleJobEnabled(): Promise<void> {
  const c = app.activeCompany
  if (!c) return
  companyMenu.value = false
  const next = !app.jobEnabled
  const { ok, error } = await app.setCompanyJobEnabled(c.id, next)
  if (!ok) { promptMsg.value = error || '操作失败'; return }
  promptMsg.value = next ? '职位模块已开启' : '职位模块已关闭'
}
// 企业齿轮/右键菜单
const companyMenu = ref(false)
function openCompanyMenu(e?: MouseEvent): void {
  if (e) e.preventDefault()
  companyMenu.value = !companyMenu.value
}
function goCompanySettings(): void {
  companyMenu.value = false
  // 用持久 pending 标志而不是固定延时 dispatch：打卡页数据加载可能慢于 250ms，
  // 事件若在 CheckinView 注册监听前派发会丢失导致规则弹窗不弹。挂载后兜底消费。
  ;(window as any).__pendingOpenRules = true
  window.dispatchEvent(new CustomEvent('mochi:nav', { detail: 'checkin' }))
}
async function changeCompanyLogo(): Promise<void> {
  const c = app.activeCompany
  if (!c) return
  companyMenu.value = false
  const filePath = await window.pantry.pickFile()
  if (!filePath) return
  let url = ''
  try {
    const ack = await window.pantry.serverUploadFile(filePath, 0)
    const d = ack.data as { url?: string } | undefined
    if (!ack.ok || !d?.url) { alert(ack.error || '上传失败'); return }
    url = d.url
  } catch (e) { console.error('[企业] logo 上传失败', e); alert('上传失败'); return }
  try {
    const r = await window.pantry.serverUpdateCompanyLogo(c.id, url)
    if (!r.ok) { alert(r.error || '更新公司 logo 失败'); return }
    await app.refreshCompanies()
  } catch (e) { console.error('[企业] 更新 logo 失败', e); alert('更新失败') }
}

async function copyJoinCode(): Promise<void> {
  const c = app.activeCompany
  if (!c?.code) return
  try {
    await window.pantry.writeClipboardText(c.code)
    promptMsg.value = '加入码已复制'
  } catch (e) {
    console.error('[企业] 复制加入码失败', e)
    promptMsg.value = '复制失败'
  }
}

// 表单
const newCompanyName = ref('')
const joinCompanyCode = ref('')
const showCreateCompany = ref(false)
const showJoinCompany = ref(false)
const showCreateDept = ref(false)

// ── 右上角「+」快捷操作弹窗 ──
const showQuickAdd = ref(false)
const quickAddTab = ref<'addFriend' | 'joinGroup' | 'createGroup' | 'joinCompany' | 'createCompany' | 'joinMeeting' | 'createMeeting'>('addFriend')
const qJoinCode = ref('')
const qGroupName = ref('')
const qSelectedUsers = ref<Set<number>>(new Set())
const qFriendKeyword = ref('')
const qFriendResults = ref<Array<{ id: number; username: string; nick?: string; avatar?: string }>>([])
const qFriendSearching = ref(false)
// 群搜索
const qGroupKeyword = ref('')
const qGroupResults = ref<Array<{ id: number; name: string; companyId: number; code: string; joined: boolean }>>([])
const qGroupSearching = ref(false)
// 公司搜索
const qCompanyKeyword = ref('')
const qCompanyResults = ref<Array<{ id: number; name: string; code: string; joined: boolean }>>([])
const qCompanySearching = ref(false)
// 创建公司
const qNewCompanyName = ref('')

function openQuickAdd(tab: typeof quickAddTab.value): void {
  quickAddTab.value = tab
  showQuickAdd.value = true
  qJoinCode.value = ''
  qGroupName.value = ''
  qSelectedUsers.value = new Set()
  qFriendKeyword.value = ''
  qFriendResults.value = []
  qGroupKeyword.value = ''
  qGroupResults.value = []
  qCompanyKeyword.value = ''
  qCompanyResults.value = []
  qNewCompanyName.value = ''
}

// 可选成员列表：好友 + 公司成员（去重）
interface PickUser { id: number; username: string; nick?: string; avatar?: string }
const pickUsers = computed<PickUser[]>(() => {
  const map = new Map<number, PickUser>()
  for (const f of app.friends) {
    map.set(f.userId, { id: f.userId, username: f.username, nick: f.nick, avatar: f.avatar })
  }
  for (const m of app.members) {
    if (!map.has(m.userId)) {
      map.set(m.userId, { id: m.userId, username: m.username, nick: m.nick, avatar: m.avatar })
    }
  }
  return [...map.values()]
})

function togglePickUser(id: number): void {
  const s = new Set(qSelectedUsers.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  qSelectedUsers.value = s
}

async function qDoJoinGroup(): Promise<void> {
  if (!qJoinCode.value.trim()) return
  const ok = await run(() => app.joinGroup(qJoinCode.value.trim()))
  if (ok) showQuickAdd.value = false
}
async function qDoCreateGroup(): Promise<void> {
  if (!qGroupName.value.trim()) return
  const ok = await run(() => app.createGroup(qGroupName.value.trim(), undefined, [...qSelectedUsers.value]))
  if (ok) showQuickAdd.value = false
}
async function qDoSearchFriend(): Promise<void> {
  const k = qFriendKeyword.value.trim()
  if (!k) { qFriendResults.value = []; return }
  qFriendSearching.value = true
  try {
    qFriendResults.value = await app.searchUsers(k)
  } catch {
    qFriendResults.value = []
  } finally {
    qFriendSearching.value = false
  }
}
async function qDoAddFriend(u: PickUser): Promise<void> {
  const r = await app.addFriend(u.id)
  if (r.ok) {
    if (r.direct) {
      qFriendKeyword.value = ''
      qFriendResults.value = []
    } else {
      // 申请已发送，标记为待发送状态
      qFriendResults.value = qFriendResults.value.filter((x) => x.id !== u.id)
      promptMsg.value = `已向 ${u.nick || u.username} 发送好友申请`
    }
  }
}
function qIsFriendOf(u: PickUser): boolean {
  return app.friends.some((f) => f.userId === u.id)
}

// 群搜索
async function qDoSearchGroups(): Promise<void> {
  const k = qGroupKeyword.value.trim()
  qGroupSearching.value = true
  try {
    const ack = await window.pantry.serverSearchGroups(undefined, k)
    qGroupResults.value = (ack.data as { groups?: typeof qGroupResults.value })?.groups ?? []
  } catch {
    qGroupResults.value = []
  } finally {
    qGroupSearching.value = false
  }
}
async function qDoRequestJoinGroup(gid: number): Promise<void> {
  const ack = await window.pantry.serverGroupRequestJoin(gid)
  if (ack.ok) {
    qGroupResults.value = qGroupResults.value.filter((g) => g.id !== gid)
    promptMsg.value = '已发送加入申请，等待群主/管理员同意'
  }
}

// 公司搜索
async function qDoSearchCompanies(): Promise<void> {
  const k = qCompanyKeyword.value.trim()
  qCompanySearching.value = true
  try {
    const ack = await window.pantry.serverSearchCompanies(k)
    qCompanyResults.value = (ack.data as { companies?: typeof qCompanyResults.value })?.companies ?? []
  } catch {
    qCompanyResults.value = []
  } finally {
    qCompanySearching.value = false
  }
}
async function qDoRequestJoinCompany(cid: number): Promise<void> {
  const ack = await window.pantry.serverCompanyRequestJoin(cid)
  if (ack.ok) {
    qCompanyResults.value = qCompanyResults.value.filter((c) => c.id !== cid)
    promptMsg.value = '已发送加入申请，等待管理员同意'
  }
}
async function qDoCreateCompany(): Promise<void> {
  if (!qNewCompanyName.value.trim()) return
  const r = await app.createCompany(qNewCompanyName.value.trim())
  if (r.ok) {
    showQuickAdd.value = false
  }
}

// 成员右键菜单
const memberMenu = ref<{ user: OrgMember; x: number; y: number } | null>(null)
const groupMenu = ref<{ group: Group; x: number; y: number } | null>(null)

async function run(fn: () => Promise<{ ok: boolean; error?: string }>): Promise<boolean> {
  promptMsg.value = ''
  const r = await fn()
  if (!r.ok) { promptMsg.value = r.error || '操作失败'; return false }
  return true
}
async function doCreateCompany(): Promise<void> {
  if (!newCompanyName.value.trim()) return
  if (await run(() => app.createCompany(newCompanyName.value.trim()))) { showCreateCompany.value = false; newCompanyName.value = '' }
}
async function doJoinCompany(): Promise<void> {
  if (!joinCompanyCode.value.trim()) return
  if (await run(() => app.joinCompany(joinCompanyCode.value.trim()))) { showJoinCompany.value = false; joinCompanyCode.value = '' }
}

onMounted(() => {
  void app.refreshFriendRequests()
  void app.refreshCompanyInvites()
  void app.refreshGroupInvites()
})

// 右键
function openMemberMenu(e: MouseEvent, user: OrgMember): void { e.preventDefault(); memberMenu.value = { user, x: e.clientX, y: e.clientY } }
function openGroupMenu(e: MouseEvent, group: Group): void { e.preventDefault(); groupMenu.value = { group, x: e.clientX, y: e.clientY } }
function closeMenus(): void { memberMenu.value = null; groupMenu.value = null }
async function doKickMember(userId: number): Promise<void> { closeMenus(); await run(() => app.kickMember(userId)) }
async function doSetAdmin(userId: number, role: 'admin' | 'member'): Promise<void> { closeMenus(); await run(() => app.setMemberRole(userId, role)) }
async function doLeaveGroup(groupId: number): Promise<void> { closeMenus(); await run(() => app.leaveGroup(groupId)) }
async function removeFriendCtx(_e: MouseEvent, f: { userId: number }): Promise<void> { await run(() => app.removeFriend(f.userId)) }
const friendMenu = ref<{ f: FriendItem; x: number; y: number } | null>(null)
function openFriendMenu(e: MouseEvent, f: FriendItem): void { e.preventDefault(); friendMenu.value = { f, x: e.clientX, y: e.clientY } }
function closeFriendMenu(): void { friendMenu.value = null }
const friendConfirm = ref<FriendItem | null>(null)
async function doRemoveFriend(): Promise<void> {
  const f = friendConfirm.value
  if (!f) return
  friendConfirm.value = null
  await run(() => app.removeFriend(f.userId))
}
function isMainGroup(g: Group): boolean { return typeof g.name === 'string' && g.name.endsWith('总群') }

// 组织架构：选中部门名 + 该部门群
const deptName = computed(() => {
  if (props.deptId == null) return ''
  const d = app.departments.find((x) => x.id === props.deptId)
  return d?.name ?? ''
})
const deptGroups = computed(() => (props.deptId == null ? [] : app.groups.filter((g) => g.departmentId === props.deptId)))
</script>

<template>
  <div class="c-content" @click="closeMenus">
    <!-- 组织架构：成员 -->
    <template v-if="scope === 'org'">
      <div class="content-head head-company" @contextmenu.prevent="openCompanyMenu($event)">
        <div class="ch-left">
          <img v-if="app.activeCompany?.avatar" class="company-logo" :src="srv.absFileUrl(app.activeCompany.avatar)" alt="" />
          <i v-else class="fas fa-briefcase ch-logo-fallback"></i>
          <span class="content-title">{{ app.activeCompany?.name || '未加入公司' }}</span>
          <span class="ch-sub">组织架构</span>
          <span v-if="deptId != null" class="crumb">/ {{ deptName }}</span>
        </div>
        <div v-if="app.activeCompany" class="ch-center">
          <span class="ch-dot"></span>
          <button class="company-code-toggle" @click.stop="showJoinCode = !showJoinCode">
            <i class="fas fa-qrcode"></i> {{ showJoinCode ? '隐藏加入码' : '加入码' }}
          </button>
          <span v-if="showJoinCode" class="company-code-val" :title="'点击复制加入码'" @click.stop="copyJoinCode">
            {{ app.activeCompany.code || '—' }} <i class="fas fa-copy"></i>
          </span>
          <span class="ch-dot"></span>
        </div>
        <div class="ch-right">
          <span v-if="app.activeCompany && app.isAdmin" class="company-gear">
            <button class="gear-btn" :title="'企业设置（右键也可）'" @click.stop="openCompanyMenu()"><i class="fas fa-cog"></i></button>
            <div v-if="companyMenu" class="company-menu" @click.stop>
              <button class="cm-item" @click="goCompanySettings"><i class="fas fa-clock"></i> 考勤设置</button>
              <button class="cm-item" @click="openApprovalSettings"><i class="fas fa-users"></i> 审批设置</button>
              <button class="cm-item" @click="openApproverList"><i class="fas fa-user-check"></i> 审批人列表</button>
              <button class="cm-item" @click="toggleJobEnabled"><i class="fas fa-id-badge"></i> 职位模块：{{ app.jobEnabled ? '已开启' : '已关闭' }}</button>
              <button class="cm-item" @click="changeCompanyLogo"><i class="fas fa-image"></i> 公司logo修改</button>
              <template v-if="app.isOwner">
                <div class="cm-sep"></div>
                <button class="cm-item" @click="companyTransferPick = true; companyMenu = false"><i class="fas fa-share"></i> 转让</button>
                <button class="cm-item danger" @click="doDissolveCompany"><i class="fas fa-trash-alt"></i> 解散</button>
              </template>
            </div>
          </span>
        </div>
      </div>
      <div class="content-scroll">
        <DeptAdmin v-if="app.isAdmin" />
        <div v-if="deptId != null && deptGroups.length" class="group-block">
          <div class="block-title"><i class="fas fa-comments"></i> 部门群组（{{ deptGroups.length }}）</div>
          <div v-for="g in deptGroups" :key="g.id" class="grow" @contextmenu.prevent="openGroupMenu($event, g)" @click="app.openGroup(g.id, g.name)">
            <div class="g-av group">{{ g.name.slice(0, 1) }}</div>
            <div class="g-name">{{ g.name }}</div>
            <div v-if="!isMainGroup(g)" class="g-code"><i class="fas fa-hashtag"></i> {{ g.code }}</div>
          </div>
        </div>

        <div class="block-title">成员（{{ app.members.length }}）</div>
        <div class="member-list">
          <div v-for="m in app.members" :key="m.userId" class="member-row" :class="{ me: m.userId === myId }"
               @contextmenu.prevent="openMemberMenu($event, m)" @click="app.openDm(m.userId, m.nick || m.username)">
            <UserAvatar :nick="m.nick || m.username" :avatar="m.avatar" :size="36" />
            <div class="member-info">
              <div class="member-name">{{ m.nick || m.username }}
                <span v-if="m.role === 'owner'" class="tag owner">创建人</span>
                <span v-else-if="m.role === 'admin'" class="tag admin">管理员</span>
              </div>
              <div class="member-sub"><span class="dot" :class="{ off: !m.online }"></span>{{ m.online ? '在线' : '离线' }}</div>
            </div>
          </div>
          <div v-if="app.members.length === 0" class="hint">暂无成员</div>
        </div>

        <div class="block-title">群聊（{{ app.groups.length }}）</div>
        <div class="member-list">
          <div v-for="g in app.groups" :key="g.id" class="member-row" @contextmenu.prevent="openGroupMenu($event, g)" @click="app.openGroup(g.id, g.name)">
            <div class="member-av group">{{ g.name.slice(0, 1) }}</div>
            <div class="member-info">
              <div class="member-name">{{ g.name }}</div>
              <div v-if="!isMainGroup(g)" class="member-sub"><i class="fas fa-hashtag"></i> {{ g.code }}</div>
            </div>
          </div>
          <div v-if="app.groups.length === 0" class="hint">暂无群</div>
        </div>
      </div>
    </template>

    <!-- 我的好友 -->
    <template v-else-if="scope === 'friends'">
      <div class="content-head">
        <i class="far fa-heart"></i><span class="content-title">我的好友</span>
        <button class="dt-btn dt-btn-primary head-add" @click="openQuickAdd('addFriend')"><i class="fas fa-plus"></i></button>
      </div>
      <div class="content-scroll">
        <!-- 待处理好友申请 -->
        <template v-if="app.friendRequests.length">
          <div class="block-title">新的申请（{{ app.friendRequests.length }}）</div>
          <div class="member-list" style="margin-bottom:16px">
            <div v-for="r in app.friendRequests" :key="r.id" class="member-row">
              <UserAvatar :nick="r.fromNick || r.fromName" :avatar="r.fromAvatar" :size="36" />
              <div class="member-info">
                <div class="member-name">{{ r.fromNick || r.fromName }}</div>
                <div class="member-sub">@{{ r.fromName }} 请求添加你为好友</div>
              </div>
              <div style="display:flex;gap:6px">
                <button class="dt-btn dt-btn-primary" @click="app.respondFriendRequest(r.id, true)"><i class="fas fa-check"></i> 同意</button>
                <button class="dt-btn" @click="app.respondFriendRequest(r.id, false)"><i class="fas fa-times"></i> 拒绝</button>
              </div>
            </div>
          </div>
        </template>
        <div class="block-title">全部好友（{{ app.friends.length }}）</div>
        <div class="member-list">
          <div v-for="f in app.friends" :key="f.userId" class="member-row"
               @contextmenu.prevent="openFriendMenu($event, f)" @click="app.openDm(f.userId, f.nick || f.username)">
            <UserAvatar :nick="f.nick || f.username" :avatar="f.avatar" :size="36" />
            <div class="member-info">
              <div class="member-name">{{ f.nick || f.username }}</div>
              <div class="member-sub"><i class="fas fa-user"></i> {{ f.username }}</div>
            </div>
          </div>
          <div v-if="app.friends.length === 0" class="hint">暂无好友，点击右上角 + 添加</div>
        </div>
      </div>
    </template>

    <!-- 企业/团队邀请 -->
    <template v-else-if="scope === 'invites'">
      <div class="content-head"><i class="far fa-envelope"></i><span class="content-title">企业/团队邀请</span></div>
      <div class="content-scroll">
        <!-- 待处理公司邀请 -->
        <template v-if="app.companyInvites.length">
          <div class="block-title">企业邀请（{{ app.companyInvites.length }}）</div>
          <div class="member-list" style="margin-bottom:16px">
            <div v-for="inv in app.companyInvites" :key="inv.id" class="member-row">
              <div class="member-av group">{{ (inv.companyName || '企').slice(0, 1) }}</div>
              <div class="member-info">
                <div class="member-name">{{ inv.companyName || '企业' }}</div>
                <div class="member-sub">{{ inv.inviterNick || inv.username || '对方' }} 邀请你加入</div>
              </div>
              <div style="display:flex;gap:6px">
                <button class="dt-btn dt-btn-primary" @click="app.respondCompanyInvite(inv.id, true)"><i class="fas fa-check"></i> 同意</button>
                <button class="dt-btn" @click="app.respondCompanyInvite(inv.id, false)"><i class="fas fa-times"></i> 拒绝</button>
              </div>
            </div>
          </div>
        </template>

        <!-- 待处理群邀请 -->
        <template v-if="app.groupInvites.length">
          <div class="block-title">群邀请（{{ app.groupInvites.length }}）</div>
          <div class="member-list" style="margin-bottom:16px">
            <div v-for="inv in app.groupInvites" :key="inv.id" class="member-row">
              <div class="member-av group">{{ (inv.groupName || '群').slice(0, 1) }}</div>
              <div class="member-info">
                <div class="member-name">{{ inv.groupName || '群聊' }}</div>
                <div class="member-sub">{{ inv.inviterNick || inv.username || '对方' }} 邀请你加入群</div>
              </div>
              <div style="display:flex;gap:6px">
                <button class="dt-btn dt-btn-primary" @click="app.respondGroupInvite(inv.id, true)"><i class="fas fa-check"></i> 同意</button>
                <button class="dt-btn" @click="app.respondGroupInvite(inv.id, false)"><i class="fas fa-times"></i> 拒绝</button>
              </div>
            </div>
          </div>
        </template>

        <div v-if="!app.companyInvites.length && !app.groupInvites.length" class="hint pad">暂无待处理的企业或群邀请</div>
      </div>
    </template>

    <!-- 创建或加入企业/团队 -->
    <template v-else-if="scope === 'create'">
      <div class="content-head"><i class="fas fa-building"></i><span class="content-title">创建或加入企业/团队</span></div>
      <div class="content-scroll">
        <div class="card">
          <div class="card-title"><i class="fas fa-plus"></i> 创建企业/团队</div>
          <div class="form-row">
            <input v-model="newCompanyName" class="input" placeholder="企业/团队名称" maxlength="64" />
            <button class="dt-btn dt-btn-primary" :disabled="!newCompanyName.trim()" @click="doCreateCompany">创建</button>
          </div>
        </div>
        <div class="card">
          <div class="card-title"><i class="fas fa-sign-in-alt"></i> 加入企业/团队</div>
          <div class="form-row">
            <input v-model="joinCompanyCode" class="input" placeholder="输入企业加入码" maxlength="32" />
            <button class="dt-btn dt-btn-primary" :disabled="!joinCompanyCode.trim()" @click="doJoinCompany">加入</button>
          </div>
        </div>
      </div>
    </template>

    <!-- 群聊（独立：不在公司内也可创建/加入群） -->
    <template v-else-if="scope === 'groups'">
      <div class="content-head">
        <i class="fas fa-users"></i><span class="content-title">群聊</span>
        <button class="dt-btn dt-btn-primary head-add" @click="openQuickAdd('joinGroup')"><i class="fas fa-plus"></i></button>
      </div>
      <div class="content-scroll">
        <!-- 已加入的群列表（含非公司群） -->
        <div v-if="app.groups.length" class="member-list">
          <div v-for="g in app.groups" :key="g.id" class="member-row" @contextmenu.prevent="openGroupMenu($event, g)" @click="app.openGroup(g.id, g.name)">
            <div class="member-av group">{{ g.name.slice(0, 1) }}</div>
            <div class="member-info">
              <div class="member-name">{{ g.name }}</div>
              <div class="member-sub">
                <span v-if="g.companyId === 0" class="tag" style="color:#9aa4b2;border-color:#9aa4b2">非公司群</span>
                <span v-else-if="!isMainGroup(g)"><i class="fas fa-hashtag"></i> {{ g.code }}</span>
                <span v-else class="tag" style="color:#1677ff;border-color:#1677ff">总群</span>
              </div>
            </div>
          </div>
        </div>
        <div v-else class="hint pad">暂无群，点击右上角 + 创建或加入</div>
      </div>
    </template>

    <!-- 成员右键菜单 -->
    <div v-if="memberMenu" class="ctx-menu" :style="{ left: memberMenu.x + 'px', top: memberMenu.y + 'px' }" @click.stop>
      <button class="ctx-item" @click="app.openDm(memberMenu.user.userId, memberMenu.user.nick || memberMenu.user.username); closeMenus()"><i class="fas fa-comment"></i> 发起私聊</button>
      <button class="ctx-item" @click="rtc.startDmCall(memberMenu.user.userId, 'video'); closeMenus()"><i class="fas fa-video"></i> 通话</button>
      <button v-if="app.isAdmin && memberMenu.user.userId !== myId" class="ctx-item" @click="doKickMember(memberMenu.user.userId)"><i class="fas fa-user-minus"></i> 移出企业</button>
      <button v-if="app.isAdmin && memberMenu.user.userId !== myId && memberMenu.user.role !== 'owner'" class="ctx-item" @click="doSetAdmin(memberMenu.user.userId, memberMenu.user.role === 'admin' ? 'member' : 'admin')">
        <i class="fas fa-user-cog"></i> {{ memberMenu.user.role === 'admin' ? '取消管理员' : '设为管理员' }}
      </button>
    </div>

    <!-- 好友右键菜单 -->
    <div v-if="friendMenu" class="ctx-menu" :style="{ left: friendMenu.x + 'px', top: friendMenu.y + 'px' }" @click.stop>
      <button class="ctx-item" @click="app.openDm(friendMenu.f.userId, friendMenu.f.nick || friendMenu.f.username); closeFriendMenu()"><i class="fas fa-comment"></i> 发起私信</button>
      <button class="ctx-item" @click="rtc.startDmCall(friendMenu.f.userId, 'video'); closeFriendMenu()"><i class="fas fa-video"></i> 通话</button>
      <button class="ctx-item danger" @click="friendConfirm = friendMenu.f; closeFriendMenu()"><i class="fas fa-trash"></i> 删除好友</button>
    </div>

    <!-- 转让公司候选 -->
    <div v-if="companyTransferPick" class="t-mask" @click.self="companyTransferPick = false">
      <div class="t-card">
        <div class="t-head">转让「{{ app.activeCompany?.name }}」给
          <button class="t-close" @click="companyTransferPick = false"><i class="fas fa-times"></i></button>
        </div>
        <div class="t-list">
          <div v-for="u in app.members.filter((x) => x.userId !== myId)" :key="u.userId" class="t-item" @click="doTransferCompany(u)">
            <UserAvatar :nick="u.nick || u.username" :avatar="u.avatar" :size="30" />
            <span>{{ u.nick || u.username }}</span>
          </div>
          <div v-if="!app.members.filter((x) => x.userId !== myId).length" class="t-empty">没有可转让的成员</div>
        </div>
      </div>
    </div>

    <!-- 审批设置：公司默认审批抄送人（owner/admin） -->
    <div v-if="showApprovalSettings" class="modal-mask" @click.self="showApprovalSettings = false">
      <div class="modal">
        <div class="modal-head">审批设置</div>
        <div class="modal-body">
          <p class="modal-desc">默认审批抄送人：发起审批时默认带出（审批页可替换/清空，非强制）。</p>
          <div style="margin-top: 12px">
            <div style="font-size: 13px; color: var(--dt-text-2); margin-bottom: 6px">默认抄送人</div>
            <CompanyContactPicker v-model="approvalCc" title="选择默认抄送人" placeholder="选择默认抄送人" />
          </div>
          <div style="margin-top: 14px">
            <div style="font-size: 13px; color: var(--dt-text-2); margin-bottom: 6px">审批提示音（本公司；留空用全局消息音）</div>
            <div style="display:flex; align-items:center; gap:10px">
              <span style="font-size:12px; color:var(--dt-text-2); flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap" :title="companySoundPath()">
                {{ companySoundPath() ? shortSoundName(companySoundPath()) : '默认（全局消息提示音）' }}
              </span>
              <button class="dt-btn" @click="pickCompanySound">选择</button>
              <button v-if="companySoundPath()" class="dt-btn" @click="clearCompanySound">恢复默认</button>
            </div>
          </div>
        </div>
        <div class="modal-foot">
          <button class="dt-btn" @click="showApprovalSettings = false">取消</button>
          <button class="dt-btn dt-btn-primary" @click="saveApprovalSettings">保存</button>
        </div>
      </div>
    </div>

    <!-- 审批人列表：公司所有审批通用的可审批人员（owner/admin） -->
    <div v-if="showApproverList" class="modal-mask" @click.self="showApproverList = false">
      <div class="modal">
        <div class="modal-head">审批人列表</div>
        <div class="modal-body">
          <p class="modal-desc">公司内具备审批资格的人员：本名单成员在所有审批（考勤/报销/垫付/上网申请）中均可审批；公司管理员与全局管理员恒可审批，不在此名单内也有效。</p>
          <div style="margin-top: 12px">
            <div style="font-size: 13px; color: var(--dt-text-2); margin-bottom: 6px">可审批人员</div>
            <CompanyContactPicker v-model="approverList" title="选择审批人" placeholder="选择审批人" />
          </div>
        </div>
        <div class="modal-foot">
          <button class="dt-btn" @click="showApproverList = false">取消</button>
          <button class="dt-btn dt-btn-primary" @click="saveApproverList">保存</button>
        </div>
      </div>
    </div>

    <!-- 删除好友二次确认 -->
    <div v-if="friendConfirm" class="modal-mask" @click.self="friendConfirm = null">
      <div class="modal confirm">
        <div class="modal-head">删除好友</div>
        <div class="modal-body"><p class="modal-desc">确定删除好友「{{ friendConfirm.nick || friendConfirm.username }}」？删除后需重新添加。</p></div>
        <div class="modal-foot">
          <button class="dt-btn" @click="friendConfirm = null">取消</button>
          <button class="dt-btn dt-btn-danger" @click="doRemoveFriend">确定删除</button>
        </div>
      </div>
    </div>

    <!-- 群右键菜单 -->
    <div v-if="groupMenu" class="ctx-menu" :style="{ left: groupMenu.x + 'px', top: groupMenu.y + 'px' }" @click.stop>
      <button class="ctx-item" @click="app.openGroup(groupMenu.group.id, groupMenu.group.name); closeMenus()"><i class="fas fa-comment"></i> 打开群</button>
      <button class="ctx-item" @click="doLeaveGroup(groupMenu.group.id)"><i class="fas fa-sign-out-alt"></i> 退出群</button>
    </div>

    <!-- 快捷操作弹窗：7 个标签页 -->
    <div v-if="showQuickAdd" class="qa-mask" @click.self="showQuickAdd = false">
      <div class="qa-box">
        <div class="qa-tabs">
          <button class="qa-tab" :class="{ active: quickAddTab === 'addFriend' }" @click="quickAddTab = 'addFriend'"><i class="fas fa-user-plus"></i> 添加好友</button>
          <button class="qa-tab" :class="{ active: quickAddTab === 'joinGroup' }" @click="quickAddTab = 'joinGroup'"><i class="fas fa-sign-in-alt"></i> 加入群聊</button>
          <button class="qa-tab" :class="{ active: quickAddTab === 'createGroup' }" @click="quickAddTab = 'createGroup'"><i class="fas fa-users"></i> 创建群聊</button>
          <button class="qa-tab" :class="{ active: quickAddTab === 'joinCompany' }" @click="quickAddTab = 'joinCompany'"><i class="fas fa-building"></i> 加入公司</button>
          <button class="qa-tab" :class="{ active: quickAddTab === 'createCompany' }" @click="quickAddTab = 'createCompany'"><i class="fas fa-plus-square"></i> 创建公司</button>
          <button class="qa-tab" :class="{ active: quickAddTab === 'joinMeeting' }" @click="quickAddTab = 'joinMeeting'"><i class="fas fa-video"></i> 加入会议</button>
          <button class="qa-tab" :class="{ active: quickAddTab === 'createMeeting' }" @click="quickAddTab = 'createMeeting'"><i class="fas fa-video"></i> 创建会议</button>
        </div>

        <!-- 添加好友 -->
        <div v-if="quickAddTab === 'addFriend'" class="qa-body">
          <div class="qa-field">
            <input v-model="qFriendKeyword" class="input" placeholder="搜索用户 ID / 用户名 / 昵称" maxlength="64" @keyup.enter="qDoSearchFriend" />
            <button class="dt-btn dt-btn-primary" :disabled="qFriendSearching" @click="qDoSearchFriend"><i class="fas fa-search"></i></button>
          </div>
          <div class="qa-pick-list">
            <div v-if="qFriendSearching" class="qa-empty">搜索中…</div>
            <template v-else>
              <div v-for="u in qFriendResults" :key="u.id" class="qa-pick-item" style="cursor:default">
                <UserAvatar :nick="u.nick || u.username" :avatar="u.avatar" :size="28" />
                <div class="qa-pick-info">
                  <div class="qa-pick-name">{{ u.nick || u.username }}</div>
                  <div class="qa-pick-sub">@{{ u.username }} · ID {{ u.id }}</div>
                </div>
                <button class="dt-btn" :class="qIsFriendOf(u) ? 'dt-btn-gray' : 'dt-btn-primary'" :disabled="qIsFriendOf(u)" @click="!qIsFriendOf(u) && qDoAddFriend(u)">
                  {{ qIsFriendOf(u) ? '已添加' : '添加' }}
                </button>
              </div>
              <div v-if="qFriendKeyword.trim() && qFriendResults.length === 0" class="qa-empty">未找到匹配用户</div>
            </template>
          </div>
          <div class="qa-foot">
            <button class="dt-btn" @click="showQuickAdd = false">关闭</button>
          </div>
        </div>

        <!-- 加入群聊（搜索 + 申请加入） -->
        <div v-else-if="quickAddTab === 'joinGroup'" class="qa-body">
          <div class="qa-field">
            <input v-model="qGroupKeyword" class="input" placeholder="搜索群 ID / 群名称 / 输入群加入码" maxlength="64" @keyup.enter="qDoSearchGroups" />
            <button class="dt-btn dt-btn-primary" :disabled="qGroupSearching" @click="qDoSearchGroups"><i class="fas fa-search"></i></button>
          </div>
          <!-- 群加入码直接加入 -->
          <div class="qa-field" style="margin-top:8px">
            <input v-model="qJoinCode" class="input" placeholder="群加入码（直接加入）" maxlength="32" @keyup.enter="qDoJoinGroup" />
            <button class="dt-btn dt-btn-primary" :disabled="!qJoinCode.trim()" @click="qDoJoinGroup">直接加入</button>
          </div>
          <div class="qa-pick-list">
            <div v-if="qGroupSearching" class="qa-empty">搜索中…</div>
            <template v-else>
              <div v-for="g in qGroupResults" :key="g.id" class="qa-pick-item" style="cursor:default">
                <div class="member-av group" style="width:28px;height:28px;font-size:12px">{{ g.name.slice(0,1) }}</div>
                <div class="qa-pick-info">
                  <div class="qa-pick-name">{{ g.name }}</div>
                  <div class="qa-pick-sub">ID {{ g.id }}<span v-if="g.companyId === 0" class="tag" style="margin-left:6px">非公司群</span></div>
                </div>
                <button v-if="!g.joined" class="dt-btn dt-btn-primary" @click="qDoRequestJoinGroup(g.id)">申请加入</button>
                <span v-else class="qa-pick-check" style="color:var(--dt-primary)"><i class="fas fa-check"></i> 已加入</span>
              </div>
              <div v-if="qGroupKeyword.trim() && qGroupResults.length === 0" class="qa-empty">未找到匹配群</div>
            </template>
          </div>
          <div class="qa-foot">
            <button class="dt-btn" @click="showQuickAdd = false">关闭</button>
          </div>
        </div>

        <!-- 创建群聊（选人） -->
        <div v-else-if="quickAddTab === 'createGroup'" class="qa-body">
          <div class="qa-field">
            <input v-model="qGroupName" class="input" placeholder="群名称" maxlength="64" />
          </div>
          <div class="qa-pick-label">选择成员（{{ qSelectedUsers.size }} 已选）</div>
          <div class="qa-pick-list">
            <div v-for="u in pickUsers" :key="u.id" class="qa-pick-item" :class="{ selected: qSelectedUsers.has(u.id) }" @click="togglePickUser(u.id)">
              <UserAvatar :nick="u.nick || u.username" :avatar="u.avatar" :size="28" />
              <span class="qa-pick-name">{{ u.nick || u.username }}</span>
              <i v-if="qSelectedUsers.has(u.id)" class="fas fa-check qa-pick-check"></i>
            </div>
            <div v-if="pickUsers.length === 0" class="qa-empty">暂无可选成员</div>
          </div>
          <div class="qa-foot">
            <button class="dt-btn" @click="showQuickAdd = false">取消</button>
            <button class="dt-btn dt-btn-primary" :disabled="!qGroupName.trim()" @click="qDoCreateGroup">创建</button>
          </div>
        </div>

        <!-- 加入公司（搜索 + 申请加入） -->
        <div v-else-if="quickAddTab === 'joinCompany'" class="qa-body">
          <div class="qa-field">
            <input v-model="qCompanyKeyword" class="input" placeholder="搜索公司 ID / 公司名称 / 输入公司加入码" maxlength="64" @keyup.enter="qDoSearchCompanies" />
            <button class="dt-btn dt-btn-primary" :disabled="qCompanySearching" @click="qDoSearchCompanies"><i class="fas fa-search"></i></button>
          </div>
          <!-- 公司加入码直接加入 -->
          <div class="qa-field" style="margin-top:8px">
            <input v-model="joinCompanyCode" class="input" placeholder="公司加入码（直接加入）" maxlength="32" @keyup.enter="doJoinCompany" />
            <button class="dt-btn dt-btn-primary" :disabled="!joinCompanyCode.trim()" @click="doJoinCompany">直接加入</button>
          </div>
          <div class="qa-pick-list">
            <div v-if="qCompanySearching" class="qa-empty">搜索中…</div>
            <template v-else>
              <div v-for="c in qCompanyResults" :key="c.id" class="qa-pick-item" style="cursor:default">
                <div class="member-av group" style="width:28px;height:28px;font-size:12px">{{ c.name.slice(0,1) }}</div>
                <div class="qa-pick-info">
                  <div class="qa-pick-name">{{ c.name }}</div>
                  <div class="qa-pick-sub">ID {{ c.id }}</div>
                </div>
                <button v-if="!c.joined" class="dt-btn dt-btn-primary" @click="qDoRequestJoinCompany(c.id)">申请加入</button>
                <span v-else class="qa-pick-check" style="color:var(--dt-primary)"><i class="fas fa-check"></i> 已加入</span>
              </div>
              <div v-if="qCompanyKeyword.trim() && qCompanyResults.length === 0" class="qa-empty">未找到匹配公司</div>
            </template>
          </div>
          <div class="qa-foot">
            <button class="dt-btn" @click="showQuickAdd = false">关闭</button>
          </div>
        </div>

        <!-- 创建公司 -->
        <div v-else-if="quickAddTab === 'createCompany'" class="qa-body">
          <div class="qa-field">
            <input v-model="qNewCompanyName" class="input" placeholder="公司名称" maxlength="64" />
          </div>
          <div class="qa-foot">
            <button class="dt-btn" @click="showQuickAdd = false">取消</button>
            <button class="dt-btn dt-btn-primary" :disabled="!qNewCompanyName.trim()" @click="qDoCreateCompany">创建</button>
          </div>
        </div>

        <!-- 加入会议 -->
        <div v-else-if="quickAddTab === 'joinMeeting'" class="qa-body">
          <div class="qa-field">
            <input class="input" placeholder="输入会议码加入会议" maxlength="64" />
          </div>
          <div class="qa-empty">会议码加入功能在「会议」标签页中使用</div>
          <div class="qa-foot">
            <button class="dt-btn" @click="showQuickAdd = false">关闭</button>
          </div>
        </div>

        <!-- 创建会议 -->
        <div v-else-if="quickAddTab === 'createMeeting'" class="qa-body">
          <div class="qa-empty">创建会议请在「会议」标签页中操作</div>
          <div class="qa-foot">
            <button class="dt-btn" @click="showQuickAdd = false">关闭</button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="promptMsg" class="prompt-toast">{{ promptMsg }}</div>
  </div>
</template>

<style scoped>
.c-content { flex: 1; min-width: 0; background: var(--dt-bg-app); display: flex; flex-direction: column; overflow: hidden; position: relative; }
.content-head {
  flex-shrink: 0; display: flex; align-items: center; gap: 8px;
  padding: 14px 18px; background: #fff; border-bottom: 1px solid var(--dt-border-light);
  color: var(--dt-primary); font-size: 15px;
}
.content-title { font-weight: 600; color: var(--dt-text); }
.head-add { margin-left: auto; height: 30px; padding: 0 12px; font-size: 12px; }
.company-logo { width: 22px; height: 22px; border-radius: 5px; object-fit: cover; flex-shrink: 0; background: #f2f4f7; }
.ch-logo-fallback { color: var(--dt-primary); font-size: 16px; flex-shrink: 0; }
.ch-sub { font-size: 12px; color: var(--dt-text-4); font-weight: 400; }
.crumb { font-weight: 400; color: var(--dt-text-3); font-size: 14px; }
.head-company { justify-content: space-between; gap: 12px; }
.ch-left { display: inline-flex; align-items: center; gap: 8px; min-width: 0; flex: 1 1 auto; }
.ch-center { display: inline-flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.ch-right { display: inline-flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.ch-dot { width: 4px; height: 4px; border-radius: 50%; background: var(--dt-border, #e3e6eb); display: inline-block; }
.company-join { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; }
.company-gear { position: relative; display: inline-flex; align-items: center; }
.gear-btn {
  background: transparent; border: none; color: var(--dt-text-3); font-size: 16px;
  cursor: pointer; padding: 4px 6px; border-radius: 6px; line-height: 1;
}
.gear-btn:hover { color: var(--dt-primary); background: var(--dt-hover, #f2f4f7); }
.company-menu {
  position: absolute; right: 0; top: 30px; z-index: 50; min-width: 150px;
  background: #fff; border: 1px solid var(--dt-border); border-radius: 8px;
  box-shadow: 0 6px 20px rgba(0,0,0,.12); padding: 4px; display: flex; flex-direction: column;
}
.cm-item {
  display: flex; align-items: center; gap: 8px; background: transparent; border: none;
  padding: 8px 12px; border-radius: 6px; font-size: 13px; color: var(--dt-text);
  cursor: pointer; text-align: left; width: 100%;
}
.cm-item:hover { background: #f2f6ff; color: var(--dt-primary); }
.cm-item.danger { color: var(--dt-danger, #e34d59); }
.cm-item.danger:hover { background: #fff1f0; color: #d92b3a; }
.cm-sep { height: 1px; background: var(--dt-border-light, #eee); margin: 4px 6px; }
.company-code-toggle {
  background: #fff; border: 1px solid var(--dt-border); color: var(--dt-text-3);
  font-size: 12px; padding: 3px 10px; border-radius: 6px; cursor: pointer;
}
.company-code-toggle:hover { color: var(--dt-primary); border-color: var(--dt-primary); }
.company-code-val {
  background: #f0f6ff; border: 1px dashed var(--dt-primary); color: var(--dt-primary);
  font-size: 12px; padding: 3px 10px; border-radius: 6px; font-weight: 600; letter-spacing: 1px;
}
.content-scroll { flex: 1; overflow-y: auto; padding: 14px 18px; }
.block-title { font-size: 13px; color: var(--dt-text-3); font-weight: 600; margin: 12px 0 8px; display: flex; align-items: center; gap: 6px; }
.group-block { margin-bottom: 6px; }
.grow { display: flex; align-items: center; gap: 10px; padding: 9px 10px; border-radius: 8px; background: #fff; margin-bottom: 8px; cursor: pointer; }
.grow:hover { background: var(--dt-hover); }
.g-av { width: 36px; height: 36px; border-radius: 50%; background: linear-gradient(135deg, #00b0a0, #33c0b0); color: #fff; display: flex; align-items: center; justify-content: center; font-size: 14px; flex-shrink: 0; }
.g-name { flex: 1; font-size: 14px; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.g-code { font-size: 12px; color: var(--dt-text-3); }
.member-list { display: flex; flex-direction: column; gap: 2px; }
.member-row { display: flex; align-items: center; gap: 10px; padding: 9px 10px; border-radius: 8px; cursor: pointer; background: #fff; }
.member-row:hover { background: var(--dt-hover); }
.member-row.me { background: var(--dt-active-weak, #f7faff); }
.member-av { width: 36px; height: 36px; border-radius: 50%; background: linear-gradient(135deg, #0089ff, #5cb6ff); color: #fff; display: flex; align-items: center; justify-content: center; font-size: 14px; flex-shrink: 0; }
.member-av.group { background: linear-gradient(135deg, #00b0a0, #33c0b0); }
.member-av.friend { background: linear-gradient(135deg, #6b7bff, #9aa5ff); }
.member-info { flex: 1; min-width: 0; }
.member-name { font-size: 14px; color: var(--dt-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.member-sub { font-size: 12px; color: var(--dt-text-3); display: flex; align-items: center; gap: 5px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dt-success); display: inline-block; }
.dot.off { background: var(--dt-text-4); }
.tag { font-size: 11px; border: 1px solid currentColor; border-radius: 4px; padding: 0 4px; margin-left: 6px; }
.tag.owner { color: var(--dt-danger); }
.tag.admin { color: #7a5af5; }
.hint { font-size: 13px; color: var(--dt-text-4); }
.hint.pad { padding: 20px; text-align: center; }
.form-block { max-width: 480px; }
.form-row { display: flex; gap: 8px; align-items: center; }
.input { flex: 1; height: 38px; border: 1px solid var(--dt-border); border-radius: 6px; padding: 0 12px; font-size: 14px; color: var(--dt-text); outline: none; background: #fff; }
.input:focus { border-color: var(--dt-primary); }
.form-hint { font-size: 12px; color: var(--dt-text-4); margin-top: 10px; }
.friend-results { margin-top: 12px; display: flex; flex-direction: column; gap: 6px; }
.card { background: #fff; border-radius: 10px; padding: 16px; margin-bottom: 12px; max-width: 520px; }
.card-title { font-size: 14px; font-weight: 600; margin-bottom: 12px; display: flex; align-items: center; gap: 8px; color: var(--dt-text); }
.dt-btn { height: 36px; padding: 0 16px; border-radius: 6px; font-size: 13px; border: 1px solid var(--dt-border); background: #fff; color: var(--dt-text-2); cursor: pointer; }
.dt-btn:hover { border-color: var(--dt-primary); color: var(--dt-primary); }
.dt-btn-primary { background: var(--dt-primary); color: #fff; border-color: var(--dt-primary); }
.dt-btn-primary:hover { color: #fff; }
.dt-btn-gray { background: #f0f1f3; color: #a6aab2; border-color: #e6e8eb; cursor: not-allowed; }
.dt-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.ctx-menu { position: fixed; background: #fff; border: 1px solid var(--dt-border-light); border-radius: 8px; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.14); padding: 4px; z-index: 120; }
.ctx-item { display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 6px; font-size: 13px; color: var(--dt-text); width: 100%; text-align: left; white-space: nowrap; }
.ctx-item:hover { background: var(--dt-hover); }
.ctx-item.danger { color: var(--dt-danger, #e34d59); }
.ctx-item.danger:hover { background: rgba(227, 77, 89, 0.08); }
.modal-mask { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); display: flex; align-items: center; justify-content: center; z-index: 160; }
.modal { width: 400px; background: #fff; border-radius: 12px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.18); overflow: hidden; }
.modal-head { padding: 16px 20px; font-size: 15px; font-weight: 600; color: var(--dt-text); border-bottom: 1px solid var(--dt-border-light); }
.modal-body { padding: 18px 20px; }
.modal-desc { font-size: 13px; color: var(--dt-text-3); margin: 0; }
.modal-foot { display: flex; justify-content: flex-end; gap: 10px; padding: 14px 20px; border-top: 1px solid var(--dt-border-light); }
.dt-btn-danger { background: var(--dt-danger, #e34d59); color: #fff; border-color: var(--dt-danger, #e34d59); }
.dt-btn-danger:hover { color: #fff; opacity: 0.9; }
.prompt-toast { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); background: rgba(0, 0, 0, 0.75); color: #fff; font-size: 13px; padding: 8px 16px; border-radius: 6px; z-index: 200; }
.company-code-toggle.danger:hover { color: var(--dt-danger, #e34d59); border-color: var(--dt-danger, #e34d59); }
.t-mask { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.4); display: flex; align-items: center; justify-content: center; z-index: 220; }
.t-card { width: min(420px, 84vw); max-height: 60vh; display: flex; flex-direction: column; background: #fff; border-radius: 10px; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25); overflow: hidden; }
.t-head { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; border-bottom: 1px solid var(--dt-border-light, #eee); font-weight: 600; font-size: 14px; flex-shrink: 0; }
.t-list { flex: 1; min-height: 0; overflow-y: auto; }
.t-close { border: none; background: none; font-size: 15px; color: #999; cursor: pointer; }
.t-item { display: flex; align-items: center; gap: 10px; padding: 10px 14px; cursor: pointer; font-size: 13px; }
.t-item:hover { background: #e6f4ff; }
.t-empty { padding: 20px; text-align: center; color: #bbb; font-size: 13px; }

/* 快捷操作弹窗 */
.qa-mask { position: fixed; inset: 0; background: rgba(0,0,0,0.45); display: flex; align-items: center; justify-content: center; z-index: 250; }
.qa-box { width: min(560px, 90vw); max-height: 70vh; display: flex; flex-direction: column; background: #fff; border-radius: 12px; box-shadow: 0 12px 40px rgba(0,0,0,0.18); overflow: hidden; }
.qa-tabs { display: flex; border-bottom: 1px solid var(--dt-border-light); flex-shrink: 0; overflow-x: auto; }
.qa-tab { flex: 1 0 auto; padding: 12px 10px; text-align: center; font-size: 13px; color: var(--dt-text-3); cursor: pointer; border-bottom: 2px solid transparent; transition: all .15s; white-space: nowrap; }
.qa-tab:hover { color: var(--dt-text); }
.qa-tab.active { color: var(--dt-primary); border-bottom-color: var(--dt-primary); font-weight: 600; }
.qa-body { flex: 1; display: flex; flex-direction: column; padding: 16px; overflow: hidden; }
.qa-field { display: flex; gap: 8px; margin-bottom: 12px; }
.qa-field .input { flex: 1; }
.qa-pick-label { font-size: 12px; color: var(--dt-text-3); margin-bottom: 8px; }
.qa-pick-list { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; min-height: 0; }
.qa-pick-item { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; cursor: pointer; }
.qa-pick-item:hover { background: var(--dt-hover); }
.qa-pick-item.selected { background: var(--dt-active-weak, #f0f5ff); }
.qa-pick-name { flex: 1; font-size: 14px; color: var(--dt-text); }
.qa-pick-info { flex: 1; min-width: 0; }
.qa-pick-sub { font-size: 12px; color: var(--dt-text-3); }
.qa-pick-check { color: var(--dt-primary); font-size: 14px; }
.qa-empty { padding: 20px; text-align: center; color: var(--dt-text-4); font-size: 13px; }
.qa-foot { display: flex; justify-content: flex-end; gap: 10px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--dt-border-light); flex-shrink: 0; }
</style>
