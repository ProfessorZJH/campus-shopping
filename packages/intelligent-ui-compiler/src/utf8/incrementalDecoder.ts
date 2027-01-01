/**
 * Paged Typed-Array RFC 3629 Incremental UTF-8 Decoder & O(1) SourceSpan Mapper.
 *
 * Strictly satisfies Phase 02 Section 7 & Section 9:
 * - Accepts raw `Uint8Array` chunks directly (0-byte heartbeat, 1-byte, multi-KiB, arbitrary token cuts).
 * - Decodes ONLY newly arrived bytes in O(Δn); NEVER re-encodes or re-joins historical full string.
 * - Stores Unicode scalar code points and exact UTF-8 `[startByte, endByte)` + 1-based `(line, scalarColumn)`
 *   in fixed 4096-scalar typed pages (`Int32Array`) for O(1) random lookup and zero GC object churn.
 * - Correctly handles ASCII, 3-byte CJK, 4-byte Emoji (surrogate pairs in UTF-16 mapped to 1 scalar column),
 *   ZWJ/combining sequences, CRLF split across chunks, UTF-8 BOM (`EF BB BF` at byte 0),
 *   incomplete trailing multibyte sequences (`IUI-I001`), invalid UTF-8 lead/continuation/overlong/surrogate
 *   bytes (`IUI-E101`), and NUL `0x00` (`IUI-E101`).
 * - Supports immediate hard byte-cap cutoff (`stopAllocationAboveBytes`) so oversized inputs never cause
 *   unbounded memory growth while still tracking exact stream `totalBytes` and `lineEndingStyle`.
 */

import os from 'node:os';
import type { LineEndingStyle, SourceSpan, StreamTermination } from '../types/ast.js';

const PAGE_SHIFT = 12; // 2^12 = 4096 scalars per page
const PAGE_SIZE = 1 << PAGE_SHIFT;
const PAGE_MASK = PAGE_SIZE - 1;
const IS_LITTLE_ENDIAN = os.endianness() === 'LE';

const ASCII_CHARS: readonly string[] = Array.from({ length: 128 }, (_, i) =>
  String.fromCharCode(i),
);
const ASCII_SLICE_BUF = Buffer.allocUnsafe(PAGE_SIZE);

interface ScalarPage {
  cp: Int32Array | null;
  readonly u16: Uint16Array;
  readonly startByte: Int32Array;
  readonly byteLen: Uint8Array;
  readonly line: Int32Array;
  readonly col: Int32Array;
  filledCount: number;
  hasNonAscii: boolean;
  hasAstral: boolean;
}

function createScalarPage(): ScalarPage {
  // Single contiguous 60 KiB unzeroed slab per 4096-scalar page (1 malloc instead of calloc + 7 buffers;
  // every slot < filledCount writes all 5 typed arrays before scalarCount exposes it)
  const raw = Buffer.allocUnsafeSlow(PAGE_SIZE * 15);
  const slab = raw.buffer;
  const base = raw.byteOffset;
  return {
    cp: null,
    startByte: new Int32Array(slab, base, PAGE_SIZE),
    line: new Int32Array(slab, base + PAGE_SIZE * 4, PAGE_SIZE),
    col: new Int32Array(slab, base + PAGE_SIZE * 8, PAGE_SIZE),
    u16: new Uint16Array(slab, base + PAGE_SIZE * 12, PAGE_SIZE),
    byteLen: new Uint8Array(slab, base + PAGE_SIZE * 14, PAGE_SIZE),
    filledCount: 0,
    hasNonAscii: false,
    hasAstral: false,
  };
}

function ensureAstralCp(page: ScalarPage): Int32Array {
  if (page.cp !== null) return page.cp;
  const cp = new Int32Array(PAGE_SIZE);
  const u16 = page.u16;
  const count = page.filledCount;
  for (let i = 0; i < count; i += 1) {
    cp[i] = u16[i];
  }
  page.cp = cp;
  return cp;
}

