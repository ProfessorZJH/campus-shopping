<template>
  <div v-if="chips.length > 0" class="memory-chips-bar" data-testid="memory-chips-bar">
    <span class="mc-title">已记住偏好</span>
    <div class="mc-list">
      <span
        v-for="chip in chips"
        :key="`${chip.field}:${chip.value}`"
        class="mc-chip"
        data-testid="memory-chip"
      >
        <span class="mc-label">{{ chip.label }}</span>
        <button
          type="button"
          class="mc-remove"
          :aria-label="`删除记忆 ${chip.label}`"
          data-testid="memory-chip-remove"
          @click="$emit('remove', { field: chip.field, value: chip.value })"
        >
          ×
        </button>
      </span>
    </div>
    <button type="button" class="mc-clear" data-testid="memory-clear-all" @click="$emit('clear')">
      清空
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

export interface UserMemoryState {
  dietaryExclusions?: string[];
  tastePreferences?: string[];
  defaultPickupZone?: string;
  typicalBudgetMinCent?: number | null;
  typicalBudgetMaxCent?: number | null;
  dislikedTerms?: string[];
}

interface MemoryChipItem {
  field: string;
  value: string;
  label: string;
}

const DIETARY_LABELS: Record<string, string> = {
  spicy: '不吃辣',
  dairy: '忌乳制品',
  nuts: '忌坚果',
  gluten: '无麸质',
  pork: '不吃猪肉',
  seafood: '忌海鲜',
  coriander: '不要香菜',
  onion: '不要葱',
  garlic: '不要蒜',
};

const TASTE_LABELS: Record<string, string> = {
  sugar_free: '偏好无糖',
  low_sugar: '偏好低糖',
  original: '偏好原味',
  sweet: '偏甜口',
  savory: '偏咸香',
  sour: '偏酸爽',
  bitter: '偏醇苦',
  mint: '偏好薄荷',
  refreshing: '偏清爽',
  filling: '偏抗饿',
};

const props = defineProps<{
  memory?: UserMemoryState | null;
}>();

defineEmits<{
  (e: 'remove', payload: { field: string; value: string }): void;
  (e: 'clear'): void;
}>();

const chips = computed<MemoryChipItem[]>(() => {
  const m = props.memory;
  if (!m) return [];
  const list: MemoryChipItem[] = [];
  for (const d of m.dietaryExclusions || []) {
    list.push({ field: 'dietaryExclusions', value: d, label: DIETARY_LABELS[d] || `忌口:${d}` });
  }
  for (const t of m.tastePreferences || []) {
    list.push({ field: 'tastePreferences', value: t, label: TASTE_LABELS[t] || `口味:${t}` });
  }
  if (m.defaultPickupZone && m.defaultPickupZone.trim()) {
    list.push({
      field: 'defaultPickupZone',
      value: m.defaultPickupZone.trim(),
      label: `常去 ${m.defaultPickupZone.trim()}`,
    });
  }
  if (m.typicalBudgetMinCent || m.typicalBudgetMaxCent) {
    const minStr = m.typicalBudgetMinCent ? `¥${(m.typicalBudgetMinCent / 100).toFixed(0)}` : '';
    const maxStr = m.typicalBudgetMaxCent ? `¥${(m.typicalBudgetMaxCent / 100).toFixed(0)}` : '';
    const budgetText =
      minStr && maxStr
        ? `预算 ${minStr}-${maxStr}`
        : maxStr
          ? `预算 ≤${maxStr}`
          : `预算 ≥${minStr}`;
    list.push({ field: 'typicalBudget', value: 'range', label: budgetText });
  }
  for (const term of m.dislikedTerms || []) {
    list.push({ field: 'dislikedTerms', value: term, label: `排除 ${term}` });
  }
  return list;
});
</script>

<style scoped>
.memory-chips-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 6px 10px;
  border-radius: 10px;
  background: rgba(241, 245, 249, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.24);
  font-size: 12px;
}

.mc-title {
  color: #64748b;
  font-weight: 500;
  flex-shrink: 0;
}

.mc-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  flex: 1;
}

.mc-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.35);
  color: #334155;
}

.mc-remove {
  border: none;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  padding: 0 2px;
  line-height: 1;
  font-size: 13px;
}

.mc-remove:hover {
  color: #ef4444;
}

.mc-clear {
  border: none;
  background: transparent;
  color: #64748b;
  font-size: 11.5px;
  cursor: pointer;
  padding: 2px 4px;
}

.mc-clear:hover {
  color: #0f172a;
}
</style>
