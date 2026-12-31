/**
 * RFC 3629 byte-level streaming UTF-8 decoder & exact [startByte, endByte)
 * source span calculator for IUI Language Specification v1.0.
 *
 * Guarantees:
 * - Zero corruption of multibyte UTF-8 characters split across arbitrary chunks
 * - Exact half-open UTF-8 byte intervals [startByte, endByte)
 * - Exact 1-based line and Unicode scalar code-point column mapping
 * - Explicit BOM (EF BB BF at byte 0) and CRLF/LF/mixed tracking
 * - Rejects NUL (0x00) and invalid UTF-8 sequences with IUI-E101
 */

export class StreamingUtf8Decoder {
  constructor() {
    this.rawBytesTotal = 0;
    this.pendingBytes = [];
    this.pendingStartByte = 0;
    this.scalars = []; // { cp, ch, startByte, endByte, line, col }
    this.invalidSequences = []; // { startByte, endByte, reason }
    this.line = 1;
    this.col = 1;
    this.prevWasCr = false;
    this.lfCount = 0;
    this.crlfCount = 0;
    this.crOnlyCount = 0;
    this.hasBom = false;
  }

  _expectedLen(b0) {
    if (b0 <= 0x7f) return 1;
    if (b0 >= 0xc2 && b0 <= 0xdf) return 2;
    if (b0 >= 0xe0 && b0 <= 0xef) return 3;
    if (b0 >= 0xf0 && b0 <= 0xf4) return 4;
    return 0; // invalid lead byte
  }

  _emitScalar(cp, startByte, endByte) {
    if (cp === 0x0000) {
      this.invalidSequences.push({
        startByte,
        endByte,
        reason: 'NUL control byte (U+0000) is forbidden',
      });
    }
    const ch = String.fromCodePoint(cp);
    if (startByte === 0 && cp === 0xfeff) {
      this.hasBom = true;
    }

    const curLine = this.line;
    const curCol = this.col;

    this.scalars.push({ cp, ch, startByte, endByte, line: curLine, col: curCol });

    if (cp === 0x0d) {
      // CR — wait to see if LF follows
      this.prevWasCr = true;
      this.col += 1;
    } else if (cp === 0x0a) {
      if (this.prevWasCr) {
        this.crlfCount += 1;
        this.prevWasCr = false;
      } else {
        this.lfCount += 1;
      }
      this.line += 1;
      this.col = 1;
    } else {
      if (this.prevWasCr) {
        this.crOnlyCount += 1;
        this.prevWasCr = false;
        this.line += 1;
        this.col = 1;
        // Re-anchor this scalar onto the new line after standalone CR
        const last = this.scalars[this.scalars.length - 1];
        last.line = this.line;
        last.col = this.col;
      }
      this.col += 1;
    }
  }