function slicePageRange(page: ScalarPage, s0: number, s1: number): string {
  const len = s1 - s0;
  if (len <= 0) return '';
  if (!page.hasAstral) {
    const u = page.u16;
    if (len === 1) {
      const c = u[s0];
      return c <= 0x7f ? ASCII_CHARS[c] : String.fromCharCode(c);
    }
    if (!page.hasNonAscii) {
      if (len <= 24) {
        let acc = ASCII_CHARS[u[s0]];
        for (let k = s0 + 1; k < s1; k += 1) {
          acc += ASCII_CHARS[u[k]];
        }
        return acc;
      }
      for (let k = 0; k < len; k += 1) {
        ASCII_SLICE_BUF[k] = u[s0 + k];
      }
      return ASCII_SLICE_BUF.toString('latin1', 0, len);
    }
    if (len <= 20 || !IS_LITTLE_ENDIAN) {
      let acc = String.fromCharCode(u[s0]);
      for (let k = s0 + 1; k < s1; k += 1) {
        acc += String.fromCharCode(u[k]);
      }
      return acc;
    }
    return Buffer.from(u.buffer, u.byteOffset + s0 * 2, len * 2).toString('utf16le');
  }
  const parts = new Array<string>(len);
  const cpArr = page.cp!;
  for (let k = 0; k < len; k += 1) {
    const c = cpArr[s0 + k];
    parts[k] = c <= 0x7f ? ASCII_CHARS[c] : String.fromCodePoint(c);
  }
  return parts.join('');
}

export interface InvalidUtf8Sequence {
  readonly startByte: number;
  readonly endByte: number;
  readonly reason: string;
}

export interface DecodeChunkResult {
  readonly rawBytesAdded: number;
  readonly decodedBytesAdded: number;
  readonly prevScalarCount: number;
  readonly newScalarCount: number;
  readonly newInvalidSequences: readonly InvalidUtf8Sequence[];
  readonly hitByteCapInThisChunk: boolean;
}

export class IncrementalUtf8Decoder {
  private pages: ScalarPage[] = [];
  private scalarCount = 0;

  private rawBytesTotal = 0;
  private decodedBytesTotal = 0;
  private readonly pendingBuf = new Uint8Array(4);
  private pendingLen = 0;
  private pendingStartByte = 0;

  private allInvalidSequences: InvalidUtf8Sequence[] = [];

  private curLine = 1;
  private curCol = 1;
  private prevWasCr = false;
  private lfCount = 0;
  private crlfCount = 0;
  private crOnlyCount = 0;
  private bomDetected = false;

  private readonly maxRetainedBytes: number;
  private byteCapExceeded = false;

  // P02-01B Real O(1) sliceText & page-join instrumentation (distinguishes hot-path vs explicit snapshot export)
  inSnapshotExport = false;
  sliceTextCalls = 0;
  sliceTextRequestedCodeUnits = 0;
  sliceTextRequestedBytes = 0;
  historicalTextBytesMaterialized = 0;
  decoderPageJoins = 0;
  snapshotSliceTextCalls = 0;
  snapshotSliceTextBytes = 0;
  lastScalarByteLen = 0;
  private maxHotSlicedEndByte = 0;

  constructor(maxRetainedBytes = 262144) {
    this.maxRetainedBytes = maxRetainedBytes;
  }

  get totalBytes(): number {
    return this.rawBytesTotal;
  }

  get decodedBytes(): number {
    return this.decodedBytesTotal;
  }

  get length(): number {
    return this.scalarCount;
  }

  get hasBom(): boolean {
    return this.bomDetected;
  }

  get isByteCapExceeded(): boolean {
    return this.byteCapExceeded;
  }

  get hasIncompleteTail(): boolean {
    return this.pendingLen > 0;
  }

  get incompleteTailStartByte(): number {
    return this.pendingLen > 0 ? this.pendingStartByte : this.rawBytesTotal;
  }

  get pendingByteCount(): number {
    return this.pendingLen;
  }

  get invalidSequences(): readonly InvalidUtf8Sequence[] {
    return this.allInvalidSequences;
  }

