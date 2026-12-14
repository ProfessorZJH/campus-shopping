<script>
import { computed, ref, watch } from 'vue';
import { resolveEditorialCategoryTheme } from '../services/guide-helpers';

/** 商品图统一占位；接口无图、链接失效时不借用其他商品的图片。 */
export default {
  name: 'ProductImage',
  props: {
    src: { type: String, default: '' },
    alt: { type: String, default: '商品图片' },
    loading: { type: String, default: 'lazy' },
    categoryCode: { type: String, default: '' },
    title: { type: String, default: '' },
    editorial: { type: Boolean, default: false },
  },
  setup(props) {
    const broken = ref(false);
    watch(
      () => props.src,
      () => {
        broken.value = false;
      },
    );
    const isPlaceholder = computed(() => broken.value || !props.src?.trim());
    const url = computed(() =>
      !isPlaceholder.value ? props.src : './images/product-placeholder.svg',
    );
    const useEditorialShell = computed(() => Boolean(props.editorial || props.categoryCode));
    const editorialTheme = computed(() =>
      resolveEditorialCategoryTheme(props.categoryCode, props.title || props.alt),
    );
    function handleError() {
      if (!broken.value) broken.value = true;
    }
    return { url, isPlaceholder, useEditorialShell, editorialTheme, handleError };
  },
};
</script>

<template>
  <span
    v-if="useEditorialShell"
    class="ai-product-media"
    :class="[
      'is-tone-' + editorialTheme.tone,
      { 'is-placeholder': isPlaceholder, 'is-editorial-placeholder': isPlaceholder },
    ]"
    :data-editorial-placeholder="isPlaceholder ? 'true' : undefined"
  >
    <img
      :src="url"
      :alt="alt"
      :loading="loading"
      :class="{ 'is-placeholder': isPlaceholder, 'ai-placeholder-backing': isPlaceholder }"
      decoding="async"
      @error="handleError"
    />
    <span v-if="isPlaceholder" class="ai-editorial-tile" aria-hidden="true">
      <span class="ai-editorial-top">
        <span class="ai-editorial-monogram">{{ editorialTheme.monogram }}</span>
        <svg
          v-if="editorialTheme.tone === 'fruit'"
          class="ai-editorial-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.75"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path
            d="M12 20c4.5 0 7-3.2 7-7.2 0-3.3-2.2-5.8-5-5.8-1 0-1.6.4-2 .8-.4-.4-1-.8-2-.8-2.8 0-5 2.5-5 5.8 0 4 2.5 7.2 7 7.2Z"
          />
          <path d="M12 7c.2-2.2 1.8-3.8 4-4" />
        </svg>
        <svg
          v-else-if="editorialTheme.tone === 'stationery'"
          class="ai-editorial-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.75"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3Z" />
          <path d="m15 5 4 4" />
        </svg>
        <svg
          v-else-if="editorialTheme.tone === 'digital'"
          class="ai-editorial-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.75"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <rect x="4" y="4" width="16" height="12" rx="2" />
          <path d="M8 20h8M12 16v4" />
        </svg>
        <svg
          v-else-if="editorialTheme.tone === 'daily'"
          class="ai-editorial-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.75"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M3 10.5 12 4l9 6.5" />
          <path d="M5.5 9.5V19a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5V9.5" />
        </svg>
        <svg
          v-else
          class="ai-editorial-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.75"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M17 8h1a4 4 0 0 1 0 8h-1" />
          <path d="M3 8h14v7a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V8Z" />
          <path d="M6 2v3M10 2v3M14 2v3" />
        </svg>
      </span>
      <span class="ai-editorial-cat">{{ editorialTheme.label }}</span>
    </span>
  </span>
  <img
    v-else
    :src="url"
    :alt="alt"
    :loading="loading"
    :class="{ 'is-placeholder': isPlaceholder }"
    decoding="async"
    @error="handleError"
  />
</template>