  _validateAndDecode(bytes) {
    const len = bytes.length;
    if (len === 1) return bytes[0];
    if (len === 2) {
      const b0 = bytes[0], b1 = bytes[1];
      if ((b1 & 0xc0) !== 0x80) return -1;
      return ((b0 & 0x1f) << 6) | (b1 & 0x3f);
    }
    if (len === 3) {
      const b0 = bytes[0], b1 = bytes[1], b2 = bytes[2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return -1;
      if (b0 === 0xe0 && b1 < 0xa0) return -1; // overlong
      if (b0 === 0xed && b1 >= 0xa0) return -1; // UTF-16 surrogate
      return ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
    }
    if (len === 4) {
      const b0 = bytes[0], b1 = bytes[1], b2 = bytes[2], b3 = bytes[3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return -1;
      if (b0 === 0xf0 && b1 < 0x90) return -1; // overlong
      if (b0 === 0xf4 && b1 > 0x8f) return -1; // > U+10FFFF
      return ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
    }
    return -1;
  }

  push(chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    for (let i = 0; i < bytes.length; i += 1) {
      const b = bytes[i];
      const bytePos = this.rawBytesTotal;
      this.rawBytesTotal += 1;

      if (this.pendingBytes.length === 0) {
        const exp = this._expectedLen(b);
        if (exp === 1) {
          this._emitScalar(b, bytePos, bytePos + 1);
        } else if (exp > 1) {
          this.pendingBytes = [b];
          this.pendingStartByte = bytePos;
        } else {
          this.invalidSequences.push({
            startByte: bytePos,
            endByte: bytePos + 1,
            reason: `Invalid UTF-8 lead byte 0x${b.toString(16).padStart(2, '0')}`,
          });
        }
      } else {
        // Expect continuation byte 0x80..0xBF
        if ((b & 0xc0) !== 0x80) {
          this.invalidSequences.push({
            startByte: this.pendingStartByte,
            endByte: bytePos,
            reason: 'Truncated or malformed UTF-8 multibyte sequence',
          });
          this.pendingBytes = [];
          // Reprocess current byte as new start
          this.rawBytesTotal -= 1;
          i -= 1;
          continue;
        }
        this.pendingBytes.push(b);
        const exp = this._expectedLen(this.pendingBytes[0]);
        if (this.pendingBytes.length === exp) {
          const cp = this._validateAndDecode(this.pendingBytes);
          const endByte = bytePos + 1;
          if (cp >= 0) {
            this._emitScalar(cp, this.pendingStartByte, endByte);
          } else {
            this.invalidSequences.push({
              startByte: this.pendingStartByte,
              endByte,
              reason: 'Overlong or surrogate UTF-8 byte sequence',
            });
          }
          this.pendingBytes = [];
        }
      }
    }
  }

  finish(streamTermination = 'EOF_NORMAL') {
    const isStreaming = streamTermination === 'STREAMING';
    let hasIncompleteUtf8Tail = false;
    let incompleteUtf8StartByte = this.rawBytesTotal;

    if (this.pendingBytes.length > 0) {
      hasIncompleteUtf8Tail = true;
      incompleteUtf8StartByte = this.pendingStartByte;
      if (!isStreaming) {
        this.invalidSequences.push({
          startByte: this.pendingStartByte,
          endByte: this.rawBytesTotal,
          reason: 'Incomplete UTF-8 byte sequence at end of stream',
        });
      }
    }

    if (this.prevWasCr && !isStreaming) {
      this.crOnlyCount += 1;
      this.prevWasCr = false;
      this.line += 1;
      this.col = 1;
    }

    let lineEndingStyle = 'none';
    const hasLf = this.lfCount > 0;
    const hasCrlf = this.crlfCount > 0;
    const hasCr = this.crOnlyCount > 0;
    if ((hasLf && hasCrlf) || (hasCr && (hasLf || hasCrlf))) {
      lineEndingStyle = 'mixed';
    } else if (hasCrlf) {
      lineEndingStyle = 'crlf';
    } else if (hasLf) {
      lineEndingStyle = 'lf';
    } else if (hasCr) {
      lineEndingStyle = 'mixed';
    }

    return new SourceBuffer({
      scalars: this.scalars,
      totalBytes: this.rawBytesTotal,
      hasBom: this.hasBom,
      lineEndingStyle,
      streamTermination,
      invalidSequences: this.invalidSequences,
      hasIncompleteUtf8Tail,
      incompleteUtf8StartByte,
      endLine: this.line,
      endCol: this.col,
    });
  }
}

export class SourceBuffer {
  constructor(meta) {
    this.scalars = meta.scalars;
    this.totalBytes = meta.totalBytes;
    this.hasBom = meta.hasBom;
    this.lineEndingStyle = meta.lineEndingStyle;
    this.streamTermination = meta.streamTermination;
    this.invalidSequences = meta.invalidSequences;
    this.hasIncompleteUtf8Tail = meta.hasIncompleteUtf8Tail;
    this.incompleteUtf8StartByte = meta.incompleteUtf8StartByte;
    this.endLine = meta.endLine;
    this.endCol = meta.endCol;

    // Precompute scalar index -> text & UTF-16 offset lookup helpers
    this.length = this.scalars.length;
    this.text = this.scalars.map((s) => s.ch).join('');
  }

  charAt(idx) {
    return idx >= 0 && idx < this.length ? this.scalars[idx].ch : '';
  }

  codePointAt(idx) {
    return idx >= 0 && idx < this.length ? this.scalars[idx].cp : -1;
  }

  startByteOf(idx) {
    if (this.length === 0) return 0;
    if (idx <= 0) return this.scalars[0].startByte;
    if (idx >= this.length) return this.scalars[this.length - 1].endByte;
    return this.scalars[idx].startByte;
  }

  endByteOf(idx) {
    if (this.length === 0) return 0;
    if (idx <= 0) return this.scalars[0].startByte;
    if (idx >= this.length) return this.scalars[this.length - 1].endByte;
    return this.scalars[idx - 1].endByte;
  }

  sliceText(startIdx, endIdx) {
    let out = '';
    const lo = Math.max(0, startIdx);
    const hi = Math.min(this.length, endIdx);
    for (let i = lo; i < hi; i += 1) {
      out += this.scalars[i].ch;
    }
    return out;
  }

  /** Build UTF-16 code unit offset -> exact UTF-8 byte offset map for a scalar slice */
  buildUtf16ToByteMap(startIdx, endIdx) {
    const lo = Math.max(0, startIdx);
    const hi = Math.min(this.length, endIdx);
    const map = [];
    for (let i = lo; i < hi; i += 1) {
      const s = this.scalars[i];
      for (let u = 0; u < s.ch.length; u += 1) {
        map.push(s.startByte);
      }
    }
    const endByte = hi > lo ? this.scalars[hi - 1].endByte : this.startByteOf(lo);
    map.push(endByte);
    return map;
  }

  lineColAtByte(byteOffset) {
    if (this.length === 0 || byteOffset <= 0) {
      return { line: 1, col: 1 };
    }
    const last = this.scalars[this.length - 1];
    if (byteOffset >= last.endByte) {
      return { line: this.endLine, col: this.endCol };
    }
    // Binary search for scalar containing or immediately following byteOffset
    let lo = 0;
    let hi = this.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = this.scalars[mid];
      if (byteOffset < s.startByte) {
        hi = mid - 1;
      } else if (byteOffset >= s.endByte) {
        lo = mid + 1;
      } else {
        return { line: s.line, col: s.col };
      }
    }
    if (lo < this.length) {
      return { line: this.scalars[lo].line, col: this.scalars[lo].col };
    }
    return { line: this.endLine, col: this.endCol };
  }

  spanFromBytes(startByte, endByte) {
    const s = Math.max(0, Math.min(startByte, this.totalBytes));
    const e = Math.max(s, Math.min(endByte, this.totalBytes));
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

  spanFromIndices(startIdx, endIdx) {
    const sByte = this.startByteOf(startIdx);
    const eByte = endIdx <= startIdx ? sByte : this.endByteOf(endIdx);
    return this.spanFromBytes(sByte, eByte);
  }
}
