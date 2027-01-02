/**
 * Phase 03 Resource Slot Binding, Out-of-Order Monotonic Version Guard & Controlled Host Bridge
 * (`resourceBindingManager.ts` & `ControlledHostBridge`).
 *
 *Directly consumes Phase 02:
 * - `resourcePrefetchDelta`
 * - `programDelta.resourceBindings` (`BIND_RESOURCE_TARGET` / `UNBIND_RESOURCE_TARGET`)
 * - `bindResourceSlot`
 *
 * Supports all arrival orders (declare-then-bind, component-then-resource, resource-arrives-before-component,
 * multi-node shared resource, unbind, duplicate/stale response protection, error & recovery,
 * disposed-session rejection, and single-fire prefetch deduplication).
 */

import type {
  HostBridgeContract,
  ResourceDescriptor,
  ResourceKind,
  ResourcePrefetchDeltaEntry,
  ResourceTargetBindingDelta,
} from '@campus-shopping/intelligent-ui-compiler';

import {
  createRuntimeDiagnostic,
  type RuntimeDiagnostic,
  type SourceMappingIndex,
} from '../diagnostics/runtimeDiagnostics.js';
import {
  DEFAULT_BOUNDARY_LIMITS,
  deepCloneAndFreezeJson,
  validateStructuredBoundaryValue,
  type RuntimeBoundaryLimits,
} from '../limits/quotasAndLimits.js';
import type {
  CommerceDraftIntentItem,
  CommerceDraftIntentRecord,
  EvaluatedUiNode,
  HealthyCheckpointResourceRecord,
  JsonValue,
  ReadonlyCatalogItem,
  ResourcePrefetchRequest,
  ResourceSlotView,
} from '../protocol/runtimeProtocol.js';

export const ALLOWED_HOST_CAPABILITIES = Object.freeze([
  'readonly_catalog_snapshot',
  'readonly_resource_prefetch',
  'commerce_draft_intent',
] as const);

export type AllowedHostCapability = (typeof ALLOWED_HOST_CAPABILITIES)[number];

interface InternalResourceRecord {
  resourceId: string;
  declarationId: string;
  messageId: string;
  blockId: string;
  scopeId: string;
  kind: ResourceKind;
  normalizedParameters: Readonly<Record<string, JsonValue>>;
  authoritative: boolean;
  compilerRevision: number;
  resourceVersion: number;
  status: 'pending' | 'ready' | 'error';
  data: JsonValue;
  errorCode?: string;
  targetComponentNodeIds: Set<string>;
  dynamicConsumerFragmentIds: Set<string>;
  prefetchDispatched: boolean;
}

export class ResourceBindingManager {
  private readonly slots = new Map<string, InternalResourceRecord>();
  /** Buffers early host resource responses that arrive BEFORE `resourcePrefetchDelta` / `bindResourceSlot`. */
  private readonly earlyBufferedResponses = new Map<
    string,
    {
      readonly messageId: string;
      readonly resourceId: string;
      readonly resourceVersion: number;
      readonly status: 'ready' | 'error';
      readonly data: JsonValue;
      readonly errorCode?: string;
    }
  >();

  constructor(
    private readonly sessionId: string,
    private readonly lockedMessageId: string,
    private readonly staleOverwriteMutant = false,
  ) {}

  get activeResourceCount(): number {
    return this.slots.size;
  }

