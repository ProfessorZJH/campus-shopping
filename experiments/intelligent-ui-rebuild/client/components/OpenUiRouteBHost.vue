<script setup lang="ts">
import { onBeforeUnmount, shallowRef } from 'vue';
import type { ElementNode } from '@openuidev/lang-core';
import { createRouteBSession, type RouteBSession } from '../../comparison/openuiRuntimeAdapter.ts';
import OpenUiRouteBNode from './OpenUiRouteBNode.vue';

const sessionRef = shallowRef<RouteBSession | null>(null);
const rootNode = shallowRef<ElementNode | null>(null);
const lastRenderMs = shallowRef(0);
const lastInteractionMs = shallowRef(0);
const activeTaskId = shallowRef('');
const streamingFlag = shallowRef(false);

function ensureSession(): RouteBSession {
  if (!sessionRef.value) {
    sessionRef.value = createRouteBSession();
  }
  return sessionRef.value;
}

function loadSource(taskId: string, source: string, isStreaming = false, resetSession = false) {
  if (resetSession && sessionRef.value) {
    sessionRef.value.dispose();
    sessionRef.value = null;
  }
  const s = ensureSession();
  const t0 = performance.now();
  const out = s.render(source, isStreaming);
  lastRenderMs.value = Number((performance.now() - t0).toFixed(3));
  rootNode.value = out.tree.root;
  activeTaskId.value = taskId;
  streamingFlag.value = isStreaming;
  return { renderMs: lastRenderMs.value, errors: out.errors, state: s.getStateSnapshot() };
}

function handleSetBinding(varName: string, value: unknown) {
  const s = sessionRef.value;
  if (!s) return;
  const t0 = performance.now();
  s.setBinding(varName, value);
  rootNode.value = s.findByPropId(String(rootNode.value?.props?.id ?? '')) ?? rootNode.value;
  // Re-pull fresh root from latest rendered frame
  const snap = s.runtime.render(
    // Trigger memoized read of current tree after store update
    currentSource.value,
    streamingFlag.value,
  );
  rootNode.value = snap.tree.root;
  lastInteractionMs.value = Number((performance.now() - t0).toFixed(3));
}

const currentSource = shallowRef('');

function loadTaskSource(taskId: string, source: string, isStreaming = false, resetSession = false) {
  currentSource.value = source;
  return loadSource(taskId, source, isStreaming, resetSession);
}

async function handleAction(node: ElementNode) {
  const s = sessionRef.value;
  if (!s) return;
  const t0 = performance.now();
  await s.triggerNodeAction(node);
  const snap = s.runtime.render(currentSource.value, streamingFlag.value);
  rootNode.value = snap.tree.root;
  lastInteractionMs.value = Number((performance.now() - t0).toFixed(3));
}

function getBindingValue(varName: string): unknown {
  return sessionRef.value?.getStateSnapshot()[varName];
}

function getMetrics() {
  return {
    taskId: activeTaskId.value,
    lastRenderMs: lastRenderMs.value,
    lastInteractionMs: lastInteractionMs.value,
    state: sessionRef.value?.getStateSnapshot() ?? {},
  };
}

onBeforeUnmount(() => {
  sessionRef.value?.dispose();
  sessionRef.value = null;
});

defineExpose({
  loadTaskSource,
  getMetrics,
});
</script>

<template>
  <section class="iui-message-host" data-route-b-host="true" :data-route-b-task="activeTaskId">
    <div class="iui-message-host__head">
      <span class="iui-message-host__title">OpenUI Route B 对照渲染区 (@openuidev/lang-core@1.3.1/runtime)</span>
      <span class="iui-message-host__meta">
        task={{ activeTaskId || 'none' }} · render={{ lastRenderMs }}ms · interact={{ lastInteractionMs }}ms
      </span>
    </div>
    <OpenUiRouteBNode
      v-if="rootNode"
      :node="rootNode"
      :get-binding="getBindingValue"
      @set-binding="handleSetBinding"
      @trigger-action="handleAction"
    />
    <div v-else class="iui-message-host__empty">点击上方对照任务以加载 Route B 原生运行时…</div>
  </section>
</template>