  get retainedMemoryBytesEstimate(): number {
    let total = this.pages.length * (PAGE_SIZE * 15);
    for (let i = 0; i < this.pages.length; i += 1) {
      if (this.pages[i].cp !== null) total += PAGE_SIZE * 4;
    }
    return total;
  }

  private expectedUtf8Len(b0: number): number {
    if (b0 <= 0x7f) return 1;
    if (b0 >= 0xc2 && b0 <= 0xdf) return 2;
    if (b0 >= 0xe0 && b0 <= 0xef) return 3;
    if (b0 >= 0xf0 && b0 <= 0xf4) return 4;
    return 0;
  }

  private validateAndDecode(bytes: Uint8Array, offset: number, len: number): number {
    if (len === 1) return bytes[offset];
    if (len === 2) {
      const b0 = bytes[offset];
      const b1 = bytes[offset + 1];
      if ((b1 & 0xc0) !== 0x80) return -1;
      return ((b0 & 0x1f) << 6) | (b1 & 0x3f);
    }
    if (len === 3) {
      const b0 = bytes[offset];
      const b1 = bytes[offset + 1];
      const b2 = bytes[offset + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return -1;
      if (b0 === 0xe0 && b1 < 0xa0) return -1; // overlong 3-byte
      if (b0 === 0xed && b1 >= 0xa0) return -1; // UTF-16 surrogate half
      return ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
    }
    if (len === 4) {
      const b0 = bytes[offset];
      const b1 = bytes[offset + 1];
      const b2 = bytes[offset + 2];
      const b3 = bytes[offset + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return -1;
      if (b0 === 0xf0 && b1 < 0x90) return -1; // overlong 4-byte
      if (b0 === 0xf4 && b1 > 0x8f) return -1; // > U+10FFFF
      return ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
    }
    return -1;
  }

  private emitScalar(cp: number, startByte: number, endByte: number, chunkInvalids: InvalidUtf8Sequence[]): void {
    if (cp === 0x0000) {
      const inv: InvalidUtf8Sequence = {
        startByte,
        endByte,
        reason: 'NUL control byte (U+0000) is forbidden',
      };
      this.allInvalidSequences.push(inv);
      chunkInvalids.push(inv);
    }

    if (startByte === 0 && cp === 0xfeff) {
      this.bomDetected = true;
    }

    // Resolve deferred standalone CR before anchoring this scalar's (line, col)
    if (this.prevWasCr && cp !== 0x0a) {
      this.crOnlyCount += 1;
      this.prevWasCr = false;
      this.curLine += 1;
      this.curCol = 1;
    }

    const sLine = this.curLine;
    const sCol = this.curCol;

    if (!this.byteCapExceeded) {
      const idx = this.scalarCount;
      const pageIdx = idx >>> PAGE_SHIFT;
      const slot = idx & PAGE_MASK;
      if (pageIdx >= this.pages.length) {
        this.pages.push(createScalarPage());
      }
      const page = this.pages[pageIdx];
      page.startByte[slot] = startByte;
      page.byteLen[slot] = endByte - startByte;
      page.line[slot] = sLine;
      page.col[slot] = sCol;
      if (cp <= 0x7f) {
        page.u16[slot] = cp;
        if (page.cp !== null) page.cp[slot] = cp;
      } else if (cp <= 0xffff) {
        page.u16[slot] = cp;
        page.hasNonAscii = true;
        if (page.cp !== null) page.cp[slot] = cp;
      } else {
        const cpArr = ensureAstralCp(page);
        cpArr[slot] = cp;
        page.u16[slot] = 0xfffd;
        page.hasNonAscii = true;
        page.hasAstral = true;
      }
      page.filledCount = slot + 1;
      this.scalarCount += 1;
    }

    if (cp === 0x0d) {
      this.prevWasCr = true;
      this.curCol += 1;
    } else if (cp === 0x0a) {
      if (this.prevWasCr) {
        this.crlfCount += 1;
        this.prevWasCr = false;
      } else {
        this.lfCount += 1;
      }
      this.curLine += 1;
      this.curCol = 1;
    } else {
      this.curCol += 1;
    }
  }

  push(chunk: Uint8Array): DecodeChunkResult {
    const prevScalarCount = this.scalarCount;
    const prevDecodedBytes = this.decodedBytesTotal;
    const newInvalids: InvalidUtf8Sequence[] = [];
    let hitCapNow = false;

    for (let i = 0; i < chunk.length; i += 1) {
      if (
        this.pendingLen === 0 &&
        !this.prevWasCr &&
        !this.byteCapExceeded &&
        this.rawBytesTotal < this.maxRetainedBytes
      ) {
        const bFast = chunk[i];
        if (bFast >= 0x01 && bFast <= 0x7f && bFast !== 0x0d) {
          const idx0 = this.scalarCount;
          const pageIdx = idx0 >>> PAGE_SHIFT;
          const slot0 = idx0 & PAGE_MASK;
          if (pageIdx >= this.pages.length) {
            this.pages.push(createScalarPage());
          }
          const page = this.pages[pageIdx];
          const u16Arr = page.u16;
          const sbArr = page.startByte;
          const blArr = page.byteLen;
          const lnArr = page.line;
          const clArr = page.col;
          const maxRun = Math.min(
            chunk.length - i,
            PAGE_SIZE - slot0,
            this.maxRetainedBytes - this.rawBytesTotal,
          );
          let k = 0;
          let s = slot0;
          let bp = this.rawBytesTotal;
          let line = this.curLine;
          let col = this.curCol;
          let lf = this.lfCount;
          while (k < maxRun) {
            const c = chunk[i + k];
            if (c === 0 || c > 0x7f || c === 0x0d) break;
            u16Arr[s] = c;
            sbArr[s] = bp;
            blArr[s] = 1;
            lnArr[s] = line;
            clArr[s] = col;
            if (c === 0x0a) {
              lf += 1;
              line += 1;
              col = 1;
            } else {
              col += 1;
            }
            s += 1;
            bp += 1;
            k += 1;
          }
          if (page.cp !== null) {
            const cpArr = page.cp;
            for (let m = slot0; m < s; m += 1) {
              cpArr[m] = u16Arr[m];
            }
          }
          page.filledCount = s;
          this.scalarCount = idx0 + k;
          this.rawBytesTotal = bp;
          this.decodedBytesTotal += k;
          this.curLine = line;
          this.curCol = col;
          this.lfCount = lf;
          i += k - 1;
          continue;
        }
        if (bFast >= 0xc2 && bFast <= 0xf4) {
          const expFast = bFast <= 0xdf ? 2 : bFast <= 0xef ? 3 : 4;
          if (
            i + expFast <= chunk.length &&
            this.rawBytesTotal + expFast <= this.maxRetainedBytes
          ) {
            const cpFast = this.validateAndDecode(chunk, i, expFast);
            if (cpFast >= 0) {
              const startBp = this.rawBytesTotal;
              const endBp = startBp + expFast;
              this.rawBytesTotal = endBp;
              this.decodedBytesTotal += expFast;
              this.emitScalar(cpFast, startBp, endBp, newInvalids);
              i += expFast - 1;
              continue;
            }
          }
        }
      }

      const b = chunk[i];
      const bytePos = this.rawBytesTotal;
      this.rawBytesTotal += 1;

      if (!this.byteCapExceeded && this.rawBytesTotal > this.maxRetainedBytes) {
        this.byteCapExceeded = true;
        hitCapNow = true;
      }

      if (this.pendingLen === 0) {
        const exp = this.expectedUtf8Len(b);
        if (exp === 1) {
          this.decodedBytesTotal += 1;
          this.emitScalar(b, bytePos, bytePos + 1, newInvalids);
        } else if (exp > 1) {
          this.pendingBuf[0] = b;
          this.pendingLen = 1;
          this.pendingStartByte = bytePos;
        } else {
          this.decodedBytesTotal += 1;
          const inv: InvalidUtf8Sequence = {
            startByte: bytePos,
            endByte: bytePos + 1,
            reason: `Invalid UTF-8 lead byte 0x${b.toString(16).padStart(2, '0')}`,
          };
          this.allInvalidSequences.push(inv);
          newInvalids.push(inv);
        }
      } else {
        if ((b & 0xc0) !== 0x80) {
          this.decodedBytesTotal += this.pendingLen;
          const inv: InvalidUtf8Sequence = {
            startByte: this.pendingStartByte,
            endByte: bytePos,
            reason: 'Truncated or malformed UTF-8 multibyte sequence',
          };
          this.allInvalidSequences.push(inv);
          newInvalids.push(inv);
          this.pendingLen = 0;
          // Reprocess current byte as new lead byte
          this.rawBytesTotal -= 1;
          i -= 1;
          continue;
        }
        this.pendingBuf[this.pendingLen] = b;
        this.pendingLen += 1;
        const exp = this.expectedUtf8Len(this.pendingBuf[0]);
        if (this.pendingLen === exp) {
          const cp = this.validateAndDecode(this.pendingBuf, 0, exp);
          const endByte = bytePos + 1;
          this.decodedBytesTotal += exp;
          if (cp >= 0) {
            this.emitScalar(cp, this.pendingStartByte, endByte, newInvalids);
          } else {
            const inv: InvalidUtf8Sequence = {
              startByte: this.pendingStartByte,
              endByte,
              reason: 'Overlong or surrogate UTF-8 byte sequence',
            };
            this.allInvalidSequences.push(inv);
            newInvalids.push(inv);
          }
          this.pendingLen = 0;
        }
      }
    }

    return {
      rawBytesAdded: chunk.length,
      decodedBytesAdded: this.decodedBytesTotal - prevDecodedBytes,
      prevScalarCount,
      newScalarCount: this.scalarCount,
      newInvalidSequences: newInvalids,
      hitByteCapInThisChunk: hitCapNow,
    };
  }

  finalizeStream(reason: StreamTermination): readonly InvalidUtf8Sequence[] {
    if (reason === 'STREAMING') return [];
    const newInvalids: InvalidUtf8Sequence[] = [];
    if (this.pendingLen > 0) {
      this.decodedBytesTotal += this.pendingLen;
      const inv: InvalidUtf8Sequence = {
        startByte: this.pendingStartByte,
        endByte: this.rawBytesTotal,
        reason: 'Incomplete UTF-8 byte sequence at end of stream',
      };
      this.allInvalidSequences.push(inv);
      newInvalids.push(inv);
      this.pendingLen = 0;
    }
    if (this.prevWasCr) {
      this.crOnlyCount += 1;
      this.prevWasCr = false;
      this.curLine += 1;
      this.curCol = 1;
    }
    return newInvalids;
  }

  getLineEndingStyle(isStreaming: boolean): LineEndingStyle {
    const hasLf = this.lfCount > 0;
    const hasCrlf = this.crlfCount > 0;
    const hasCr = this.crOnlyCount > 0 || (!isStreaming && this.prevWasCr);
    if ((hasLf && hasCrlf) || (hasCr && (hasLf || hasCrlf))) return 'mixed';
    if (hasCrlf) return 'crlf';
    if (hasLf) return 'lf';
    if (hasCr) return 'mixed';
    return 'none';
  }

  charAt(idx: number): string {
    if (idx < 0 || idx >= this.scalarCount) return '';
    const p = this.pages[idx >>> PAGE_SHIFT];
    const s = idx & PAGE_MASK;
    const cp = p.cp !== null ? p.cp[s] : p.u16[s];
    return cp <= 0x7f ? ASCII_CHARS[cp] : String.fromCodePoint(cp);
  }

  charAndRecordLenAt(idx: number): string {
    if (idx < 0 || idx >= this.scalarCount) {
      this.lastScalarByteLen = 0;
      return '';
    }
    const p = this.pages[idx >>> PAGE_SHIFT];
    const s = idx & PAGE_MASK;
    this.lastScalarByteLen = p.byteLen[s];
    const cp = p.cp !== null ? p.cp[s] : p.u16[s];
    return cp <= 0x7f ? ASCII_CHARS[cp] : String.fromCodePoint(cp);
  }

  scanPlainJsxText(
    startIdx: number,
    limitIdx: number,
    out: { bytesVisited: number; hasLineBreak: boolean; firstVisibleIdx: number },
  ): number {
    const hi = Math.min(limitIdx, this.scalarCount);
    const hasInvalids = this.allInvalidSequences.length > 0;
    let idx = startIdx;
    let bytes = 0;
    let hasLb = out.hasLineBreak;
    let firstVis = out.firstVisibleIdx;
    while (idx < hi) {
      const page = this.pages[idx >>> PAGE_SHIFT];
      const codeArr = page.cp ?? page.u16;
      const sbArr = page.startByte;
      const blArr = page.byteLen;
      const startSlot = idx & PAGE_MASK;
      const endSlotLimit = Math.min(PAGE_SIZE, startSlot + (hi - idx));
      let s = startSlot;
      while (s < endSlotLimit) {
        const c = codeArr[s];
        if (c === 0x7b || c === 0x3c) break;
        if (c === 0x0d || c === 0x0a) {
          hasLb = true;
        } else if (c !== 0x20 && c !== 0x09 && firstVis === -1) {
          firstVis = idx + (s - startSlot);
        }
        if (hasInvalids) {
          bytes += blArr[s];
        }
        s += 1;
      }
      if (s > startSlot) {
        if (!hasInvalids) {
          bytes += sbArr[s - 1] + blArr[s - 1] - sbArr[startSlot];
        }
        idx += s - startSlot;
      }
      if (s < endSlotLimit) break;
    }
    out.bytesVisited = bytes;
    out.hasLineBreak = hasLb;
    out.firstVisibleIdx = firstVis;
    return idx;
  }

  codePointAt(idx: number): number {
    if (idx < 0 || idx >= this.scalarCount) return -1;
    const p = this.pages[idx >>> PAGE_SHIFT];
    const s = idx & PAGE_MASK;
    return p.cp !== null ? p.cp[s] : p.u16[s];
  }

  startByteOf(idx: number): number {
    if (this.scalarCount === 0) return 0;
    if (idx <= 0) return this.pages[0].startByte[0];
    if (idx >= this.scalarCount) {
      const last = this.scalarCount - 1;
      const lp = this.pages[last >>> PAGE_SHIFT];
      const ls = last & PAGE_MASK;
      return lp.startByte[ls] + lp.byteLen[ls];
    }
    return this.pages[idx >>> PAGE_SHIFT].startByte[idx & PAGE_MASK];
  }

  endByteOf(idx: number): number {
    if (this.scalarCount === 0) return 0;
    if (idx <= 0) return this.pages[0].startByte[0];
    const target = Math.min(this.scalarCount, idx) - 1;
    const tp = this.pages[target >>> PAGE_SHIFT];
    const ts = target & PAGE_MASK;
    return tp.startByte[ts] + tp.byteLen[ts];
  }

  matchStr(idx: number, literal: string): boolean {
    const litLen = literal.length;
    if (idx < 0 || idx + litLen > this.scalarCount) return false;
    for (let k = 0; k < litLen; k += 1) {
      const code = literal.charCodeAt(k);
      const pos = idx + k;
      if (code >= 0xd800 && code <= 0xdfff) {
        if (this.charAt(pos) !== literal[k]) return false;
      } else {
        const p = this.pages[pos >>> PAGE_SHIFT];
        const s = pos & PAGE_MASK;
        const actual = p.cp !== null ? p.cp[s] : p.u16[s];
        if (actual !== code) return false;
      }
    }
    return true;
  }

  sliceText(startIdx: number, endIdx: number): string {
    const lo = Math.max(0, startIdx);
    const hi = Math.min(this.scalarCount, endIdx);
    if (this.inSnapshotExport) {
      this.snapshotSliceTextCalls += 1;
    } else {
      this.sliceTextCalls += 1;
    }
    if (hi <= lo) return '';

    const sByte = this.pages[lo >>> PAGE_SHIFT].startByte[lo & PAGE_MASK];
    const ep = this.pages[(hi - 1) >>> PAGE_SHIFT];
    const es = (hi - 1) & PAGE_MASK;
    const eByte = ep.startByte[es] + ep.byteLen[es];
    const utf8Bytes = Math.max(0, eByte - sByte);

    const startPage = lo >>> PAGE_SHIFT;
    const endPage = (hi - 1) >>> PAGE_SHIFT;
    let out: string;
    let joinOps: number;
    if (startPage === endPage) {
      out = slicePageRange(this.pages[startPage], lo & PAGE_MASK, ((hi - 1) & PAGE_MASK) + 1);
      joinOps = 1;
    } else {
      const parts: string[] = [];
      const firstP = this.pages[startPage];
      parts.push(slicePageRange(firstP, lo & PAGE_MASK, firstP.filledCount));
      for (let pIdx = startPage + 1; pIdx < endPage; pIdx += 1) {
        const midP = this.pages[pIdx];
        parts.push(slicePageRange(midP, 0, midP.filledCount));
      }
      parts.push(slicePageRange(this.pages[endPage], 0, ((hi - 1) & PAGE_MASK) + 1));
      out = parts.join('');
      joinOps = endPage - startPage + 2;
    }

    if (this.inSnapshotExport) {
      this.snapshotSliceTextBytes += utf8Bytes;
    } else {
      this.sliceTextRequestedCodeUnits += out.length;
      this.sliceTextRequestedBytes += utf8Bytes;
      this.decoderPageJoins += joinOps;
      if (sByte < this.maxHotSlicedEndByte) {
        const overlap = Math.min(eByte, this.maxHotSlicedEndByte) - sByte;
        if (overlap > 0) {
          this.historicalTextBytesMaterialized += overlap;
        }
      }
      if (eByte > this.maxHotSlicedEndByte) {
        this.maxHotSlicedEndByte = eByte;
      }
    }
    return out;
  }

  /**
   * Builds UTF-16 code-unit -> UTF-8 byte offset table ONLY for a bounded closed JS/JSX expression slice.
   */
  buildUtf16ToByteMap(startIdx: number, endIdx: number): Int32Array {
    const lo = Math.max(0, startIdx);
    const hi = Math.min(this.scalarCount, endIdx);
    let utf16Len = 0;
    for (let i = lo; i < hi; i += 1) {
      const p = this.pages[i >>> PAGE_SHIFT];
      const s = i & PAGE_MASK;
      const cp = p.cp !== null ? p.cp[s] : p.u16[s];
      utf16Len += cp > 0xffff ? 2 : 1;
    }
    const map = new Int32Array(utf16Len + 1);
    let cursor = 0;
    for (let i = lo; i < hi; i += 1) {
      const page = this.pages[i >>> PAGE_SHIFT];
      const slot = i & PAGE_MASK;
      const sb = page.startByte[slot];
      const cp = page.cp !== null ? page.cp[slot] : page.u16[slot];
      const units = cp > 0xffff ? 2 : 1;
      for (let u = 0; u < units; u += 1) {
        map[cursor] = sb;
        cursor += 1;
      }
    }
    map[cursor] = hi > lo ? this.endByteOf(hi) : this.startByteOf(lo);
    return map;
  }

  lineColAtByte(byteOffset: number): { line: number; col: number } {
    if (this.scalarCount === 0 || byteOffset <= 0) {
      return { line: 1, col: 1 };
    }
    const lastIdx = this.scalarCount - 1;
    const lastP = this.pages[lastIdx >>> PAGE_SHIFT];
    const lastS = lastIdx & PAGE_MASK;
    const lastEndByte = lastP.startByte[lastS] + lastP.byteLen[lastS];
    if (byteOffset >= lastEndByte) {
      return { line: this.curLine, col: this.curCol };
    }
    let lo = 0;
    let hi = lastIdx;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const p = this.pages[mid >>> PAGE_SHIFT];
      const s = mid & PAGE_MASK;
      const sb = p.startByte[s];
      const eb = sb + p.byteLen[s];
      if (byteOffset < sb) {
        hi = mid - 1;
      } else if (byteOffset >= eb) {
        lo = mid + 1;
      } else {
        return { line: p.line[s], col: p.col[s] };
      }
    }
    if (lo < this.scalarCount) {
      const p = this.pages[lo >>> PAGE_SHIFT];
      const s = lo & PAGE_MASK;
      return { line: p.line[s], col: p.col[s] };
    }
    return { line: this.curLine, col: this.curCol };
  }

  getDocumentSpan(): SourceSpan {
    const total = this.rawBytesTotal;
    if (this.scalarCount === 0 || total <= 0) {
      return {
        startByte: 0,
        endByte: total,
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 1,
      };
    }
    return {
      startByte: 0,
      endByte: total,
      startLine: 1,
      startColumn: 1,
      endLine: this.curLine,
      endColumn: this.curCol,
    };
  }

  spanFromBytes(startByte: number, endByte: number): SourceSpan {
    const s = Math.max(0, Math.min(startByte, this.rawBytesTotal));
    const e = Math.max(s, Math.min(endByte, this.rawBytesTotal));
    const startLC = this.lineColAtByte(s);
    const endLC = this.lineColAtByte(e);
    return {
      startByte: s,
      endByte: e,
      startLine: startLC.line,
      startColumn: startLC.col,
      endLine: endLC.line,
      endColumn: endLC.col,
    };
  }

  /**
   * O(1) direct index SourceSpan lookup without binary search whenever scalar indices are known!
   */
  spanFromIndices(startIdx: number, endIdx: number): SourceSpan {
    if (this.scalarCount === 0) {
      return { startByte: 0, endByte: 0, startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 };
    }
    const clampedStart = Math.max(0, Math.min(startIdx, this.scalarCount));
    const clampedEnd = Math.max(clampedStart, Math.min(endIdx, this.scalarCount));

    let sByte: number;
    let sLine: number;
    let sCol: number;
    if (clampedStart < this.scalarCount) {
      const p = this.pages[clampedStart >>> PAGE_SHIFT];
      const s = clampedStart & PAGE_MASK;
      sByte = p.startByte[s];
      sLine = p.line[s];
      sCol = p.col[s];
    } else {
      const last = this.scalarCount - 1;
      const lp = this.pages[last >>> PAGE_SHIFT];
      const ls = last & PAGE_MASK;
      sByte = lp.startByte[ls] + lp.byteLen[ls];
      sLine = this.curLine;
      sCol = this.curCol;
    }

    if (clampedEnd === clampedStart) {
      return {
        startByte: sByte,
        endByte: sByte,
        startLine: sLine,
        startColumn: sCol,
        endLine: sLine,
        endColumn: sCol,
      };
    }

    const lastInSpan = clampedEnd - 1;
    const lip = this.pages[lastInSpan >>> PAGE_SHIFT];
    const lis = lastInSpan & PAGE_MASK;
    const eByte = lip.startByte[lis] + lip.byteLen[lis];
    let eLine: number;
    let eCol: number;
    if (clampedEnd < this.scalarCount) {
      const ep = this.pages[clampedEnd >>> PAGE_SHIFT];
      const es = clampedEnd & PAGE_MASK;
      eLine = ep.line[es];
      eCol = ep.col[es];
      // Note: if lastInSpan was CR followed by LF at clampedEnd, eByte == ep.startByte[es] so ep.line/col IS exact!
      if (ep.startByte[es] !== eByte) {
        const lc = this.lineColAtByte(eByte);
        eLine = lc.line;
        eCol = lc.col;
      }
    } else {
      eLine = this.curLine;
      eCol = this.curCol;
    }

    return {
      startByte: sByte,
      endByte: eByte,
      startLine: sLine,
      startColumn: sCol,
      endLine: eLine,
      endColumn: eCol,
    };
  }

  dispose(): void {
    this.pages = [];
    this.allInvalidSequences = [];
    this.pendingLen = 0;
    this.scalarCount = 0;
  }
}
