<script setup lang="ts">
withDefaults(
  defineProps<{
    id?: string;
    size?: 'xs' | 'sm' | 'md' | 'lg';
    tone?: 'primary' | 'secondary' | 'tertiary';
    align?: 'left' | 'center' | 'right';
    leading?: 'tight' | 'normal' | 'relaxed';
  }>(),
  {
    size: 'md',
    tone: 'primary',
    align: 'left',
    leading: 'relaxed',
  },
);
</script>

<template>
  <p
    :id="id"
    class="iui-prose"
    :class="[
      `iui-prose-${size}`,
      `iui-tone-${tone}`,
      `iui-align-${align}`,
      `iui-leading-${leading}`,
    ]"
  >
    <slot />
  </p>
</template>
