/**
 * @campus-shopping/intelligent-ui-compiler — Public Package Entrypoint.
 *
 * Phase 02 Production Server-Side Incremental Compiler Core for Intelligent UI Reconstruction.
 */

export * from './types/ast.js';
export * from './types/program.js';
export * from './types/patch.js';
export * from './types/session.js';

export {
  type StateIdentity,
  isValidIdentitySegment,
  createStateIdentity,
  isolateKeyOf,
  isSameStateIdentity,
  computeDeterministicHash,
  buildHierarchicalNodeId,
  buildStateDeclarationId,
  buildDerivedDeclarationId,
  buildResourceDeclarationId,
} from './identity/stateIdentity.js';

export {
  type PropContract,
  type EventContract,
  type ComponentContract,
  type LoadedComponentRegistry,
  resolveDefaultPhase01SpecDir,
  getRegistryDiskLoadCount,
  loadFrozenComponentRegistry,
} from './registry/componentRegistry.js';

export {
  type DecodeChunkResult,
  type InvalidUtf8Sequence,
  IncrementalUtf8Decoder,
} from './utf8/incrementalDecoder.js';

export {
  type HygienicCompilerSymbols,
  type GeneratedBlockProgramDelta,
  verifyPureEs2022Syntax,
  collectUsedIdentifiersFromEstree,
  allocateHygienicCompilerSymbols,
  compareBySpanAndIdCanonical,
  compareComponentInstructionsCanonical,
  compareSourceMappingsCanonical,
  compareProgramDependenciesCanonical,
  IncrementalProgramGenerator,
} from './codegen/programGenerator.js';

export {
  createInitialFirstFrameMilestones,
  findVisibleContentCandidateInJsx,
  findInteractiveProgramCandidateInJsx,
  FirstFrameTracker,
} from './firstFrame/firstFrameJudge.js';

export {
  IncrementalDiagnosticTable,
  computeEnvelopeHash,
  BlockPatchStepCollector,
  PatchEnvelopeEmitter,
} from './patch/patchEmitter.js';

export {
  type CompilerLifecycleErrorCode,
  CompilerLifecycleError,
  createCompilerSession,
} from './session/compilerSession.js';

export {
  type PatchConsumerErrorCode,
  type PatchApplyResult,
  type BlockPatchConsumerOptions,
  PatchConsumerError,
  BlockPatchConsumer,
} from './consumer/blockPatchConsumer.js';

export {
  type LoopbackServerOptions,
  type LoopbackServerHandle,
  type ChunkDeliveryTimelineEntry,
  type LoopbackStreamRunResult,
  type SseTransportErrorCode,
  type ParsedSseEventFrame,
  SseTransportDecodeError,
  IncrementalSseStreamDecoder,
  formatWireReadySsePatchFrame,
  startCompilerLoopbackServer,
  runStreamingSseLoopbackClient,
} from './server/loopbackServer.js';

export {
  RUNTIME_ABI_VERSION,
  type RuntimeAbiOwnerObject,
  type RuntimeAbiInterfaceKind,
  type RuntimeAbiAsyncSemantics,
  type RuntimeAbiIsolationBoundary,
  type RuntimeAbiHostAuthorityScope,
  type RuntimeAbiParameterSpec,
  type RuntimeAbiInterfaceContract,
  type RuntimeAbiSpec,
  type RuntimeAbiViolationCode,
  type RuntimeAbiViolation,
  type RuntimeAbiObservedUsage,
  type FragmentAbiVerificationResult,
  type ManifestAbiVerificationResult,
  resolveCompilerSchemasDir,
  validateRuntimeAbiSpecSchema,
  loadFrozenRuntimeAbi,
  verifyProgramFragmentAbi,
  verifyProgramManifestAbi,
} from './abi/runtimeAbiVerifier.js';