  /**
   * Registers a `ResourcePrefetchDeltaEntry` from a `BlockPatchEnvelope` and emits at most ONE
   * `ResourcePrefetchRequest` per `resourceId` across the entire message stream (never re-prefetches
   * on unrelated patches!).
   */
  applyPrefetchDeltaEntry(entry: ResourcePrefetchDeltaEntry): ResourcePrefetchRequest | null {
    if (entry.messageId !== this.lockedMessageId) {
      throw new Error(
        `[IUI-RT-RES-011] Cross-message resourcePrefetchDelta "${entry.messageId}" != "${this.lockedMessageId}"`,
      );
    }
    let rec = this.slots.get(entry.resourceId);
    const normParams = deepCloneAndFreezeJson(
      entry.normalizedParameters as Readonly<Record<string, JsonValue>>,
    );
    if (!rec) {
      rec = {
        resourceId: entry.resourceId,
        declarationId: entry.declarationId,
        messageId: entry.messageId,
        blockId: entry.blockId,
        scopeId: entry.scopeId ?? entry.blockId,
        kind: entry.kind,
        normalizedParameters: normParams,
        authoritative: entry.authoritative,
        compilerRevision: entry.revision,
        resourceVersion: 0,
        status: 'pending',
        data: null,
        targetComponentNodeIds: new Set(entry.targetComponentNodeIds ?? []),
        dynamicConsumerFragmentIds: new Set(),
        prefetchDispatched: false,
      };
      const early = this.earlyBufferedResponses.get(entry.resourceId);
      if (early) {
        rec.resourceVersion = early.resourceVersion;
        rec.status = early.status;
        rec.data = early.data;
        rec.errorCode = early.errorCode;
        this.earlyBufferedResponses.delete(entry.resourceId);
      }
      this.slots.set(entry.resourceId, rec);
    } else {
      rec.compilerRevision = entry.revision;
      if (entry.targetComponentNodeIds) {
        for (const nid of entry.targetComponentNodeIds) {
          rec.targetComponentNodeIds.add(nid);
        }
      }
    }

    if (entry.readyForPrefetch && !rec.prefetchDispatched) {
      rec.prefetchDispatched = true;
      return Object.freeze({
        messageId: rec.messageId,
        resourceId: rec.resourceId,
        declarationId: rec.declarationId,
        blockId: rec.blockId,
        scopeId: rec.scopeId,
        kind: rec.kind,
        normalizedParameters: rec.normalizedParameters,
        authoritative: rec.authoritative,
        revision: rec.compilerRevision,
      });
    }
    return null;
  }

  registerManifestResourceDescriptor(desc: ResourceDescriptor): ResourcePrefetchRequest | null {
    return this.applyPrefetchDeltaEntry({
      resourceId: desc.resourceId,
      declarationId: desc.declarationId,
      messageId: desc.messageId,
      blockId: desc.blockId,
      scopeId: desc.scopeId,
      name: desc.name,
      nodeId: desc.nodeId,
      kind: desc.kind,
      normalizedParameters: desc.normalizedParameters,
      dependency: [],
      authoritative: desc.authoritative,
      readyForPrefetch: desc.readyForPrefetch,
      revision: desc.revision,
      sourceSpan: desc.sourceSpan,
      targetComponentNodeIds: desc.targetComponentNodeIds,
    });
  }

  /**
   * Applies `BIND_RESOURCE_TARGET` / `UNBIND_RESOURCE_TARGET` from `programDelta.resourceBindings`.
   */
  applyTargetBindingDelta(
    delta: ResourceTargetBindingDelta,
    sourceMappings: SourceMappingIndex,
    programRevision: number,
  ): RuntimeDiagnostic | null {
    if (delta.messageId !== this.lockedMessageId) {
      return createRuntimeDiagnostic({
        errorCode: 'IUI-RT-RES-011',
        category: 'RESOURCE_INVALID',
        recoverability: 'recoverable_local',
        recoveryAction: 'drop_stale_or_invalid_resource',
        rawMessage: `Resource binding messageId "${delta.messageId}" mismatches session message "${this.lockedMessageId}"`,
        sessionId: this.sessionId,
        messageId: this.lockedMessageId,
        resourceId: delta.resourceId,
        nodeId: delta.targetComponentNodeId,
        programRevision,
        sourceSpan: sourceMappings.resolve('resource', delta.resourceId)?.sourceSpan ?? null,
      });
    }
    const rec = this.slots.get(delta.resourceId);
    if (!rec) {
      return createRuntimeDiagnostic({
        errorCode: 'IUI-RT-RES-011',
        category: 'RESOURCE_INVALID',
        recoverability: 'recoverable_local',
        recoveryAction: 'drop_stale_or_invalid_resource',
        rawMessage: `Resource binding references undeclared resourceId "${delta.resourceId}"`,
        sessionId: this.sessionId,
        messageId: this.lockedMessageId,
        resourceId: delta.resourceId,
        nodeId: delta.targetComponentNodeId,
        programRevision,
      });
    }
    if (
      rec.declarationId !== delta.declarationId ||
      rec.scopeId !== delta.scopeId ||
      rec.compilerRevision !== delta.resourceRevision
    ) {
      return createRuntimeDiagnostic({
        errorCode: 'IUI-RT-RES-011',
        category: 'RESOURCE_INVALID',
        recoverability: 'recoverable_local',
        recoveryAction: 'drop_stale_or_invalid_resource',
        rawMessage: `Resource binding revision/identity mismatch on "${delta.resourceId}"`,
        sessionId: this.sessionId,
        messageId: this.lockedMessageId,
        resourceId: delta.resourceId,
        nodeId: delta.targetComponentNodeId,
        programRevision,
        sourceSpan: sourceMappings.resolve('resource', delta.resourceId)?.sourceSpan ?? null,
      });
    }

    if (delta.op === 'BIND_RESOURCE_TARGET') {
      rec.targetComponentNodeIds.add(delta.targetComponentNodeId);
    } else if (delta.op === 'UNBIND_RESOURCE_TARGET') {
      rec.targetComponentNodeIds.delete(delta.targetComponentNodeId);
    }
    return null;
  }

