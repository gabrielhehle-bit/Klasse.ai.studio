import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppState } from '../types';
import { berechne } from './GradeUtils';
import { getClassLzkAreaSummary, getLzkAreaRows } from './assessmentAreas';
import { explainGradebookWeightImpact } from './gradebookWeightImpact';
import { fillRemainingWeight, getWeightDraftSum } from './gradebookWeightDraft';
import { getLzkAreas } from './lzkAreas';

const subject = 'Deutsch';

function fixture() {
  const weights = {
    lzk: 20,
    lzkAreas: [{ area: 'Lesen', weight: 55 }, { area: 'Rechtschreibung', weight: 25 }, { area: 'Sprachbetrachtung', weight: 0 }],
  };
  const grades = {
    lzk: [4, 60, 100, 0, 100, 80], wp: [], sa: [], aufgaben: [], hue: 0, hueAnm: [],
    lzkParticipation: { 4: false },
  };
  const app = {
    faecher: [subject],
    schueler: [{ id: 'a' }],
    notenGewichtung: { [subject]: weights },
    notenMeta: { [subject]: {
      assessmentMode: 'percent',
      colAreas: { lzk: { 0: ' lesen ', 1: 'Lesen', 2: 'Rechtschreibung', 3: 'Lesen', 4: 'Lesen', 5: 'Sprachbetrachtung' } },
      colLabels: { lzk: { 0: 'Leseflüssigkeit', 1: 'Textverständnis' } },
      itemModes: { lzk: { 0: 'points' } },
      maxPoints: { lzk: [20] },
    } },
    noten: { a: { [subject]: { '1': grades } } },
  } as unknown as AppState;
  return { app, weights, grades };
}

test('Teilbereiche ersetzen nur ihren Anteil im allgemeinen LZK-Topf und behalten Nullwerte', () => {
  const { app, grades } = fixture();
  const original = JSON.stringify(grades);
  assert.equal(berechne(app, 'a', subject, '1'), 55.7);
  const explained = explainGradebookWeightImpact(app, 'a', subject, '1');
  assert.equal(explained.total, 55.7);
  assert.deepEqual(explained.rows.map(row => [row.label, row.effectiveWeight]), [
    ['Übrige LZK', 20], ['Lesen', 55], ['Rechtschreibung', 25],
  ]);
  assert.equal(JSON.stringify(grades), original);
});

test('Teilbereiche sind auch bei 0 % für übrige LZK in Punkten und Noten wirksam', () => {
  const { app, weights, grades } = fixture();
  const subjectMeta = app.notenMeta[subject]!;
  weights.lzk = 0;
  weights.lzkAreas[0].weight = 75;
  grades.lzk[0] = 20;
  grades.lzk[1] = 100;
  grades.lzk[3] = 100;
  if (subjectMeta.colAreas?.lzk) delete subjectMeta.colAreas.lzk[2];
  for (const mode of ['points', 'grades'] as const) {
    subjectMeta.assessmentMode = mode;
    subjectMeta.itemModes = { lzk: { ...subjectMeta.itemModes?.lzk, 1: 'percent', 3: 'percent' } };
    assert.equal(berechne(app, 'a', subject, '1'), mode === 'points' ? 100 : 1);
    const explained = explainGradebookWeightImpact(app, 'a', subject, '1');
    assert.equal(explained.rows.find(row => row.label === 'Lesen')?.effectiveWeight, 100);
    assert.equal(explained.rows.find(row => row.label === 'Rechtschreibung')?.categoryValue, null);
  }
});

test('Altstand, Gewichtungsentwurf und Dossier teilen dieselben Teilbereiche', () => {
  const { app, weights } = fixture();
  assert.equal(getWeightDraftSum(weights), 100);
  assert.equal(fillRemainingWeight({ ...weights, lzk: 10 }, 'lzk')?.lzk, 20);
  assert.deepEqual(getLzkAreas(app, subject).map(row => row.area), ['Lesen', 'Rechtschreibung', 'Sprachbetrachtung']);
  const rows = getLzkAreaRows(app, 'a', subject);
  assert.deepEqual(rows.map(row => row.percent), [20, 60, 100, 0, null, 80]);
  assert.match(rows[0].display, /4\/20 P/);
  assert.equal(rows[4].display, 'Nicht teilgenommen');
  delete app.notenGewichtung[subject].lzkAreas;
  app.notenGewichtung[subject].lzk = 100;
  assert.equal(berechne(app, 'a', subject, '1'), 52);
});

test('Klassenauswertung fasst Schreibvarianten zusammen und erhält die konfigurierte Bezeichnung', () => {
  const { app } = fixture();
  const original = JSON.stringify(app);
  const rows = getClassLzkAreaSummary(app, [subject]);
  const reading = rows.filter(row => row.area.toLowerCase() === 'lesen');
  assert.equal(reading.length, 1);
  assert.equal(reading[0].area, 'Lesen');
  assert.equal(reading[0].count, 3);
  assert.ok(Math.abs(reading[0].average! - 80 / 3) < 1e-9);
  assert.equal(JSON.stringify(app), original);
});

test('Teilbereichsauswertung berücksichtigt Notentendenzen ebenso wie die Prozentanzeige', () => {
  const { app } = fixture();
  const meta = app.notenMeta[subject]!;
  meta.assessmentMode = 'grades';
  meta.itemModes = { lzk: { 0: 'grades', 1: 'grades' } };
  const grades = app.noten.a[subject]['1'];
  grades.lzk[0] = '2+';
  grades.lzk[1] = '2-';
  const rows = getLzkAreaRows(app, 'a', subject);
  assert.equal(rows[0].value, 1.75);
  assert.equal(rows[0].percent, 85);
  assert.equal(rows[1].value, 2.25);
  assert.equal(rows[1].percent, 75);
  meta.assessmentMode = 'percent';
  const percentRows = getLzkAreaRows(app, 'a', subject);
  assert.equal(percentRows[0].value, 85);
  assert.equal(percentRows[1].value, 75);
});
