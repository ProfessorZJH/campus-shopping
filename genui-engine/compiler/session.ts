/**
 * Phase 02 formal server-side `IncrementalCompilerSession`.
 *
 * Reuses Phase 01's battle-tested AST transformer (`compileMarkdownBlock`,
 * `compileJsLogicBlock`, `compileJsxBlock`) so there is ONE single compiler core.
 *
 * Security & correctness invariants:
 * 1. NEVER executes model-authored JavaScript on the server.
 * 2. Per-session cache strictly scoped to one 5-field `StateIdentity` (zero cross-tenant leakage).
 * 3. Distinguishes temporarily incomplete streaming input from definitive illegal/corrupted input.
 * 4. Preserves last valid program on unrecoverable block errors (`preservedLastValid: true`).
 * 5. Cross-chunk UTF-8 byte safety via `TextDecoder('utf-8', { stream: true })`.
 * 6. Explicit `cancel()`, `AbortSignal`, compile timeout budget, resource caps, and `dispose()`.
 */

import {
  computeContentHash,
  isSameStateIdentity,
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  utf8ByteLength,
  validateStateIdentity,
  type AsyncResourceDescriptor,
  type ProgramUpdate,
  type ResponseSource,
  type StateIdentity,
} from '../protocol/index.ts';
import { compileMarkdownBlock } from '../reference/compiler/markdown.ts';
import { compileJsLogicBlock, compileJsxBlock } from '../reference/compiler/jsTransform.ts';
import {
  diagnosticsToWarnings,
  makeDiagnostic,
  type CompilerDiagnostic,
} from './diagnostics.ts';
import { scanIncrementalTail, type ScannedBlock } from './scanner.ts';
import {
  computeDeltaHash,
  wrapAssembledProgram,
  type BlockDeltaOp,
  type BlockDeltaUpdate,
} from './delta.ts';

export interface IncrementalCompilerOptions {
  readonly maxSourceBytes?: number;
  readonly maxBlocks?: number;
  readonly maxDepth?: number;
  readonly compileTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface CachedCompiledBlock {
  readonly block: ScannedBlock;
  readonly code: string;
  readonly blockHash: string;
  readonly order: number;
  readonly diagnostics: CompilerDiagnostic[];
  readonly asyncResources: AsyncResourceDescriptor[];
  readonly declaredStates: string[];
  readonly declaredLocalComponents: string[];
}

export interface CompilePushResult {
  readonly program: ProgramUpdate;
  readonly delta: BlockDeltaUpdate;
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly preservedLastValid: boolean;
}

function nowMs(): number {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
}

export class IncrementalCompilerSession {
  readonly identity: StateIdentity;
  private readonly maxSourceBytes: number;
  private readonly maxBlocks: number;
  private readonly maxDepth: number;
  private readonly compileTimeoutMs: number;
  private readonly utf8Decoder = new TextDecoder('utf-8', { fatal: false });
  private readonly signal?: AbortSignal;
  private abortHandler?: () => void;

  private buffer = '';
  private committedOffset = 0;
  private committedLine = 1;
  private committedBlocks: CachedCompiledBlock[] = [];
  private previousEphemeralIds = new Set<string>();
  private previousEmittedHashes = new Map<string, string>();
  private programVersion = 0;
  private lastEmittedVersion = 0;
  private sourceRevision = 0;
  private cancelled = false;
  private disposed = false;
  private totalReparsedChars = 0;
  private totalDeltaWireBytes = 0;
  private totalFullWireBytes = 0;
  private lastValidProgram: ProgramUpdate | null = null;
  private lastValidSnapshotOps: BlockDeltaOp[] = [];
  private lastValidDiagnostics: CompilerDiagnostic[] = [];

  constructor(identity: StateIdentity, options: IncrementalCompilerOptions = {}) {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) {
      throw new Error(`${idCheck.code}: ${idCheck.reason}`);
    }
    this.identity = Object.freeze(idCheck.value);
    this.maxSourceBytes = options.maxSourceBytes ?? PROTOCOL_LIMITS.maxSourceBytes;
    this.maxBlocks = options.maxBlocks ?? 256;
    this.maxDepth = options.maxDepth ?? PROTOCOL_LIMITS.maxDepth;
    this.compileTimeoutMs = options.compileTimeoutMs ?? 500;
    this.signal = options.signal;
    if (this.signal) {
      if (this.signal.aborted) {
        this.cancelled = true;
      } else {
        this.abortHandler = () => {
          this.cancel();
        };
        this.signal.addEventListener('abort', this.abortHandler, { once: true });
      }
    }
  }

