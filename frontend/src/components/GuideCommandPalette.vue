<script lang="ts">
export interface PaletteConversationItem {
  id: string;
  title?: string;
  summary?: string;
  displayTitle?: string;
  lastActiveAt?: string;
  createdAt?: string;
  pinned?: boolean;
}

export type PaletteCommandId = 'new-chat' | 'open-bag' | 'open-compare' | 'ask-query';

export interface PaletteCommandDef {
  id: PaletteCommandId;
  label: string;
  hint: string;
  icon: string;
  keywords: string;
  queryText?: string;
}

/**
 * 构造搜索态底部的紧凑快捷操作列表：始终保留「按「…」直接提问」与「新对话」，
 * 并合并命中的常规快捷指令，避免输入搜索词后快捷操作消失。
 */
export function buildPaletteQueryQuickCommands(
  rawQuery: string,
  baseCommands: PaletteCommandDef[],
): PaletteCommandDef[] {
  const trimmed = String(rawQuery || '').trim();
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();
  const previewText = trimmed.length > 20 ? `${trimmed.slice(0, 20)}…` : trimmed;
  const askCommand: PaletteCommandDef = {
    id: 'ask-query',
    label: `按「${previewText}」直接提问`,
    hint: '直接提问',
    icon: 'sparkles',
    keywords: trimmed,
    queryText: trimmed,
  };
  const newChatCommand =
    baseCommands.find((cmd) => cmd.id === 'new-chat') ||
    ({
      id: 'new-chat',
      label: '新对话',
      hint: 'Ctrl+Shift+O',
      icon: 'plus',
      keywords: '新对话 新建 开启 new chat',
    } as PaletteCommandDef);
  const matchedExtras = baseCommands.filter(
    (cmd) => cmd.id !== 'new-chat' && `${cmd.label} ${cmd.keywords}`.toLowerCase().includes(lower),
  );
  return [askCommand, newChatCommand, ...matchedExtras];
}
</script>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { resolveConversationDisplayTitle } from '../services/guide-helpers';

type PaletteEntry =
  | { kind: 'command'; key: string; command: PaletteCommandDef }
  | { kind: 'conversation'; key: string; conversation: PaletteConversationItem };

const props = withDefaults(
  defineProps<{
    open: boolean;
    conversations: PaletteConversationItem[];
    activeConversationId?: string;
    hasProposal?: boolean;
    hasCompare?: boolean;
    formatTime?: (time?: string) => string;
  }>(),
  {
    activeConversationId: '',
    hasProposal: false,
    hasCompare: false,
    formatTime: (t?: string) => t || '',
  },
);

const emit = defineEmits<{
  close: [];
  'select-conversation': [conversation: PaletteConversationItem];
  'run-command': [commandId: PaletteCommandId, payload?: string];
}>();

const searchInputRef = ref<HTMLInputElement | null>(null);
const query = ref('');
const activeIndex = ref(0);

const trimmedQuery = computed(() => query.value.trim());
const hasQuery = computed(() => trimmedQuery.value.length > 0);

const quickCommands = computed<PaletteCommandDef[]>(() => [
  {
    id: 'new-chat',
    label: '新对话',
    hint: 'Ctrl+Shift+O',
    icon: 'plus',
    keywords: '新对话 新建 开启 new chat',
  },
  {
    id: 'open-bag',
    label: '打开自提袋',
    hint: '画布视图',
    icon: 'bag',
    keywords: '自提袋 购物车 袋 bag cart',
  },
  {
    id: 'open-compare',
    label: '展开参数对比',
    hint: props.hasCompare ? '当前可对比' : '对比视图',
    icon: 'shield',
    keywords: '参数对比 横评 pk compare matrix',
  },
]);

const topCommands = computed(() => (hasQuery.value ? [] : quickCommands.value));

const queryFallbackCommands = computed(() =>
  hasQuery.value ? buildPaletteQueryQuickCommands(trimmedQuery.value, quickCommands.value) : [],
);

const filteredConversations = computed(() => {
  const q = trimmedQuery.value.toLowerCase();
  const list = Array.isArray(props.conversations) ? props.conversations : [];
  const matched = q
    ? list.filter((c) => {
        const text = `${c.displayTitle || ''} ${c.title || ''} ${c.summary || ''}`.toLowerCase();
        return text.includes(q);
      })
    : list;
  return matched.slice(0, 20);
});

const entries = computed<PaletteEntry[]>(() => {
  const out: PaletteEntry[] = [];
  for (const cmd of topCommands.value) {
    out.push({ kind: 'command', key: `cmd:${cmd.id}`, command: cmd });
  }
  for (const conv of filteredConversations.value) {
    out.push({ kind: 'conversation', key: `conv:${conv.id}`, conversation: conv });
  }
  for (const cmd of queryFallbackCommands.value) {
    out.push({ kind: 'command', key: `fallback:${cmd.id}`, command: cmd });
  }
  return out;
});

watch(
  () => props.open,
  async (isOpen) => {
    if (!isOpen) return;
    query.value = '';
    activeIndex.value = 0;
    await nextTick();
    searchInputRef.value?.focus?.();
  },
);

watch(query, () => {
  activeIndex.value = 0;
});

