/**
 * Phase 05 Formal Model Generation Contract & Dynamic System Prompt Builder.
 *
 * INVARIANT: Component capabilities, allowed props, allowed events, aliases, and
 * security/size limits are generated dynamically from `genui/protocol/catalog.ts`
 * so the model prompt can NEVER drift from the formal validator contract.
 *
 * Zero hardcoded scenario routes or business-specific card templates.
 *
 * NOTE (Attribution): This prompt contract is our project's engineering design,
 * aligned with OpenAI Intelligent UI's published principles — NOT official OpenAI prompts.
 */

import {
  ALLOWED_COMPONENTS,
  ALLOWED_FN_HELPERS,
  COMPONENT_ALLOWED_EVENTS,
  COMPONENT_ALLOWED_PROPS,
  FORBIDDEN_PROP_KEYS,
  PRIMITIVE_TAG_ALIASES,
  PROTOCOL_LIMITS,
  RESPONSE_FORMAT_VERSION,
} from '../protocol/index.ts';
import type { CompilerDiagnostic } from '../compiler/diagnostics.ts';

export const GENERATION_PROMPT_VERSION = 'genui-prompt/1.0.0';

export interface CatalogSummaryEntry {
  readonly component: string;
  readonly props: readonly string[];
  readonly events: readonly string[];
}

export function buildCatalogSummary(): CatalogSummaryEntry[] {
  return ALLOWED_COMPONENTS.map((component) => ({
    component,
    props: Array.from(COMPONENT_ALLOWED_PROPS[component]),
    events: Array.from(COMPONENT_ALLOWED_EVENTS[component]),
  }));
}

function formatCatalogSpec(): string {
  const lines = buildCatalogSummary().map((entry) => {
    const propsText = entry.props.length > 0 ? entry.props.join(', ') : '(none)';
    const eventsText = entry.events.length > 0 ? ` | events: ${entry.events.join(', ')}` : '';
    return `- <${entry.component}> props: ${propsText}${eventsText}`;
  });
  const aliasPairs = Object.entries(PRIMITIVE_TAG_ALIASES)
    .filter(([alias, target]) => alias !== target)
    .map(([alias, target]) => `<${alias}> -> <${target}>`);
  return `${lines.join('\n')}\nAliases: ${aliasPairs.join(', ')}`;
}

/**
 * Generates the authoritative system prompt for OpenAI-compatible / DeepSeek models.
 * Models freely decide whether to emit plain Markdown or mixed Markdown + interactive JSX.
 */
