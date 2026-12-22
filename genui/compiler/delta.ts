/**
 * Phase 02 incremental delta transport contract & zero-Babel client assembler.
 *
 * Explicitly separates:
 * - Incremental parsing   (scanner only scans dirty tail)
 * - Incremental compiling (compiler only Babel-transforms dirty/new blocks)
 * - Incremental transport (`BlockDeltaUpdate` sends ONLY changed/new block fragments)
 * - Program assembly      (pure O(blocks) string join, ZERO Babel / AST on client!)
 *
 * NOTE (Attribution): `BlockDeltaUpdate` and `BlockDeltaAssembler` are our
 * Phase 02 engineering design, NOT claimed to be OpenAI internal wire formats.
 */

import {
  computeContentHash,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  type CompileStats,
  type CompileWarning,
  type ProgramUpdate,
  type StateIdentity,
} from '../protocol/index.ts';
import type { CompilerDiagnostic } from './diagnostics.ts';

export type BlockDeltaOp =
  | {
      readonly op: 'upsert';
      readonly blockId: string;
      readonly order: number;
      readonly kind: 'js' | 'jsx' | 'markdown';
      readonly closed: boolean;
      readonly code: string;
      readonly blockHash: string;
    }
  | {
      readonly op: 'remove';
      readonly blockId: string;
    };

export interface BlockDeltaUpdate {
  readonly protocolVersion: typeof PROTOCOL_VERSION_TAG;
  readonly identity: StateIdentity;
  readonly programVersion: number;
  readonly sourceRevision: number;
  readonly completed: boolean;
  readonly isSnapshot: boolean;
  readonly ops: readonly BlockDeltaOp[];
  readonly stats: CompileStats & {
    readonly reparsedChars: number;
    readonly totalSourceChars: number;
    readonly cacheReuseRate: number;
    readonly deltaWireBytes: number;
    readonly fullProgramBytes: number;
    readonly skippedNoop: boolean;
  };
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly warnings: readonly CompileWarning[];
  readonly preservedLastValid?: boolean;
}

export function wrapAssembledProgram(messageId: string, orderedCodeParts: readonly string[]): string {
  return [
    'function __program(__rt) {',
    '  "use strict";',
    '  var __useState = __rt.__useState;',
    '  var __h = __rt.__h;',
    '  var __evt = __rt.__evt;',
    '  var __key = __rt.__key;',
    '  var __txt = __rt.__txt;',
    '  var __withScope = __rt.__withScope;',
    '  var invokeCapability = __rt.invokeCapability;',
    '  var getResource = __rt.getResource;',
    '  var __children = [];',
    '  function __push(item) {',
    '    if (item === null || item === undefined || item === false || item === true) return;',
    '    if (Array.isArray(item)) {',
    '      for (var i = 0; i < item.length; i++) __push(item[i]);',
    '      return;',
    '    }',
    '    __children.push(item);',
    '  }',
    ...orderedCodeParts,
    `  return __h("Stack", ${JSON.stringify(`${messageId}:root`)}, { gap: 12 }, __children);`,
    '}',
    '__program;',
  ].join('\n');
}

interface StoredFragment {
  order: number;
  kind: 'js' | 'jsx' | 'markdown';
  closed: boolean;
  code: string;
}

/**
 * Pure zero-dependency assembler that turns incremental `BlockDeltaUpdate` frames
 * back into a Phase 01 compatible `ProgramUpdate` for `QuickJsSandboxHost`.
 * ZERO Babel, ZERO parsing, ZERO JS execution.
 */
export class BlockDeltaAssembler {
  readonly identity: StateIdentity;
  private fragments = new Map<string, StoredFragment>();
  private lastVersion = 0;
  private lastProgram: ProgramUpdate | null = null;

  constructor(identity: StateIdentity) {
    this.identity = identity;
  }

  apply(delta: BlockDeltaUpdate): { program: ProgramUpdate; ignored: boolean; idempotent: boolean } {
    if (delta.programVersion < this.lastVersion && this.lastProgram) {
      return { program: this.lastProgram, ignored: true, idempotent: false };
    }
    if (delta.programVersion === this.lastVersion && this.lastProgram) {
      return { program: this.lastProgram, ignored: false, idempotent: true };
    }
    if (delta.preservedLastValid && this.lastProgram) {
      return { program: this.lastProgram, ignored: true, idempotent: false };
    }

    if (delta.isSnapshot) {
      this.fragments.clear();
    }
    for (const op of delta.ops) {
      if (op.op === 'remove') {
        this.fragments.delete(op.blockId);
      } else {
        this.fragments.set(op.blockId, {
          order: op.order,
          kind: op.kind,
          closed: op.closed,
          code: op.code,
        });
      }
    }

    const ordered = Array.from(this.fragments.entries())
      .sort((a, b) => a[1].order - b[1].order)
      .map(([blockId, frag]) => (frag.code ? `// ${blockId} (${frag.kind})\n${frag.code}` : ''))
      .filter(Boolean);

    const code = wrapAssembledProgram(this.identity.messageId, ordered);
    const program: ProgramUpdate = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: this.identity,
      programVersion: delta.programVersion,
      sourceRevision: delta.sourceRevision,
      format: RESPONSE_FORMAT_VERSION,
      completed: delta.completed,
      code,
      codeHash: computeContentHash(code),
      stats: {
        compiledBlocks: delta.stats.compiledBlocks,
        cachedBlocks: delta.stats.cachedBlocks,
        recompiledBlocks: delta.stats.recompiledBlocks,
        autoClosedTags: delta.stats.autoClosedTags,
        compileMs: delta.stats.compileMs,
        sourceBytes: delta.stats.sourceBytes,
        localComponents: delta.stats.localComponents,
        declaredStateKeys: delta.stats.declaredStateKeys,
      },
      warnings: [...delta.warnings],
      asyncResources: [],
    };
    this.lastVersion = delta.programVersion;
    this.lastProgram = program;
    return { program, ignored: false, idempotent: false };
  }

  getLastProgram(): ProgramUpdate | null {
    return this.lastProgram;
  }

  reset(): void {
    this.fragments.clear();
    this.lastVersion = 0;
    this.lastProgram = null;
  }
}
