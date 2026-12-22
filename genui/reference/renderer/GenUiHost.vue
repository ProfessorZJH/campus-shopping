<script setup lang="ts">
import { onErrorCaptured, ref, watch } from 'vue';
import {
  createRuntimeError,
  isolateKeyOf,
  PROTOCOL_VERSION_TAG,
  type EventDispatch,
  type ProgramUpdate,
  type RenderInstruction,
  type RuntimeError,
  type SafePropValue,
  type StateIdentity,
} from '../../protocol/index.ts';
import type { SandboxWorkerClient, WorkerLane } from '../../runtime/scheduler.ts';
import {
  findEventDescriptor,
  isContinuousInputEvent,
  resolveSemanticRebindEventId,
  type EventSourceDescriptor,
} from '../../runtime/eventBinding.ts';
import GenUiNodeRenderer from './GenUiNodeRenderer.vue';
import IuiAlert from './primitives/IuiAlert.vue';

interface PendingContinuousRebind {
  source: EventSourceDescriptor;
  payload: SafePropValue | undefined;
  targetMinVersion: number;
  originalError: RuntimeError;
}

const props = defineProps<{
  identity: StateIdentity;
  client: SandboxWorkerClient;
  lane?: WorkerLane;
}>();

const emit = defineEmits<{
  (e: 'instruction', instruction: RenderInstruction): void;
  (e: 'event', dispatch: EventDispatch): void;
  (e: 'error', error: RuntimeError): void;
}>();

const instruction = ref<RenderInstruction | null>(null);
const lastError = ref<RuntimeError | null>(null);
let eventSequence = 0;
let pendingRebinds = new Map<string, PendingContinuousRebind>();
let applyingLoadCount = 0;

watch(
  () => isolateKeyOf(props.identity),
  () => {
    instruction.value = null;
    lastError.value = null;
    eventSequence = 0;
    pendingRebinds.clear();
  },
);

onErrorCaptured((err) => {
  const rtErr = createRuntimeError({
    identity: props.identity,
    errorCode: 'RUNTIME_ERROR',
    message: err instanceof Error ? err.message : String(err),
  });
  lastError.value = rtErr;
  emit('error', rtErr);
  return false;
});

function rebindKey(source: EventSourceDescriptor): string {
  return `${source.nodeId}:${source.eventName}`;
}

async function flushPendingRebinds(latest: RenderInstruction): Promise<void> {
  if (pendingRebinds.size === 0) return;
  const entries = Array.from(pendingRebinds.entries());
  for (const [k, pending] of entries) {
    if (latest.programVersion < pending.targetMinVersion) continue;
    pendingRebinds.delete(k);
    const reboundEventId = resolveSemanticRebindEventId(latest.tree, pending.source);
    if (!reboundEventId) {
      // Control was deleted, replaced, or its semantic label changed -> NEVER blindly replay!
      emit('error', pending.originalError);
      continue;
    }
    await sendDispatchInternal(reboundEventId, pending.payload, pending.source, false);
  }
}

