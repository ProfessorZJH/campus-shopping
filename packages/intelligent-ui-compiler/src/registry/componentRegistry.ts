/**
 * Immutable Process-Level Component Registry Cache (SSOT: Phase 01 `spec/component-registry.json`).
 *
 * Guarantees:
 * - Loaded ONCE per registry version and deeply frozen in memory.
 * - Zero disk I/O or JSON parsing per `CompilerSession` or per `pushBytes()`.
 * - Shared read-only across concurrent isolated sessions with zero user data stored in cache.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PropContract {
  readonly name: string;
  readonly valueType: string | readonly string[];
  readonly enumValues?: readonly string[];
  readonly required: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
  readonly isBusinessCritical: boolean;
}

export interface EventContract {
  readonly name: string;
  readonly payloadType: string;
  readonly deliveryMode: 'continuous_coalesceable' | 'discrete_barrier';
  readonly description: string;
}

export interface ComponentContract {
  readonly name: string;
  readonly category: string;
  readonly enabledInV1: boolean;
  readonly isCommerceAction: boolean;
  readonly props: readonly PropContract[];
  readonly propsByName: ReadonlyMap<string, PropContract>;
  readonly requiredProps: readonly string[];
  readonly optionalProps: readonly string[];
  readonly events: readonly EventContract[];
  readonly eventsByName: ReadonlyMap<string, EventContract>;
  readonly childrenPolicy: 'mixed' | 'none' | 'svg_children_only';
  readonly valueBinding: {
    readonly supported: boolean;
    readonly propName: string | null;
    readonly eventName: string | null;
  };
  readonly stateBinding: {
    readonly supportsBindProp: boolean;
    readonly bindValueType: string | null;
  };
  readonly supportsKey: boolean;
  readonly capabilityRequirements: readonly string[];
}

export interface LoadedComponentRegistry {
  readonly schemaVersion: string;
  readonly specVersion: string;
  readonly registryVersion: string;
  readonly disallowedUniversalProps: ReadonlySet<string>;
  readonly byName: ReadonlyMap<string, ComponentContract>;
  readonly loadCount: number;
}

interface RawRegistryJson {
  schemaVersion: string;
  specVersion: string;
  disallowedUniversalProps: string[];
  components: Array<{
    name: string;
    category: string;
    enabledInV1: boolean;
    isCommerceAction: boolean;
    props: PropContract[];
    requiredProps: string[];
    optionalProps: string[];
    events: EventContract[];
    childrenPolicy: 'mixed' | 'none' | 'svg_children_only';
    valueBinding: { supported: boolean; propName: string | null; eventName: string | null };
    stateBinding: { supportsBindProp: boolean; bindValueType: string | null };
    supportsKey: boolean;
    capabilityRequirements: string[];
  }>;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveDefaultPhase01SpecDir(): string {
  // Works both from src/registry/ and dist/src/registry/
  const candidates = [
    path.resolve(__dirname, '..', '..', '..', '..', 'docs', 'architecture', 'intelligent-ui-reconstruction', 'phase-01', 'spec'),
    path.resolve(__dirname, '..', '..', '..', '..', '..', 'docs', 'architecture', 'intelligent-ui-reconstruction', 'phase-01', 'spec'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'component-registry.json'))) {
      return dir;
    }
  }
  throw new Error(`Cannot locate Phase 01 spec directory from ${__dirname}`);
}

export const PHASE01_SPEC_DIR = resolveDefaultPhase01SpecDir();

const registryCache = new Map<string, LoadedComponentRegistry>();
let diskLoadCounter = 0;

export function getRegistryDiskLoadCount(): number {
  return diskLoadCounter;
}

export function loadFrozenComponentRegistry(
  registryVersion = '1.0.0',
  customPath?: string,
): LoadedComponentRegistry {
  const cacheKey = `${registryVersion}::${customPath ?? 'default'}`;
  const existing = registryCache.get(cacheKey);
  if (existing) {
    return existing;
  }

  const targetPath = customPath ?? path.join(PHASE01_SPEC_DIR, 'component-registry.json');
  const raw = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as RawRegistryJson;
  diskLoadCounter += 1;

  if (raw.specVersion !== registryVersion) {
    throw new Error(
      `UNSUPPORTED_COMPONENT_REGISTRY_VERSION: requested "${registryVersion}", spec has "${raw.specVersion}"`,
    );
  }

  const byName = new Map<string, ComponentContract>();
  for (const comp of raw.components) {
    const propsByName = new Map<string, PropContract>();
    for (const p of comp.props) {
      propsByName.set(p.name, Object.freeze({ ...p }));
    }
    const eventsByName = new Map<string, EventContract>();
    for (const e of comp.events) {
      eventsByName.set(e.name, Object.freeze({ ...e }));
    }
    byName.set(
      comp.name,
      Object.freeze({
        name: comp.name,
        category: comp.category,
        enabledInV1: comp.enabledInV1,
        isCommerceAction: comp.isCommerceAction,
        props: Object.freeze(comp.props.map((p) => Object.freeze({ ...p }))),
        propsByName,
        requiredProps: Object.freeze([...comp.requiredProps]),
        optionalProps: Object.freeze([...comp.optionalProps]),
        events: Object.freeze(comp.events.map((e) => Object.freeze({ ...e }))),
        eventsByName,
        childrenPolicy: comp.childrenPolicy,
        valueBinding: Object.freeze({ ...comp.valueBinding }),
        stateBinding: Object.freeze({ ...comp.stateBinding }),
        supportsKey: comp.supportsKey,
        capabilityRequirements: Object.freeze([...comp.capabilityRequirements]),
      }),
    );
  }

  const frozenRegistry: LoadedComponentRegistry = Object.freeze({
    schemaVersion: raw.schemaVersion,
    specVersion: raw.specVersion,
    registryVersion: raw.specVersion,
    disallowedUniversalProps: new Set(raw.disallowedUniversalProps),
    byName,
    loadCount: diskLoadCounter,
  });

  registryCache.set(cacheKey, frozenRegistry);
  return frozenRegistry;
}
