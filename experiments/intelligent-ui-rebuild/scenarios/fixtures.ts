/**
 * Clearly labeled EXPERIMENTAL FIXTURES for Phase 00 prototype evaluation ONLY.
 * NOT connected to MySQL, NOT real campus-shopping catalog quotes, NOT tradeable SKUs.
 */

export interface ExperimentalFixtureProduct {
  id: string;
  name: string;
  fixtureTag: 'EXPERIMENTAL_FIXTURE';
  price: number;
  priceScore: number; // 0-100 higher = better value
  batteryScore: number; // 0-100
  comfortScore: number; // 0-100
  note: string;
}

export const EXPERIMENTAL_FIXTURE_PRODUCTS: readonly ExperimentalFixtureProduct[] = [
  {
    id: 'fx-headset-a',
    name: 'AirLite 宿舍降噪耳机（实验样本 A）',
    fixtureTag: 'EXPERIMENTAL_FIXTURE',
    price: 199,
    priceScore: 92,
    batteryScore: 76,
    comfortScore: 80,
    note: '性价比优先',
  },
  {
    id: 'fx-headset-b',
    name: 'EndurePro 长续航头戴耳机（实验样本 B）',
    fixtureTag: 'EXPERIMENTAL_FIXTURE',
    price: 299,
    priceScore: 68,
    batteryScore: 98,
    comfortScore: 84,
    note: '超长续航优先',
  },
  {
    id: 'fx-headset-c',
    name: 'CloudFit 轻量护耳款（实验样本 C）',
    fixtureTag: 'EXPERIMENTAL_FIXTURE',
    price: 259,
    priceScore: 78,
    batteryScore: 82,
    comfortScore: 96,
    note: '久戴舒适优先',
  },
] as const;

export const EXPERIMENTAL_ASYNC_RESOURCES: Record<
  string,
  { title: string; summary: string; source: string; latencyMs: number }
> = {
  'dorm-tip': {
    title: '实验异步资源：宿舍拼单提示（Synthetic Fixture）',
    summary: '4 人寝室共同分摊日用品时，建议预留 10%-15% 机动预算应对运费与损耗。',
    source: 'experimental-async-fixture',
    latencyMs: 120,
  },
};
