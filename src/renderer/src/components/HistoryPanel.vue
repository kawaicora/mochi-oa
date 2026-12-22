<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useAppStore } from '../stores/app'
import { useServerStore } from '../stores/server'
import MsgVideo from './MsgVideo.vue'
import MsgAudio from './MsgAudio.vue'
import UserAvatar from './UserAvatar.vue'
import {
  isApprovalCardKind,
  parseApprovalCard,
  detectApprovalCard,
  APPROVAL_CARD_TITLE,
  type ApprovalCardKind,
} from '../utils/approval-card'
import { fileNameOf } from '../utils/file-transfer'
import type { ServerChatMessage } from '@shared/server-types'

const emit = defineEmits<{ close: [] }>()

const app = useAppStore()
const server = useServerStore()

const PAGE_SIZE = 50

const messages = ref<ServerChatMessage[]>([])
const beforeId = ref(0)
const loading = ref(false)
const loadingMore = ref(false)
const noMore = ref(false)
const keyword = ref('')
const menu = ref<{ x: number; y: number; id: string } | null>(null)

const listEl = ref<HTMLDivElement | null>(null)
const myId = computed(() => server.state.userId ?? 0)
const selected = computed(() => app.selected)

/** 卡片解析（kind 优先，content 兜底），与主聊天窗口口径一致 */
function resolveCard(m: ServerChatMessage): { kind: ApprovalCardKind; data: ReturnType<typeof parseApprovalCard> } | null {
  if (isApprovalCardKind(m.kind)) return { kind: m.kind, data: parseApprovalCard(m.content) }
  return detectApprovalCard(m.content)
}

function cardLabel(m: ServerChatMessage): string {
  const r = resolveCard(m)
  if (!r) return '申请卡片'
  return r.data.title || APPROVAL_CARD_TITLE[r.kind]
}

function cardSummary(m: ServerChatMessage): string {
  const r = resolveCard(m)
  if (!r) return m.content
  const st = r.data.status === 'approved' ? ' · 已通过' : r.data.status === 'rejected' ? ' · 已驳回' : ''
  return `${r.data.byNick || ''}：${r.data.body || ''}${st}`
}

function displayName(m: ServerChatMessage): string {
  return m.fromId === myId.value ? '我' : m.nick || ''
}

function isImageUrl(url: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|svg)(\?|$)/i.test(url)
}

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

function folderNameOf(content: string): string {
  return decodeURIComponent(content.split('/').pop() || '文件夹')
}

function fmtTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 关键词过滤：正文 / 文件名 / 昵称（仅过滤当前已加载消息） */
const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return messages.value
  return messages.value.filter((m) => {
    if (m.content.toLowerCase().includes(kw)) return true
    if ((m.nick || '').toLowerCase().includes(kw)) return true
    if (m.kind === 'file' || m.kind === 'image' || m.kind === 'video' || m.kind === 'audio') {
      if (fileNameOf(m.content).toLowerCase().includes(kw)) return true
    }
    if (m.kind === 'folder') {
      if (folderNameOf(m.content).toLowerCase().includes(kw)) return true
    }
    return false
  })
})

async function fetchBatch(useBefore: number): Promise<ServerChatMessage[]> {
  const s = selected.value
  if (!s) return []
  const ack = s.kind === 'group'
    ? await window.pantry.serverChatHistory(s.groupId ?? 0, useBefore || undefined, PAGE_SIZE)
    : await window.pantry.serverDmHistory(s.dmUserId ?? 0, useBefore || undefined, PAGE_SIZE)
  const list = (ack as { data?: { messages?: ServerChatMessage[] } }).data?.messages ?? []
  return list
}

/** 首批加载：覆盖列表，游标指向最早一条；初始定位到最新（底部） */
async function loadFirst(): Promise<void> {
  if (!selected.value || loading.value) return
  loading.value = true
  try {
    const list = await fetchBatch(0)
    const arr = list.slice().reverse()
    const seen = new Set(messages.value.map((m) => m.id))
    messages.value = arr.filter((m) => !seen.has(m.id))
    for (const m of messages.value) void app.ensureLocalPreview(m)
    beforeId.value = messages.value.length ? Number(messages.value[0].id) : 0
    noMore.value = arr.length < PAGE_SIZE
    await nextTick()
    const el = listEl.value
    if (el) el.scrollTop = el.scrollHeight
  } finally {
    loading.value = false
  }
}

