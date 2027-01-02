/**
 * Phase 03 Thin Real-Browser Acceptance Host (`hostApp.mjs`).
 *
 * Strict Boundary (Section 19):
 * - ONLY displays platform-agnostic `EvaluatedUiNode[]` output from the Dedicated Web Worker,
 *   maps basic HTML controls (`button`, `input[type=range]`, `input[type=text|number]`,
 *   `input[type=checkbox]`, `select`, `table`), dispatches real user events to `BrowserRuntimeHost`,
 *   and displays structured runtime diagnostics.
 * - ZERO domain algorithms (no budget rebalance, no promo discounts, no undo/redo stacks,
 *   no product ranking math, no task-ID branching).
 */

import { BrowserRuntimeHost } from '/dist/browser/browserRuntimeHost.js';

const stageEl = document.getElementById('iui-stage');
const badgeEl = document.getElementById('iui-engine-badge');
const diagEl = document.getElementById('iui-diagnostics');

let activeHost = null;
let activeSessionId = 'browser_default_session';
let lastOutput = null;
let lastReceipt = null;
let pendingDispatchChain = Promise.resolve(null);
const longTasks = [];

if (typeof PerformanceObserver === 'function') {
  try {
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        longTasks.push({
          startTime: Number(entry.startTime.toFixed(2)),
          duration: Number(entry.duration.toFixed(2)),
        });
      }
    });
    obs.observe({ entryTypes: ['longtask'] });
  } catch {
    // longtask observer optional
  }
}

async function initRuntimeHost(quotasOverride) {
  if (activeHost) {
    activeHost.dispose();
  }
  activeHost = new BrowserRuntimeHost({
    workerScriptUrl: '/dist/browser/runtime.worker.js',
    wasmUrl: '/dist/browser/emscripten-module.wasm',
    quotas: quotasOverride,
  });
  const identity = await activeHost.ensureReady();
  badgeEl.textContent = `${identity.engineFamily} v${identity.engineVersion} · WASM ${identity.wasmByteLength}B · netLock=${identity.workerGlobalNetworkLocked}`;
  badgeEl.dataset.ready = 'true';
  return identity;
}

function formatMetricDisplay(val, fmt, unit) {
  if (val === null || val === undefined) return '--';
  if (fmt === 'currency_cny' && typeof val === 'number') {
    return `¥${val.toFixed(2)}`;
  }
  return unit ? `${String(val)} ${unit}` : String(val);
}

function dispatchControlEvent(sessionId, evRef, payload) {
  if (!activeHost || !evRef || !evRef.ready) return Promise.resolve(null);
  const next = pendingDispatchChain
    .catch(() => null)
    .then(() =>
      activeHost.dispatchEvent({
        sessionId,
        eventId: evRef.eventId,
        deliveryMode: evRef.deliveryMode,
        payload,
      }),
    )
    .then((receipt) => {
      lastReceipt = receipt;
      if (receipt.output) {
        lastOutput = receipt.output;
        renderEvaluatedOutput(sessionId, receipt.output);
      } else if (receipt.diagnostics && receipt.diagnostics.length > 0) {
        renderDiagnostics(receipt.diagnostics);
      }
      return receipt;
    });
  pendingDispatchChain = next;
  return next;
}