  get version(): number {
    return this.programVersion;
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get committedBlockCount(): number {
    return this.committedBlocks.length;
  }

  get metrics() {
    return {
      committedBlocks: this.committedBlocks.length,
      programVersion: this.programVersion,
      sourceBytes: utf8ByteLength(this.buffer),
      totalSourceChars: this.buffer.length,
      totalReparsedChars: this.totalReparsedChars,
      totalDeltaWireBytes: this.totalDeltaWireBytes,
      totalFullWireBytes: this.totalFullWireBytes,
    };
  }

  assertIdentity(identity: StateIdentity): void {
    if (!isSameStateIdentity(this.identity, identity)) {
      throw new Error('MESSAGE_ISOLATION_VIOLATION: Attempted to use compiler session with mismatched StateIdentity.');
    }
  }

  cancel(): void {
    this.cancelled = true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelled = true;
    if (this.signal && this.abortHandler) {
      this.signal.removeEventListener('abort', this.abortHandler);
    }
    this.buffer = '';
    this.committedBlocks = [];
    this.previousEphemeralIds.clear();
    this.previousEmittedHashes.clear();
    this.lastValidProgram = null;
    this.lastValidSnapshotOps = [];
    this.lastValidDiagnostics = [];
  }

  /**
   * Produces a full self-contained recovery snapshot delta for the last valid committed
   * program so clients experiencing missing/dropped deltas can recover without losing blocks.
   */
  createSnapshotDelta(): BlockDeltaUpdate | null {
    if (!this.lastValidProgram) return null;
    const last = this.lastValidProgram;
    const warnings = diagnosticsToWarnings(this.lastValidDiagnostics);
    const partial = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: this.identity,
      baseVersion: 0,
      programVersion: last.programVersion,
      sourceRevision: last.sourceRevision,
      completed: last.completed,
      isSnapshot: true,
      ops: [...this.lastValidSnapshotOps],
      stats: {
        ...last.stats,
        reparsedChars: 0,
        totalSourceChars: this.buffer.length,
        cacheReuseRate: 1,
        deltaWireBytes: 0,
        fullProgramBytes: utf8ByteLength(JSON.stringify(last)),
        skippedNoop: false,
      },
      diagnostics: [...this.lastValidDiagnostics],
      warnings,
    };
    const deltaHash = computeDeltaHash(partial);
    const finalized: BlockDeltaUpdate = { ...partial, deltaHash };
    const deltaWireBytes = utf8ByteLength(JSON.stringify(finalized));
    return {
      ...finalized,
      stats: { ...finalized.stats, deltaWireBytes },
    };
  }

  /**
   * Accepts raw UTF-8 byte chunks safely (multi-byte CJK / Emoji split across chunks
   * are buffered by `TextDecoder({ stream: true })` until complete codepoints arrive).
   */
  pushBytes(bytes: Uint8Array, isFinal = false, sourceRevision?: number): CompilePushResult {
    const decoded = this.utf8Decoder.decode(bytes, { stream: !isFinal });
    return this.pushChunk(decoded, isFinal, sourceRevision);
  }

  private checkDeadline(startedAt: number): void {
    if (nowMs() - startedAt > this.compileTimeoutMs) {
      throw new Error(`COMPILE_TIMEOUT: exceeded compile budget of ${this.compileTimeoutMs}ms`);
    }
  }

  private measureJsxDepth(raw: string): number {
    let depth = 0;
    let maxDepth = 0;
    let quote: '"' | "'" | '`' | null = null;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (quote) {
        if (ch === '\\') {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '<') {
        if (raw[i + 1] === '/') {
          depth = Math.max(0, depth - 1);
          const gt = raw.indexOf('>', i);
          if (gt === -1) break;
          i = gt;
        } else if (/[A-Za-z]/.test(raw[i + 1] ?? '')) {
          const gt = raw.indexOf('>', i);
          if (gt === -1) break;
          if (raw[gt - 1] !== '/') {
            depth += 1;
            if (depth > maxDepth) maxDepth = depth;
          }
          i = gt;
        }
      }
    }
    return maxDepth;
  }

