import type { AppState, VertretungsVorbereitung } from '../types';
import { getKW, getSchulstartKW, getStartYear, kwToMonday } from './utils';
import { MAX_LESSON_SLOTS } from '../constants';
import { toLocalDateInputValue } from './handoverUtils';

export const DEFAULT_COVER_CHECKLIST = [
  { id: 'room', text: 'Raum und Zutritt mit der Schulleitung geklärt', checked: false },
  { id: 'material', text: 'Materialien und Arbeitsaufträge bereitgestellt', checked: false },
  { id: 'duty', text: 'Aufsichten, Pausen und organisatorische Hinweise geprüft', checked: false },
  { id: 'contacts', text: 'Notfallkontakte nur berechtigten Personen sicher zugänglich gemacht', checked: false },
];

export function getCoverDates(draft: Pick<VertretungsVorbereitung, 'rangeMode' | 'singleDate' | 'startDate' | 'endDate' | 'weekDate'>): Date[] {
  const parse = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const date = new Date(value + 'T12:00:00');
    return !Number.isNaN(date.getTime()) && toLocalDateInputValue(date) === value ? date : null;
  };
  if (draft.rangeMode === 'single') {
    const date = parse(draft.singleDate);
    return date ? [date] : [];
  }
  if (draft.rangeMode === 'week') {
    const date = parse(draft.weekDate);
    if (!date) return [];
    const monday = new Date(date);
    monday.setDate(date.getDate() - ((date.getDay() + 6) % 7));
    return Array.from({ length: 5 }, (_, index) => {
      const day = new Date(monday);
      day.setDate(monday.getDate() + index);
      return day;
    });
  }
  const from = parse(draft.startDate);
  const to = parse(draft.endDate);
  if (!from || !to || to < from) return [];
  const days: Date[] = [];
  for (const current = new Date(from); current <= to && days.length < 14; current.setDate(current.getDate() + 1)) {
    if (current.getDay() !== 0 && current.getDay() !== 6) days.push(new Date(current));
  }
  return days;
}

const WEEKDAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
type CoverPlanSource = Pick<AppState, 'wochenplanung' | 'stammplan'> & Partial<Pick<AppState, 'schuljahr' | 'bundesland'>>;

/** Use exactly the week range offered by buildSchoolYearWeekList. The stored
 * weekly plan only has KW keys, so a date from another school year must not
 * accidentally import a lesson with the same week number.
 */
export function isCoverDateInSchoolYear(app: Partial<Pick<AppState, 'schuljahr' | 'bundesland'>>, date: Date): boolean {
  if (!Number.isFinite(date.getTime())) return false;
  if (!app.schuljahr) return true;
  const startYear = getStartYear(app.schuljahr);
  const firstMonday = kwToMonday(getSchulstartKW(app.schuljahr, app.bundesland), startYear);
  const monday = new Date(date);
  monday.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  monday.setHours(12, 0, 0, 0);
  firstMonday.setHours(12, 0, 0, 0);
  return monday >= firstMonday && monday < new Date(startYear + 1, 7, 1, 12);
}

export function getCoverWeeklyEntry(app: CoverPlanSource, date: Date, hour: number) {
  if (!isCoverDateInSchoolYear(app, date) || !Number.isInteger(hour) || hour < 1 || hour > MAX_LESSON_SLOTS) return undefined;
  const day = date.getDay();
  if (day < 1 || day > 5) return undefined;
  const week = app.wochenplanung?.[getKW(date)];
  const named = week?.[WEEKDAYS[day]];
  const numeric = week?.[String(day - 1)];
  // Same precedence as the planning overview: named slot wins; a legacy
  // numeric day may supply other slots that do not exist in the named day.
  return Object.prototype.hasOwnProperty.call(named || {}, hour - 1)
    ? named?.[hour - 1] : numeric?.[hour - 1];
}

export function getCoverLesson(app: CoverPlanSource, date: Date, hour: number) {
  if (!isCoverDateInSchoolYear(app, date) || !Number.isInteger(hour) || hour < 1 || hour > MAX_LESSON_SLOTS) {
    return { fach: '', thema: '', material: '', hausuebung: '' };
  }
  const weekday = WEEKDAYS[date.getDay()];
  const entry: any = getCoverWeeklyEntry(app, date, hour) || {};
  return {
    fach: String(entry.fach || app.stammplan?.[weekday]?.[hour] || ''),
    thema: String(entry.thema || entry.inhalt || ''),
    material: String(entry.material || ''),
    hausuebung: String(entry.hausuebung || entry.housework || ''),
  };
}