  bindStaticTarget(resourceId: string, nodeId: string): void {
    const rec = this.slots.get(resourceId);
    if (rec) {
      rec.targetComponentNodeIds.add(nodeId);
    }
  }

  unbindNodeFromAllResources(nodeId: string): void {
    for (const rec of this.slots.values()) {
      rec.targetComponentNodeIds.delete(nodeId);
    }
  }

  registerDynamicFragmentConsumer(resourceId: string, fragmentId: string): void {
    const rec = this.slots.get(resourceId);
    if (rec) {
      rec.dynamicConsumerFragmentIds.add(fragmentId);
    }
  }

  /**
   * Processes an incoming host resource response with monotonic `resourceVersion` and strict
   * `(sessionId, messageId, resourceId)` verification.
   */
  injectHostResourceResponse(
    params: {
      readonly sessionId: string;
      readonly messageId: string;
      readonly resourceId: string;
      readonly resourceVersion: number;
      readonly status: 'ready' | 'error';
      readonly data?: JsonValue;
      readonly errorCode?: string;
      readonly errorMessage?: string;
    },
    limits: RuntimeBoundaryLimits,
    sourceMappings: SourceMappingIndex,
    programRevision: number,
  ): {
    readonly outcome:
      | 'APPLIED'
      | 'BUFFERED_EARLY'
      | 'IGNORED_DUPLICATE_VERSION'
      | 'REJECTED_STALE_VERSION'
      | 'REJECTED_IDENTITY_MISMATCH'
      | 'REJECTED_BOUNDARY';
    readonly acceptedVersion: number;
    readonly affectedNodeIds: readonly string[];
    readonly affectedFragmentIds: readonly string[];
    readonly diagnostic?: RuntimeDiagnostic;
    readonly syncedRecord?: InternalResourceRecord;
  } {
    if (params.sessionId !== this.sessionId || params.messageId !== this.lockedMessageId) {
      return {
        outcome: 'REJECTED_IDENTITY_MISMATCH',
        acceptedVersion: 0,
        affectedNodeIds: [],
        affectedFragmentIds: [],
        diagnostic: createRuntimeDiagnostic({
          errorCode: 'IUI-RT-RES-011',
          category: 'RESOURCE_INVALID',
          recoverability: 'recoverable_local',
          recoveryAction: 'drop_stale_or_invalid_resource',
          rawMessage: `Resource response identity mismatch: expected (${this.sessionId}, ${this.lockedMessageId}), got (${params.sessionId}, ${params.messageId})`,
          sessionId: this.sessionId,
          messageId: this.lockedMessageId,
          resourceId: params.resourceId,
          programRevision,
        }),
      };
    }

    if (!Number.isInteger(params.resourceVersion) || params.resourceVersion < 1) {
      return {
        outcome: 'REJECTED_BOUNDARY',
        acceptedVersion: 0,
        affectedNodeIds: [],
        affectedFragmentIds: [],
        diagnostic: createRuntimeDiagnostic({
          errorCode: 'IUI-RT-RES-011',
          category: 'RESOURCE_INVALID',
          recoverability: 'recoverable_local',
          recoveryAction: 'drop_stale_or_invalid_resource',
          rawMessage: `Invalid resourceVersion=${String(params.resourceVersion)} on "${params.resourceId}"`,
          sessionId: this.sessionId,
          messageId: this.lockedMessageId,
          resourceId: params.resourceId,
          programRevision,
        }),
      };
    }

    const boundaryCheck = validateStructuredBoundaryValue(params.data ?? null, limits, {
      label: `resource(${params.resourceId}).data`,
    });
    if (!boundaryCheck.valid) {
      return {
        outcome: 'REJECTED_BOUNDARY',
        acceptedVersion: 0,
        affectedNodeIds: [],
        affectedFragmentIds: [],
        diagnostic: createRuntimeDiagnostic({
          errorCode: 'IUI-RT-BOUNDARY-013',
          category: 'BOUNDARY_VALIDATION_ERROR',
          recoverability: 'recoverable_local',
          recoveryAction: 'drop_stale_or_invalid_resource',
          rawMessage: boundaryCheck.reason ?? 'Invalid resource payload across boundary',
          sessionId: this.sessionId,
          messageId: this.lockedMessageId,
          resourceId: params.resourceId,
          programRevision,
        }),
      };
    }

    const cleanData = deepCloneAndFreezeJson((params.data ?? null) as JsonValue);
    const rec = this.slots.get(params.resourceId);

    if (!rec) {
      // Resource arrived BEFORE target declaration/component appeared! Buffer with monotonic guard.
      const prevEarly = this.earlyBufferedResponses.get(params.resourceId);
      if (prevEarly && !this.staleOverwriteMutant) {
        if (params.resourceVersion === prevEarly.resourceVersion) {
          return {
            outcome: 'IGNORED_DUPLICATE_VERSION',
            acceptedVersion: prevEarly.resourceVersion,
            affectedNodeIds: [],
            affectedFragmentIds: [],
          };
        }
        if (params.resourceVersion < prevEarly.resourceVersion) {
          return {
            outcome: 'REJECTED_STALE_VERSION',
            acceptedVersion: prevEarly.resourceVersion,
            affectedNodeIds: [],
            affectedFragmentIds: [],
            diagnostic: createRuntimeDiagnostic({
              errorCode: 'IUI-RT-RES-011',
              category: 'RESOURCE_INVALID',
              recoverability: 'recoverable_local',
              recoveryAction: 'drop_stale_or_invalid_resource',
              rawMessage: `Stale early resourceVersion ${params.resourceVersion} < current ${prevEarly.resourceVersion} for "${params.resourceId}"`,
              sessionId: this.sessionId,
              messageId: this.lockedMessageId,
              resourceId: params.resourceId,
              programRevision,
            }),
          };
        }
      }
      this.earlyBufferedResponses.set(params.resourceId, {
        messageId: params.messageId,
        resourceId: params.resourceId,
        resourceVersion: params.resourceVersion,
        status: params.status,
        data: cleanData,
        ...(params.errorCode ? { errorCode: params.errorCode } : {}),
      });
      return {
        outcome: 'BUFFERED_EARLY',
        acceptedVersion: params.resourceVersion,
        affectedNodeIds: [],
        affectedFragmentIds: [],
      };
    }

    if (!this.staleOverwriteMutant) {
      if (params.resourceVersion === rec.resourceVersion) {
        return {
          outcome: 'IGNORED_DUPLICATE_VERSION',
          acceptedVersion: rec.resourceVersion,
          affectedNodeIds: Array.from(rec.targetComponentNodeIds),
          affectedFragmentIds: Array.from(rec.dynamicConsumerFragmentIds),
        };
      }
      if (params.resourceVersion < rec.resourceVersion) {
        return {
          outcome: 'REJECTED_STALE_VERSION',
          acceptedVersion: rec.resourceVersion,
          affectedNodeIds: [],
          affectedFragmentIds: [],
          diagnostic: createRuntimeDiagnostic({
            errorCode: 'IUI-RT-RES-011',
            category: 'RESOURCE_INVALID',
            recoverability: 'recoverable_local',
            recoveryAction: 'drop_stale_or_invalid_resource',
            rawMessage: `Stale resource response rejected for "${params.resourceId}": incoming v${params.resourceVersion} < current v${rec.resourceVersion}`,
            sessionId: this.sessionId,
            messageId: this.lockedMessageId,
            resourceId: params.resourceId,
            programRevision,
            sourceSpan: sourceMappings.resolve('resource', params.resourceId)?.sourceSpan ?? null,
          }),
        };
      }
    }

    rec.resourceVersion = params.resourceVersion;
    rec.status = params.status;
    rec.data = cleanData;
    rec.errorCode = params.status === 'error' ? (params.errorCode ?? 'RESOURCE_FETCH_FAILED') : undefined;

    const diag =
      params.status === 'error'
        ? createRuntimeDiagnostic({
            errorCode: 'IUI-RT-RES-011',
            category: 'RESOURCE_INVALID',
            recoverability: 'recoverable_local',
            recoveryAction: 'drop_stale_or_invalid_resource',
            rawMessage:
              params.errorMessage ??
              `Resource "${params.resourceId}" failed with code ${rec.errorCode}`,
            sessionId: this.sessionId,
            messageId: this.lockedMessageId,
            blockId: rec.blockId,
            resourceId: params.resourceId,
            programRevision,
            sourceSpan: sourceMappings.resolve('resource', params.resourceId)?.sourceSpan ?? null,
          })
        : undefined;

    return {
      outcome: 'APPLIED',
      acceptedVersion: rec.resourceVersion,
      affectedNodeIds: Array.from(rec.targetComponentNodeIds),
      affectedFragmentIds: Array.from(rec.dynamicConsumerFragmentIds),
      ...(diag ? { diagnostic: diag } : {}),
      syncedRecord: rec,
    };
  }

