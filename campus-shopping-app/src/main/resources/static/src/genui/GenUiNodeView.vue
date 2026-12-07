<script setup lang="ts">
import {
  computed,
  inject,
  onErrorCaptured,
  onUnmounted,
  ref,
  shallowRef,
  watch,
  type ShallowRef,
} from 'vue';
import { MAX_DEPTH } from './security';
import {
  GENUI_REGISTRY_KEY,
  type GenUiAction,
  type GenUiComponentRegistry,
  type GenUiSurfaceStore,
  type UiNode,
} from './types';

defineOptions({ name: 'GenUiNodeView' });

const props = withDefaults(
  defineProps<{
    store: GenUiSurfaceStore;
    nodeId: string;
    depth?: number;
  }>(),
  { depth: 0 },
);

const emit = defineEmits<{
  action: [payload: GenUiAction];
}>();

const EMPTY_REGISTRY: GenUiComponentRegistry = Object.freeze({});
const registry = inject(GENUI_REGISTRY_KEY, EMPTY_REGISTRY);

let subscribedId = props.nodeId;
const tickHolder = shallowRef<{ source: ShallowRef<number> }>({
  source: props.store.subscribeNode(subscribedId),
});
const renderError = ref<string | null>(null);

watch(
  () => props.nodeId,
  (nextId) => {
    if (nextId === subscribedId) return;
    props.store.unsubscribeNode(subscribedId);
    subscribedId = nextId;
    tickHolder.value = { source: props.store.subscribeNode(nextId) };
    renderError.value = null;
  },
);

watch(
  () => tickHolder.value.source.value,
  () => {
    if (renderError.value) renderError.value = null;
  },
);

onUnmounted(() => {
  props.store.unsubscribeNode(subscribedId);
});

onErrorCaptured((err: unknown) => {
  renderError.value = err instanceof Error ? err.message : '组件渲染异常';
  return false;
});

const node = computed<UiNode | undefined>(() => {
  void tickHolder.value.source.value;
  return props.store.getNode(props.nodeId);
});

const childIds = computed<readonly string[]>(() => {
  void tickHolder.value.source.value;
  return props.store.getChildren(props.nodeId);
});

const resolvedComponent = computed(() => {
  const current = node.value;
  if (!current) return null;
  return Object.prototype.hasOwnProperty.call(registry, current.type)
    ? registry[current.type]
    : null;
});

const fallbackText = computed<string>(() => {
  const current = node.value;
  if (!current) return '';
  const candidate =
    current.props.text ?? current.props.content ?? current.props.title ?? current.props.label;
  return typeof candidate === 'string' ? candidate : '';
});

const withinDepthLimit = computed<boolean>(() => props.depth < MAX_DEPTH);
</script>

<template>
  <div v-if="renderError" class="genui-error-fallback" role="alert">
    <span>界面区块暂时无法展示</span>
  </div>
  <template v-else-if="node && withinDepthLimit">
    <component
      :is="resolvedComponent"
      v-if="resolvedComponent"
      :node="node"
      :props="node.props"
      :store="store"
      @action="emit('action', $event)"
    >
      <GenUiNodeView
        v-for="childId in childIds"
        :key="childId"
        :store="store"
        :node-id="childId"
        :depth="depth + 1"
        @action="emit('action', $event)"
      />
    </component>
    <div v-else class="genui-node-fallback" :data-genui-type="node.type">
      <span v-if="fallbackText" class="genui-node-text">{{ fallbackText }}</span>
      <GenUiNodeView
        v-for="childId in childIds"
        :key="childId"
        :store="store"
        :node-id="childId"
        :depth="depth + 1"
        @action="emit('action', $event)"
      />
    </div>
  </template>
</template>
