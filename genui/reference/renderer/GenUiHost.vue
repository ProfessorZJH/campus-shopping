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
import type { SandboxWorkerClient } from '../runtime/workerClient.ts';
import GenUiNodeRenderer from './GenUiNodeRenderer.vue';
import IuiAlert from './primitives/IuiAlert.vue';

const props = defineProps<{
  identity: StateIdentity;
  client: SandboxWorkerClient;
}>();

const emit = defineEmits<{
  (e: 'instruction', instruction: RenderInstruction): void;
  (e: 'event', dispatch: EventDispatch): void;
  (e: 'error', error: RuntimeError): void;
}>();

const instruction = ref<RenderInstruction | null>(null);
const lastError = ref<RuntimeError | null>(null);
let eventSequence = 0;

watch(
  () => isolateKeyOf(props.identity),
  () => {
    instruction.value = null;
    lastError.value = null;
    eventSequence = 0;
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

async function applyProgramUpdate(update: ProgramUpdate): Promise<RenderInstruction | null> {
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
  try {
    const res = await props.client.loadProgram(update);
    lastError.value = null;
    instruction.value = res;
    emit('instruction', res);
    return res;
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
    return null;
  }
}

async function handleDispatch(eventId: string, payload?: SafePropValue): Promise<void> {
  if (!instruction.value) return;
  eventSequence += 1;
  const dispatch: EventDispatch = {
    protocolVersion: PROTOCOL_VERSION_TAG,
    identity: props.identity,
    programVersion: instruction.value.programVersion,
    eventId,
    eventSequence,
    dispatchedAt: Date.now(),
    ...(payload !== undefined ? { payload } : {}),
  };
  emit('event', dispatch);
  try {
    const res = await props.client.dispatchEvent(dispatch);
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
    if (!rtErr.preservedLastValid || !instruction.value) {
      lastError.value = rtErr;
    }
    emit('error', rtErr);
  }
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
