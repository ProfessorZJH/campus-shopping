/**
 * `@campus-shopping/intelligent-ui-reconciler` Public Platform-Neutral Entrypoint (Phase 04).
 *
 * Strictly zero DOM, zero `window`/`document`, zero Vue, zero React, zero QuickJS host handles,
 * and zero model-code evaluation capability. Runs identically in headless Node, Dedicated Workers,
 * Web render adapters, and mobile native render bridges.
 */

export * from './types/diagnostics.js';
export * from './testing/mutationHooks.js';
export * from './identity/scopedIdentity.js';
export * from './algorithm/lis.js';
export * from './algorithm/reconcileTree.js';
export * from './index/nodeIndex.js';
export * from './interaction/interactionStateArbiter.js';
export * from './protocol/uiPatchProtocol.js';
export * from './protocol/uiPatchValidator.js';
export * from './protocol/referencePatchConsumer.js';
export * from './protocol/uiPatchReplayer.js';
export * from './lifecycle/messageIdentityCoordinator.js';
export * from './session/reconcilerSessionManager.js';
