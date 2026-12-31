/**
 * Deterministic UTF-8 byte chunking strategies for IUI Language Specification v1.0.
 *
 * Every conformance corpus case MUST produce byte-for-byte identical canonical AST,
 * diagnostics, sourceSpans, and commitBoundary across all 5 chunking strategies:
 *   1. whole                - entire UTF-8 buffer in 1 chunk
 *   2. single_byte          - 1 byte per chunk (splits every multibyte CJK/emoji char)
 *   3. utf8_char            - 1 Unicode scalar code point per chunk
 *   4. seeded_random        - deterministic PRNG (seed=20261231) 1..13 byte chunks
 *   5. syntax_boundary_cut  - intentionally cuts inside delimiters, tags, quotes,
 *                             comments, CRLF, and multibyte UTF-8 sequences
 */

const utf8Encoder = new TextEncoder();

export function encodeUtf8(str) {
  return utf8Encoder.encode(str);
}

/** Deterministic Mulberry32 PRNG */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function chunkWhole(bytes) {
  return bytes.length === 0 ? [new Uint8Array(0)] : [bytes];
}

export function chunkSingleByte(bytes) {
  if (bytes.length === 0) return [new Uint8Array(0)];
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 1) {
    chunks.push(bytes.subarray(i, i + 1));
  }
  return chunks;
}

export function chunkUtf8Char(str) {
  if (str.length === 0) return [new Uint8Array(0)];
  const chunks = [];
  for (const ch of str) {
    chunks.push(utf8Encoder.encode(ch));
  }
  return chunks;
}

export function chunkSeededRandom(bytes, seed = 20261231) {
  if (bytes.length === 0) return [new Uint8Array(0)];
  const rng = mulberry32(seed);
  const chunks = [];
  let offset = 0;
  while (offset < bytes.length) {
    const size = 1 + Math.floor(rng() * 13);
    const end = Math.min(bytes.length, offset + size);
    chunks.push(bytes.subarray(offset, end));
    offset = end;
  }
  return chunks;
}

/**
 * Cuts right inside critical lexical boundaries:
 * - inside ":::js" and ":::"
 * - inside "```" and "~~~"
 * - inside "<Tag", "</Tag>", "/>", "<>"
 * - inside "=\"", "{", "}", "${", "/*", "//", "=>"
 * - inside CRLF (\r | \n)
 * - inside multibyte UTF-8 sequences (after leading byte)
 */
export function chunkSyntaxBoundaryCut(bytes) {
  if (bytes.length === 0) return [new Uint8Array(0)];
  const cutPoints = new Set();
  const n = bytes.length;

  for (let i = 0; i < n; i += 1) {
    const b = bytes[i];
    // Cut inside multibyte UTF-8 sequence (right after lead byte)
    if (b >= 0xc2 && b <= 0xf4 && i + 1 < n) {
      cutPoints.add(i + 1);
    }
    // Cut inside CRLF
    if (b === 0x0d && i + 1 < n && bytes[i + 1] === 0x0a) {
      cutPoints.add(i + 1);
    }
    // Cut inside ":::" or ":::js"
    if (b === 0x3a && i + 1 < n && bytes[i + 1] === 0x3a) {
      cutPoints.add(i + 1);
      if (i + 2 < n && bytes[i + 2] === 0x3a) {
        cutPoints.add(i + 2);
        if (i + 4 < n && bytes[i + 3] === 0x6a && bytes[i + 4] === 0x73) {
          cutPoints.add(i + 4); // between :::j and s
        }
      }
    }
    // Cut inside backtick/tilde fences
    if ((b === 0x60 || b === 0x7e) && i + 1 < n && bytes[i + 1] === b) {
      cutPoints.add(i + 1);
    }
    // Cut right after '<', '</', '/', '=', '{', '}', '$', '"'
    if (
      b === 0x3c || // <
      b === 0x2f || // /
      b === 0x3d || // =
      b === 0x7b || // {
      b === 0x7d || // }
      b === 0x24    // $
    ) {
      if (i + 1 < n) cutPoints.add(i + 1);
    }
  }

  // Ensure at least one cut if input has >= 2 bytes and no special boundary matched
  if (cutPoints.size === 0 && n >= 2) {
    cutPoints.add(Math.floor(n / 2));
  }

  const sorted = Array.from(cutPoints)
    .filter((p) => p > 0 && p < n)
    .sort((a, b) => a - b);

  const chunks = [];
  let prev = 0;
  for (const pt of sorted) {
    chunks.push(bytes.subarray(prev, pt));
    prev = pt;
  }
  if (prev < n) {
    chunks.push(bytes.subarray(prev, n));
  }
  return chunks;
}

export function generateAllFiveChunkings(inputStr, seed = 20261231) {
  const bytes = encodeUtf8(inputStr);
  return {
    whole: chunkWhole(bytes),
    single_byte: chunkSingleByte(bytes),
    utf8_char: chunkUtf8Char(inputStr),
    seeded_random: chunkSeededRandom(bytes, seed),
    syntax_boundary_cut: chunkSyntaxBoundaryCut(bytes),
  };
}
