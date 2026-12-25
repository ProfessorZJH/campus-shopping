<script setup lang="ts">
import { nextTick, onBeforeUnmount, onErrorCaptured, provide, ref, shallowRef, watch } from 'vue';
import {
  buildPatchEnvelope,
  createRuntimeError,
  HostReconciler,
  isolateKeyOf,
  PROTOCOL_VERSION_TAG,
  type EventDispatch,
  type HostReconcileResult,
  type PatchDeliveryMode,
  type ProgramUpdate,
  type RenderInstruction,
  type RenderPatchEnvelope,
  type RuntimeError,
  type SafePropValue,
  type StateIdentity,
  type VNode,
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
  type ProgramBlockFingerprint,
} from '../../runtime/eventBinding.ts';
import { MessageCausalQueue } from '../../runtime/eventQueue.ts';
import { RENDER_METRICS_KEY, type RenderMetricsObserver } from './renderMetrics.ts';
import GenUiNodeRenderer from './GenUiNodeRenderer.vue';
import IuiAlert from './primitives/IuiAlert.vue';

export interface HostReconcileTelemetry {
  readonly deliveryMode: PatchDeliveryMode;
  readonly lastKind: PatchDeliveryMode | 'idempotent_noop' | 'rejected' | null;
  readonly renderSequence: number;
  readonly programVersion: number;
  readonly patchApplyMs: number;
  readonly appliedOps: number;
  readonly snapshotsApplied: number;
  readonly patchesApplied: number;
  readonly idempotentSkips: number;
  readonly snapshotRecoveries: number;
  readonly rejectedPatches: number;
  readonly rejectedDeadEvents: number;
  readonly lastRejectCode: string | null;
  readonly lastWireBytes: number;
  readonly totalWireBytes: number;
  readonly mountedNodes: number;
  readonly updatedNodes: number;
  readonly unmountedNodes: number;
  readonly lastSandboxExecMs: number;
  readonly lastWorkerRoundTripMs: number;
  readonly lastWorkerCommMs: number;
  readonly lastDomUpdateMs: number;
  readonly lastCycleMounts: number;
  readonly lastCycleUpdates: number;
  readonly lastCycleUnmounts: number;
  readonly lastCycleMountedIds: string[];
  readonly lastCycleUpdatedIds: string[];
  readonly lastCycleUnmountedIds: string[];
}

const props = withDefaults(
  defineProps<{
    identity: StateIdentity;
    client: SandboxWorkerClient;
    lane?: WorkerLane;
    deliveryMode?: PatchDeliveryMode;
  }>(),
  {
    deliveryMode: 'patch',
  },
);

const emit = defineEmits<{
  (e: 'instruction', instruction: RenderInstruction): void;
  (e: 'reconciled', telemetry: HostReconcileTelemetry): void;
  (e: 'event', dispatch: EventDispatch): void;
  (e: 'error', error: RuntimeError): void;
}>();

// shallowRef ensures untouched copy-on-write subtrees keep exact JS object identity (===)
// so Vue 3 skips re-rendering unaffected sibling components and avoids deep Proxy overhead.
const activeTree = shallowRef<VNode | null>(null);
const lastError = ref<RuntimeError | null>(null);
const lastInstruction = shallowRef<RenderInstruction | null>(null);

const reconciler = new HostReconciler(props.identity);
const causalQueue = new MessageCausalQueue<SafePropValue | undefined>();

let eventSequence = 0;
let blockFingerprints: Map<string, ProgramBlockFingerprint> = new Map();
const MAX_RECENT_SNAPSHOTS = 4;
let recentSnapshots: Array<{
  programVersion: number;
  tree: VNode;
  fingerprints: Map<string, ProgramBlockFingerprint>;
}> = [];

const timingTelemetry = ref({
  sandboxExecMs: 0,
  workerRoundTripMs: 0,
  workerCommMs: 0,
  reconcileMs: 0,
  domUpdateMs: 0,
});

const metricsState = {
  lastKind: null as HostReconcileTelemetry['lastKind'],
  patchApplyMs: 0,
  appliedOps: 0,
  snapshotsApplied: 0,
  patchesApplied: 0,
  idempotentSkips: 0,
  snapshotRecoveries: 0,
  rejectedPatches: 0,
  rejectedDeadEvents: 0,
  lastRejectCode: null as string | null,
  lastWireBytes: 0,
  totalWireBytes: 0,
  mountedNodes: 0,
  updatedNodes: 0,
  unmountedNodes: 0,
  lastSandboxExecMs: 0,
  lastWorkerRoundTripMs: 0,
  lastWorkerCommMs: 0,
  lastDomUpdateMs: 0,
  cycleMounts: [] as string[],
  cycleUpdates: [] as string[],
  cycleUnmounts: [] as string[],
};

