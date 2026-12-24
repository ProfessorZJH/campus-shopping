<script setup lang="ts">
withDefaults(
  defineProps<{
    id?: string;
    text?: string | number;
    tone?:
      | 'primary'
      | 'secondary'
      | 'tertiary'
      | 'muted'
      | 'accent'
      | 'success'
      | 'warning'
      | 'danger'
      | 'error';
    weight?: 'regular' | 'normal' | 'medium' | 'semibold' | 'bold';
    size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'display';
    inline?: boolean;
    tabular?: boolean;
    strike?: boolean;
    clamp?: number;
    align?: 'left' | 'center' | 'right';
    leading?: 'tight' | 'normal' | 'relaxed';
  }>(),
  {
    text: '',
    tone: 'primary',
    weight: 'regular',
    size: 'md',
    inline: false,
    tabular: true,
    strike: false,
  },
);
</script>

<template>
  <component
    :is="inline ? 'span' : 'p'"
    :id="id"
    class="iui-text"
    :class="[
      `iui-text-${size}`,
      `iui-weight-${weight === 'normal' ? 'regular' : weight}`,
      `iui-tone-${tone === 'error' ? 'danger' : tone === 'muted' ? 'tertiary' : tone}`,
      {
        'iui-inline': inline,
        'iui-tabular': tabular,
        'iui-strike': strike,
        [`iui-clamp-${clamp}`]: clamp && clamp >= 1 && clamp <= 4,
        [`iui-align-${align}`]: Boolean(align),
        [`iui-leading-${leading}`]: Boolean(leading),
      },
    ]"
  >
    <slot>{{ text }}</slot>
  </component>
</template>
