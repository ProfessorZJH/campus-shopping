import { performance } from 'node:perf_hooks';
import {
  LIMITS,
  PROTOCOL_VERSION,
  type AsyncResourceDescriptor,
  type CompileWarning,
  type ProgramUpdate,
} from '../shared/protocol.ts';
import { utf8ByteLength } from '../shared/validator.ts';
import { scanIncrementalBlocks, type ScannedBlock } from './tokenizer.ts';
import { compileMarkdownBlock } from './markdown.ts';
import { compileJsLogicBlock, compileJsxBlock } from './jsTransform.ts';

interface CachedCompiledBlock {
  block: ScannedBlock;
  code: string;
  warnings: CompileWarning[];
  asyncResources: AsyncResourceDescriptor[];
  declaredStates: string[];
}

/**
 * Stateful, truly incremental server-side compiler session for a single message stream.
 * Completed top-level blocks (Markdown, closed :::js::: logic blocks, closed JSX trees)
 * are compiled ONCE and cached; subsequent chunks only tokenize & compile the dirty tail.
 *
 * INVARIANT: Server NEVER executes model-authored JavaScript.
 */
export class IncrementalCompilerSession {
  readonly messageId: string;
  private buffer = '';
  private committedOffset = 0;
  private committedBlocks: CachedCompiledBlock[] = [];
  private programVersion = 0;
  private completed = false;

  constructor(messageId: string) {
    this.messageId = messageId;
  }

  get version(): number {
    return this.programVersion;
  }

  get committedBlockCount(): number {
    return this.committedBlocks.length;
  }

  private compileSingleBlock(
    block: ScannedBlock,
    usedStateKeys: Set<string>,
  ): CachedCompiledBlock {
    if (block.kind === 'markdown') {
      const code = compileMarkdownBlock(block.id, block.raw);
      return { block, code, warnings: [], asyncResources: [], declaredStates: [] };
    }
    if (block.kind === 'js') {
      if (!block.closed) {
        // Defer incomplete JS logic block until closing ::: arrives
        return {
          block,
          code: '',
          warnings: [
            {
              code: 'JS_BLOCK_PENDING',
              message: `Deferred incomplete :::js block ${block.id} until closing delimiter.`,
              blockId: block.id,
            },
          ],
          asyncResources: [],
          declaredStates: [],
        };
      }
      const res = compileJsLogicBlock(block.id, block.raw, usedStateKeys);
      return {
        block,
        code: res.code,
        warnings: res.warnings,
        asyncResources: res.asyncResources,
        declaredStates: res.declaredStates,
      };
    }
    // JSX block
    if (!block.raw.trim()) {
      return { block, code: '', warnings: [], asyncResources: [], declaredStates: [] };
    }
    try {
      const res = compileJsxBlock(block.id, block.raw);
      return {
        block,
        code: res.code,
        warnings: res.warnings,
        asyncResources: res.asyncResources,
        declaredStates: [],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('COMPILER_SECURITY_REJECT')) {
        throw err;
      }
      if (!block.closed) {
        // Partial streaming JSX that isn't syntactically valid yet: safely defer without failing stream
        return {
          block,
          code: '',
          warnings: [
            {
              code: 'JSX_STREAMING_DEFERRED',
              message: `Deferred incomplete JSX tail in ${block.id}: ${msg}`,
              blockId: block.id,
            },
          ],
          asyncResources: [],
          declaredStates: [],
        };
      }
      // Finalized malformed JSX -> safe local Alert downgrade
      return {
        block,
        code: `__push(__h("Alert", ${JSON.stringify(block.id + ':err')}, { tone: "error", title: "Block compile warning", text: ${JSON.stringify(msg)} }, []));`,
        warnings: [{ code: 'JSX_PARSE_ERROR', message: msg, blockId: block.id }],
        asyncResources: [],
        declaredStates: [],
      };
    }
  }

