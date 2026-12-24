/**
 * Public barrel export for the formal Phase 01 GenUI Protocol (`genui-proto/1.0.0`).
 *
 * All 7 required protocol entities:
 * - ProtocolVersion (`CURRENT_PROTOCOL_VERSION`, `parseProtocolVersion`, `checkProtocolCompatibility`)
 * - StateIdentity (`createStateIdentity`, `isolateKeyOf`, `isSameStateIdentity`, `buildSemanticStateKey`)
 * - ResponseSource (`validateResponseSource`)
 * - ProgramUpdate (`validateProgramUpdate`)
 * - RenderInstruction (`validateRenderInstruction`)
 * - EventDispatch (`validateEventDispatch`)
 * - RuntimeError (`createRuntimeError`, `validateRuntimeError`)
 */

export * from './version.ts';
export * from './identity.ts';
export * from './catalog.ts';
export * from './messages.ts';
export * from './validator.ts';
export * from './reconciler.ts';
