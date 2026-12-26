/**
 * Phase 01 Reference Compiler (`genui-mdx/1.0` -> `ProgramUpdate` `genui-proto/1.0.0`).
 *
 * NOTE: This is the executable Phase 01 reference implementation reusing the proven
 * Phase 00 AST transformation approach. The full production incremental/delta compiler
 * (frame coalescing, BlockDeltaUpdate wire protocol, multi-stage optimization) belongs
 * to Phase 02.
 *
 * INVARIANT: The compiler NEVER executes model-authored JavaScript.
 */

import {
  computeContentHash,
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  utf8ByteLength,
  validateResponseSource,
  type AsyncResourceDescriptor,
  type CompileWarning,
  type ProgramUpdate,
  type ResponseSource,
  type StateIdentity,
} from '../../protocol/index.ts';
import { scanIncrementalBlocks, type ScannedBlock } from './tokenizer.ts';
import { compileMarkdownBlock } from './markdown.ts';
import { compileJsLogicBlock, compileJsxBlock } from './jsTransform.ts';

interface CachedCompiledBlock {
  block: ScannedBlock;
  code: string;
  warnings: CompileWarning[];
  asyncResources: AsyncResourceDescriptor[];
  declaredStates: string[];
  declaredLocalComponents: string[];
}

function nowMs(): number {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
}

export class ReferenceCompilerSession {
  readonly identity: StateIdentity;
  private buffer = '';
  private committedOffset = 0;
  private committedBlocks: CachedCompiledBlock[] = [];
  private programVersion = 0;

  constructor(identity: StateIdentity) {
    this.identity = identity;
  }

  get version(): number {
    return this.programVersion;
  }

  private compileSingleBlock(
    block: ScannedBlock,
    usedStateKeys: Set<string>,
    knownLocalComponents: Set<string>,
  ): CachedCompiledBlock {
    if (block.kind === 'markdown') {
      try {
        const code = compileMarkdownBlock(block.id, block.raw);
        return { block, code, warnings: [], asyncResources: [], declaredStates: [], declaredLocalComponents: [] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith('COMPILER_SECURITY_REJECT')) throw err;
        return {
          block,
          code: `__push(__h("Text", ${JSON.stringify(block.id + ':md-fallback')}, { text: ${JSON.stringify(block.raw)} }, []));`,
          warnings: [{ code: 'MARKDOWN_FALLBACK', message: msg, blockId: block.id }],
          asyncResources: [],
          declaredStates: [],
          declaredLocalComponents: [],
        };
      }
    }
    if (block.kind === 'js') {
      if (!block.closed) {
        return {
          block,
          code: '',
          warnings: [{ code: 'JS_BLOCK_PENDING', message: `Deferred incomplete :::js block ${block.id}.`, blockId: block.id }],
          asyncResources: [],
          declaredStates: [],
          declaredLocalComponents: [],
        };
      }
      const res = compileJsLogicBlock(block.id, block.raw, usedStateKeys, knownLocalComponents);
      return {
        block,
        code: res.code,
        warnings: res.warnings,
        asyncResources: res.asyncResources,
        declaredStates: res.declaredStates,
        declaredLocalComponents: res.declaredLocalComponents,
      };
    }
    if (!block.raw.trim()) {
      return { block, code: '', warnings: [], asyncResources: [], declaredStates: [], declaredLocalComponents: [] };
    }
    try {
      const res = compileJsxBlock(block.id, block.raw, knownLocalComponents);
      return {
        block,
        code: res.code,
        warnings: res.warnings,
        asyncResources: res.asyncResources,
        declaredStates: [],
        declaredLocalComponents: [],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('COMPILER_SECURITY_REJECT')) throw err;
      if (!block.closed) {
        return {
          block,
          code: '',
          warnings: [{ code: 'JSX_STREAMING_DEFERRED', message: `Deferred incomplete JSX tail in ${block.id}: ${msg}`, blockId: block.id }],
          asyncResources: [],
          declaredStates: [],
          declaredLocalComponents: [],
        };
      }
      return {
        block,
        code: `__push(__h("Alert", ${JSON.stringify(block.id + ':err')}, { tone: "error", title: "Compile warning", text: ${JSON.stringify(msg)} }, []));`,
        warnings: [{ code: 'JSX_PARSE_ERROR', message: msg, blockId: block.id }],
        asyncResources: [],
        declaredStates: [],
        declaredLocalComponents: [],
      };
    }
  }