  push(chunk: string, isFinal = false): ProgramUpdate {
    const t0 = performance.now();
    this.buffer += chunk;

    const sourceBytes = utf8ByteLength(this.buffer);
    if (sourceBytes > LIMITS.maxSourceBytes) {
      throw new Error(
        `OVERSIZED_MESSAGE: Source size ${sourceBytes} exceeds max ${LIMITS.maxSourceBytes} bytes`,
      );
    }

    const cachedCountBefore = this.committedBlocks.length;
    const scan = scanIncrementalBlocks(
      this.buffer,
      this.committedOffset,
      cachedCountBefore,
      isFinal,
    );

    const usedStateKeys = new Set<string>();
    for (const c of this.committedBlocks) {
      for (const s of c.declaredStates) usedStateKeys.add(s);
    }

    const newlyCommitted: CachedCompiledBlock[] = [];
    const ephemeralTail: CachedCompiledBlock[] = [];
    let recompiledBlocks = 0;
    let autoClosedTags = 0;

    for (let i = 0; i < scan.blocks.length; i++) {
      const blk = scan.blocks[i];
      autoClosedTags += blk.autoClosedTags;
      const compiled = this.compileSingleBlock(blk, usedStateKeys);
      recompiledBlocks += 1;
      if (i < scan.committedCount) {
        newlyCommitted.push(compiled);
      } else {
        ephemeralTail.push(compiled);
      }
    }

    for (const nc of newlyCommitted) {
      this.committedBlocks.push(nc);
    }
    this.committedOffset = scan.committedOffset;

    const allBlocks = [...this.committedBlocks, ...ephemeralTail];
    const warnings: CompileWarning[] = [];
    const asyncResources: AsyncResourceDescriptor[] = [];
    const codeParts: string[] = [];

    for (const item of allBlocks) {
      if (item.code) codeParts.push(`// ${item.block.id} (${item.block.kind})\n${item.code}`);
      warnings.push(...item.warnings);
      asyncResources.push(...item.asyncResources);
    }

    this.programVersion += 1;
    if (isFinal) this.completed = true;

    const wrappedProgram = [
      'function __program(__rt) {',
      '  "use strict";',
      '  var __useState = __rt.__useState;',
      '  var __h = __rt.__h;',
      '  var __evt = __rt.__evt;',
      '  var __key = __rt.__key;',
      '  var __txt = __rt.__txt;',
      '  var invokeCapability = __rt.invokeCapability;',
      '  var getResource = __rt.getResource;',
      '  var __children = [];',
      '  function __push(item) {',
      '    if (item === null || item === undefined || item === false || item === true) return;',
      '    if (Array.isArray(item)) {',
      '      for (var i = 0; i < item.length; i++) __push(item[i]);',
      '      return;',
      '    }',
      '    if (typeof item === "string" || typeof item === "number") {',
      '      __children.push(__h("Text", "auto:txt:" + __children.length, { text: String(item) }, []));',
      '      return;',
      '    }',
      '    __children.push(item);',
      '  }',
      ...codeParts,
      '  return __h("Stack", "root", { gap: 14 }, __children);',
      '}',
      '__program;',
    ].join('\n');

    const compileMs = Number((performance.now() - t0).toFixed(3));

    return {
      protocolVersion: PROTOCOL_VERSION,
      messageId: this.messageId,
      programVersion: this.programVersion,
      completed: this.completed,
      code: wrappedProgram,
      compiledBlocks: allBlocks.length,
      cachedBlocks: cachedCountBefore,
      recompiledBlocks,
      autoClosedTags,
      compileMs,
      sourceBytes,
      warnings,
      asyncResources,
    };
  }

  finish(): ProgramUpdate {
    return this.push('', true);
  }
}

export function compileOnce(messageId: string, source: string): ProgramUpdate {
  const session = new IncrementalCompilerSession(messageId);
  return session.push(source, true);
}
