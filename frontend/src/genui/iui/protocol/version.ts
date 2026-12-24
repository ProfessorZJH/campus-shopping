/**
 * ProtocolVersion — Formal version definition & evolution rules for GenUI Omega Rebuild.
 *
 * NOTE (Attribution): `ProtocolVersion` and the `genui-proto/1.0.0` identifier are our
 * engineering design for this repository, NOT OpenAI internal protocol names or wire formats.
 *
 * Evolution policy (SemVer-aligned):
 * - major: breaking envelope, lifecycle, or security-boundary changes (incompatible)
 * - minor: backward-compatible additive optional fields or new primitive components (compatible
 *          when consumer major === producer major and producer minor <= consumer max supported minor)
 * - patch: documentation, wording, or non-breaking validation clarifications (fully compatible)
 */

export const RESPONSE_FORMAT_VERSION = 'genui-mdx/1.0' as const;
export type ResponseFormatVersion = typeof RESPONSE_FORMAT_VERSION;

export const PROTOCOL_NAMESPACE = 'genui-proto' as const;

export interface ProtocolVersion {
  readonly namespace: typeof PROTOCOL_NAMESPACE;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** Canonical wire tag, e.g. `genui-proto/1.0.0` */
  readonly tag: string;
}

export const PROTOCOL_VERSION_TAG = 'genui-proto/1.0.0' as const;
export type ProtocolVersionTag = typeof PROTOCOL_VERSION_TAG;

export const CURRENT_PROTOCOL_VERSION: ProtocolVersion = Object.freeze({
  namespace: PROTOCOL_NAMESPACE,
  major: 1,
  minor: 0,
  patch: 0,
  tag: PROTOCOL_VERSION_TAG,
});

/** Phase 00 legacy experimental tag kept solely for explicit compatibility reporting. */
export const LEGACY_PHASE00_PROTOCOL_TAG = 'iui-rebuild-v0.1' as const;

const PROTOCOL_TAG_RE = /^genui-proto\/(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function formatProtocolVersion(major: number, minor: number, patch: number): string {
  return `${PROTOCOL_NAMESPACE}/${major}.${minor}.${patch}`;
}

export function parseProtocolVersion(raw: unknown): ProtocolVersion | null {
  if (typeof raw !== 'string') return null;
  const match = PROTOCOL_TAG_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return Object.freeze({
    namespace: PROTOCOL_NAMESPACE,
    major,
    minor,
    patch,
    tag: formatProtocolVersion(major, minor, patch),
  });
}

export interface CompatibilityResult {
  compatible: boolean;
  level:
    | 'exact'
    | 'minor_compatible'
    | 'patch_compatible'
    | 'major_mismatch'
    | 'unsupported_minor'
    | 'invalid';
  reason: string;
  parsed?: ProtocolVersion;
}

/**
 * Checks whether an incoming protocol tag is compatible with a receiver's supported version.
 *
 * Compatibility contract:
 * - Same major, same minor, same patch -> exact
 * - Same major, same minor, any patch  -> patch_compatible
 * - Same major, incoming minor <= supported minor -> minor_compatible
 * - Same major, incoming minor > supported minor -> unsupported_minor (unless caller opts into forward tolerance)
 * - Different major -> major_mismatch (hard reject)
 */
export function checkProtocolCompatibility(
  incomingTag: unknown,
  supported: ProtocolVersion = CURRENT_PROTOCOL_VERSION,
  options: { allowFutureMinor?: boolean } = {},
): CompatibilityResult {
  if (incomingTag === LEGACY_PHASE00_PROTOCOL_TAG) {
    return {
      compatible: false,
      level: 'major_mismatch',
      reason: `Legacy Phase 00 tag "${LEGACY_PHASE00_PROTOCOL_TAG}" is deprecated and must not be mixed with "${supported.tag}".`,
    };
  }
  const parsed = parseProtocolVersion(incomingTag);
  if (!parsed) {
    return {
      compatible: false,
      level: 'invalid',
      reason: `Invalid protocolVersion "${String(incomingTag)}"; expected format "genui-proto/<major>.<minor>.<patch>".`,
    };
  }
  if (parsed.major !== supported.major) {
    return {
      compatible: false,
      level: 'major_mismatch',
      reason: `Major version mismatch: incoming ${parsed.tag} vs supported ${supported.tag}.`,
      parsed,
    };
  }
  if (parsed.minor > supported.minor) {
    if (options.allowFutureMinor) {
      return {
        compatible: true,
        level: 'minor_compatible',
        reason: `Forward-compatible minor ${parsed.tag} accepted by ${supported.tag} (unknown optional fields ignored).`,
        parsed,
      };
    }
    return {
      compatible: false,
      level: 'unsupported_minor',
      reason: `Incoming minor version ${parsed.tag} exceeds receiver supported ${supported.tag}.`,
      parsed,
    };
  }
  if (parsed.minor < supported.minor) {
    return {
      compatible: true,
      level: 'minor_compatible',
      reason: `Backward-compatible older minor ${parsed.tag} accepted by ${supported.tag}.`,
      parsed,
    };
  }
  if (parsed.patch !== supported.patch) {
    return {
      compatible: true,
      level: 'patch_compatible',
      reason: `Patch-level difference ${parsed.tag} vs ${supported.tag} is compatible.`,
      parsed,
    };
  }
  return {
    compatible: true,
    level: 'exact',
    reason: `Exact protocol version match ${parsed.tag}.`,
    parsed,
  };
}

export function isProtocolVersionCompatible(
  incomingTag: unknown,
  supported: ProtocolVersion = CURRENT_PROTOCOL_VERSION,
  options: { allowFutureMinor?: boolean } = {},
): boolean {
  return checkProtocolCompatibility(incomingTag, supported, options).compatible;
}