async function applyProgramUpdate(
  update: ProgramUpdate,
  options?: { lane?: WorkerLane },
): Promise<RenderInstruction | null> {
  if (isolateKeyOf(update.identity) !== isolateKeyOf(props.identity)) {
    const err = createRuntimeError({
      identity: props.identity,
      errorCode: 'MESSAGE_ISOLATION_VIOLATION',
      message: 'Rejected ProgramUpdate belonging to a different StateIdentity.',
    });
    lastError.value = err;
    emit('error', err);
    return null;
  }
  applyingLoadCount += 1;
  try {
    const res = await props.client.loadProgram(update, undefined, {
      lane: options?.lane ?? props.lane,
    });
    if (instruction.value && res.programVersion < instruction.value.programVersion) {
      return instruction.value;
    }
    lastError.value = null;
    instruction.value = res;
    emit('instruction', res);
    await flushPendingRebinds(res);
    return instruction.value;
  } catch (err) {
    const rtErr = (err && typeof err === 'object' && 'errorCode' in err
      ? err
      : createRuntimeError({
          identity: props.identity,
          errorCode: 'RUNTIME_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })) as RuntimeError;
    if (!rtErr.preservedLastValid || !instruction.value) {
      lastError.value = rtErr;
    }
    emit('error', rtErr);
    throw rtErr;
  } finally {
    applyingLoadCount = Math.max(0, applyingLoadCount - 1);
  }
}

async function sendDispatchInternal(
  eventId: string,
  payload: SafePropValue | undefined,
  sourceDesc: EventSourceDescriptor | null,
  allowRebind: boolean,
): Promise<void> {
  if (!instruction.value) return;
  const targetVersion = instruction.value.programVersion;
  const isContinuous = sourceDesc ? isContinuousInputEvent(sourceDesc.component, sourceDesc.eventName) : false;
  const coalesceKey = isContinuous && sourceDesc ? rebindKey(sourceDesc) : undefined;

  eventSequence += 1;
  const dispatch: EventDispatch = {
    protocolVersion: PROTOCOL_VERSION_TAG,
    identity: props.identity,
    programVersion: targetVersion,
    eventId,
    eventSequence,
    dispatchedAt: Date.now(),
    ...(payload !== undefined ? { payload } : {}),
  };
  emit('event', dispatch);

  try {
    const res = await props.client.dispatchEvent(dispatch, { coalesceKey });
    if (instruction.value && res.programVersion < instruction.value.programVersion) {
      return;
    }
    lastError.value = null;
    instruction.value = res;
    emit('instruction', res);
  } catch (err) {
    const rtErr = (err && typeof err === 'object' && 'errorCode' in err
      ? err
      : createRuntimeError({
          identity: props.identity,
          errorCode: 'RUNTIME_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })) as RuntimeError;

    // Safe single-shot semantic rebinding ONLY for continuous input controls on REVOKED_EVENT_VERSION.
    // Discrete actions (Button:onClick, BarChart:onSelect) are NEVER blindly replayed.
    if (
      allowRebind &&
      rtErr.errorCode === 'REVOKED_EVENT_VERSION' &&
      sourceDesc &&
      isContinuous
    ) {
      const minVer = rtErr.activeProgramVersion ?? targetVersion + 1;
      if (instruction.value && instruction.value.programVersion >= minVer) {
        const reboundId = resolveSemanticRebindEventId(instruction.value.tree, sourceDesc);
        if (reboundId) {
          await sendDispatchInternal(reboundId, payload, sourceDesc, false);
          return;
        }
        // Control disappeared or semantically changed -> reject honestly!
      } else if (applyingLoadCount > 0) {
        // Store latest value waiting for in-flight applyProgramUpdate(minVer) to resolve
        pendingRebinds.set(rebindKey(sourceDesc), {
          source: sourceDesc,
          payload,
          targetMinVersion: minVer,
          originalError: rtErr,
        });
        return;
      }
    }

    if (!rtErr.preservedLastValid || !instruction.value) {
      lastError.value = rtErr;
    }
    emit('error', rtErr);
  }
}

async function handleDispatch(eventId: string, payload?: SafePropValue): Promise<void> {
  if (!instruction.value) return;
  const sourceDesc = findEventDescriptor(instruction.value.tree, eventId);
  await sendDispatchInternal(eventId, payload, sourceDesc, true);
}

defineExpose({
  applyProgramUpdate,
  currentInstruction: instruction,
  lastError,
});
</script>

<template>
  <div class="genui-host" :data-genui-message="identity.messageId" :data-genui-instance="identity.instanceId">
    <IuiAlert
      v-if="lastError"
      tone="error"
      :title="`运行时错误 · ${lastError.errorCode}`"
      :text="lastError.message"
    />
    <GenUiNodeRenderer
      v-if="instruction"
      :node="instruction.tree"
      @dispatch="handleDispatch"
    />
    <div v-else-if="!lastError" class="genui-host__empty">
      等待加载响应源码…
    </div>
  </div>
</template>
