/**
 * Phase 03 Independent Behavioral & Mathematical Oracles (`independentOracles.mjs`).
 *
 * Strictly decoupled from all model program code and Runtime implementation:
 * never reads Runtime output as its own expected value, never branches on task ID inside the
 * runtime/host, and enforces intermediate + final state verification across multi-step sequences.
 */

/**
 * Independent Reference Oracle for C01: Three Budget Sliders with Locks & Constant Total (`200`).
 */
export function oracleC01ProportionalBudget(curValues, locks, changedIdx, rawNext, totalBudget = 200) {
  if (locks[changedIdx]) {
    return [...curValues];
  }
  const cur = [...curValues];
  let lockedSum = 0;
  const freeOthers = [];
  for (let i = 0; i < 3; i += 1) {
    if (i === changedIdx) continue;
    if (locks[i]) lockedSum += cur[i];
    else freeOthers.push(i);
  }
  if (freeOthers.length === 0) {
    return cur;
  }
  const maxAllowed = Math.max(0, totalBudget - lockedSum);
  const clampedNext = Math.max(0, Math.min(maxAllowed, Math.round(rawNext)));
  const remaining = totalBudget - lockedSum - clampedNext;
  const weightSum = freeOthers.reduce((acc, idx) => acc + cur[idx], 0);

  const out = [...cur];
  out[changedIdx] = clampedNext;
  let allocated = 0;
  for (let k = 0; k < freeOthers.length; k += 1) {
    const oi = freeOthers[k];
    if (k === freeOthers.length - 1) {
      out[oi] = Math.max(0, remaining - allocated);
    } else {
      const share =
        weightSum > 0
          ? Math.round((cur[oi] / weightSum) * remaining)
          : Math.floor(remaining / freeOthers.length);
      out[oi] = share;
      allocated += share;
    }
  }
  return out;
}

/**
 * Independent Reference Oracle for C02: 7-Person Dormitory Category Opt-In Cost Splitter.
 */
export function oracleC02SevenPersonSplit({
  drinkTotalYuan,
  snackTotalYuan,
  snackOptInFlags,
}) {
  const totalMembers = 7;
  const snackParticipants = snackOptInFlags.filter(Boolean).length;
  const drinkShare = drinkTotalYuan / totalMembers;
  const snackShare = snackParticipants > 0 ? snackTotalYuan / snackParticipants : 0;
  const perMemberFormatted = snackOptInFlags.map((inSnack) =>
    (drinkShare + (inSnack ? snackShare : 0)).toFixed(2),
  );
  return {
    snackParticipants,
    perMemberFormatted,
  };
}

/**
 * Independent Reference Oracle for C03: Immutable Undo / Redo Shopping Plan Stack.
 */
export class OracleC03UndoRedoModel {
  constructor(initialItems) {
    this.items = JSON.parse(JSON.stringify(initialItems));
    this.past = [];
    this.future = [];
    this.nextSeq = 3;
  }

  _commit(nextItems) {
    this.past.push(JSON.parse(JSON.stringify(this.items)));
    this.items = JSON.parse(JSON.stringify(nextItems));
    this.future = [];
  }

  addItem(name, priceStr) {
    const title = String(name).trim();
    const p = Number(priceStr);
    if (!title || !Number.isFinite(p) || p <= 0) return;
    const id = `i${this.nextSeq}`;
    this.nextSeq += 1;
    this._commit([...this.items, { id, name: title, price: p, qty: 1 }]);
  }

  adjustQty(id, delta) {
    const next = this.items
      .map((it) => (it.id === id ? { ...it, qty: Math.max(0, it.qty + delta) } : it))
      .filter((it) => it.qty > 0);
    this._commit(next);
  }

  removeItem(id) {
    this._commit(this.items.filter((it) => it.id !== id));
  }

  undo() {
    if (this.past.length === 0) return;
    this.future.unshift(JSON.parse(JSON.stringify(this.items)));
    this.items = this.past.pop();
  }

