import type { CockpitWidgetConfig } from '../types';

export type CockpitWidgetGeometry = Pick<CockpitWidgetConfig, 'x' | 'y' | 'w' | 'h'>;
export type CockpitWidgetGeometryChange = {
  id: string;
  before: CockpitWidgetGeometry;
  after: CockpitWidgetGeometry;
};

type UntrustedGeometry = { [K in keyof CockpitWidgetGeometry]?: unknown };

const finite = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

export function normalizeCockpitWidgetGeometry(source: UntrustedGeometry, anchor = false): CockpitWidgetGeometry {
  const width = finite(source.w, 25);
  const height = finite(source.h, 20);
  const w = width > 0 ? Math.min(100, width) : 25;
  const h = height > 0 ? Math.min(100, height) : 20;
  return {
    x: Math.max(0, Math.min(anchor ? 100 : 100 - w, finite(source.x, 50))),
    y: Math.max(0, Math.min(anchor ? 100 : 100 - h, finite(source.y, 50))),
    w,
    h,
  };
}

// The dock occupies a separate row. Keep an inset for lower resize grips.
export function getCockpitWidgetUsableHeight(_type: string, boardHeight: number): number {
  return Math.max(0, boardHeight - Math.min(12, boardHeight * 0.1));
}

// A small frame must not force its learning tool to use tiny touch targets.
export function getCockpitWidgetFrameMinimum(
  content: { minW: number; minH: number },
  stage: { width: number; height: number },
) {
  return {
    minW: Math.max(0, Math.min(content.minW, 320, stage.width)),
    minH: Math.max(0, Math.min(content.minH, 240, stage.height)),
  };
}

export function fitCockpitWidgetFrame(
  geometry: CockpitWidgetGeometry,
  stage: { width: number; height: number },
  content: { minW: number; minH: number },
): CockpitWidgetGeometry {
  if (stage.width <= 0 || stage.height <= 0) return normalizeCockpitWidgetGeometry(geometry);
  const height = getCockpitWidgetUsableHeight('', stage.height);
  const minimum = getCockpitWidgetFrameMinimum(content, { width: stage.width, height });
  const bottom = height / stage.height * 100;
  const w = Math.min(100, Math.max(minimum.minW / stage.width * 100, geometry.w));
  const h = Math.min(bottom, Math.max(minimum.minH / stage.height * 100, geometry.h));
  return { w, h, x: Math.max(0, Math.min(geometry.x, 100 - w)),
    y: Math.max(0, Math.min(geometry.y, bottom - h)) };
}

function geometryOf({ x, y, w, h }: CockpitWidgetGeometry): CockpitWidgetGeometry {
  return { x, y, w, h };
}

function sameGeometry(a: CockpitWidgetGeometry, b: CockpitWidgetGeometry): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

export function getCockpitGeometryChanges(
  before: readonly CockpitWidgetConfig[], after: readonly CockpitWidgetConfig[],
): CockpitWidgetGeometryChange[] {
  const previousById = new Map(before.map(widget => [widget.id, widget]));
  return after.flatMap(widget => {
    const old = previousById.get(widget.id);
    return old && !sameGeometry(old, widget)
      ? [{ id: widget.id, before: geometryOf(old), after: geometryOf(widget) }]
      : [];
  });
}

export function applyCockpitGeometryChanges(
  widgets: CockpitWidgetConfig[], changes: readonly CockpitWidgetGeometryChange[], direction: 'apply' | 'undo',
): CockpitWidgetConfig[] {
  if (!changes.length) return widgets;
  const byId = new Map(widgets.map(widget => [widget.id, widget]));
  const expected = direction === 'undo' ? 'after' : 'before';
  const target = direction === 'undo' ? 'before' : 'after';
  // An arrange is one action. Leave the entire layout alone if a later change
  // made any of the recorded rectangles stale.
  const available = changes.every(change => {
    const widget = byId.get(change.id);
    return widget && sameGeometry(widget, change[expected]);
  });
  if (!available) return widgets;
  const geometryById = new Map(changes.map(change => [change.id, change[target]]));
  return widgets.map(widget => {
    const geometry = geometryById.get(widget.id);
    return geometry ? { ...widget, ...geometry } : widget;
  });
}