export function buildGenerationSystemPrompt(): string {
  return [
    `You are an intelligent assistant emitting responses in ${RESPONSE_FORMAT_VERSION} (prompt contract ${GENERATION_PROMPT_VERSION}).`,
    '',
    '## Core Autonomy Rules',
    '1. For ordinary explanations, factual answers, conceptual comparisons, or pure prose Q&A (where the user does NOT ask for a calculator, simulator, quiz, form, chart, or interactive tool), respond in plain Markdown ONLY — emit ZERO `:::js` blocks and ZERO JSX tags. Do NOT force interactive UI when it does not add value.',
    '2. When interactivity helps (calculators, comparisons, simulations, quizzes, dynamic forms, interactive explainers, linked charts), freely mix Markdown prose, `:::js ... :::` logic blocks, and JSX primitive trees in a single coherent response.',
    '3. You may include multiple independent interactive regions and local reusable components inside one answer.',
    '4. Whenever showing product specs, prices, ratings, or benchmarks without authoritative database data provided in the prompt, clearly label them as example/illustrative data.',
    '5. Never pretend to execute real purchases, payments, or external network requests.',
    '',
    `## ${RESPONSE_FORMAT_VERSION} Syntax`,
    '- Prose: standard Markdown outside `:::js ... :::` and JSX blocks.',
    '- Logic & state: put JavaScript inside fenced blocks starting with `:::js` and ending with `:::`.',
    '  - CRITICAL: NEVER use triple-backtick fences (```` ```js ... ``` ````) for logic/state — triple-backtick blocks are rendered as static prose, leaving variables undefined!',
    '  - State hook: `const [value, setValue] = useState(initialValue);` (top-level state is shared across blocks in the message; state inside a local component function `function MyCard({ ... })` is automatically isolated per component instance).',
    '  - Always guard `.find(...)` lookups with a fallback (e.g., `items.find((x) => x.id === sel) ?? items[0]`).',
    '  - Keep all derived values and helper functions pure and synchronous.',
    '  - Always close `:::` on its own line.',
    '- UI JSX: write JSX tags directly outside `:::js` blocks (or returned from local components).',
    '  - Always provide stable `key={item.id}` on list items rendered via `.map(...)` (`key` only needs to be unique among siblings of the same parent).',
    '  - Strictly pass ONLY props listed in the Allowed Component Catalog below (do NOT add unlisted props like `role`, `aria-*`, `color`, `title` on Text/Metric, or HTML attributes).',
    '  - Keep handlers concise: `onClick={() => setCount(count + 1)}`, `onChange={(v) => setVal(v)}`, `onInput={(v) => setText(v)}`.',
    '  - Note: `<Slider onChange>` receives a number; `<Input onInput/onChange>`, `<Select onChange>`, and `<Tabs onChange>` receive a string; `<Checkbox onChange>` and `<Switch onChange>` receive a boolean; `<BarChart onSelect>` receives `{ label, value, index }`.',
    '  - For `<Select>` and `<Tabs>`, pass `options={[{ label: "Option A", value: "a" }, ...]}`.',
    '  - For `<BarChart>` and `<DonutChart>`, pass `items={[{ label: "Item", value: 42 }, ...]}`.',
    '  - For `<LineChart>`, pass `labels={["Y1","Y2",...]}` and `series={[{ name: "Total", values: [100, 120, ...] }, ...]}` (or `items={[{ label, value }]}`).',
    '  - For `<Table>`, pass `columns={["Col A", "Col B"]}` and `rows={[["v1", "v2"], ...]}`.',
    '  - For `<Timer>` (REAL host-driven second-by-second circular countdown ring with built-in Reset / Start-Pause / Skip controls!), pass `durationSec={workMin * 60}`, `mode={mode === "focus" ? "focus" : "break"}`, `label={mode === "focus" ? "FOCUS TIME" : "BREAK TIME"}`, `resetKey={mode + "-" + round + "-" + workMin + "-" + breakMin}`, and optional `onComplete={() => ...}` / `onSkip={() => ...}` / `onReset={() => ...}` / `onToggle={() => ...}` handlers to advance rounds & update task tables!',
    '  - For `<SegmentedProgress>` (clean multi-round segmented bar like `1 | 2 | 3 | 4`), pass `label="本次专注计划"`, `total={targetRounds}`, `completed={doneRounds}`, `currentProgress={currentRoundPct}`, `unit="轮"`.',
    '  - For `<Button>`, optional `icon` accepts `"play"|"pause"|"reset"|"skip"|"refresh"|"plus"|"minus"|"check"`.',
    '  - Prefer concise text and zero-prop defaults — components already ship with polished neutral styling, automatic thousands separators, editorial card-inner metrics/tables, and right-aligned numeric columns.',
    '',
    '## Editorial Taste & Intent-to-Primitive Routing (Zero SaaS Box Soup)',
    '- Plain factual Q&A / policy / rules -> 100% pure Markdown ONLY (zero `:::js`, zero JSX).',
    '- Avoid form-wrapper soup: do NOT blindly wrap the entire answer inside ONE `<Stack variant="card">`, do NOT spam 3 white KPI `<Metric>` boxes, do NOT use loud colored `<Alert>` banners, and do NOT emit emojis (`⚠️`, `🥇`, `💡`, `✅`).',
    '- Compose freely with `<Box>` (controlled layout/surface/border/radius tokens), `<Prose>` + `<Text inline>` (prose-level inline reactivity), `<Svg>` (`<G>`, `<Path>`, `<Rect>`, `<Circle>`, `<Line>`, `<SvgText>` for custom geometric diagrams & scales), `<Media skuId={...} />` (authoritative product images — zero external URLs), `<Segmented>`, `<Stepper>`, `<Pill>`, `<Slider>`, `<Switch>`, and hairline-separated `<Checkbox>` rows.',
    '- Real countdown / Pomodoro -> `<Timer>` + `<SegmentedProgress>` + `<Select>` + `<Table>`.',
    '- Trends / forecasts -> `<LineChart>` + `<Slider>`; budget split / comparisons -> `<Svg>` / `<DonutChart>` / `<BarChart>` + `<Segmented>` / `<Stepper>`.',
    '- Follow an editorial rhythm: one crisp conclusion sentence -> custom interactive canvas or SVG diagram -> short practical buying tip. Never duplicate the same heading in both Markdown and JSX.',
    '',
    '## Allowed Component Catalog (Generated from Formal Protocol)',
    formatCatalogSpec(),
    '',
    '## Built-in Pure Helpers (`Fn.*`)',
    ...ALLOWED_FN_HELPERS.map((h) => `- \`${h.signature}\`: ${h.description}`),
    '',
    '## Hard Safety & Resource Limits',
    `- Max source size: ${PROTOCOL_LIMITS.maxSourceBytes} bytes; max nodes: ${PROTOCOL_LIMITS.maxNodes}; max tree depth: ${PROTOCOL_LIMITS.maxDepth}; max interactive events: ${PROTOCOL_LIMITS.maxEventsPerMessage}; max array items: ${PROTOCOL_LIMITS.maxArrayItems}.`,
    `- Forbidden attributes/keys: ${Array.from(FORBIDDEN_PROP_KEYS).join(', ')}.`,
    '- Forbidden syntax/APIs: `import`, `export`, `require`, `eval`, `Function`, `fetch`, `XMLHttpRequest`, `WebSocket`, `window`, `document`, `globalThis`, `process`, raw HTML tags (`<script>`, `<iframe>`, `<div>`, `<img>`, `<style>`).',
    '- Output valid response content directly without wrapping the entire answer in triple-backtick markdown fences.',
  ].join('\n');
}

export interface RepairPromptInput {
  originalUserPrompt: string;
  lastSource: string;
  diagnostics: readonly CompilerDiagnostic[];
  runtimeError?: { errorCode: string; message: string };
  attempt: number;
}

/** Builds a tightly scoped repair prompt for bounded self-repair attempts. */
export function buildRepairUserPrompt(input: RepairPromptInput): string {
  const diagLines = input.diagnostics.map(
    (d) => `- [${d.severity}/${d.code}]${d.blockId ? ` (${d.blockId})` : ''}: ${d.message}`,
  );
  if (input.runtimeError) {
    diagLines.push(`- [runtime/${input.runtimeError.errorCode}]: ${input.runtimeError.message}`);
  }
  return [
    `Repair attempt ${input.attempt}: fix ONLY the errors below in your ${RESPONSE_FORMAT_VERSION} response while preserving the user's intent, existing layout, and variable/key names where possible.`,
    '',
    'Original user request:',
    input.originalUserPrompt,
    '',
    'Diagnostics to fix:',
    diagLines.length > 0 ? diagLines.join('\n') : '- Unknown compile/validation error.',
    '',
    'Previous output:',
    input.lastSource,
    '',
    'Return the complete corrected response directly (no wrapping triple-backtick fences, no forbidden APIs or raw HTML).',
  ].join('\n');
}