  private compileSingleBlock(
    block: ScannedBlock,
    order: number,
    usedStateKeys: Set<string>,
    knownLocalComponents: Set<string>,
  ): { compiled: CachedCompiledBlock; fatalError: CompilerDiagnostic | null } {
    if (block.kind === 'markdown') {
      try {
        const code = compileMarkdownBlock(block.id, block.raw);
        return {
          compiled: {
            block,
            code,
            blockHash: computeContentHash(code),
            order,
            diagnostics: [],
            asyncResources: [],
            declaredStates: [],
            declaredLocalComponents: [],
          },
          fatalError: null,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith('COMPILER_SECURITY_REJECT')) {
          return {
            compiled: {
              block,
              code: '',
              blockHash: computeContentHash(''),
              order,
              diagnostics: [],
              asyncResources: [],
              declaredStates: [],
              declaredLocalComponents: [],
            },
            fatalError: makeDiagnostic({
              code: 'COMPILER_SECURITY_REJECT',
              severity: 'error',
              phase: 'security',
              message: msg.replace(/^COMPILER_SECURITY_REJECT:\s*/, ''),
              recoverable: false,
              blockId: block.id,
              source: this.buffer,
              startOffset: block.startOffset,
            }),
          };
        }
        const diag = makeDiagnostic({
          code: 'MARKDOWN_FALLBACK',
          severity: 'warning',
          phase: 'compile',
          message: msg,
          recoverable: true,
          blockId: block.id,
          source: this.buffer,
          startOffset: block.startOffset,
        });
        const fallbackCode = `__push(__h("Text", ${JSON.stringify(block.id + ':md-fb')}, { text: ${JSON.stringify(block.raw)} }, []));`;
        return {
          compiled: {
            block,
            code: fallbackCode,
            blockHash: computeContentHash(fallbackCode),
            order,
            diagnostics: [diag],
            asyncResources: [],
            declaredStates: [],
            declaredLocalComponents: [],
          },
          fatalError: null,
        };
      }
    }

    if (block.kind === 'js') {
      if (!block.closed) {
        const diag = makeDiagnostic({
          code: 'JS_INCOMPLETE_DEFERRED',
          severity: 'info',
          phase: 'lex',
          message: `Unclosed :::js block ${block.id} deferred (never executed while incomplete).`,
          recoverable: true,
          blockId: block.id,
          source: this.buffer,
          startOffset: block.startOffset,
        });
        return {
          compiled: {
            block,
            code: '',
            blockHash: computeContentHash(''),
            order,
            diagnostics: [diag],
            asyncResources: [],
            declaredStates: [],
            declaredLocalComponents: [],
          },
          fatalError: null,
        };
      }
      try {
        const res = compileJsLogicBlock(block.id, block.raw, usedStateKeys, knownLocalComponents);
        const diags = res.warnings.map((w) =>
          makeDiagnostic({
            code: w.code,
            severity: 'warning',
            phase: 'compile',
            message: w.message,
            recoverable: true,
            blockId: block.id,
            source: this.buffer,
            startOffset: block.startOffset,
          }),
        );
        return {
          compiled: {
            block,
            code: res.code,
            blockHash: computeContentHash(res.code),
            order,
            diagnostics: diags,
            asyncResources: res.asyncResources,
            declaredStates: res.declaredStates,
            declaredLocalComponents: res.declaredLocalComponents,
          },
          fatalError: null,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isSecurity = msg.startsWith('COMPILER_SECURITY_REJECT');
        const diag = makeDiagnostic({
          code: isSecurity ? 'COMPILER_SECURITY_REJECT' : 'JS_SYNTAX_ERROR',
          severity: 'error',
          phase: isSecurity ? 'security' : 'parse',
          message: msg.replace(/^COMPILER_SECURITY_REJECT:\s*/, ''),
          recoverable: false,
          blockId: block.id,
          source: this.buffer,
          startOffset: block.startOffset,
        });
        return {
          compiled: {
            block,
            code: '',
            blockHash: computeContentHash(''),
            order,
            diagnostics: [diag],
            asyncResources: [],
            declaredStates: [],
            declaredLocalComponents: [],
          },
          fatalError: diag,
        };
      }
    }

    // JSX block
    if (!block.raw.trim()) {
      return {
        compiled: {
          block,
          code: '',
          blockHash: computeContentHash(''),
          order,
          diagnostics: [],
          asyncResources: [],
          declaredStates: [],
          declaredLocalComponents: [],
        },
        fatalError: null,
      };
    }

    const depth = this.measureJsxDepth(block.raw);
    if (depth > this.maxDepth) {
      const diag = makeDiagnostic({
        code: 'MAX_DEPTH_EXCEEDED',
        severity: 'error',
        phase: 'security',
        message: `JSX nesting depth ${depth} exceeds max allowed depth ${this.maxDepth}.`,
        recoverable: false,
        blockId: block.id,
        source: this.buffer,
        startOffset: block.startOffset,
      });
      return {
        compiled: {
          block,
          code: '',
          blockHash: computeContentHash(''),
          order,
          diagnostics: [diag],
          asyncResources: [],
          declaredStates: [],
          declaredLocalComponents: [],
        },
        fatalError: diag,
      };
    }

    try {
      const res = compileJsxBlock(block.id, block.raw, knownLocalComponents);
      const diags = res.warnings.map((w) =>
        makeDiagnostic({
          code: w.code,
          severity: 'warning',
          phase: 'compile',
          message: w.message,
          recoverable: true,
          blockId: block.id,
          source: this.buffer,
          startOffset: block.startOffset,
        }),
      );
      return {
        compiled: {
          block,
          code: res.code,
          blockHash: computeContentHash(res.code),
          order,
          diagnostics: diags,
          asyncResources: res.asyncResources,
          declaredStates: [],
          declaredLocalComponents: [],
        },
        fatalError: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('COMPILER_SECURITY_REJECT')) {
        const diag = makeDiagnostic({
          code: 'COMPILER_SECURITY_REJECT',
          severity: 'error',
          phase: 'security',
          message: msg.replace(/^COMPILER_SECURITY_REJECT:\s*/, ''),
          recoverable: false,
          blockId: block.id,
          source: this.buffer,
          startOffset: block.startOffset,
        });
        return {
          compiled: {
            block,
            code: '',
            blockHash: computeContentHash(''),
            order,
            diagnostics: [diag],
            asyncResources: [],
            declaredStates: [],
            declaredLocalComponents: [],
          },
          fatalError: diag,
        };
      }
      if (!block.closed) {
        const diag = makeDiagnostic({
          code: 'INCOMPLETE_JSX_TAG',
          severity: 'info',
          phase: 'parse',
          message: `Deferred incomplete JSX tail in ${block.id}: ${msg}`,
          recoverable: true,
          blockId: block.id,
          source: this.buffer,
          startOffset: block.startOffset,
        });
        return {
          compiled: {
            block,
            code: '',
            blockHash: computeContentHash(''),
            order,
            diagnostics: [diag],
            asyncResources: [],
            declaredStates: [],
            declaredLocalComponents: [],
          },
          fatalError: null,
        };
      }
      const errDiag = makeDiagnostic({
        code: 'JSX_PARSE_ERROR',
        severity: 'error',
        phase: 'parse',
        message: msg,
        recoverable: false,
        blockId: block.id,
        source: this.buffer,
        startOffset: block.startOffset,
      });
      const fallbackCode = `__push(__h("Alert", ${JSON.stringify(block.id + ':err')}, { tone: "error", title: "Compile diagnostic", text: ${JSON.stringify(msg)} }, []));`;
      return {
        compiled: {
          block,
          code: fallbackCode,
          blockHash: computeContentHash(fallbackCode),
          order,
          diagnostics: [errDiag],
          asyncResources: [],
          declaredStates: [],
          declaredLocalComponents: [],
        },
        fatalError: null,
      };
    }
  }

  pushChunk(chunk: string, isFinal = false, sourceRevision?: number): CompilePushResult {
    if (this.disposed) {
      throw new Error('MESSAGE_DISPOSED: Compiler session has been disposed.');
    }
    if (this.cancelled) {
      throw new Error('SESSION_CANCELLED: Compiler session has been cancelled.');
    }

    const t0 = nowMs();
    this.buffer += chunk;
    this.sourceRevision = sourceRevision ?? this.sourceRevision + 1;

    const sourceBytes = utf8ByteLength(this.buffer);
    if (sourceBytes > this.maxSourceBytes) {
      const errDiag = makeDiagnostic({
        code: 'OVERSIZED_MESSAGE',
        severity: 'error',
        phase: 'security',
        message: `Source size ${sourceBytes} bytes exceeds max ${this.maxSourceBytes} bytes.`,
        recoverable: false,
        source: this.buffer,
        startOffset: this.maxSourceBytes,
      });
      if (this.lastValidProgram) {
        return this.preserveLastValid(errDiag, t0, 0, sourceBytes);
      }
      throw new Error(`OVERSIZED_MESSAGE: ${errDiag.message}`);
    }

    const cachedCountBefore = this.committedBlocks.length;
    const scan = scanIncrementalTail(
      this.buffer,
      this.committedOffset,
      this.committedLine,
      cachedCountBefore,
      isFinal,
    );
    this.totalReparsedChars += scan.reparsedChars;

    if (cachedCountBefore + scan.blocks.length > this.maxBlocks) {
      const errDiag = makeDiagnostic({
        code: 'MAX_BLOCKS_EXCEEDED',
        severity: 'error',
        phase: 'security',
        message: `Block count exceeds max ${this.maxBlocks}.`,
        recoverable: false,
      });
      if (this.lastValidProgram) {
        return this.preserveLastValid(errDiag, t0, scan.reparsedChars, sourceBytes);
      }
      throw new Error(`MAX_BLOCKS_EXCEEDED: ${errDiag.message}`);
    }

    const usedStateKeys = new Set<string>();
    const knownLocalComponents = new Set<string>();
    for (const c of this.committedBlocks) {
      for (const s of c.declaredStates) usedStateKeys.add(s);
      for (const comp of c.declaredLocalComponents) knownLocalComponents.add(comp);
    }

    const newlyCommitted: CachedCompiledBlock[] = [];
    const ephemeralTail: CachedCompiledBlock[] = [];
    const stepDiagnostics: CompilerDiagnostic[] = [...scan.diagnostics];
    let recompiledBlocks = 0;
    let autoClosedTags = 0;
    let fatalDiagnostic: CompilerDiagnostic | null = null;

    for (let i = 0; i < scan.blocks.length; i++) {
      this.checkDeadline(t0);
      const blk = scan.blocks[i];
      autoClosedTags += blk.autoClosedTags;
      const order = cachedCountBefore + i;
      const { compiled, fatalError } = this.compileSingleBlock(
        blk,
        order,
        usedStateKeys,
        knownLocalComponents,
      );
      recompiledBlocks += 1;
      stepDiagnostics.push(...compiled.diagnostics);
      if (fatalError) {
        fatalDiagnostic = fatalError;
        break;
      }
      if (i < scan.committedCount) {
        newlyCommitted.push(compiled);
      } else {
        ephemeralTail.push(compiled);
      }
    }

    if (fatalDiagnostic) {
      if (this.lastValidProgram) {
        return this.preserveLastValid(fatalDiagnostic, t0, scan.reparsedChars, sourceBytes, stepDiagnostics);
      }
      throw new Error(`${fatalDiagnostic.code}: ${fatalDiagnostic.message}`);
    }

    for (const nc of newlyCommitted) this.committedBlocks.push(nc);
    this.committedOffset = scan.committedOffset;
    this.committedLine = scan.committedLine;

    const allBlocks = [...this.committedBlocks, ...ephemeralTail];
    const currentEphemeralIds = new Set(ephemeralTail.map((b) => b.block.id));
    const deltaOps: BlockDeltaOp[] = [];

    // Remove any previously emitted ephemeral tail blocks that disappeared
    for (const oldId of this.previousEphemeralIds) {
      if (!currentEphemeralIds.has(oldId) && !this.committedBlocks.some((c) => c.block.id === oldId)) {
        deltaOps.push({ op: 'remove', blockId: oldId });
        this.previousEmittedHashes.delete(oldId);
      }
    }
    this.previousEphemeralIds = currentEphemeralIds;

    // Emit upsert ONLY for blocks whose compiled hash changed or are brand new
    for (const item of allBlocks) {
      const prevHash = this.previousEmittedHashes.get(item.block.id);
      if (prevHash !== item.blockHash) {
        deltaOps.push({
          op: 'upsert',
          blockId: item.block.id,
          order: item.order,
          kind: item.block.kind,
          closed: item.block.closed,
          code: item.code,
          blockHash: item.blockHash,
        });
        this.previousEmittedHashes.set(item.block.id, item.blockHash);
      }
    }

    const codeParts: string[] = [];
    const asyncResources: AsyncResourceDescriptor[] = [];
    const declaredStateKeys: string[] = [];
    const localComponents: string[] = [];

    for (const item of allBlocks) {
      if (item.code) codeParts.push(`// ${item.block.id} (${item.block.kind})\n${item.code}`);
      asyncResources.push(...item.asyncResources);
      declaredStateKeys.push(...item.declaredStates);
      localComponents.push(...item.declaredLocalComponents);
    }

    const wrappedProgram = wrapAssembledProgram(this.identity.messageId, codeParts);
    const compileMs = Number((nowMs() - t0).toFixed(3));
    this.programVersion += 1;
    const warnings = diagnosticsToWarnings(stepDiagnostics);

    const program: ProgramUpdate = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: this.identity,
      programVersion: this.programVersion,
      sourceRevision: this.sourceRevision,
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

    const fullProgramBytes = utf8ByteLength(JSON.stringify(program));
    const totalCount = Math.max(1, allBlocks.length);
    const cacheReuseRate = Number((cachedCountBefore / totalCount).toFixed(4));
    const skippedNoop = deltaOps.length === 0 && !isFinal;
    const isSnapshot = this.lastEmittedVersion === 0;
    const baseVersion = isSnapshot ? 0 : this.lastEmittedVersion;

    const partialDelta = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: this.identity,
      baseVersion,
      programVersion: this.programVersion,
      sourceRevision: this.sourceRevision,
      completed: isFinal,
      isSnapshot,
      ops: deltaOps,
      stats: {
        ...program.stats,
        reparsedChars: scan.reparsedChars,
        totalSourceChars: this.buffer.length,
        cacheReuseRate,
        deltaWireBytes: 0,
        fullProgramBytes,
        skippedNoop,
      },
      diagnostics: stepDiagnostics,
      warnings,
    };
    const deltaHash = computeDeltaHash(partialDelta);
    const delta: BlockDeltaUpdate = { ...partialDelta, deltaHash };
    const deltaWireBytes = utf8ByteLength(JSON.stringify(delta));
    const finalizedDelta: BlockDeltaUpdate = {
      ...delta,
      stats: { ...delta.stats, deltaWireBytes },
    };

    if (!skippedNoop) {
      this.lastEmittedVersion = this.programVersion;
    }
    this.lastValidSnapshotOps = allBlocks.map((item) => ({
      op: 'upsert' as const,
      blockId: item.block.id,
      order: item.order,
      kind: item.block.kind,
      closed: item.block.closed,
      code: item.code,
      blockHash: item.blockHash,
    }));
    this.lastValidDiagnostics = [...stepDiagnostics];

    this.totalDeltaWireBytes += deltaWireBytes;
    this.totalFullWireBytes += fullProgramBytes;
    this.lastValidProgram = program;

    return {
      program,
      delta: finalizedDelta,
      diagnostics: stepDiagnostics,
      preservedLastValid: false,
    };
  }