const observer: RenderMetricsObserver = {
  onMount(nodeId) {
    metricsState.mountedNodes += 1;
    metricsState.cycleMounts.push(nodeId);
  },
  onUpdate(nodeId) {
    metricsState.updatedNodes += 1;
    metricsState.cycleUpdates.push(nodeId);
  },
  onUnmount(nodeId) {
    metricsState.unmountedNodes += 1;
    metricsState.cycleUnmounts.push(nodeId);
  },
};

provide(RENDER_METRICS_KEY, observer);

function snapshotTelemetry(): HostReconcileTelemetry {
  return {
    deliveryMode: props.deliveryMode,
    lastKind: metricsState.lastKind,
    renderSequence: reconciler.currentSequence,
    programVersion: reconciler.currentProgramVersion,
    patchApplyMs: metricsState.patchApplyMs,
    appliedOps: metricsState.appliedOps,
    snapshotsApplied: metricsState.snapshotsApplied,
    patchesApplied: metricsState.patchesApplied,
    idempotentSkips: metricsState.idempotentSkips,
    snapshotRecoveries: metricsState.snapshotRecoveries,
    rejectedPatches: metricsState.rejectedPatches,
    rejectedDeadEvents: metricsState.rejectedDeadEvents,
    lastRejectCode: metricsState.lastRejectCode,
    lastWireBytes: metricsState.lastWireBytes,
    totalWireBytes: metricsState.totalWireBytes,
    mountedNodes: metricsState.mountedNodes,
    updatedNodes: metricsState.updatedNodes,
    unmountedNodes: metricsState.unmountedNodes,
    lastSandboxExecMs: metricsState.lastSandboxExecMs,
    lastWorkerRoundTripMs: metricsState.lastWorkerRoundTripMs,
    lastWorkerCommMs: metricsState.lastWorkerCommMs,
    lastDomUpdateMs: metricsState.lastDomUpdateMs,
    lastCycleMounts: metricsState.cycleMounts.length,
    lastCycleUpdates: metricsState.cycleUpdates.length,
    lastCycleUnmounts: metricsState.cycleUnmounts.length,
    lastCycleMountedIds: [...metricsState.cycleMounts],
    lastCycleUpdatedIds: [...metricsState.cycleUpdates],
    lastCycleUnmountedIds: [...metricsState.cycleUnmounts],
  };
}

function beginRenderCycle() {
  metricsState.cycleMounts = [];
  metricsState.cycleUpdates = [];
  metricsState.cycleUnmounts = [];
}

function recordSnapshot(programVersion: number, tree: VNode, fps: Map<string, ProgramBlockFingerprint>) {
  recentSnapshots = [
    ...recentSnapshots.filter((s) => s.programVersion !== programVersion),
    { programVersion, tree, fingerprints: fps },
  ].slice(-MAX_RECENT_SNAPSHOTS);
}

function synthesizeInstruction(envelope: RenderPatchEnvelope, tree: VNode): RenderInstruction {
  return {
    protocolVersion: envelope.protocolVersion,
    identity: envelope.identity,
    programVersion: envelope.programVersion,
    renderSequence: envelope.renderSequence,
    baseRenderSequence: envelope.baseRenderSequence,
    patchMode: envelope.kind,
    baseTreeHash: envelope.baseTreeHash,
    treeHash: envelope.treeHash,
    idempotentReplay: envelope.idempotentReplay,
    skippedVersions: envelope.skippedVersions,
    tree,
    activeEventIds: envelope.activeEventIds,
    patches: envelope.patches,
    reconcileStats: envelope.reconcileStats,
    executionMs: envelope.executionMs,
    executionStats: envelope.executionStats,
    stateKeys: envelope.stateKeys,
    warnings: envelope.warnings,
  };
}

function resetHostState(nextIdentity: StateIdentity) {
  activeTree.value = null;
  lastInstruction.value = null;
  lastError.value = null;
  eventSequence = 0;
  blockFingerprints = new Map();
  recentSnapshots = [];
  reconciler.reset(nextIdentity);
  causalQueue.reset();
  metricsState.lastKind = null;
  metricsState.patchApplyMs = 0;
  metricsState.appliedOps = 0;
  metricsState.snapshotsApplied = 0;
  metricsState.patchesApplied = 0;
  metricsState.idempotentSkips = 0;
  metricsState.snapshotRecoveries = 0;
  metricsState.rejectedPatches = 0;
  metricsState.rejectedDeadEvents = 0;
  metricsState.lastRejectCode = null;
  metricsState.lastWireBytes = 0;
  metricsState.totalWireBytes = 0;
  metricsState.mountedNodes = 0;
  metricsState.updatedNodes = 0;
  metricsState.unmountedNodes = 0;
  metricsState.lastSandboxExecMs = 0;
  metricsState.lastWorkerRoundTripMs = 0;
  metricsState.lastWorkerCommMs = 0;
  metricsState.lastDomUpdateMs = 0;
  timingTelemetry.value = {
    sandboxExecMs: 0,
    workerRoundTripMs: 0,
    workerCommMs: 0,
    reconcileMs: 0,
    domUpdateMs: 0,
  };
  beginRenderCycle();
}