  getResourceView(resourceId: string): ResourceSlotView {
    const rec = this.slots.get(resourceId);
    if (!rec) {
      const early = this.earlyBufferedResponses.get(resourceId);
      if (early) {
        return Object.freeze({
          __iuiResourceRef: true,
          resourceId,
          kind: 'catalog.sku',
          status: early.status,
          resourceVersion: early.resourceVersion,
          authoritative: true,
          readOnly: true,
          params: Object.freeze({}),
          data: early.data,
          ...(early.errorCode ? { errorCode: early.errorCode } : {}),
        });
      }
      return Object.freeze({
        __iuiResourceRef: true,
        resourceId,
        kind: 'catalog.sku',
        status: 'unbound',
        resourceVersion: 0,
        authoritative: true,
        readOnly: true,
        params: Object.freeze({}),
        data: null,
      });
    }
    return Object.freeze({
      __iuiResourceRef: true,
      resourceId: rec.resourceId,
      kind: rec.kind,
      status: rec.status,
      resourceVersion: rec.resourceVersion,
      authoritative: rec.authoritative,
      readOnly: true,
      params: rec.normalizedParameters,
      data: rec.data,
      ...(rec.errorCode ? { errorCode: rec.errorCode } : {}),
    });
  }

  exportCheckpointRecords(): HealthyCheckpointResourceRecord[] {
    const out: HealthyCheckpointResourceRecord[] = [];
    for (const rec of this.slots.values()) {
      out.push(
        Object.freeze({
          resourceId: rec.resourceId,
          declarationId: rec.declarationId,
          messageId: rec.messageId,
          blockId: rec.blockId,
          scopeId: rec.scopeId,
          kind: rec.kind,
          normalizedParameters: rec.normalizedParameters,
          authoritative: rec.authoritative,
          compilerRevision: rec.compilerRevision,
          resourceVersion: rec.resourceVersion,
          status: rec.status,
          data: rec.data,
          ...(rec.errorCode ? { errorCode: rec.errorCode } : {}),
          targetComponentNodeIds: Object.freeze(Array.from(rec.targetComponentNodeIds)),
          prefetchDispatched: rec.prefetchDispatched,
        }),
      );
    }
    return out;
  }