  pushChunk(chunk: string, isFinal = false, sourceRevision?: number): ProgramUpdate {
    const t0 = nowMs();
    this.buffer += chunk;

    const sourceBytes = utf8ByteLength(this.buffer);
    if (sourceBytes > PROTOCOL_LIMITS.maxSourceBytes) {
      throw new Error(`OVERSIZED_MESSAGE: Source size ${sourceBytes} exceeds max ${PROTOCOL_LIMITS.maxSourceBytes} bytes`);
    }

    const cachedCountBefore = this.committedBlocks.length;
    const scan = scanIncrementalBlocks(this.buffer, this.committedOffset, cachedCountBefore, isFinal);

    const usedStateKeys = new Set<string>();
    const knownLocalComponents = new Set<string>();
    for (const c of this.committedBlocks) {
      for (const s of c.declaredStates) usedStateKeys.add(s);
      for (const comp of c.declaredLocalComponents) knownLocalComponents.add(comp);
    }

    const newlyCommitted: CachedCompiledBlock[] = [];
    const ephemeralTail: CachedCompiledBlock[] = [];
    let recompiledBlocks = 0;
    let autoClosedTags = 0;

    for (let i = 0; i < scan.blocks.length; i++) {
      const blk = scan.blocks[i];
      autoClosedTags += blk.autoClosedTags;
      const compiled = this.compileSingleBlock(blk, usedStateKeys, knownLocalComponents);
      recompiledBlocks += 1;
      if (i < scan.committedCount) newlyCommitted.push(compiled);
      else ephemeralTail.push(compiled);
    }

    for (const nc of newlyCommitted) this.committedBlocks.push(nc);
    this.committedOffset = scan.committedOffset;

    const allBlocks = [...this.committedBlocks, ...ephemeralTail];
    const warnings: CompileWarning[] = [];
    const asyncResources: AsyncResourceDescriptor[] = [];
    const codeParts: string[] = [];
    const declaredStateKeys: string[] = [];
    const localComponents: string[] = [];

    for (const item of allBlocks) {
      if (item.code) codeParts.push(`// ${item.block.id} (${item.block.kind})\n${item.code}`);
      warnings.push(...item.warnings);
      asyncResources.push(...item.asyncResources);
      declaredStateKeys.push(...item.declaredStates);
      localComponents.push(...item.declaredLocalComponents);
    }

    this.programVersion += 1;

    const wrappedProgram = [
      'function __program(__rt) {',
      '  "use strict";',
      '  var __useState = __rt.__useState;',
      '  var __h = __rt.__h;',
      '  var __evt = __rt.__evt;',
      '  var __key = __rt.__key;',
      '  var __scopeKey = __rt.__scopeKey;',
      '  var __withContainer = __rt.__withContainer;',
      '  var __txt = __rt.__txt;',
      '  var __withScope = __rt.__withScope;',
      '  var invokeCapability = __rt.invokeCapability;',
      '  var getResource = __rt.getResource;',
      '  var __CATALOG__ = __rt.__CATALOG__;',
      '  var getCatalog = __rt.getCatalog;',
      '  var getItem = __rt.getItem;',
      '  var syncProposalDraft = __rt.syncProposalDraft;',
      '  var Fn = __rt.Fn;',
      '  var __children = [];',
      '  function __push(item) {',
      '    if (item === null || item === undefined || item === false || item === true) return;',
      '    if (Array.isArray(item)) {',
      '      for (var i = 0; i < item.length; i++) __push(item[i]);',
      '      return;',
      '    }',
      '    __children.push(item);',
      '  }',
      ...codeParts,
      `  return __h("Stack", ${JSON.stringify(`${this.identity.messageId}:root`)}, { gap: 12 }, __children);`,
      '}',
      '__program;',
    ].join('\n');

    const compileMs = Number((nowMs() - t0).toFixed(3));
    return {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: this.identity,
      programVersion: this.programVersion,
      sourceRevision: sourceRevision ?? this.programVersion,
      format: RESPONSE_FORMAT_VERSION,
      completed: isFinal,
      code: wrappedProgram,
      codeHash: computeContentHash(wrappedProgram),
      stats: {
        compiledBlocks: allBlocks.length,
        cachedBlocks: cachedCountBefore,
        recompiledBlocks,
        autoClosedTags,
        compileMs,
        sourceBytes,
        localComponents: Array.from(new Set(localComponents)),
        declaredStateKeys,
      },
      warnings,
      asyncResources,
    };
  }
}

/**
 * Compiles a validated `ResponseSource` into a versioned `ProgramUpdate`.
 * Pure AST compilation; never executes model-authored JS on host/server.
 */
export function compileResponseSource(source: ResponseSource): ProgramUpdate {
  const valid = validateResponseSource(source);
  if (!valid.ok) {
    throw new Error(`${valid.code}: ${valid.reason}`);
  }
  const session = new ReferenceCompilerSession(valid.value.identity);
  return session.pushChunk(valid.value.content, valid.value.completed, valid.value.revision);
}
