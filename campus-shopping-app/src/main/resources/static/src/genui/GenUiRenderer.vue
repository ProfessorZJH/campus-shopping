<script setup lang="ts">
import { computed, onErrorCaptured, onUnmounted, provide, ref } from 'vue';
import GenUiNodeView from './GenUiNodeView.vue';
import {
  GENUI_REGISTRY_KEY,
  type GenUiAction,
  type GenUiComponentRegistry,
  type GenUiSurfaceStore,
} from './types';

const props = defineProps<{
  store: GenUiSurfaceStore;
  registry?: GenUiComponentRegistry;
  surfaceLabel?: string;
}>();

const emit = defineEmits<{
  action: [payload: GenUiAction];
}>();

if (props.registry) {
  provide(GENUI_REGISTRY_KEY, Object.freeze({ ...props.registry }));
}

const rootTick = props.store.subscribeRoot();
const surfaceError = ref<string | null>(null);

const rootId = computed<string | null>(() => {
  void rootTick.value;
  surfaceError.value = null;
  return props.store.getRootId();
});

onErrorCaptured((err: unknown) => {
  surfaceError.value = err instanceof Error ? err.message : '视图渲染异常';
  return false;
});

onUnmounted(() => {
  props.store.unsubscribeRoot();
});
</script>

<template>
  <section class="genui-surface" :aria-label="surfaceLabel || 'AI生成界面'">
    <div v-if="surfaceError" class="genui-error-fallback" role="alert">
      <span>生成界面渲染异常，已自动降级为文本展示</span>
    </div>
    <GenUiNodeView
      v-else-if="rootId"
      :key="rootId"
      :store="store"
      :node-id="rootId"
      :depth="0"
      @action="emit('action', $event)"
    />
  </section>
</template>