watch(
  () => entries.value.length,
  (len) => {
    if (len <= 0) {
      activeIndex.value = 0;
    } else if (activeIndex.value >= len) {
      activeIndex.value = len - 1;
    }
  },
);

function convDisplayTitle(c: PaletteConversationItem): string {
  return resolveConversationDisplayTitle(c);
}

function executeEntry(entry: PaletteEntry | undefined) {
  if (!entry) return;
  if (entry.kind === 'command') {
    emit('run-command', entry.command.id, entry.command.queryText);
    emit('close');
    return;
  }
  emit('select-conversation', entry.conversation);
  emit('close');
}

function onInputKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  const total = entries.value.length;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    emit('close');
    return;
  }
  if (event.key === 'ArrowDown' && total > 0) {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % total;
    return;
  }
  if (event.key === 'ArrowUp' && total > 0) {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + total) % total;
    return;
  }
  if (event.key === 'Enter' && total > 0) {
    event.preventDefault();
    executeEntry(entries.value[activeIndex.value] || entries.value[0]);
  }
}
</script>

<template>
  <div
    v-if="open"
    class="guide-palette-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="快捷搜索与指令面板"
    @click.self="emit('close')"
  >
    <div class="guide-palette-dialog">
      <div class="guide-palette-input-row">
        <Icon name="search" :size="16" />
        <input
          ref="searchInputRef"
          v-model="query"
          type="search"
          class="guide-palette-input"
          placeholder="搜索历史对话或输入快捷指令…"
          aria-label="搜索历史对话或指令"
          @keydown="onInputKeydown"
        />
        <kbd class="guide-palette-esc-kbd">Esc</kbd>
      </div>

      <div class="guide-palette-body" role="listbox" aria-label="快捷指令与历史对话">
        <div v-if="topCommands.length" class="guide-palette-section">
          <div class="guide-palette-section-label">快捷操作</div>
          <button
            v-for="(cmd, idx) in topCommands"
            :key="cmd.id"
            type="button"
            role="option"
            class="guide-palette-item"
            :class="{ 'is-active': activeIndex === idx }"
            :aria-selected="activeIndex === idx"
            @mouseenter="activeIndex = idx"
            @click="executeEntry({ kind: 'command', key: `cmd:${cmd.id}`, command: cmd })"
          >
            <span class="guide-palette-item-left">
              <Icon :name="cmd.icon" :size="15" />
              <span class="guide-palette-item-title">{{ cmd.label }}</span>
            </span>
            <kbd class="guide-palette-kbd">{{ cmd.hint }}</kbd>
          </button>
        </div>

        <div v-if="filteredConversations.length" class="guide-palette-section">
          <div class="guide-palette-section-label">历史对话</div>
          <button
            v-for="(conv, cIdx) in filteredConversations"
            :key="conv.id"
            type="button"
            role="option"
            class="guide-palette-item"
            :class="{
              'is-active': activeIndex === topCommands.length + cIdx,
              'is-current': conv.id === activeConversationId,
            }"
            :aria-selected="activeIndex === topCommands.length + cIdx"
            @mouseenter="activeIndex = topCommands.length + cIdx"
            @click="
              executeEntry({ kind: 'conversation', key: `conv:${conv.id}`, conversation: conv })
            "
          >
            <span class="guide-palette-item-left">
              <Icon :name="conv.pinned ? 'pin' : 'clock'" :size="14" />
              <span class="guide-palette-item-title">{{ convDisplayTitle(conv) }}</span>
            </span>
            <small class="guide-palette-item-time">
              {{ formatTime(conv.lastActiveAt || conv.createdAt) }}
            </small>
          </button>
        </div>

        <div
          v-if="hasQuery && !filteredConversations.length"
          class="guide-palette-empty is-compact"
        >
          未找到匹配的历史对话
        </div>

        <div v-if="queryFallbackCommands.length" class="guide-palette-section is-compact">
          <div class="guide-palette-section-label">快捷操作</div>
          <button
            v-for="(cmd, fIdx) in queryFallbackCommands"
            :key="`fallback:${cmd.id}`"
            type="button"
            role="option"
            class="guide-palette-item is-compact"
            :class="{
              'is-active': activeIndex === topCommands.length + filteredConversations.length + fIdx,
            }"
            :aria-selected="
              activeIndex === topCommands.length + filteredConversations.length + fIdx
            "
            @mouseenter="activeIndex = topCommands.length + filteredConversations.length + fIdx"
            @click="executeEntry({ kind: 'command', key: `fallback:${cmd.id}`, command: cmd })"
          >
            <span class="guide-palette-item-left">
              <Icon :name="cmd.icon" :size="14" />
              <span class="guide-palette-item-title">{{ cmd.label }}</span>
            </span>
            <kbd class="guide-palette-kbd">{{ cmd.hint }}</kbd>
          </button>
        </div>

        <div v-if="!entries.length" class="guide-palette-empty">未找到匹配的对话或快捷操作</div>
      </div>

      <footer class="guide-palette-foot">
        <span><kbd>↑</kbd> <kbd>↓</kbd> 选择</span>
        <span><kbd>Enter</kbd> 打开</span>
        <span><kbd>Esc</kbd> 关闭</span>
      </footer>
    </div>
  </div>
</template>
