<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';

interface CategoryItem {
  code: string;
  name: string;
  active?: boolean;
}

interface ProductCounts {
  all: number;
  published: number;
  unpublished: number;
  draft?: number;
  offShelf?: number;
  low: number;
}

const props = withDefaults(
  defineProps<{
    search: string;
    category: string;
    status: string;
    sort: string;
    categories: CategoryItem[];
    preview: boolean;
    count: ProductCounts;
    merchantTotal: number;
    filteredCount: number;
    debounceMs?: number;
  }>(),
  {
    debounceMs: 250,
  },
);

const emit = defineEmits<{
  'update:search': [value: string];
  'update:category': [value: string];
  'update:status': [value: string];
  'update:sort': [value: string];
  reset: [];
}>();

const draftSearch = ref(props.search);
let debounceTimer: ReturnType<typeof setTimeout> | undefined;

watch(
  () => props.search,
  (next) => {
    if (next !== draftSearch.value) {
      clearTimeout(debounceTimer);
      draftSearch.value = next;
    }
  },
);

onUnmounted(() => {
  clearTimeout(debounceTimer);
});

const hasActiveFilters = computed(
  () =>
    Boolean(draftSearch.value.trim()) ||
    Boolean(props.category) ||
    Boolean(props.status) ||
    props.sort !== 'NEWEST',
);

function onSearchInput(event: Event) {
  const value = (event.target as HTMLInputElement).value;
  draftSearch.value = value;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    if (value !== props.search) {
      emit('update:search', value);
    }
  }, props.debounceMs);
}

function flushSearch() {
  clearTimeout(debounceTimer);
  if (draftSearch.value !== props.search) {
    emit('update:search', draftSearch.value);
  }
}

function selectStatus(nextStatus: string) {
  if (nextStatus !== props.status) {
    emit('update:status', nextStatus);
  }
}

function onCategoryChange(event: Event) {
  emit('update:category', (event.target as HTMLSelectElement).value);
}

function onSortChange(event: Event) {
  emit('update:sort', (event.target as HTMLSelectElement).value);
}

function resetFilters() {
  clearTimeout(debounceTimer);
  draftSearch.value = '';
  emit('reset');
}
</script>

<template>
  <div class="merchant-filter-bar">
    <div class="product-tabs">
      <button type="button" :class="{ active: status === '' }" @click="selectStatus('')">
        全部 <b v-if="preview || status === ''">{{ preview ? count.all : merchantTotal }}</b>
      </button>
      <button
        type="button"
        :class="{ active: status === 'PUBLISHED' }"
        @click="selectStatus('PUBLISHED')"
      >
        在售
        <b v-if="preview || status === 'PUBLISHED'">{{
          preview ? count.published : merchantTotal
        }}</b>
      </button>
      <button type="button" :class="{ active: status === 'DRAFT' }" @click="selectStatus('DRAFT')">
        草稿 <b v-if="preview && count.draft != null">{{ count.draft }}</b>
      </button>
      <button
        type="button"
        :class="{ active: status === 'UNPUBLISHED' }"
        @click="selectStatus('UNPUBLISHED')"
      >
        已下架 <b v-if="preview && count.offShelf != null">{{ count.offShelf }}</b>
      </button>
      <button type="button" :class="{ active: status === 'low' }" @click="selectStatus('low')">
        低库存 <b>{{ count.low }}</b>
      </button>
    </div>

    <div class="product-toolbar">
      <label class="table-search">
        <Icon name="search" :size="17" />
        <input
          :value="draftSearch"
          placeholder="搜索商品名称或规格"
          aria-label="搜索商品"
          @input="onSearchInput"
          @keydown.enter.prevent="flushSearch"
        />
      </label>
      <label class="table-select">
        <select :value="category" aria-label="分类筛选" @change="onCategoryChange">
          <option value="">全部分类</option>
          <option v-for="c in categories" :key="c.code" :value="c.code">{{ c.name }}</option>
        </select>
        <Icon name="chevronDown" :size="14" />
      </label>
      <label class="table-select">
        <select :value="sort" aria-label="商品排序" @change="onSortChange">
          <option value="NEWEST">最新上架</option>
          <option value="PRICE_ASC">价格从低到高</option>
          <option value="STOCK_DESC">库存从高到低</option>
        </select>
      </label>
      <button
        type="button"
        class="filter-reset"
        :class="{ 'is-active': hasActiveFilters }"
        @click="resetFilters"
      >
        重置
      </button>
      <span class="toolbar-count">{{ preview ? filteredCount : merchantTotal }} 件</span>
    </div>
  </div>
</template>
