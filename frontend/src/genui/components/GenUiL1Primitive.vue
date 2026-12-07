<script setup lang="ts">
import { computed, defineComponent, h, type PropType } from 'vue';
import type { GenUiAction, GenUiSurfaceStore, UiNode } from '../types';
import { parseMarkdownAst, type InlineToken } from './markdown';
import { asBoolean, asNumber, asString, gapModifier, toneModifier } from './shared';

defineOptions({ name: 'GenUiL1Primitive' });

const componentProps = defineProps<{
  node: UiNode;
  props: Record<string, unknown>;
  store: GenUiSurfaceStore;
}>();

defineEmits<{
  action: [payload: GenUiAction];
}>();

const MdInlines = defineComponent({
  name: 'GenUiMdInlines',
  props: {
    tokens: {
      type: Array as PropType<InlineToken[]>,
      required: true,
    },
  },
  setup(localProps) {
    return () =>
      localProps.tokens.map((tok, idx) => {
        if (tok.kind === 'strong') return h('strong', { key: idx }, tok.text);
        if (tok.kind === 'em') return h('em', { key: idx }, tok.text);
        if (tok.kind === 'code') {
          return h('code', { key: idx, class: 'genui-md-code' }, tok.text);
        }
        if (tok.kind === 'link_label') {
          return h('span', { key: idx, class: 'genui-md-link-text' }, tok.text);
        }
        return tok.text;
      });
  },
});

const nodeType = computed(() => componentProps.node.type);
const rawProps = computed(() => componentProps.props);

const textContent = computed(() =>
  asString(
    rawProps.value.text ?? rawProps.value.content ?? rawProps.value.value ?? rawProps.value.title,
  ),
);

