import type { AppState } from '../types';

export type LzkAreaWeight = { area: string; weight: number };

export function cleanLzkArea(area: unknown): string {
  return typeof area === 'string' ? area.trim().replace(/\s+/g, ' ') : '';
}

export function lzkAreaKey(area: unknown): string {
  return cleanLzkArea(area).toLocaleLowerCase('de-AT');
}

export function readLzkAreaWeights(value: unknown): LzkAreaWeight[] {
  if (!Array.isArray(value)) return [];
  const unique = new Map<string, LzkAreaWeight>();
  for (const entry of value) {
    const area = cleanLzkArea(entry?.area);
    const weight = entry?.weight;
    if (area && typeof weight === 'number' && Number.isFinite(weight) && weight >= 0 && weight <= 100) {
      unique.set(lzkAreaKey(area), { area, weight });
    }
  }
  return [...unique.values()];
}

export function getLzkAreas(app: AppState, subject: string) {
  const areas = new Map<string, LzkAreaWeight>();
  for (const row of readLzkAreaWeights(app.notenGewichtung?.[subject]?.lzkAreas)) {
    areas.set(lzkAreaKey(row.area), row);
  }
  for (const raw of Object.values(app.notenMeta?.[subject]?.colAreas?.lzk || {})) {
    const area = cleanLzkArea(raw);
    const key = lzkAreaKey(area);
    if (key && !areas.has(key)) areas.set(key, { area, weight: 0 });
  }
  return [...areas.values()];
}
