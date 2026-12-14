<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import {
  groupConversationsWithPrefs,
  resolveConversationDisplayTitle,
} from '../services/guide-helpers';

interface Conversation {
  id: string;
  summary?: string;
  title?: string;
  lastActiveAt?: string;
  createdAt?: string;
}

const props = withDefaults(
  defineProps<{
    open: boolean;
    conversations: Conversation[];
    activeConversationId?: string;
    thinking: boolean;
    openingConversation: boolean;
    confirmingProposal: boolean;
    hasMore: boolean;
    loading: boolean;
    formatTime: (time?: string) => string;
    customTitles?: Record<string, string>;
    pinnedIds?: string[];
    hiddenIds?: string[];
    lastHiddenId?: string;
  }>(),
  {
    activeConversationId: '',
    customTitles: () => ({}),
    pinnedIds: () => [],
    hiddenIds: () => [],
    lastHiddenId: '',
  },
);

const emit = defineEmits<{
  new: [];
  toggle: [];
  open: [conversation: Conversation];
  more: [];
  'open-palette': [];
  rename: [id: string, title: string];
  'toggle-pin': [id: string];
  'export-md': [conversation: Conversation];
  hide: [id: string];
  'undo-hide': [id: string];
}>();

const searchKeyword = ref('');
const openMenuId = ref<string | null>(null);
const renamingId = ref<string | null>(null);
const renameDraft = ref('');
const renameInputRef = ref<HTMLInputElement | HTMLInputElement[] | null>(null);

function displayTitleOf(c: Conversation): string {
  return resolveConversationDisplayTitle(c, props.customTitles);
}

function isPinned(id: string): boolean {
  return Array.isArray(props.pinnedIds) && props.pinnedIds.includes(id);
}

const visibleConversations = computed(() => {
  const hiddenSet = new Set(Array.isArray(props.hiddenIds) ? props.hiddenIds : []);
  return props.conversations.filter((c) => c?.id && !hiddenSet.has(c.id));
});

const filteredConversations = computed(() => {
  const q = searchKeyword.value.trim().toLowerCase();
  if (!q) return visibleConversations.value;
  return visibleConversations.value.filter((c) => {
    const label = `${displayTitleOf(c)} ${c.title || ''} ${c.summary || ''}`.toLowerCase();
    return label.includes(q);
  });
});

const dateGroups = computed(() =>
  groupConversationsWithPrefs(filteredConversations.value, {
    pinnedIds: props.pinnedIds,
    hiddenIds: props.hiddenIds,
  }),
);

function toggleRowMenu(id: string) {
  openMenuId.value = openMenuId.value === id ? null : id;
}

function closeMenus(): boolean {
  const hadOpen = Boolean(openMenuId.value || renamingId.value);
  openMenuId.value = null;
  renamingId.value = null;
  renameDraft.value = '';
  return hadOpen;
}

function hasOpenPopover(): boolean {
  return Boolean(openMenuId.value || renamingId.value);
}

async function startRename(conversation: Conversation) {
  openMenuId.value = null;
  renamingId.value = conversation.id;
  renameDraft.value = displayTitleOf(conversation);
  await nextTick();
  const rawEl = renameInputRef.value;
  const el = Array.isArray(rawEl) ? rawEl[0] : rawEl;
  el?.focus?.();
  el?.select?.();
}

function cancelRename() {
  renamingId.value = null;
  renameDraft.value = '';
}

function commitRename(id: string) {
  if (renamingId.value !== id) return;
  const clean = renameDraft.value.replace(/[\r\n\t]+/g, ' ').trim();
  renamingId.value = null;
  renameDraft.value = '';
  if (clean) {
    emit('rename', id, clean);
  }
}

function onRenameKeydown(id: string, event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    commitRename(id);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    cancelRename();
  }
}

function handleTogglePin(id: string) {
  openMenuId.value = null;
  emit('toggle-pin', id);
}

function handleExportMd(conversation: Conversation) {
  openMenuId.value = null;
  emit('export-md', conversation);
}

function handleHide(id: string) {
  openMenuId.value = null;
  emit('hide', id);
}

function onDocumentClick() {
  if (openMenuId.value) {
    openMenuId.value = null;
  }
}

onMounted(() => {
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('click', onDocumentClick);
  }
});

onUnmounted(() => {
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('click', onDocumentClick);
  }
});

defineExpose({ closeMenus, hasOpenPopover });
</script>