watch(
  () => isolateKeyOf(props.identity),
  () => resetHostState(props.identity),
);

onBeforeUnmount(() => {
  causalQueue.reset();
  reconciler.reset(props.identity);
});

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

function continuousKey(nodeId: string, eventName: string): string {
  return `${nodeId}:${eventName}`;
}

function measureBytes(obj: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(obj)).byteLength;
  } catch {
    return 0;
  }
}

async function commitEnvelope(
  envelope: RenderPatchEnvelope,
  allowSnapshotRecovery = true,
  programCode?: string,
): Promise<HostReconcileResult> {
  const bytes = measureBytes(envelope);
  metricsState.lastWireBytes = bytes;
  metricsState.totalWireBytes += bytes;

  beginRenderCycle();
  let res: HostReconcileResult;
  if (props.deliveryMode === 'snapshot' && envelope.kind === 'snapshot' && envelope.tree) {
    // Baseline comparison mode: force full tree replacement so benchmarks compare fairly.
    const forced = reconciler.applyEnvelope(envelope);
    res = forced;
  } else {
    res = reconciler.applyEnvelope(envelope);
  }

  if (!res.ok) {
    metricsState.rejectedPatches += 1;
    metricsState.lastKind = 'rejected';
    metricsState.lastRejectCode = res.code;

    const rtErr = createRuntimeError({
      identity: props.identity,
      errorCode: res.code === 'MESSAGE_ISOLATION_VIOLATION' ? 'MESSAGE_ISOLATION_VIOLATION' : 'RUNTIME_ERROR',
      message: `Reconciler rejected ${envelope.kind} (${res.code}): ${res.reason}`,
      programVersion: envelope.programVersion,
      activeProgramVersion: reconciler.currentProgramVersion || undefined,
      preservedLastValid: res.preservedLastValid,
    });
    if (!res.preservedLastValid || !activeTree.value) {
      lastError.value = rtErr;
    }
    emit('error', rtErr);
    emit('reconciled', snapshotTelemetry());

    if (allowSnapshotRecovery && res.requiresSnapshot) {
      try {
        const snap = await props.client.requestSnapshot(props.identity);
        metricsState.snapshotRecoveries += 1;
        return await commitEnvelope(snap, false, programCode);
      } catch {
        // Keep last valid UI intact if snapshot recovery also fails.
      }
    }
    return res;
  }

  if (res.status === 'idempotent_noop') {
    metricsState.idempotentSkips += 1;
    metricsState.lastKind = 'idempotent_noop';
    metricsState.patchApplyMs = res.patchApplyMs;
    metricsState.appliedOps = 0;
    emit('reconciled', snapshotTelemetry());
    return res;
  }

  metricsState.patchApplyMs = res.patchApplyMs;
  metricsState.appliedOps = res.appliedOps;
  metricsState.lastRejectCode = null;
  if (res.status === 'snapshot_applied') {
    metricsState.snapshotsApplied += 1;
    metricsState.lastKind = 'snapshot';
  } else {
    metricsState.patchesApplied += 1;
    metricsState.lastKind = 'patch';
  }

  if (programCode !== undefined) {
    blockFingerprints = extractProgramBlockFingerprints(programCode);
  }
  recordSnapshot(res.programVersion, res.tree, blockFingerprints);

  lastError.value = null;
  const domT0 = performance.now();
  activeTree.value = res.tree;
  const synthesized = synthesizeInstruction(envelope, res.tree);
  lastInstruction.value = synthesized;
  emit('instruction', synthesized);
  await nextTick();
  metricsState.lastDomUpdateMs = Number((performance.now() - domT0).toFixed(3));
  timingTelemetry.value = {
    sandboxExecMs: metricsState.lastSandboxExecMs,
    workerRoundTripMs: metricsState.lastWorkerRoundTripMs,
    workerCommMs: metricsState.lastWorkerCommMs,
    reconcileMs: metricsState.patchApplyMs,
    domUpdateMs: metricsState.lastDomUpdateMs,
  };
  emit('reconciled', snapshotTelemetry());
  return res;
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
  return causalQueue.enqueueBarrier(async () => {
    try {
      if (props.deliveryMode === 'snapshot') {
        const inst = await props.client.loadProgram(update, undefined, {
          lane: options?.lane ?? props.lane,
        });
        if (reconciler.currentProgramVersion > 0 && inst.programVersion < reconciler.currentProgramVersion) {
          return lastInstruction.value;
        }
        const env = buildPatchEnvelope(inst, { forceSnapshot: true });
        await commitEnvelope(env, true, update.code);
        return lastInstruction.value;
      }

      const env = await props.client.loadProgramEnvelope(update, undefined, {
        lane: options?.lane ?? props.lane,
      });
      if (reconciler.currentProgramVersion > 0 && env.programVersion < reconciler.currentProgramVersion) {
        return lastInstruction.value;
      }
      await commitEnvelope(env, true, update.code);
      return lastInstruction.value;
    } catch (err) {
      const rtErr = (err && typeof err === 'object' && 'errorCode' in err
        ? err
        : createRuntimeError({
            identity: props.identity,
            errorCode: 'RUNTIME_ERROR',
            message: err instanceof Error ? err.message : String(err),
          })) as RuntimeError;
      if (!rtErr.preservedLastValid || !activeTree.value) {
        lastError.value = rtErr;
      }
      emit('error', rtErr);
      throw rtErr;
    }
  });
}

