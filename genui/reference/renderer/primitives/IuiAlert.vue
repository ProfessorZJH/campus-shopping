<script setup lang="ts">
defineProps<{
  id?: string;
  title?: string;
  text?: string;
  tone?: string;
}>();
</script>

<template>
  <div class="iui-alert" :class="`iui-alert--${tone || 'info'}`" :data-iui-id="id" data-iui-component="Alert">
    <span class="iui-alert__icon" aria-hidden="true">
      <svg
        v-if="tone === 'warning' || tone === 'error' || tone === 'danger'"
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
        <path d="M12 9v4" />
        <path d="M12 17h.01" />
      </svg>
      <svg
        v-else-if="tone === 'success'"
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2.2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M20 6 9 17l-5-5" />
      </svg>
      <svg
        v-else
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M12 16v-4" />
        <path d="M12 8h.01" />
      </svg>
    </span>
    <div class="iui-alert__body">
      <div v-if="title" class="iui-alert__title">{{ title }}</div>
      <div v-if="text" class="iui-alert__text">{{ text }}</div>
    </div>
  </div>
</template>