function buildDomForNode(sessionId, node) {
  if (node.nodeKind === 'error') {
    const errDiv = document.createElement('div');
    errDiv.className = 'iui-isolated-node';
    errDiv.dataset.nodeId = node.nodeId;
    errDiv.dataset.errorCode = node.isolatedDiagnostic?.errorCode ?? 'IUI-RT-EXEC-004';
    errDiv.textContent = `[局部隔离 ${errDiv.dataset.errorCode}] ${node.isolatedDiagnostic?.message ?? ''}`;
    return errDiv;
  }

  if (node.nodeKind === 'markdown' || node.nodeKind === 'text') {
    const span = document.createElement(node.nodeKind === 'markdown' ? 'p' : 'span');
    span.dataset.nodeId = node.nodeId;
    span.textContent = node.textContent ?? '';
    return span;
  }

  if (node.nodeKind === 'fragment') {
    const frag = document.createDocumentFragment();
    for (const ch of node.children) {
      frag.appendChild(buildDomForNode(sessionId, ch));
    }
    return frag;
  }

  const type = node.componentType || 'Box';
  const props = node.props || {};
  const events = node.events || {};

  if (type === 'Card') {
    const card = document.createElement('section');
    card.className = 'iui-card';
    card.dataset.nodeId = node.nodeId;
    if (node.localKey) card.dataset.key = node.localKey;
    if (props.title) {
      const h = document.createElement('h3');
      h.className = 'iui-card-title';
      h.textContent = String(props.title);
      card.appendChild(h);
    }
    for (const ch of node.children) card.appendChild(buildDomForNode(sessionId, ch));
    return card;
  }

  if (type === 'Stack' || type === 'Row' || type === 'Grid' || type === 'Box') {
    const div = document.createElement('div');
    div.dataset.nodeId = node.nodeId;
    if (node.localKey) div.dataset.key = node.localKey;
    if (type === 'Stack') div.className = 'iui-stack';
    else if (type === 'Grid') div.className = 'iui-grid';
    else if (type === 'Row') {
      div.className = props.justify === 'between' ? 'iui-row iui-row-between' : 'iui-row';
    }
    for (const ch of node.children) div.appendChild(buildDomForNode(sessionId, ch));
    return div;
  }

  if (type === 'Heading' || type === 'Text' || type === 'Alert' || type === 'Callout') {
    const tag = type === 'Heading' ? 'h4' : 'div';
    const el = document.createElement(tag);
    el.dataset.nodeId = node.nodeId;
    if (node.localKey) el.dataset.key = node.localKey;
    for (const ch of node.children) el.appendChild(buildDomForNode(sessionId, ch));
    return el;
  }

  if (type === 'Divider') {
    const hr = document.createElement('hr');
    hr.dataset.nodeId = node.nodeId;
    return hr;
  }

  if (type === 'Badge' || type === 'Pill') {
    const b = document.createElement('span');
    b.className = 'iui-badge';
    b.dataset.nodeId = node.nodeId;
    if (props.tone) b.dataset.tone = String(props.tone);
    for (const ch of node.children) b.appendChild(buildDomForNode(sessionId, ch));
    return b;
  }

  if (type === 'Metric' || type === 'Stat') {
    const wrap = document.createElement('div');
    wrap.className = 'iui-metric';
    wrap.dataset.nodeId = node.nodeId;
    if (node.localKey) wrap.dataset.key = node.localKey;
    const lbl = document.createElement('div');
    lbl.className = 'iui-metric-label';
    lbl.textContent = props.label ? String(props.label) : '';
    const val = document.createElement('div');
    val.className = 'iui-metric-value';
    val.textContent = formatMetricDisplay(props.value, props.format, props.unit);
    wrap.appendChild(lbl);
    wrap.appendChild(val);
    return wrap;
  }

  if (type === 'Button') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'iui-btn';
    btn.dataset.nodeId = node.nodeId;
    if (node.localKey) btn.dataset.key = node.localKey;
    if (props.variant) btn.dataset.variant = String(props.variant);
    const evRef = events.onClick;
    btn.disabled = Boolean(props.disabled) || (evRef ? !evRef.ready : false);
    if (props.label && node.children.length === 0) {
      btn.textContent = String(props.label);
    } else {
      for (const ch of node.children) btn.appendChild(buildDomForNode(sessionId, ch));
    }
    if (evRef) {
      btn.dataset.eventId = evRef.eventId;
      btn.addEventListener('click', () => {
        void dispatchControlEvent(sessionId, evRef, undefined);
      });
    }
    return btn;
  }

  if (type === 'Slider') {
    const wrap = document.createElement('label');
    wrap.className = 'iui-slider-wrap';
    wrap.dataset.nodeId = node.nodeId;
    if (node.localKey) wrap.dataset.key = node.localKey;
    const head = document.createElement('div');
    head.className = 'iui-slider-head';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = props.label ? String(props.label) : 'Slider';
    const valSpan = document.createElement('strong');
    valSpan.className = 'iui-slider-readout';
    const curNum = typeof props.value === 'number' ? props.value : Number(props.min ?? 0);
    valSpan.textContent = props.unit ? `${curNum}${props.unit}` : String(curNum);
    head.appendChild(titleSpan);
    head.appendChild(valSpan);

    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(props.min ?? 0);
    input.max = String(props.max ?? 100);
    input.step = String(props.step ?? 1);
    input.value = String(curNum);
    input.disabled = Boolean(props.disabled);
    if (props.label) input.setAttribute('aria-label', String(props.label));
    const evRef = events.onChange;
    if (evRef) {
      input.dataset.eventId = evRef.eventId;
      input.addEventListener('input', (e) => {
        const num = Number(e.target.value);
        void dispatchControlEvent(sessionId, evRef, num);
      });
    }
    wrap.appendChild(head);
    wrap.appendChild(input);
    return wrap;
  }

  if (type === 'Checkbox' || type === 'Switch') {
    const lbl = document.createElement('label');
    lbl.className = 'iui-row';
    lbl.dataset.nodeId = node.nodeId;
    if (node.localKey) lbl.dataset.key = node.localKey;
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(props.checked ?? props.value);
    cb.disabled = Boolean(props.disabled);
    if (props.label) cb.setAttribute('aria-label', String(props.label));
    const evRef = events.onChange;
    if (evRef) {
      cb.dataset.eventId = evRef.eventId;
      cb.addEventListener('change', (e) => {
        void dispatchControlEvent(sessionId, evRef, Boolean(e.target.checked));
      });
    }
    const txt = document.createElement('span');
    txt.textContent = props.label ? String(props.label) : '';
    lbl.appendChild(cb);
    lbl.appendChild(txt);
    return lbl;
  }

  if (type === 'Input') {
    const wrap = document.createElement('label');
    wrap.className = 'iui-input-wrap';
    wrap.dataset.nodeId = node.nodeId;
    if (node.localKey) wrap.dataset.key = node.localKey;
    if (props.label) {
      const sp = document.createElement('span');
      sp.style.fontSize = '12px';
      sp.textContent = String(props.label);
      wrap.appendChild(sp);
    }
    const inp = document.createElement('input');
    inp.type = props.type === 'number' ? 'number' : 'text';
    if (props.placeholder) inp.placeholder = String(props.placeholder);
    inp.value = props.value !== undefined && props.value !== null ? String(props.value) : '';
    inp.disabled = Boolean(props.disabled);
    if (props.label) inp.setAttribute('aria-label', String(props.label));
    const evRef = events.onChange;
    if (evRef) {
      inp.dataset.eventId = evRef.eventId;
      inp.addEventListener('input', (e) => {
        void dispatchControlEvent(sessionId, evRef, String(e.target.value));
      });
    }
    wrap.appendChild(inp);
    return wrap;
  }

  if (type === 'Select' || type === 'Tabs') {
    const wrap = document.createElement('div');
    wrap.className = 'iui-input-wrap';
    wrap.dataset.nodeId = node.nodeId;
    const sel = document.createElement('select');
    if (props.label) sel.setAttribute('aria-label', String(props.label));
    const opts = Array.isArray(props.options) ? props.options : [];
    for (const opt of opts) {
      const o = document.createElement('option');
      const v = typeof opt === 'object' && opt !== null ? String(opt.value ?? '') : String(opt);
      const l = typeof opt === 'object' && opt !== null ? String(opt.label ?? v) : v;
      o.value = v;
      o.textContent = l;
      if (props.value !== undefined && String(props.value) === v) o.selected = true;
      sel.appendChild(o);
    }
    const evRef = events.onChange;
    if (evRef) {
      sel.dataset.eventId = evRef.eventId;
      sel.addEventListener('change', (e) => {
        void dispatchControlEvent(sessionId, evRef, String(e.target.value));
      });
    }
    wrap.appendChild(sel);
    return wrap;
  }

  if (type === 'Table') {
    const wrap = document.createElement('div');
    wrap.className = 'iui-table-wrap';
    wrap.dataset.nodeId = node.nodeId;
    const tbl = document.createElement('table');
    tbl.className = 'iui-table';
    if (props.caption) {
      const cap = document.createElement('caption');
      cap.textContent = String(props.caption);
      tbl.appendChild(cap);
    }
    const cols = Array.isArray(props.columns) ? props.columns : [];
    const rows = Array.isArray(props.rows) ? props.rows : [];
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const c of cols) {
      const th = document.createElement('th');
      th.textContent = String(c.label ?? c.key ?? '');
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    tbl.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const r of rows) {
      const tr = document.createElement('tr');
      for (const c of cols) {
        const td = document.createElement('td');
        const cellVal = r && typeof r === 'object' ? r[c.key] : '';
        td.textContent = cellVal !== undefined && cellVal !== null ? String(cellVal) : '';
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
    return wrap;
  }

  if (type === 'AuthoritativeItem' || type === 'ResourceView' || type === 'CommerceIntentBar') {
    const box = document.createElement('div');
    box.className = 'iui-row iui-row-between';
    box.dataset.nodeId = node.nodeId;
    box.dataset.componentType = type;
    const info = document.createElement('span');
    if (type === 'AuthoritativeItem') {
      const skuRef = props.skuRef;
      const title = skuRef?.data?.title ?? skuRef?.params?.skuId ?? 'SKU';
      const priceCent = skuRef?.data?.priceCent;
      const priceTxt = typeof priceCent === 'number' ? ` ¥${(priceCent / 100).toFixed(2)}` : '';
      info.textContent = `${title}${priceTxt} × ${props.quantity ?? 0}`;
      box.appendChild(info);
      if (events.onQuantityChange) {
        const inc = document.createElement('button');
        inc.type = 'button';
        inc.className = 'iui-btn';
        inc.textContent = '+1';
        inc.addEventListener('click', () => {
          void dispatchControlEvent(
            sessionId,
            events.onQuantityChange,
            Number(props.quantity ?? 0) + 1,
          );
        });
        box.appendChild(inc);
      }
    } else if (type === 'ResourceView') {
      const res = props.resource;
      info.textContent = `Resource(${res?.resourceId ?? ''}): status=${res?.status ?? 'pending'} v=${res?.resourceVersion ?? 0} ${res?.data ? JSON.stringify(res.data) : ''}`;
      box.appendChild(info);
    } else {
      const items = Array.isArray(props.items) ? props.items : [];
      info.textContent = `[待确认草稿意图 · 零直接写库权限] 已选 ${items.length} 项 SKU`;
      box.appendChild(info);
    }
    return box;
  }

  const fallback = document.createElement('div');
  fallback.dataset.nodeId = node.nodeId;
  for (const ch of node.children) fallback.appendChild(buildDomForNode(sessionId, ch));
  return fallback;
}