  restoreFromCheckpoint(records: readonly HealthyCheckpointResourceRecord[]): void {
    this.slots.clear();
    this.earlyBufferedResponses.clear();
    for (const r of records) {
      this.slots.set(r.resourceId, {
        resourceId: r.resourceId,
        declarationId: r.declarationId,
        messageId: r.messageId,
        blockId: r.blockId,
        scopeId: r.scopeId,
        kind: r.kind,
        normalizedParameters: deepCloneAndFreezeJson(r.normalizedParameters),
        authoritative: r.authoritative,
        compilerRevision: r.compilerRevision,
        resourceVersion: r.resourceVersion,
        status: r.status,
        data: deepCloneAndFreezeJson(r.data),
        ...(r.errorCode ? { errorCode: r.errorCode } : {}),
        targetComponentNodeIds: new Set(r.targetComponentNodeIds),
        dynamicConsumerFragmentIds: new Set(),
        prefetchDispatched: r.prefetchDispatched,
      });
    }
  }
}

/**
 * Enforces the frozen 3-capability Host Bridge allowlist (`readonly_catalog_snapshot`,
 * `readonly_resource_prefetch`, `commerce_draft_intent`) and blocks all direct network,
 * DOM, storage, or authoritative transaction mutations (Section 12).
 */
