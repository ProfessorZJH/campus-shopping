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
  computeHandlerSignature,
  extractProgramBlockFingerprints,
  findEventDescriptor,
  isContinuousInputEvent,
  parseEventId,
  resolveSafeDiscreteBindEventId,
  resolveSemanticRebindEventId,
  type EventSourceDescriptor,
  type ProgramBlockFingerprint,
} from '../../runtime/eventBinding.ts';
import GenUiNodeRenderer from './GenUiNodeRenderer.vue';
import IuiAlert from './primitives/IuiAlert.vue';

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
let blockFingerprints: Map<string, ProgramBlockFingerprint> = new Map();
/**
 * Bounded history of the last few committed snapshots for this message so that a DOM
 * click carrying `v1:node:evt` that fires just after `instruction.value` flipped to `v2`
 * (before Vue finishes patching the button's `eventId`) can still be verified against
 * its exact origin semantic descriptor AND handler/JS fingerprint before binding.
 */
const MAX_RECENT_SNAPSHOTS = 4;
let recentSnapshots: Array<{
  programVersion: number;
  tree: RenderInstruction['tree'];
  fingerprints: Map<string, ProgramBlockFingerprint>;
}> = [];
/**
 * Per-message FIFO serial coordinator uniting `applyProgramUpdate` and `handleDispatch`.
 * Guarantees:
 * - No `loadProgram` ever races concurrently with `dispatchEvent` on this message.
 * - Every discrete click is executed AT MOST ONCE in exact user click order.
 * - If a streaming `loadProgram` was already in-flight when a click fired, the click binds
 *   to the newly committed version ONLY when its semantic identity AND compiled handler/JS
 *   signature are byte-for-byte identical.
 */
let messageChain: Promise<unknown> = Promise.resolve();
let queuedContinuousMap = new Map<string, { payload: SafePropValue | undefined; source: EventSourceDescriptor }>();

function recordSnapshot(inst: RenderInstruction, fps: Map<string, ProgramBlockFingerprint>) {
  recentSnapshots = [
    ...recentSnapshots.filter((s) => s.programVersion !== inst.programVersion),
    { programVersion: inst.programVersion, tree: inst.tree, fingerprints: fps },
  ].slice(-MAX_RECENT_SNAPSHOTS);
}

watch(
  () => isolateKeyOf(props.identity),
  () => {
    instruction.value = null;
    lastError.value = null;
    eventSequence = 0;
    blockFingerprints = new Map();
    recentSnapshots = [];
    messageChain = Promise.resolve();
    queuedContinuousMap.clear();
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

function continuousKey(source: EventSourceDescriptor): string {
  return `${source.nodeId}:${source.eventName}`;
}

function enqueueSerial<T>(task: () => Promise<T>): Promise<T> {
  const next = messageChain.then(task, task);
  messageChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function applyProgramUpdate(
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
    return Promise.resolve(null);
  }
  return enqueueSerial(async () => {
    try {
      const res = await props.client.loadProgram(update, undefined, {
        lane: options?.lane ?? props.lane,
      });
      if (instruction.value && res.programVersion < instruction.value.programVersion) {
        return instruction.value;
      }
      blockFingerprints = extractProgramBlockFingerprints(update.code);
      recordSnapshot(res, blockFingerprints);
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
      throw rtErr;
    }
  });
}

function handleDispatch(eventId: string, payload?: SafePropValue): Promise<void> {
  const snapshotInst = instruction.value;
  if (!snapshotInst) return Promise.resolve();

  let originVersion = snapshotInst.programVersion;
  let sourceDesc = findEventDescriptor(snapshotInst.tree, eventId);
  let originFingerprints = blockFingerprints;
  if (!sourceDesc) {
    const parsed = parseEventId(eventId);
    if (parsed) {
      const originSnap = recentSnapshots.find((s) => s.programVersion === parsed.version);
      if (originSnap) {
        const recovered = findEventDescriptor(originSnap.tree, eventId);
        if (recovered) {
          originVersion = originSnap.programVersion;
          sourceDesc = recovered;
          originFingerprints = originSnap.fingerprints;
        }
      }
    }
  }
  const isContinuous = sourceDesc ? isContinuousInputEvent(sourceDesc.component, sourceDesc.eventName) : false;
  const originSignature = sourceDesc ? computeHandlerSignature(originFingerprints, sourceDesc.nodeId) : null;

  // Coalesce ONLY queued continuous inputs (latest value wins); NEVER coalesce discrete clicks!
  if (isContinuous && sourceDesc) {
    const ck = continuousKey(sourceDesc);
    const alreadyQueued = queuedContinuousMap.has(ck);
    queuedContinuousMap.set(ck, { payload, source: sourceDesc });
    if (alreadyQueued) {
      return Promise.resolve();
    }
  }

  return enqueueSerial(async () => {
    const current = instruction.value;
    if (!current) return;

    let effectivePayload = payload;
    let effectiveEventId = eventId;
    let effectiveVersion = originVersion;

    if (isContinuous && sourceDesc) {
      const ck = continuousKey(sourceDesc);
      const latest = queuedContinuousMap.get(ck);
      queuedContinuousMap.delete(ck);
      if (latest) {
        effectivePayload = latest.payload;
      }
    }

    // If an in-flight program update committed while this event waited in the serial lane,
    // bind ONLY when semantic identity (and for discrete actions, exact handler/JS fingerprint)
    // matches identically. Otherwise leave original version/eventId so QuickJS rejects honestly!
    if (current.programVersion !== originVersion && sourceDesc) {
      if (isContinuous) {
        const rebound = resolveSemanticRebindEventId(current.tree, sourceDesc);
        if (rebound) {
          effectiveEventId = rebound;
          effectiveVersion = current.programVersion;
        }
      } else {
        const safeDiscrete = resolveSafeDiscreteBindEventId(
          current.tree,
          sourceDesc,
          originSignature,
          blockFingerprints,
        );
        if (safeDiscrete) {
          effectiveEventId = safeDiscrete;
          effectiveVersion = current.programVersion;
        }
      }
    }

    eventSequence += 1;
    const dispatch: EventDispatch = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: props.identity,
      programVersion: effectiveVersion,
      eventId: effectiveEventId,
      eventSequence,
      dispatchedAt: Date.now(),
      ...(effectivePayload !== undefined ? { payload: effectivePayload } : {}),
    };
    emit('event', dispatch);

    try {
      const res = await props.client.dispatchEvent(dispatch, {
        coalesceKey: isContinuous && sourceDesc ? continuousKey(sourceDesc) : undefined,
      });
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
      if (!rtErr.preservedLastValid || !instruction.value) {
        lastError.value = rtErr;
      }
      emit('error', rtErr);
    }
  });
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