  redo() {
    if (this.future.length === 0) return;
    this.past.push(JSON.parse(JSON.stringify(this.items)));
    this.items = this.future.shift();
  }

  snapshot() {
    const totalAmount = Number(
      this.items.reduce((s, it) => s + it.price * it.qty, 0).toFixed(2),
    );
    return {
      totalAmount,
      canUndo: this.past.length > 0,
      canRedo: this.future.length > 0,
      itemCount: this.items.length,
      items: JSON.parse(JSON.stringify(this.items)),
    };
  }
}

/**
 * Independent Reference Oracle for C04: Multi-Criteria Weighted Product Ranking (Phase 00 Frozen 4-SKU Set).
 */
export const FROZEN_PHASE00_C04_CATALOG = Object.freeze([
  Object.freeze({
    skuId: 'sku_water_550',
    title: '农夫山泉饮用天然水 550ml',
    priceCent: 200,
    priceYuan: 2.0,
    stock: 48,
    proteinG: 0,
  }),
  Object.freeze({
    skuId: 'sku_oolong_500',
    title: '东方树叶无糖乌龙茶 500ml',
    priceCent: 550,
    priceYuan: 5.5,
    stock: 32,
    proteinG: 0,
  }),
  Object.freeze({
    skuId: 'sku_milk_250x6',
    title: '伊利纯牛奶宿舍六连包 250ml×6',
    priceCent: 1890,
    priceYuan: 18.9,
    stock: 15,
    proteinG: 48,
  }),
  Object.freeze({
    skuId: 'sku_beef_jerky_100',
    title: '科尔沁五香风干牛肉干 100g',
    priceCent: 2250,
    priceYuan: 22.5,
    stock: 11,
    proteinG: 42,
  }),
]);

export function oracleC04WeightedRanking(priceWeight, proteinWeight) {
  const maxPrice = 22.5;
  const maxProtein = 48;
  const wSum = Math.max(1, priceWeight + proteinWeight);
  const scored = FROZEN_PHASE00_C04_CATALOG.map((it) => {
    const priceScore = ((maxPrice - it.priceYuan) / maxPrice) * 100;
    const proteinScore = (it.proteinG / maxProtein) * 100;
    const score = Number(
      ((priceScore * priceWeight + proteinScore * proteinWeight) / wSum).toFixed(1),
    );
    return {
      skuId: it.skuId,
      title: it.title,
      priceYuan: it.priceYuan,
      proteinG: it.proteinG,
      score,
    };
  });
  scored.sort((a, b) => b.score - a.score || a.priceYuan - b.priceYuan);
  return scored;
}

/**
 * Independent Reference Oracle for H03: Non-Linear Tiered Discount vs 85%-Off Cap ¥45 + Post-Discount Shipping.
 */
export function oracleH03PromoShipping(qHeadphone, qLamp, qStationery, hasFreeShippingPass) {
  const subtotal = 160 * qHeadphone + 90 * qLamp + 25 * qStationery;
  const discA =
    subtotal >= 300 ? 65 : subtotal >= 200 ? 30 : subtotal >= 100 ? 10 : 0;
  const goodsA = subtotal - discA;
  const shipA =
    subtotal === 0 ? 0 : hasFreeShippingPass || goodsA >= 99 ? 0 : 6;
  const payA = Number((goodsA + shipA).toFixed(2));

  const discB = Math.min(Number((0.15 * subtotal).toFixed(4)), 45);
  const goodsB = Number((subtotal - discB).toFixed(2));
  const shipB =
    subtotal === 0 ? 0 : hasFreeShippingPass || goodsB >= 99 ? 0 : 6;
  const payB = Number((goodsB + shipB).toFixed(2));

  const winner = payA < payB ? 'A' : payB < payA ? 'B' : 'TIE';
  return {
    subtotal,
    discA,
    shipA,
    payA,
    payAStr: payA.toFixed(2),
    discB,
    shipB,
    payB,
    payBStr: payB.toFixed(2),
    winner,
  };
}
