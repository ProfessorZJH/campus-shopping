<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import type { SafePropValue } from '../../protocol/index.ts';
import { IUI_AUTHORITY_KEY } from '../context.ts';

const props = withDefaults(
  defineProps<{
    id?: string;
    skuId?: string;
    resourceId?: string;
    aspect?: '1:1' | '4:3' | '16:9' | 'auto';
    radius?: 'none' | 'sm' | 'md' | 'lg' | 'full';
    fit?: 'cover' | 'contain';
    alt?: string;
    showFallback?: boolean;
    size?: 'xs' | 'sm' | 'md' | 'lg' | 'hero';
    w?: number | string;
    h?: number | string;
    eventId?: string;
  }>(),
  {
    aspect: '1:1',
    radius: 'md',
    fit: 'cover',
    showFallback: true,
    size: 'md',
  },
);

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const authorityRef = inject(IUI_AUTHORITY_KEY, null);
const imgError = ref(false);

const resolvedItem = computed(() => {
  const sku = String(props.skuId || '').trim();
  if (!sku) return null;
  const auth = authorityRef?.value;
  if (!auth?.itemsBySku) return null;
  return auth.itemsBySku[sku] ?? null;
});

// Strict image URL policy: ONLY allow authoritative same-origin paths or https:// URLs injected by Java.
// Never accepts arbitrary model-provided src URLs.
const safeImageUrl = computed(() => {
  const raw = String(resolvedItem.value?.imageUrl || '').trim();
  if (!raw || imgError.value) return '';
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  if (/^https:\/\//i.test(raw)) return raw;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(raw)) return raw;
  return '';
});

const computedAlt = computed(() => {
  if (props.alt) return props.alt;
  if (resolvedItem.value?.title) return resolvedItem.value.title;
  return '校内商品图';
});

const boxStyle = computed(() => {
  const s: Record<string, string> = {};
  if (props.w !== undefined && typeof props.w === 'number' && Number.isFinite(props.w)) {
    s.width = `${Math.max(20, Math.min(640, props.w))}px`;
  }
  if (props.h !== undefined && typeof props.h === 'number' && Number.isFinite(props.h)) {
    s.height = `${Math.max(20, Math.min(480, props.h))}px`;
  }
  return s;
});

const aspectClass = computed(() => {
  const map: Record<string, string> = {
    '1:1': 'iui-aspect-square',
    '4:3': 'iui-aspect-43',
    '16:9': 'iui-aspect-169',
    auto: 'iui-aspect-auto',
  };
  return map[props.aspect] || 'iui-aspect-square';
});

function onClick() {
  if (props.eventId) {
    emit('dispatch', props.eventId, props.skuId || props.id || null);
  }
}
</script>

<template>
  <div
    :id="id"
    class="iui-media"
    :class="[
      `iui-media-${size}`,
      `iui-radius-${radius}`,
      aspectClass,
      eventId ? 'is-clickable' : '',
    ]"
    :style="boxStyle"
    :data-sku-id="skuId || undefined"
    @click="onClick"
  >
    <img
      v-if="safeImageUrl"
      class="iui-media-img"
      :class="`iui-fit-${fit}`"
      :src="safeImageUrl"
      :alt="computedAlt"
      loading="lazy"
      decoding="async"
      @error="imgError = true"
    />
    <div v-else-if="showFallback" class="iui-media-fallback" aria-hidden="true">
      <svg viewBox="0 0 48 48" class="iui-media-placeholder-svg">
        <rect
          x="8"
          y="10"
          width="32"
          height="28"
          rx="6"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          opacity="0.35"
        />
        <circle cx="19" cy="21" r="3.5" fill="currentColor" opacity="0.28" />
        <path
          d="M12 33l9-9 6 6 5-5 6 8"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
          opacity="0.4"
        />
      </svg>
    </div>
  </div>
</template>