export function verifyHostBridgeContract(contract: HostBridgeContract | undefined | null): {
  readonly valid: boolean;
  readonly reason?: string;
} {
  if (!contract || typeof contract !== 'object') {
    return { valid: false, reason: 'Missing hostBridgeContract' };
  }
  if (
    contract.directNetworkEgressAllowed !== false ||
    contract.domAccessAllowed !== false ||
    contract.directTransactionWriteAllowed !== false
  ) {
    return {
      valid: false,
      reason:
        'hostBridgeContract violates sandbox security invariants (network/DOM/directTransactionWrite must all be false)',
    };
  }
  if (!Array.isArray(contract.allowedCapabilities)) {
    return { valid: false, reason: 'hostBridgeContract.allowedCapabilities must be an array' };
  }
  const allowedSet = new Set<string>(ALLOWED_HOST_CAPABILITIES);
  for (const cap of contract.allowedCapabilities) {
    if (typeof cap !== 'string' || !allowedSet.has(cap)) {
      return {
        valid: false,
        reason: `Disallowed host capability "${String(cap)}" (only readonly_catalog_snapshot, readonly_resource_prefetch, commerce_draft_intent are permitted)`,
      };
    }
  }
  return { valid: true };
}

export function sanitizeReadonlyCatalogSnapshot(
  items: readonly ReadonlyCatalogItem[] | undefined,
  limits: RuntimeBoundaryLimits = DEFAULT_BOUNDARY_LIMITS,
): readonly ReadonlyCatalogItem[] {
  if (!items || items.length === 0) {
    return Object.freeze([]);
  }
  const check = validateStructuredBoundaryValue(items, limits, { label: 'catalogSnapshot' });
  if (!check.valid) {
    throw new Error(`[IUI-RT-BOUNDARY-013] Invalid catalog snapshot: ${check.reason}`);
  }
  return deepCloneAndFreezeJson(items);
}

/**
 * Extracts pending non-authoritative `commerce_draft_intent` proposals ONLY from committed
 * healthy `<CommerceIntentBar>` nodes (never emitted on failed or rolled-back transactions).
 */
export function extractCommittedCommerceDraftIntents(
  evaluatedNodes: readonly EvaluatedUiNode[],
  messageId: string,
  runtimeRevision: number,
): readonly CommerceDraftIntentRecord[] {
  const intents: CommerceDraftIntentRecord[] = [];

  const visit = (node: EvaluatedUiNode): void => {
    if (
      node.nodeKind === 'element' &&
      node.componentType === 'CommerceIntentBar' &&
      !node.isolatedDiagnostic
    ) {
      const rawItems = node.props.items;
      const proposalProp = node.props.proposalRef as { resourceId?: unknown } | undefined;
      const proposalResourceId =
        proposalProp && typeof proposalProp.resourceId === 'string'
          ? proposalProp.resourceId
          : null;
      const cleanItems: CommerceDraftIntentItem[] = [];
      if (Array.isArray(rawItems)) {
        for (const it of rawItems) {
          if (it && typeof it === 'object' && !Array.isArray(it)) {
            const rec = it as Record<string, unknown>;
            const skuId = typeof rec.skuId === 'string' ? rec.skuId : null;
            const qtyRaw = typeof rec.qty === 'number' ? rec.qty : rec.quantity;
            if (skuId && typeof qtyRaw === 'number' && Number.isFinite(qtyRaw) && qtyRaw > 0) {
              cleanItems.push(
                Object.freeze({
                  skuId,
                  quantity: Math.floor(qtyRaw),
                }),
              );
            }
          }
        }
      }
      intents.push(
        Object.freeze({
          intentId: `draft::${messageId}::${node.nodeId}::rev:${runtimeRevision}`,
          nodeId: node.nodeId,
          messageId,
          runtimeRevision,
          authoritativeWriteAllowed: false,
          requiresUserConfirmation: true,
          proposalResourceId,
          items: Object.freeze(cleanItems),
        }),
      );
    }
    for (const ch of node.children) {
      visit(ch);
    }
  };

  for (const root of evaluatedNodes) {
    visit(root);
  }
  return Object.freeze(intents);
}