function renderDiagnostics(diags) {
  if (!diags || diags.length === 0) {
    diagEl.textContent = '';
    return;
  }
  diagEl.textContent = diags
    .map((d) => `[${d.errorCode} · ${d.category}] ${d.message}`)
    .join(' | ');
}

function renderEvaluatedOutput(sessionId, output) {
  stageEl.replaceChildren();
  for (const root of output.evaluatedNodes) {
    stageEl.appendChild(buildDomForNode(sessionId, root));
  }
  if (output.diagnostics && output.diagnostics.length > 0) {
    renderDiagnostics(output.diagnostics);
  }
  if (output.isolatedDiagnostic) {
    renderDiagnostics([output.isolatedDiagnostic]);
  }
}

// Controlled Browser Test Harness API used by Playwright to feed real Phase 02 compiled envelopes
window.__iuiBrowserHarness = {
  async boot(quotasOverride) {
    return initRuntimeHost(quotasOverride);
  },

  async compileAndStreamFromPhase02Server({
    sessionId,
    messageId,
    conversationId = 'conv_browser',
    tenantId = null,
    catalogItems = [],
    rawSource,
    chunkSize = 64,
    pauseAfterEnvelopeIndex = -1,
  }) {
    if (!activeHost) await initRuntimeHost();
    activeSessionId = sessionId;
    diagEl.textContent = '';

    const resp = await fetch('/api/compile-envelopes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        messageId,
        conversationId,
        tenantId,
        rawSource,
        chunkSize,
      }),
    });
    if (!resp.ok) {
      throw new Error(`Compiler server HTTP ${resp.status}`);
    }
    const { envelopes } = await resp.json();
    await activeHost.createSession({
      sessionId,
      messageId,
      conversationId,
      tenantId,
      catalogItems,
    });

    const limit =
      pauseAfterEnvelopeIndex >= 0
        ? Math.min(envelopes.length, pauseAfterEnvelopeIndex + 1)
        : envelopes.length;
    for (let i = 0; i < limit; i += 1) {
      lastOutput = await activeHost.applyPatchEnvelope(sessionId, envelopes[i]);
      renderEvaluatedOutput(sessionId, lastOutput);
    }

    return {
      totalEnvelopes: envelopes.length,
      appliedEnvelopes: limit,
      remainingEnvelopes: envelopes.slice(limit),
      output: lastOutput,
    };
  },

  async applyRemainingEnvelopes(sessionId, remainingEnvelopes) {
    for (const env of remainingEnvelopes) {
      lastOutput = await activeHost.applyPatchEnvelope(sessionId, env);
      renderEvaluatedOutput(sessionId, lastOutput);
    }
    return lastOutput;
  },

  async loadHandoverSample(sampleName, catalogItems = []) {
    if (!activeHost) await initRuntimeHost();
    const resp = await fetch(`/api/handover-sample?file=${encodeURIComponent(sampleName)}`);
    if (!resp.ok) throw new Error(`Handover sample HTTP ${resp.status}`);
    const sample = await resp.json();
    const sid = `${sample.programManifest.sessionId}_${Date.now()}`;
    activeSessionId = sid;
    await activeHost.createSession({
      sessionId: sid,
      messageId: sample.programManifest.messageId,
      conversationId: sample.programManifest.conversationId,
      tenantId: sample.programManifest.tenantId,
      catalogItems,
    });
    // Re-stream real Phase 02 envelopes for full text + manifest accuracy
    const streamResp = await fetch('/api/compile-envelopes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        messageId: sample.programManifest.messageId,
        conversationId: sample.programManifest.conversationId,
        tenantId: sample.programManifest.tenantId,
        rawSource: sample.rawSource,
        chunkSize: 48,
      }),
    });
    const { envelopes } = await streamResp.json();
    for (const env of envelopes) {
      lastOutput = await activeHost.applyPatchEnvelope(sid, env);
    }
    renderEvaluatedOutput(sid, lastOutput);
    return { sessionId: sid, output: lastOutput, envelopeCount: envelopes.length };
  },

  getHost() {
    return activeHost;
  },

  getLastOutput() {
    return lastOutput;
  },

  getLastReceipt() {
    return lastReceipt;
  },

  getLongTasks() {
    return [...longTasks];
  },

  async getObservability(sessionId = activeSessionId) {
    return activeHost.queryObservability(sessionId);
  },

  async waitForIdle() {
    return pendingDispatchChain;
  },

  async disposeSession(sessionId = activeSessionId) {
    if (!activeHost) return false;
    return activeHost.disposeSession(sessionId);
  },
};

void initRuntimeHost();