/** 向上流式加载更早一批，前置到列表头部，并保持当前可视位置不跳动 */
async function loadMore(): Promise<void> {
  if (loadingMore.value || noMore.value || !beforeId.value || keyword.value.trim()) return
  const el = listEl.value
  const oldHeight = el?.scrollHeight ?? 0
  loadingMore.value = true
  try {
    const list = await fetchBatch(beforeId.value)
    if (!list.length) {
      noMore.value = true
      return
    }
    const arr = list.slice().reverse()
    const seen = new Set(messages.value.map((m) => m.id))
    const prepend = arr.filter((m) => !seen.has(m.id))
    messages.value = [...prepend, ...messages.value]
    for (const m of prepend) void app.ensureLocalPreview(m)
    beforeId.value = messages.value.length ? Number(messages.value[0].id) : 0
    if (list.length < PAGE_SIZE) noMore.value = true
    await nextTick()
    if (el) el.scrollTop = el.scrollHeight - oldHeight
  } finally {
    loadingMore.value = false
  }
}

async function onScroll(e: Event): Promise<void> {
  const el = e.currentTarget as HTMLDivElement
  if (el.scrollTop < 60) await loadMore()
}

function openMenu(e: MouseEvent, m: ServerChatMessage): void {
  e.preventDefault()
  e.stopPropagation()
  menu.value = { x: e.clientX, y: e.clientY, id: m.id }
}

function closeMenu(): void {
  menu.value = null
}

/** 定位回主聊天窗口：切到当前会话并滚动高亮该消息 */
function locate(): void {
  const s = selected.value
  if (!s || !menu.value) return
  void app.navigateToConversation(s.conversationId, menu.value.id)
  closeMenu()
  emit('close')
}

function close(): void {
  closeMenu()
  emit('close')
}

function onDocClick(): void {
  closeMenu()
}

onMounted(() => {
  void loadFirst()
  document.addEventListener('click', onDocClick)
  document.addEventListener('contextmenu', onDocClick)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('contextmenu', onDocClick)
})
</script>

<template>
  <div class="hp-mask" @click.self="close">
    <div class="hp-panel">
      <div class="hp-head">
        <div class="hp-title">
          <i class="far fa-clock"></i>
          <span>{{ selected?.name || '' }}</span>
          <span class="hp-title-sub">历史消息</span>
        </div>
        <div class="hp-search">
          <i class="fas fa-search"></i>
          <input v-model="keyword" class="hp-search-input" placeholder="搜索消息 / 文件名 / 昵称" />
        </div>
        <button class="hp-x" @click="close" title="关闭"><i class="fas fa-times"></i></button>
      </div>

      <div ref="listEl" class="hp-body" @scroll="onScroll">
        <div v-if="loading && !messages.length" class="hp-tip">加载中…</div>
        <div v-else-if="!filtered.length" class="hp-tip">无匹配消息</div>

        <div
          v-for="m in filtered"
          :key="m.id"
          class="hp-row"
          :class="{ me: m.fromId === myId }"
          @contextmenu.prevent="openMenu($event, m)"
        >
          <UserAvatar :nick="m.nick" :avatar="m.avatar" :size="32" />
          <div class="hp-main">
            <div class="hp-meta">
              <span class="hp-nick">{{ displayName(m) }}</span>
              <span class="hp-time">{{ fmtTime(m.ts) }}</span>
            </div>
            <div class="hp-bubble">
              <span v-if="m.kind === 'text'">{{ m.content }}</span>

              <MsgVideo
                v-else-if="m.kind === 'video'"
                :src="app.localPreviewUrl(m)"
                :path="app.localCache[m.id]?.path"
                :content="m.content"
                :name="m.content"
                :server-url="server.settings.serverUrl"
              />

              <img
                v-else-if="m.kind === 'image' && isImageUrl(m.content)"
                :src="app.localPreviewUrl(m)"
                class="hp-img"
                @error="app.fallbackPreview(m)"
              />

              <MsgAudio v-else-if="m.kind === 'audio'" :m="m" />

              <div v-else-if="m.kind === 'folder'" class="hp-file">
                <i class="fas fa-folder hp-file-icon"></i>
                <span class="hp-file-name" :title="folderNameOf(m.content)">{{ folderNameOf(m.content) }}</span>
              </div>

              <div v-else-if="m.kind === 'file'" class="hp-file">
                <i :class="[fileIcon(m.content), 'hp-file-icon']"></i>
                <span class="hp-file-name" :title="fileNameOf(m.content)">{{ fileNameOf(m.content) }}</span>
              </div>

              <div v-else-if="resolveCard(m)" class="hp-card">
                <div class="hp-card-title">{{ cardLabel(m) }}</div>
                <div class="hp-card-b">{{ cardSummary(m) }}</div>
              </div>

              <span v-else>{{ m.content }}</span>
            </div>
          </div>
        </div>

        <div v-if="loadingMore" class="hp-tip">加载更早…</div>
        <div v-else-if="noMore && messages.length" class="hp-tip">没有更早的消息了</div>
      </div>

      <div v-if="menu" class="hp-menu" :style="{ left: menu.x + 'px', top: menu.y + 'px' }">
        <button class="hp-menu-item" @click="locate">
          <i class="fas fa-crosshairs"></i>&nbsp;定位到聊天
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hp-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 180;
}