  private preserveLastValid(
    fatal: CompilerDiagnostic,
    startedAt: number,
    reparsedChars: number,
    sourceBytes: number,
    extraDiagnostics: CompilerDiagnostic[] = [],
  ): CompilePushResult {
    const last = this.lastValidProgram!;
    const compileMs = Number((nowMs() - startedAt).toFixed(3));
    const diagnostics = [...extraDiagnostics.filter((d) => d !== fatal), fatal];
    const warnings = diagnosticsToWarnings(diagnostics);
    const preservedProgram: ProgramUpdate = {
      ...last,
      warnings: [...last.warnings, ...warnings],
    };
    const partialDelta = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: this.identity,
      baseVersion: this.lastEmittedVersion,
      programVersion: last.programVersion,
      sourceRevision: this.sourceRevision,
      completed: true,
      isSnapshot: false,
      ops: [] as BlockDeltaOp[],
      stats: {
        ...last.stats,
        compileMs,
        sourceBytes,
        reparsedChars,
        totalSourceChars: this.buffer.length,
        cacheReuseRate: 1,
        deltaWireBytes: 0,
        fullProgramBytes: utf8ByteLength(JSON.stringify(preservedProgram)),
        skippedNoop: true,
      },
      diagnostics,
      warnings,
      preservedLastValid: true,
    };
    const delta: BlockDeltaUpdate = {
      ...partialDelta,
      deltaHash: computeDeltaHash(partialDelta),
    };
    return {
      program: preservedProgram,
      delta,
      diagnostics,
      preservedLastValid: true,
    };
  }
}

export function compileCompleteSource(source: ResponseSource, options?: IncrementalCompilerOptions): CompilePushResult {
  const session = new IncrementalCompilerSession(source.identity, options);
  try {
    return session.pushChunk(source.content, source.completed, source.revision);
  } finally {
    session.dispose();
  }
}
