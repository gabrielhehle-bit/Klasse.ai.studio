import type { AppState } from '../types';
import { getAssessmentItemMode, getMixedAssessmentGrade, getNormalizedAssessmentPercent, getAssessmentMode, getMaxPoints, parseAssessmentInput } from './GradeUtils';
import { countsInClassAverage } from './classAveragePolicy';
import { cleanLzkArea } from './lzkAreas';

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
          ? getMixedAssessmentGrade(numeric, itemMode, max)
          : getNormalizedAssessmentPercent(numeric, itemMode, max))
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
    return [...new Set(rows.map(row => row.area))].map(area => {
      const assessed = rows.filter(row => row.area === area && row.value !== null);
      return { subject, area, count: assessed.length, mode: getAssessmentMode(app, subject), average: assessed.length ? assessed.reduce((sum, row) => sum + row.value!, 0) / assessed.length : null };
    });
  });
}
