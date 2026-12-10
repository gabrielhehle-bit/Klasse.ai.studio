/** Pure, parent-facing KEL summaries. No mutations or invented qualitative ratings. */
export type KelMoodSummary = {
  counts: number[];
  percentages: number[];
  total: number;
  average: number | null;
  positiveCount: number;
  mostFrequent: number | null;
};

export function summarizeKelMood(
  entries: Record<string, unknown> | null | undefined,
  start: string,
  end: string,
): KelMoodSummary {
  const counts = [0, 0, 0, 0, 0];
  for (const [day, raw] of Object.entries(entries || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < start || day > end) continue;
    if (typeof raw !== 'number' && typeof raw !== 'string') continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > 5) continue;
    counts[value - 1] += 1;
  }
  const total = counts.reduce((sum, count) => sum + count, 0);
  const sum = counts.reduce((acc, count, index) => acc + count * (index + 1), 0);
  const maximum = Math.max(...counts);
  const mostFrequent = maximum > 0 && counts.filter(count => count === maximum).length === 1
    ? counts.indexOf(maximum) + 1
    : null;
  return {
    counts, total,
    percentages: counts.map(count => total ? Math.round(count / total * 100) : 0),
    average: total ? sum / total : null,
    positiveCount: counts[0] + counts[1],
    mostFrequent,
  };
}

export type KelBehaviorRow = {
  id: string;
  label: string;
  count: number;
  percent: number;
  color: string;
};

// Stored behavior colors include Tailwind utility classes, which are not SVG
// paint values. Resolve the default palette and keep explicit hexadecimal colors.
const KEL_BEHAVIOR_COLORS: Readonly<Record<string, string>> = {
  'bg-emerald-500': '#10b981',
  'bg-blue-500': '#3b82f6',
  'bg-slate-400': '#94a3b8',
  'bg-amber-500': '#f59e0b',
  'bg-rose-500': '#f43f5e',
};

export function kelBehaviorPaint(color: unknown): string {
  if (typeof color !== 'string') return '#64748b';
  const value = color.trim();
  if (/^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) return value;
  const utility = /^bg-([a-z]+)-(50|[1-9]00|950)$/.exec(value);
  // Tailwind v4 exposes palette tokens as CSS variables. The fallback handles
  // a color not present in the compiled palette without drawing black bars.
  if (utility) return KEL_BEHAVIOR_COLORS[value] ?? `var(--color-${utility[1]}-${utility[2]}, #64748b)`;
  return '#64748b';
}

export function summarizeKelBehavior(
  logs: Array<{ iconId?: unknown }>,
  stages: Array<{ id: unknown; label?: unknown; color?: unknown }>,
): { total: number; rows: KelBehaviorRow[]; leading: KelBehaviorRow | null } {
  const counts = new Map<string, number>();
  for (const log of logs) {
    const id = String(log.iconId ?? '');
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  const known = stages.map(stage => {
    const id = String(stage.id);
    return {
      id,
      label: typeof stage.label === 'string' && stage.label.trim() ? stage.label.trim() : 'Beobachtung',
      count: counts.get(id) || 0,
      color: kelBehaviorPaint(stage.color),
    };
  }).filter(row => row.count > 0).sort((a,b) => b.count - a.count || a.label.localeCompare(b.label, 'de'));
  // Keep older entries visible even if their original custom stage was removed.
  const knownIds = new Set(stages.map(stage => String(stage.id)));
  const withoutCategory = [...counts].reduce((sum, [id, count]) => sum + (knownIds.has(id) ? 0 : count), 0);
  if (withoutCategory) known.push({
    id: '_unassigned', label: 'Nicht zugeordnet', count: withoutCategory, color: '#64748b',
  });
  known.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'de'));
  const total = known.reduce((sum, row) => sum + row.count, 0);
  const percentages = known.map(row => ({
    ...row, percent: total ? Math.round(row.count / total * 100) : 0,
  }));
  const visible = percentages.slice(0, 4);
  const otherCount = percentages.slice(4).reduce((sum, row) => sum + row.count, 0);
  if (otherCount > 0) visible.push({
    id: '_others', label: 'Weitere Kategorien', count: otherCount,
    percent: Math.round(otherCount / total * 100), color: '#64748b',
  });
  // If several categories tie, a single one must not be described as the winner.
  const leading = percentages[0] && (percentages[1]?.count ?? -1) < percentages[0].count
    ? percentages[0]
    : null;
  return { total, rows: visible, leading };
}