<template>
  <div class="ai-history-section">
    <div class="ai-history-search">
      <Icon name="search" :size="13" />
      <input
        v-model="searchKeyword"
        type="search"
        placeholder="搜索历史对话…"
        aria-label="搜索历史对话"
      />
      <button
        v-if="searchKeyword"
        type="button"
        class="ai-history-search-clear"
        aria-label="清空历史搜索"
        @click="searchKeyword = ''"
      >
        <Icon name="x" :size="12" />
      </button>
      <button
        v-else
        type="button"
        class="ai-history-palette-btn"
        aria-label="打开快捷搜索面板 (Ctrl+K)"
        title="快捷搜索与指令 (Ctrl+K)"
        @click="$emit('open-palette')"
      >
        <kbd>Ctrl K</kbd>
      </button>
    </div>

    <div class="ai-history-head">
      <button
        type="button"
        class="ai-history-toggle"
        :aria-expanded="open"
        @click="$emit('toggle')"
      >
        <Icon name="clock" :size="14" />
        <span>历史会话</span>
        <em v-if="visibleConversations.length" class="ai-history-count">{{
          visibleConversations.length
        }}</em>
        <Icon :name="open ? 'chevronUp' : 'chevronDown'" :size="13" class="ai-history-caret" />
      </button>
    </div>

    <div v-if="lastHiddenId" class="ai-history-undo-bar" role="status" aria-live="polite">
      <span>已隐藏对话</span>
      <button type="button" class="ai-history-undo-btn" @click="$emit('undo-hide', lastHiddenId)">
        撤销
      </button>
    </div>

    <div class="ai-history-list" role="navigation" aria-label="按日期分组的历史会话">
      <template v-if="dateGroups.length">
        <div v-for="group in dateGroups" :key="group.key" class="ai-history-group">
          <div class="ai-history-group-label">{{ group.label }}</div>
          <div
            v-for="conversation in group.items"
            :key="conversation.id"
            class="ai-history-item"
            :class="{
              'is-active': conversation.id === activeConversationId,
              'is-menu-open': openMenuId === conversation.id,
              'is-renaming': renamingId === conversation.id,
            }"
          >
            <input
              v-if="renamingId === conversation.id"
              ref="renameInputRef"
              v-model="renameDraft"
              type="text"
              class="ai-history-rename-input"
              maxlength="60"
              aria-label="重命名对话"
              @keydown="onRenameKeydown(conversation.id, $event)"
              @blur="commitRename(conversation.id)"
            />

            <template v-else>
              <button
                type="button"
                class="ai-history-item-main"
                :title="displayTitleOf(conversation)"
                :disabled="thinking || openingConversation"
                @click="$emit('open', conversation)"
              >
                <span class="ai-history-copy">
                  <strong>
                    <Icon
                      v-if="isPinned(conversation.id)"
                      name="pin"
                      :size="11"
                      class="ai-history-pin-icon"
                    />
                    <span>{{ displayTitleOf(conversation) }}</span>
                  </strong>
                  <small>{{
                    formatTime(conversation.lastActiveAt || conversation.createdAt)
                  }}</small>
                </span>
              </button>

              <button
                type="button"
                class="ai-history-more-btn"
                aria-label="对话更多操作"
                title="重命名 / 置顶 / 导出 / 隐藏"
                :aria-expanded="openMenuId === conversation.id"
                @click.stop="toggleRowMenu(conversation.id)"
              >
                <Icon name="more" :size="14" />
              </button>

              <div
                v-if="openMenuId === conversation.id"
                class="ai-history-popover"
                role="menu"
                aria-label="对话操作"
                @click.stop
              >
                <button
                  type="button"
                  role="menuitem"
                  class="ai-history-menu-btn"
                  @click="startRename(conversation)"
                >
                  <Icon name="edit" :size="13" />
                  <span>重命名</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="ai-history-menu-btn"
                  @click="handleTogglePin(conversation.id)"
                >
                  <Icon name="pin" :size="13" />
                  <span>{{ isPinned(conversation.id) ? '取消置顶' : '置顶' }}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="ai-history-menu-btn"
                  @click="handleExportMd(conversation)"
                >
                  <Icon name="download" :size="13" />
                  <span>导出 Markdown</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="ai-history-menu-btn is-danger"
                  @click="handleHide(conversation.id)"
                >
                  <Icon name="eyeOff" :size="13" />
                  <span>隐藏对话</span>
                </button>
              </div>
            </template>
          </div>
        </div>
      </template>

      <div v-else class="ai-history-empty">
        <span v-if="loading">正在加载会话记录…</span>
        <span v-else-if="searchKeyword.trim()">未找到匹配的历史对话</span>
        <span v-else>暂无历史记录，发起提问后将按日期自动归档</span>
      </div>

      <button
        v-if="hasMore && !searchKeyword.trim()"
        type="button"
        class="ai-history-more"
        :disabled="loading"
        @click="$emit('more')"
      >
        {{ loading ? '加载中…' : '加载更多会话' }}
      </button>
    </div>
  </div>
</template>
