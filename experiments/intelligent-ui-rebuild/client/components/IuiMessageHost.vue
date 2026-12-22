<script setup lang="ts">
import { onBeforeUnmount, onErrorCaptured, ref, watch } from 'vue';
import type {
  AsyncResourcePatch,
  ProgramUpdate,
  RenderInstruction,
  SafePropValue,
  SandboxError,
} from '../../shared/protocol.ts';
import type { SandboxWorkerClient } from '../../runtime/workerClient.ts';
import IuiNodeRenderer from './IuiNodeRenderer.vue';
import IuiAlert from './primitives/IuiAlert.vue';

export interface TimelineEntry {
  ts: number;
  kind: 'program_update' | 'user_event' | 'async_patch' | 'barrier' | 'completed' | 'error';
  detail: string;
  programVersion?: number;
  durationMs?: number;
}

const props = defineProps<{
  messageId: string;
  client: SandboxWorkerClient;
  title?: string;
}>();

const emit = defineEmits<{
  (e: 'timeline', entry: TimelineEntry): void;
  (e: 'metrics', metrics: {
    programVersion: number;
    compileMs: number;
    execMs: number;
    lastInteractionPaintMs: number;
    cachedBlocks: number;
    recompiledBlocks: number;
    stateKeys: string[];
  }): void;
}>();

const instruction = ref<RenderInstruction | null>(null);
const errorBox = ref<SandboxError | null>(null);
const lastCompileMs = ref(0);
const lastCachedBlocks = ref(0);
const lastRecompiledBlocks = ref(0);
const lastInteractionPaintMs = ref(0);
let latestAppliedSeq = 0;
let requestSeqCounter = 0;

function resetForNewMessage() {
  latestAppliedSeq = 0;
  errorBox.value = null;
  instruction.value = null;
}

watch(
  () => props.messageId,
  () => {
    resetForNewMessage();
  },
);

onErrorCaptured((err) => {
  errorBox.value = {
    code: 'RUNTIME_ERROR',
    message: err instanceof Error ? err.message : String(err),
    messageId: props.messageId,
  };
  return false;
});

async function applyProgramUpdate(update: ProgramUpdate): Promise<RenderInstruction | null> {
  if (update.messageId !== props.messageId) return null;
  if (instruction.value && instruction.value.messageId === props.messageId && update.programVersion < instruction.value.programVersion) {
    emit('timeline', {
      ts: performance.now(),
      kind: 'error',
      programVersion: update.programVersion,
      detail: `Rejected stale program v${update.programVersion} < committed v${instruction.value.programVersion}`,
    });
    return null;
  }
  const mySeq = ++requestSeqCounter;
  try {
    const res = await props.client.loadProgram(update);
    if (update.messageId !== props.messageId) return null;
    if (
      instruction.value &&
      instruction.value.messageId === props.messageId &&
      (res.programVersion < instruction.value.programVersion || mySeq < latestAppliedSeq)
    ) {
      return null;
    }
    latestAppliedSeq = mySeq;
    errorBox.value = null;
    lastCompileMs.value = update.compileMs;
    lastCachedBlocks.value = update.cachedBlocks;
    lastRecompiledBlocks.value = update.recompiledBlocks;
    instruction.value = res;
    emit('timeline', {
      ts: performance.now(),
      kind: 'program_update',
      programVersion: res.programVersion,
      durationMs: res.executionMs,
      detail: `v${res.programVersion} loaded (compile=${update.compileMs}ms, exec=${res.executionMs}ms, cached=${update.cachedBlocks}, recompiled=${update.recompiledBlocks}, patches=${res.patches.length})`,
    });
    emit('metrics', {
      programVersion: res.programVersion,
      compileMs: update.compileMs,
      execMs: res.executionMs,
      lastInteractionPaintMs: lastInteractionPaintMs.value,
      cachedBlocks: update.cachedBlocks,
      recompiledBlocks: update.recompiledBlocks,
      stateKeys: res.stateKeys,
    });
    return res;
  } catch (err) {
    const sbErr = (err && typeof err === 'object' && 'code' in err
      ? err
      : { code: 'RUNTIME_ERROR', message: String(err), messageId: props.messageId }) as SandboxError;
    // Preserve last valid committed UI when runtime reports preservedLastValid=true
    if (!sbErr.preservedLastValid || !instruction.value || instruction.value.messageId !== props.messageId) {
      errorBox.value = sbErr;
    }
    emit('timeline', {
      ts: performance.now(),
      kind: 'error',
      detail: `${sbErr.code}: ${sbErr.message}`,
    });
    return null;
  }
}

