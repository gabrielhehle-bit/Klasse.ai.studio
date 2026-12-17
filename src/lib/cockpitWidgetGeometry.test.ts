import test from 'node:test';
import assert from 'node:assert/strict';
import type { CockpitWidgetConfig } from '../types';
import {
  applyCockpitGeometryChanges,
  getCockpitGeometryChanges,
  getCockpitWidgetUsableHeight,
  getCockpitWidgetFrameMinimum,
  fitCockpitWidgetFrame,
  normalizeCockpitWidgetGeometry,
} from './cockpitWidgetGeometry';

const widget = (type: CockpitWidgetConfig['type'], x: number, y: number): CockpitWidgetConfig =>
  ({ id: type, type, x, y, w: 35, h: 30, visible: true });

test('bewahrt Positionen links oben, Überlappungen und gespeicherte Fenstergrößen', () => {
  const rects = [
    { x: 5, y: 6, w: 32, h: 25 },
    { x: 15, y: 8, w: 36, h: 40 },
    { x: 18, y: 13, w: 50, h: 70 },
  ];
  for (const rect of rects) {
    assert.deepEqual(normalizeCockpitWidgetGeometry(Object.freeze(rect)), rect);
  }
});

test('korrigiert nur ungültige Geometrie und behandelt das Maskottchen als Anker', () => {
  assert.deepEqual(normalizeCockpitWidgetGeometry({ x: -3, y: 99, w: 105, h: 28 }),
    { x: 0, y: 72, w: 100, h: 28 });
  assert.deepEqual(normalizeCockpitWidgetGeometry({ x: NaN, y: Infinity, w: 0, h: -1 }),
    { x: 50, y: 50, w: 25, h: 20 });
  assert.deepEqual(normalizeCockpitWidgetGeometry({ x: 96, y: 94, w: 44, h: 66 }, true),
    { x: 96, y: 94, w: 44, h: 66 });
  assert.equal(getCockpitWidgetUsableHeight('timer', 500), 488);
  assert.equal(getCockpitWidgetUsableHeight('riddle', 500), 488);
});

test('macht eine gemeinsame Anordnung rückgängig und übernimmt neuere Einstellungen', () => {
  const before = [widget('timer', 5, 6), widget('waldruhe', 15, 8), widget('instruction', 44, 10)];
  const after = [{ ...before[0], x: 28, w: 39 }, { ...before[1], y: 22 }, before[2]];
  const changes = getCockpitGeometryChanges(before, after);
  assert.equal(changes.length, 2);
  const arranged = applyCockpitGeometryChanges(before, changes, 'apply');
  assert.deepEqual(arranged, after);

  const edited = [{ ...arranged[0], visible: false, settings: { timerMinutes: 12 } }, ...arranged.slice(1)];
  const undone = applyCockpitGeometryChanges(edited, changes, 'undo');
  assert.deepEqual(undone, [{ ...before[0], visible: false, settings: { timerMinutes: 12 } }, ...before.slice(1)]);
  assert.equal(undone[2], before[2]);
  assert.deepEqual(getCockpitGeometryChanges(before, undone), []);

  const movedElsewhere = [arranged[0], { ...arranged[1], x: 40 }, arranged[2]];
  assert.equal(applyCockpitGeometryChanges(movedElsewhere, changes, 'undo'), movedElsewhere);
});

test('large content no longer forces a large window; small widgets retain their own minimum', () => {
  const stage = { width: 1000, height: 600 };
  assert.deepEqual(getCockpitWidgetFrameMinimum({ minW: 760, minH: 560 }, stage), { minW: 320, minH: 240 });
  assert.deepEqual(getCockpitWidgetFrameMinimum({ minW: 260, minH: 180 }, stage), { minW: 260, minH: 180 });
  assert.deepEqual(getCockpitWidgetFrameMinimum({ minW: 760, minH: 560 }, { width: 200, height: 150 }), { minW: 200, minH: 150 });
});

test('saved rectangles are fitted above the lower grips without mutating saved geometry', () => {
  const original = Object.freeze({ x: 82, y: 75, w: 70, h: 95 });
  for (const stage of [{ width: 1200, height: 620 }, { width: 620, height: 320 }, { width: 200, height: 100 }]) {
    const next = fitCockpitWidgetFrame(original, stage, { minW: 840, minH: 560 });
    assert.ok(next.x >= 0 && next.y >= 0);
    assert.ok(next.x + next.w <= 100.00001);
    assert.ok((next.y + next.h) / 100 * stage.height <= getCockpitWidgetUsableHeight('sounds', stage.height) + 0.00001);
  }
  assert.deepEqual(original, { x: 82, y: 75, w: 70, h: 95 });
  const smaller = fitCockpitWidgetFrame({ x: 5, y: 5, w: 10, h: 10 }, { width: 1000, height: 600 }, { minW: 760, minH: 560 });
  assert.deepEqual(smaller, { x: 5, y: 5, w: 32, h: 40 });
});