.hp-panel {
  width: min(1080px, 94vw);
  height: min(88vh, 720px);
  background: var(--dt-bg, #fff);
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.35);
}

.hp-head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.08);
}

.hp-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  min-width: 0;
}

.hp-title > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hp-title-sub {
  color: var(--dt-text-sub, #888);
  font-weight: 400;
  font-size: 12px;
}

.hp-search {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  background: rgba(0, 0, 0, 0.05);
  border-radius: 8px;
  padding: 0 10px;
}

.hp-search i {
  color: var(--dt-text-sub, #888);
  font-size: 13px;
}

.hp-search-input {
  flex: 1;
  border: none;
  background: transparent;
  outline: none;
  height: 34px;
  font-size: 14px;
}

.hp-x {
  border: none;
  background: transparent;
  font-size: 16px;
  cursor: pointer;
  color: var(--dt-text-sub, #888);
}

.hp-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.hp-tip {
  text-align: center;
  color: var(--dt-text-sub, #888);
  font-size: 13px;
  padding: 10px 0;
}

.hp-row {
  display: flex;
  gap: 10px;
}

.hp-row.me {
  flex-direction: row-reverse;
}

.hp-main {
  max-width: 78%;
  display: flex;
  flex-direction: column;
}

.hp-row.me .hp-main {
  align-items: flex-end;
}

.hp-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

.hp-nick {
  font-size: 12px;
  color: var(--dt-text-sub, #888);
}

.hp-time {
  font-size: 11px;
  color: var(--dt-text-sub, #aaa);
}

.hp-bubble {
  background: rgba(0, 0, 0, 0.06);
  border-radius: 10px;
  padding: 8px 10px;
  max-width: 100%;
  word-break: break-word;
  white-space: pre-wrap;
  font-size: 14px;
}

.hp-row.me .hp-bubble {
  background: var(--dt-primary, #2f7bff);
  color: #fff;
}

.hp-img {
  max-width: 200px;
  max-height: 160px;
  border-radius: 8px;
  display: block;
  cursor: pointer;
}

.hp-file {
  display: flex;
  align-items: center;
  gap: 8px;
}

.hp-file-icon {
  font-size: 18px;
}

.hp-file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 240px;
}

.hp-card {
  min-width: 180px;
}

.hp-card-title {
  font-weight: 600;
  margin-bottom: 4px;
}

.hp-card-b {
  font-size: 13px;
  opacity: 0.85;
}

.hp-menu {
  position: fixed;
  z-index: 200;
  background: var(--dt-bg, #fff);
  border-radius: 8px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
  padding: 6px;
  min-width: 130px;
}

.hp-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: none;
  background: transparent;
  padding: 8px 10px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 14px;
  color: inherit;
}

.hp-menu-item:hover {
  background: rgba(0, 0, 0, 0.06);
}
</style>