async function applyAsyncResource(patch: AsyncResourcePatch): Promise<void> {
  if (patch.messageId !== props.messageId) return;
  const mySeq = ++requestSeqCounter;
  try {
    const res = await props.client.patchAsyncResource(patch);
    if (patch.messageId !== props.messageId) return;
    if (res) {
      if (
        instruction.value &&
        instruction.value.messageId === props.messageId &&
        (res.programVersion < instruction.value.programVersion || mySeq < latestAppliedSeq)
      ) {
        return;
      }
      latestAppliedSeq = mySeq;
      instruction.value = res;
      emit('timeline', {
        ts: performance.now(),
        kind: 'async_patch',
        programVersion: res.programVersion,
        detail: `Async resource "${patch.resourceId}" v${patch.resourceVersion ?? 1} -> ${patch.status}`,
      });
    }
  } catch (err) {
    emit('timeline', {
      ts: performance.now(),
      kind: 'error',
      detail: `Async patch rejected: ${err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err)}`,
    });
  }
}

async function handleDispatch(eventId: string, payload?: SafePropValue): Promise<void> {
  if (!instruction.value) return;
  const targetMsgId = props.messageId;
  const dispatchVersion = instruction.value.programVersion;
  const mySeq = ++requestSeqCounter;
  const t0 = performance.now();
  try {
    const res = await props.client.dispatchEvent({
      messageId: targetMsgId,
      programVersion: dispatchVersion,
      eventId,
      payload,
    });
    if (targetMsgId !== props.messageId) return;
    if (
      instruction.value &&
      instruction.value.messageId === targetMsgId &&
      (res.programVersion < instruction.value.programVersion || mySeq < latestAppliedSeq)
    ) {
      return;
    }
    latestAppliedSeq = mySeq;
    instruction.value = res;
    // Measure actual time until next animation frame paint
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const paintMs = Number((performance.now() - t0).toFixed(2));
    lastInteractionPaintMs.value = paintMs;
    emit('timeline', {
      ts: performance.now(),
      kind: 'user_event',
      programVersion: res.programVersion,
      durationMs: paintMs,
      detail: `event ${eventId} payload=${JSON.stringify(payload)} -> paint ${paintMs}ms (patches=${res.patches.length})`,
    });
    emit('metrics', {
      programVersion: res.programVersion,
      compileMs: lastCompileMs.value,
      execMs: res.executionMs,
      lastInteractionPaintMs: paintMs,
      cachedBlocks: lastCachedBlocks.value,
      recompiledBlocks: lastRecompiledBlocks.value,
      stateKeys: res.stateKeys,
    });
  } catch (err) {
    const sbErr = (err && typeof err === 'object' && 'code' in err
      ? err
      : { code: 'RUNTIME_ERROR', message: String(err), messageId: props.messageId }) as SandboxError;
    if (!sbErr.preservedLastValid || !instruction.value || instruction.value.messageId !== props.messageId) {
      errorBox.value = sbErr;
    }
    emit('timeline', {
      ts: performance.now(),
      kind: 'error',
      detail: `${sbErr.code}: ${sbErr.message}`,
    });
  }
}

async function dispose(): Promise<void> {
  await props.client.disposeMessage(props.messageId);
  instruction.value = null;
}

onBeforeUnmount(() => {
  void props.client.disposeMessage(props.messageId);
});

defineExpose({
  applyProgramUpdate,
  applyAsyncResource,
  dispose,
  getInstruction: () => instruction.value,
  getError: () => errorBox.value,
});
</script>

<template>
  <section class="iui-message-host" :data-message-id="messageId" :data-program-version="instruction?.programVersion ?? 0">
    <div v-if="title" class="iui-message-host__head">
      <span class="iui-message-host__title">{{ title }}</span>
      <span class="iui-message-host__meta">
        msg={{ messageId }} · v{{ instruction?.programVersion ?? 0 }}
      </span>
    </div>

    <IuiAlert
      v-if="errorBox"
      tone="error"
      :title="`隔离沙箱安全降级 [${errorBox.code}]`"
      :text="errorBox.message"
    />

    <IuiNodeRenderer
      v-else-if="instruction"
      :node="instruction.tree"
      @dispatch="handleDispatch"
    />

    <div v-else class="iui-message-host__empty">等待服务端编译程序到达…</div>
  </section>
</template>
