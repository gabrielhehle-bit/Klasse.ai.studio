import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_COVER_CHECKLIST, getCoverDates, getCoverLesson, getCoverWeeklyEntry, isCoverDateInSchoolYear } from './coverHandover';
import { getKW } from './utils';

test('default handover checklist has no items pre-confirmed and no public health sheet', () => {
  assert.ok(DEFAULT_COVER_CHECKLIST.length > 0);
  assert.ok(DEFAULT_COVER_CHECKLIST.every(item => !item.checked));
  assert.ok(DEFAULT_COVER_CHECKLIST.every(item => !item.text.includes('sichtbar am Lehrertisch')));
});

test('handover period accepts an exact local day without UTC drift', () => {
  const days = getCoverDates({
    rangeMode: 'single', singleDate: '2026-09-19',
    startDate: '', endDate: '', weekDate: '',
  });
  assert.equal(days.length, 1);
  assert.equal(days[0].getDate(), 19);
  assert.equal(days[0].getDay(), 6);
  assert.equal(getCoverDates({ rangeMode: 'single', singleDate: '2026-02-30', startDate: '', endDate: '', weekDate: '' }).length, 0);
});

test('handover week starts on Monday even for a Saturday selection', () => {
  const days = getCoverDates({
    rangeMode: 'week', singleDate: '', startDate: '', endDate: '', weekDate: '2026-09-19',
  });
  assert.deepEqual(days.map(d => d.getDay()), [1, 2, 3, 4, 5]);
  assert.deepEqual(days.map(d => d.getDate()), [14, 15, 16, 17, 18]);
});

test('handover range skips weekends, validates reversed dates and never emits more than 14 days', () => {
  const input = { rangeMode: 'multi' as const, singleDate: '', weekDate: '', startDate: '2026-09-18', endDate: '2026-09-23' };
  assert.deepEqual(getCoverDates(input).map(d => d.getDay()), [5, 1, 2, 3]);
  assert.equal(getCoverDates({ ...input, endDate: '2026-09-17' }).length, 0);
  assert.equal(getCoverDates({ ...input, endDate: '2026-12-31' }).length, 14);
});

test('handover reads the selected day and exact 1-indexed lesson slot from the weekly plan', () => {
  const date = new Date(2026, 8, 16, 12);
  const app = {
    wochenplanung: {
      [getKW(date)]: {
        Mittwoch: { 0: { fach: 'Mathematik', thema: 'Zehnerübergang', material: 'AB 1', hausuebung: 'S. 4' }, 1: { thema: 'Lesen' } },
        Donnerstag: { 0: { fach: 'Falscher Tag', thema: 'Nicht verwenden' } },
      },
    },
    stammplan: { Mittwoch: { 2: 'Deutsch' } },
  } as any;
  assert.deepEqual(getCoverLesson(app, date, 1), {
    fach: 'Mathematik', thema: 'Zehnerübergang', material: 'AB 1', hausuebung: 'S. 4',
  });
  assert.equal(getCoverLesson(app, date, 2).fach, 'Deutsch');
  assert.equal(getCoverLesson(app, date, 2).thema, 'Lesen');
  assert.equal(getCoverLesson(app, date, 3).fach, '');
});

test('handover reads legacy numeric weekday slots and prefers the named slot on duplicates without mutation', () => {
  const date = new Date(2026, 11, 9, 12);
  const app = {
    schuljahr: '2026/27', bundesland: 'VBG',
    wochenplanung: { [getKW(date)]: {
      '2': { 0: {fach:'Deutsch',thema:'Altbestand',material:'Heft'}, 1: {fach:'Deutsch',thema:'Doppelt'}, 2: {fach:'Musik',thema:'Dritte Stunde'} },
      Mittwoch: { 1: {fach:'Mathematik',thema:'Aktuell'} },
      Donnerstag: {0:{fach:'Falscher Tag',thema:'Nicht anzeigen'}},
    } },
    stammplan: { Mittwoch: {1:'Sachunterricht'} },
  } as any;
  const before = structuredClone(app);
  assert.equal(getCoverLesson(app,date,1).thema,'Altbestand');
  assert.equal(getCoverLesson(app,date,1).fach,'Deutsch');
  assert.equal(getCoverLesson(app,date,2).thema,'Aktuell');
  assert.equal(getCoverLesson(app,date,3).thema,'Dritte Stunde');
  assert.equal(getCoverWeeklyEntry(app,date,0),undefined);
  assert.equal(getCoverWeeklyEntry(app,date,11),undefined);
  assert.deepEqual(app,before);
});

test('handover never imports a matching KW from the wrong school year', () => {
  const date = new Date(2026, 11, 9, 12);
  const old = new Date(2025, 11, 10, 12);
  const future = new Date(2027, 11, 15, 12);
  const january = new Date(2027, 0, 4, 12);
  const app = {
    schuljahr: '2026/27', bundesland:'VBG',
    wochenplanung:{[getKW(date)]:{Mittwoch:{0:{fach:'Deutsch',thema:'KW50'}}},1:{Montag:{0:{fach:'Musik',thema:'Neues Jahr'}}}},
    stammplan:{Mittwoch:{1:'Deutsch'}},
  } as any;
  assert.equal(getKW(old),getKW(date));
  assert.equal(isCoverDateInSchoolYear(app,date),true);
  assert.equal(isCoverDateInSchoolYear(app,old),false);
  assert.equal(isCoverDateInSchoolYear(app,future),false);
  assert.equal(getCoverLesson(app,old,1).thema,'');
  assert.equal(getCoverLesson(app,old,1).fach,'');
  assert.equal(getCoverWeeklyEntry(app,old,1),undefined);
  assert.equal(getCoverLesson(app,date,1).thema,'KW50');
  assert.equal(getCoverLesson(app,january,1).thema,'Neues Jahr');
  assert.equal(isCoverDateInSchoolYear(app,new Date(2027,0,1,12)),true);
});
