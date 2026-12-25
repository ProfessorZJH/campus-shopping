<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

const props = withDefaults(
  defineProps<{
    id?: string;
    title?: string;
    html?: string;
    height?: number;
    ariaLabel?: string;
  }>(),
  {
    html: '',
    height: 280,
    ariaLabel: '交互演示画布',
  },
);

const frameHeight = ref(Math.max(120, Math.min(820, Number(props.height) || 280)));
const frameId = `iui-sb-${Math.random().toString(36).slice(2, 10)}`;

// Strict zero-same-origin escape hatch: NO allow-same-origin, connect-src 'none',
// only allows self-contained inline canvas/SVG/DOM inside the opaque sandbox origin.
const wrappedSrcdoc = computed(() => {
  const csp =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src data:;";
  const tokens =
    ':root{--g-bg:#ffffff;--g-surface:#f5f5f5;--g-ink:#0d0d0d;--g-muted:#5d5d5d;--g-border:rgba(15,23,42,0.08);--g-accent:#10a37f;--g-radius:12px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC",sans-serif;}body{margin:0;padding:12px;color:var(--g-ink);background:transparent;}';
  const resizeScript =
    `<script>(function(){function s(){try{var h=Math.max(120,Math.min(820,document.documentElement.scrollHeight));parent.postMessage({type:"iui-sandbox-height",id:${JSON.stringify(frameId)},height:h},"*");}catch(e){}}window.addEventListener("load",s);new ResizeObserver(s).observe(document.documentElement);})();<\\/script>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>${tokens}</style></head><body>${props.html}${resizeScript}</body></html>`;
});

function onMessage(ev: MessageEvent) {
  const data = ev.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'iui-sandbox-height' && data.id === frameId) {
    const h = Number(data.height);
    if (Number.isFinite(h) && h >= 120 && h <= 820) {
      frameHeight.value = Math.round(h);
    }
  }
}

onMounted(() => window.addEventListener('message', onMessage));
onBeforeUnmount(() => window.removeEventListener('message', onMessage));
</script>

<template>
  <div :id="id" class="iui-html-sandbox-wrap">
    <div v-if="title" class="iui-html-sandbox-title">{{ title }}</div>
    <iframe
      class="iui-html-sandbox-frame"
      sandbox="allow-scripts"
      referrerpolicy="no-referrer"
      :title="ariaLabel"
      :style="{ height: `${frameHeight}px` }"
      :srcdoc="wrappedSrcdoc"
    />
  </div>
</template>
