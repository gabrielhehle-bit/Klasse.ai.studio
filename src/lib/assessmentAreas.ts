import type { AppState } from '../types';
import { getAssessmentItemMode, getMixedAssessmentGrade, getNormalizedAssessmentPercent, getAssessmentMode, getMaxPoints, parseAssessmentInput } from './GradeUtils';
import { countsInClassAverage } from './classAveragePolicy';
import { cleanLzkArea, getLzkAreas, lzkAreaKey } from './lzkAreas';

export function getLzkAreaRows(app: AppState, studentId: string, subject?: string, semester = '1') {
  return Object.entries(app.notenMeta || {}).flatMap(([fach, meta]) => {
    if (subject && fach !== subject) return [];
    const data = app.noten?.[studentId]?.[fach]?.[semester];
    const mode = getAssessmentMode(app, fach);
    return Object.entries(meta.colAreas?.lzk || {}).flatMap(([key, area]) => {
      const name = cleanLzkArea(area);
      const index = Number(key);
      if (!name || !Number.isSafeInteger(index) || index < 0) return [];
      const max = getMaxPoints(app, fach, 'lzk', index);
      const itemMode = getAssessmentItemMode(app, fach, 'lzk', index);
      const raw = data?.lzk?.[index];
      const participates = data?.lzkParticipation?.[index] !== false;
      const parsed = parseAssessmentInput(String(raw ?? ''), itemMode, max);
      const numeric = parsed.valid && typeof parsed.value === 'number' ? parsed.value :
        parsed.valid && itemMode === 'grades' && typeof parsed.value === 'string' && /^[1-5][+-]$/.test(parsed.value) ? Number(parsed.value[0]) : null;
      const value = participates && numeric !== null
        ? (mode === 'grades'
          ? getMixedAssessmentGrade(parsed.value, itemMode, max)
          : getNormalizedAssessmentPercent(parsed.value, itemMode, max))
        : null;
      const itemPercent = numeric === null ? null : getNormalizedAssessmentPercent(numeric, itemMode, max);
      return [{ fach, area: name, index, label: meta.colLabels?.lzk?.[index] || `LZK ${index + 1}`, date: meta.colDates?.lzk?.[index] || '', mode: itemMode, value, percent: participates && parsed.valid ? getNormalizedAssessmentPercent(parsed.value, itemMode, max) : null,
        display: !participates ? 'Nicht teilgenommen' : numeric === null ? 'Noch nicht bewertet' : itemMode === 'points' ? `${numeric}/${max} P · ${itemPercent?.toLocaleString('de-AT', { maximumFractionDigits: 1 })} %` : itemMode === 'percent' ? `${numeric} %` : `Note ${raw}` }];
    });
  });
}

export function getClassLzkAreaSummary(app: AppState, subjects: string[], semester = '1') {
  return subjects.flatMap(subject => {
    const rows = app.schueler.filter(student => countsInClassAverage(app, student, subject)).flatMap(student => getLzkAreaRows(app, student.id, subject, semester));
    const groups = new Map<string, { area: string; values: number[] }>();
    const labels = new Map(getLzkAreas(app, subject).map(row => [lzkAreaKey(row.area), row.area]));
    for (const row of rows) {
      const key = lzkAreaKey(row.area);
      const group = groups.get(key) ?? { area: labels.get(key) ?? row.area, values: [] };
      if (row.value !== null) group.values.push(row.value);
      groups.set(key, group);
    }
    return [...groups.values()].map(({ area, values }) => ({
      subject, area, count: values.length, mode: getAssessmentMode(app, subject),
      average: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    }));
  });
}