const headingTag = computed<'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'>(() => {
  const lvl = Math.round(asNumber(rawProps.value.level) ?? 3);
  const clamped = Math.min(6, Math.max(1, lvl));
  return `h${clamped}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
});

const markdownBlocks = computed(() =>
  nodeType.value === 'Markdown' ? parseMarkdownAst(textContent.value) : [],
);

const textClasses = computed(() => {
  const size = asString(rawProps.value.size, 'md');
  const weight = asString(rawProps.value.weight, 'normal');
  const align = asString(rawProps.value.align, 'left');
  return [
    'genui-text',
    toneModifier(rawProps.value.tone),
    `is-size-${['xs', 'sm', 'md', 'lg'].includes(size) ? size : 'md'}`,
    `is-weight-${['normal', 'medium', 'semibold', 'bold'].includes(weight) ? weight : 'normal'}`,
    `is-align-${['left', 'center', 'right'].includes(align) ? align : 'left'}`,
  ];
});

function flexClasses(base: string): string[] {
  const align = asString(rawProps.value.align, 'stretch');
  const justify = asString(rawProps.value.justify, 'start');
  const wrap = base === 'genui-row' ? asBoolean(rawProps.value.wrap, true) : false;
  const dir = base === 'genui-stack' ? asString(rawProps.value.direction, 'vertical') : '';
  return [
    base,
    gapModifier(rawProps.value.gap, 'md'),
    `is-align-${['start', 'center', 'end', 'stretch'].includes(align) ? align : 'stretch'}`,
    `is-justify-${['start', 'center', 'end', 'between'].includes(justify) ? justify : 'start'}`,
    wrap ? 'is-wrap' : '',
    dir === 'horizontal' ? 'is-horizontal' : dir ? 'is-vertical' : '',
  ].filter(Boolean);
}

const gridClasses = computed(() => {
  const colsNum = asNumber(rawProps.value.columns);
  let colClass = 'genui-grid--cols-auto';
  if (colsNum !== undefined) {
    const clamped = Math.min(4, Math.max(1, Math.round(colsNum)));
    colClass = `genui-grid--cols-${clamped}`;
  }
  const minCol = asString(rawProps.value.minColWidth, 'md');
  const minClass = ['sm', 'md', 'lg'].includes(minCol) ? `is-min-${minCol}` : 'is-min-md';
  return ['genui-grid', colClass, minClass, gapModifier(rawProps.value.gap, 'md')];
});

const cardClasses = computed(() => {
  const tone = asString(rawProps.value.tone, 'default');
  const padding = asString(rawProps.value.padding, 'md');
  return [
    'genui-card',
    `is-card-${['default', 'subtle', 'brand'].includes(tone) ? tone : 'default'}`,
    `is-pad-${['sm', 'md', 'lg'].includes(padding) ? padding : 'md'}`,
  ];
});

const spacerClasses = computed(() => {
  const size = asString(rawProps.value.size, 'md');
  const axis = asString(rawProps.value.axis, 'vertical');
  return [
    'genui-spacer',
    `genui-spacer--${['xs', 'sm', 'md', 'lg', 'xl'].includes(size) ? size : 'md'}`,
    axis === 'horizontal' ? 'is-horizontal' : 'is-vertical',
  ];
});

const responsiveBoxClasses = computed(() => {
  const minRaw = rawProps.value.minWidth;
  let size = 'md';
  if (typeof minRaw === 'string' && ['sm', 'md', 'lg'].includes(minRaw)) {
    size = minRaw;
  } else {
    const num = asNumber(minRaw);
    if (num !== undefined) {
      size = num <= 320 ? 'sm' : num <= 560 ? 'md' : 'lg';
    }
  }
  const pad = asString(rawProps.value.padding, 'none');
  const scrollX = asBoolean(rawProps.value.scrollX, false);
  return [
    'genui-responsive-box',
    `is-min-${size}`,
    `is-pad-${['none', 'sm', 'md'].includes(pad) ? pad : 'none'}`,
    scrollX ? 'is-scroll-x' : '',
  ].filter(Boolean);
});

const cardTitle = computed(() => asString(rawProps.value.title));
const cardSubtitle = computed(() => asString(rawProps.value.subtitle));
const dividerLabel = computed(() => asString(rawProps.value.label));
</script>

<template>
  <component
    :is="asBoolean(rawProps.inline, false) ? 'span' : 'p'"
    v-if="nodeType === 'Text'"
    :class="textClasses"
  >
    {{ textContent }}
    <slot />
  </component>

  <div v-else-if="nodeType === 'Markdown'" class="genui-markdown">
    <template v-for="(block, bIdx) in markdownBlocks" :key="bIdx">
      <component
        :is="`h${block.level}`"
        v-if="block.kind === 'heading'"
        :class="['genui-md-heading', `is-level-${block.level}`]"
      >
        <MdInlines :tokens="block.inlines" />
      </component>
      <p v-else-if="block.kind === 'paragraph'" class="genui-md-p">
        <MdInlines :tokens="block.inlines" />
      </p>
      <component
        :is="block.ordered ? 'ol' : 'ul'"
        v-else-if="block.kind === 'list'"
        class="genui-md-list"
      >
        <li v-for="(item, iIdx) in block.items" :key="iIdx" class="genui-md-li">
          <MdInlines :tokens="item" />
        </li>
      </component>
      <blockquote v-else-if="block.kind === 'blockquote'" class="genui-md-quote">
        <MdInlines :tokens="block.inlines" />
      </blockquote>
      <pre
        v-else-if="block.kind === 'codeblock'"
        class="genui-md-pre"
      ><code>{{ block.code }}</code></pre>
      <hr v-else-if="block.kind === 'hr'" class="genui-divider-line" />
    </template>
    <slot />
  </div>

  <div v-else-if="nodeType === 'Heading'" class="genui-heading-wrap">
    <component :is="headingTag" :class="['genui-heading', `is-level-${headingTag.slice(1)}`]">
      {{ textContent }}
    </component>
    <p v-if="cardSubtitle" class="genui-heading-sub">{{ cardSubtitle }}</p>
    <slot />
  </div>

  <div v-else-if="nodeType === 'Row'" :class="flexClasses('genui-row')">
    <slot />
  </div>

  <div v-else-if="nodeType === 'Column'" :class="flexClasses('genui-column')">
    <slot />
  </div>

  <div v-else-if="nodeType === 'Stack'" :class="flexClasses('genui-stack')">
    <slot />
  </div>

  <div v-else-if="nodeType === 'Grid'" :class="gridClasses">
    <slot />
  </div>

  <section v-else-if="nodeType === 'Card'" :class="cardClasses">
    <header v-if="cardTitle || cardSubtitle" class="genui-card-head">
      <h3 v-if="cardTitle" class="genui-card-title">{{ cardTitle }}</h3>
      <p v-if="cardSubtitle" class="genui-card-sub">{{ cardSubtitle }}</p>
    </header>
    <div class="genui-card-body">
      <slot />
    </div>
  </section>

  <div v-else-if="nodeType === 'Divider'" class="genui-divider" role="separator">
    <span class="genui-divider-rule" />
    <span v-if="dividerLabel" class="genui-divider-label">{{ dividerLabel }}</span>
    <span v-if="dividerLabel" class="genui-divider-rule" />
  </div>

  <p v-else-if="nodeType === 'Caption'" :class="['genui-caption', toneModifier(rawProps.tone)]">
    {{ textContent }}
    <slot />
  </p>

  <div v-else-if="nodeType === 'Spacer'" :class="spacerClasses" aria-hidden="true" />

  <div v-else :class="responsiveBoxClasses">
    <slot />
  </div>
</template>