function handleDispatch(eventId: string, payload?: SafePropValue): Promise<void> {
  const snapshotTree = activeTree.value;
  if (!snapshotTree) return Promise.resolve();

  let originVersion = reconciler.currentProgramVersion;
  let sourceDesc = findEventDescriptor(snapshotTree, eventId);
  let originFingerprints = blockFingerprints;

  if (!sourceDesc) {
    // Reject events from nodes that have already been removed/revoked from the live tree
    // unless the eventId came strictly from a just-superseded programVersion awaiting Vue flush.
    const parsed = parseEventId(eventId);
    const matchesLiveNodeRevoked = !reconciler.isEventLive(eventId);
    if (!parsed || parsed.version === originVersion) {
      if (matchesLiveNodeRevoked) {
        metricsState.rejectedDeadEvents += 1;
        emit('reconciled', snapshotTelemetry());
        const err = createRuntimeError({
          identity: props.identity,
          errorCode: 'UNKNOWN_EVENT_ID',
          message: `Blocked event from removed or inactive node: ${eventId}`,
          programVersion: originVersion,
          activeProgramVersion: originVersion,
          preservedLastValid: true,
        });
        emit('error', err);
        return Promise.resolve();
      }
    }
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

  const executeEvent = async (effectivePayload: SafePropValue | undefined) => {
    const currentTree = activeTree.value;
    if (!currentTree) return;
    const currentVersion = reconciler.currentProgramVersion;

    let effectiveEventId = eventId;
    let effectiveVersion = originVersion;

    if (currentVersion !== originVersion && sourceDesc) {
      if (isContinuous) {
        const rebound = resolveSemanticRebindEventId(currentTree, sourceDesc);
        if (rebound) {
          effectiveEventId = rebound;
          effectiveVersion = currentVersion;
        }
      } else {
        const safeDiscrete = resolveSafeDiscreteBindEventId(
          currentTree,
          sourceDesc,
          originSignature,
          blockFingerprints,
        );
        if (safeDiscrete) {
          effectiveEventId = safeDiscrete;
          effectiveVersion = currentVersion;
        }
      }
    }

    // Final dead-node gate right before Worker dispatch (catches nodes removed while queued)
    if (effectiveVersion === currentVersion && !reconciler.isEventLive(effectiveEventId)) {
      metricsState.rejectedDeadEvents += 1;
      emit('reconciled', snapshotTelemetry());
      const deadErr = createRuntimeError({
        identity: props.identity,
        errorCode: 'UNKNOWN_EVENT_ID',
        message: `Rejected event "${effectiveEventId}" after node removal.`,
        programVersion: effectiveVersion,
        activeProgramVersion: currentVersion,
        preservedLastValid: true,
      });
      emit('error', deadErr);
      return;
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
      const dispatchT0 = performance.now();
      if (props.deliveryMode === 'snapshot') {
        const res = await props.client.dispatchEvent(dispatch, {
          coalesceKey: isContinuous && sourceDesc ? continuousKey(sourceDesc.nodeId, sourceDesc.eventName) : undefined,
        });
        const roundTrip = performance.now() - dispatchT0;
        const execMs = Number((res.executionMs ?? 0).toFixed(3));
        metricsState.lastSandboxExecMs = execMs;
        metricsState.lastWorkerRoundTripMs = Number(roundTrip.toFixed(3));
        metricsState.lastWorkerCommMs = Number(Math.max(0, roundTrip - execMs).toFixed(3));
        if (reconciler.currentProgramVersion > 0 && res.programVersion < reconciler.currentProgramVersion) {
          return;
        }
        await commitEnvelope(buildPatchEnvelope(res, { forceSnapshot: true }));
        return;
      }

      const env = await props.client.dispatchEventEnvelope(dispatch, {
        coalesceKey: isContinuous && sourceDesc ? continuousKey(sourceDesc.nodeId, sourceDesc.eventName) : undefined,
      });
      const roundTrip = performance.now() - dispatchT0;
      const execMs = Number((env.executionMs ?? 0).toFixed(3));
      metricsState.lastSandboxExecMs = execMs;
      metricsState.lastWorkerRoundTripMs = Number(roundTrip.toFixed(3));
      metricsState.lastWorkerCommMs = Number(Math.max(0, roundTrip - execMs).toFixed(3));
      if (reconciler.currentProgramVersion > 0 && env.programVersion < reconciler.currentProgramVersion) {
        return;
      }
      await commitEnvelope(env);
    } catch (err) {
      const rtErr = (err && typeof err === 'object' && 'errorCode' in err
        ? err
        : createRuntimeError({
            identity: props.identity,
            errorCode: 'RUNTIME_ERROR',
            message: err instanceof Error ? err.message : String(err),
          })) as RuntimeError;
      if (!rtErr.preservedLastValid || !activeTree.value) {
        lastError.value = rtErr;
      }
      emit('error', rtErr);
    }
  };

  if (isContinuous && sourceDesc) {
    return causalQueue.enqueueContinuous(
      continuousKey(sourceDesc.nodeId, sourceDesc.eventName),
      originVersion,
      payload,
      executeEvent,
    ).promise.then(() => undefined);
  }

  return causalQueue.enqueueBarrier(() => executeEvent(payload));
}

async function applyEnvelopeDirect(envelope: RenderPatchEnvelope): Promise<HostReconcileResult> {
  return causalQueue.enqueueBarrier(() => commitEnvelope(envelope, true));
}

async function requestBaselineRecovery(): Promise<HostReconcileResult | null> {
  return causalQueue.enqueueBarrier(async () => {
    try {
      const snap = await props.client.requestSnapshot(props.identity);
      metricsState.snapshotRecoveries += 1;
      return await commitEnvelope(snap, false);
    } catch (err) {
      const rtErr = (err && typeof err === 'object' && 'errorCode' in err
        ? err
        : createRuntimeError({
            identity: props.identity,
            errorCode: 'RUNTIME_ERROR',
            message: err instanceof Error ? err.message : String(err),
          })) as RuntimeError;
      emit('error', rtErr);
      return null;
    }
  });
}

function getReconcileTelemetry(): HostReconcileTelemetry {
  return snapshotTelemetry();
}

function isEventLive(eventId: string): boolean {
  return reconciler.isEventLive(eventId);
}

defineExpose({
  applyProgramUpdate,
  applyEnvelopeDirect,
  requestBaselineRecovery,
  getReconcileTelemetry,
  isEventLive,
  dispatchRawEvent: handleDispatch,
  currentInstruction: lastInstruction,
  currentTree: activeTree,
  lastError,
});
</script>

<template>
  <div
    class="genui-host"
    :data-genui-message="identity.messageId"
    :data-genui-instance="identity.instanceId"
    :data-genui-delivery="deliveryMode"
    :data-genui-render-seq="lastInstruction?.renderSequence ?? 0"
    :data-genui-sandbox-ms="timingTelemetry.sandboxExecMs"
    :data-genui-worker-rt-ms="timingTelemetry.workerRoundTripMs"
    :data-genui-worker-comm-ms="timingTelemetry.workerCommMs"
    :data-genui-reconcile-ms="timingTelemetry.reconcileMs"
    :data-genui-dom-ms="timingTelemetry.domUpdateMs"
  >
    <IuiAlert
      v-if="lastError"
      tone="error"
      :title="`运行时错误 · ${lastError.errorCode}`"
      :text="lastError.message"
    />
    <GenUiNodeRenderer
      v-if="activeTree"
      :node="activeTree"
      @dispatch="handleDispatch"
    />
    <div v-else-if="!lastError" class="genui-host__empty">
      等待加载响应源码…
    </div>
  </div>
</template>
