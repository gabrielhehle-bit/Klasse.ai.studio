import TeacherAvatar from './TeacherAvatar';
import { useApp } from '../context/AppContext';
import React, { useState } from 'react';
import {
  CalendarDays,
  CheckCircle2,
  ClipboardList,
  Grid,
  Play,
  StickyNote,
  Users,
  Wallet,
} from 'lucide-react';
import type { DashboardTodayOverviewProps } from './DashboardTodayOverview';
import { getDashboardPrimaryLesson } from '../lib/dashboardDayContext';

export default function DashboardSimpleOverview(p: DashboardTodayOverviewProps) {
  const { app } = useApp();
  const [showAllTasks, setShowAllTasks] = useState(false);
  const dayLabel = p.dayLabel || 'Heute';
  const isPreview = dayLabel !== 'Heute';
  const button = 'inline-flex min-h-11 items-center justify-center px-4 py-2 rounded-lg text-sm font-semibold border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--surface2)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]';
  const todayItems = p.actionItems.filter(item => item.type !== 'task' && item.type !== 'money');
  const personalItems = p.actionItems.filter(item => item.type === 'task' || item.type === 'money');
  const visibleTodayItems = showAllTasks ? todayItems : todayItems.slice(0, 2);
  const visiblePersonalItems = showAllTasks ? personalItems : personalItems.slice(0, 1);
  const visibleItemCount = visibleTodayItems.length + visiblePersonalItems.length;

  const lesson = getDashboardPrimaryLesson(p.todayLessonsList, p.currentLesson, p.nextLesson, isPreview, Boolean(p.freeDayGreeting));
  const lessonLabel = isPreview ? 'Erste Stunde' : p.currentLesson ? 'Jetzt im Unterricht' : 'Nächste Stunde';
  const lessonAction = !isPreview && !p.freeDayGreeting && p.currentLesson ? 'cockpit' : 'wochenplanung';
  const attendanceOpen = !isPreview && p.attendanceRequired && !p.attendanceRecorded;
  const openCount = p.openAttendanceCount;

  const attendanceValue =
    p.privacyMode
      ? '••'
      : p.totalStudents === 0
        ? 'Keine Kinder angelegt'
        : isPreview
          ? 'Noch nicht fällig'
        : !p.attendanceRequired
          ? 'Heute nicht erforderlich'
          : p.attendanceRecorded
            ? `${p.presentCount} / ${p.totalStudents} anwesend`
            : openCount
              ? (openCount === 1 ? '1 Kind noch offen' : `${openCount} Kinder noch offen`)
              : 'Noch nicht geprüft';

  return (
    <section aria-label="Heute" data-dashboard-overview data-dashboard-quality-round="1" data-klassio-design-pilot="v2-heute" className="mx-auto max-w-[90rem] space-y-5 text-[var(--text)] sm:space-y-6">
      {p.freeDayGreeting && (
        <section role="status" aria-label="Wochenende, Ferien oder Feiertag"
          className="rounded-xl border border-[var(--border)] bg-[var(--surface2)] p-4 sm:p-5">
          <p className="text-xs font-semibold tracking-wide text-[var(--text2)]">Eine kleine Auszeit</p>
          <h2 className="mt-2 text-xl font-semibold tracking-tight text-[var(--text)] sm:text-2xl">{p.freeDayGreeting.title}</h2>
          <p className="mt-2 text-sm leading-relaxed text-[var(--text2)]">{p.freeDayGreeting.message}</p>
          <p className="mt-3 text-xs text-[var(--text2)]">Deine Termine und offenen Aufgaben bleiben unten im Blick.</p>
        </section>
      )}
      <header className="flex flex-col gap-4 border-b border-[var(--border)] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <button type="button" onClick={() => p.onNavigate('profil')}
            title="Mein Profil öffnen" aria-label="Profil auf dem Dashboard öffnen"
            className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] lg:hidden">
            <TeacherAvatar app={app} size="sm" />
          </button>
          <div className="min-w-0">
            <p className="text-sm font-medium text-[var(--text2)] lg:sr-only">{p.klasseLabel || 'Deine Klasse'}</p>
            <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--accent-ink)]">Tagesübersicht</p>
            <h1 className="text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">{p.greeting}</h1>
            <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-[var(--text2)]"><CalendarDays size={15} aria-hidden="true" /><span className="font-semibold text-[var(--text)]">{dayLabel === 'Heute' || dayLabel === 'Morgen' ? dayLabel : 'Vorschau'}</span><span>{p.dateLabel}</span></p>
          </div>

        </div>

      </header>

      <section aria-label="Unterricht und Anwesenheit" data-dashboard-day-priority className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[3fr_2fr] lg:gap-4">
        <div className="flex min-w-0 flex-col items-start gap-3 rounded-xl border border-[var(--border)] border-l-4 border-l-[var(--accent)] bg-[var(--surface)] p-4 sm:p-5">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text2)]">
            <CalendarDays size={18} aria-hidden="true" />
            {lesson ? lessonLabel : 'Unterricht'}
          </h2>
          <p data-dashboard-primary-subject className="break-words text-xl font-semibold tracking-tight sm:text-2xl">
            {lesson?.fach || (p.freeDayGreeting ? 'Schulfrei' : !p.todayLessonsList.length ? 'Kein Unterricht eingetragen' : 'Keine weitere Stunde für heute')}
          </p>
          {lesson?.zeit && <p className="text-sm text-[var(--text2)]">{lesson.zeit}</p>}
          {lesson?.thema && !p.privacyMode && <p className="break-words text-sm text-[var(--text2)]">{lesson.thema}</p>}
          {p.currentLesson && p.nextLesson && !isPreview && !p.freeDayGreeting && (
            <p className="text-sm text-[var(--text2)]">Danach: {p.nextLesson.fach}{p.nextLesson.zeit ? ' · ' + p.nextLesson.zeit : ''}</p>
          )}
          <button type="button" onClick={() => p.onNavigate(lessonAction)} className={button + ' mt-auto w-full sm:w-auto ' + (lessonAction === 'cockpit' && !attendanceOpen ? '!border-[var(--accent)] !bg-[var(--accent)] !text-[var(--btn-text)] hover:opacity-90' : '')}>
            {lessonAction === 'cockpit' && <Play size={16} aria-hidden="true" className="mr-2" />}
            {lessonAction === 'cockpit' ? 'Unterricht öffnen' : p.freeDayGreeting ? 'Planung ansehen' : 'Wochenplan öffnen'}
          </button>
        </div>

        <div data-dashboard-attendance-status
          className={`flex min-w-0 flex-col items-start gap-3 rounded-xl border bg-[var(--surface)] p-4 sm:p-5 ${attendanceOpen ? 'border-amber-500' : 'border-[var(--border)]'}`}>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text2)]">
            <Users size={18} aria-hidden="true" />
            Anwesenheit · {dayLabel}
          </h2>
          <p role="status" className="text-xl font-semibold tracking-tight sm:text-2xl">{attendanceValue}</p>
          {isPreview && p.totalStudents > 0 && !p.privacyMode && <p className="text-sm leading-relaxed text-[var(--text2)]">Die Anwesenheit wird am Unterrichtstag erfasst.</p>}
          {!isPreview && !p.privacyMode && p.attendanceRecorded && p.absentCount > 0 && (
            <p className="text-sm text-[var(--text2)]">{p.absentCount} abwesend</p>
          )}
          {!isPreview && (p.attendanceRequired || !p.totalStudents) && (
            <button type="button" data-dashboard-attendance-action
              onClick={() => p.onNavigate(p.totalStudents ? 'anwesenheit' : 'schueler')}
              className={attendanceOpen
                ? 'mt-auto inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--btn-text,#fff)] hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] sm:w-auto'
                : button + ' mt-auto w-full sm:w-auto'}>
              {p.totalStudents === 0 ? 'Kinder hinzufügen' : attendanceOpen ? 'Anwesenheit prüfen' : 'Anwesenheit ansehen'}
            </button>
          )}
        </div>
      </section>

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-5">
        <section
          aria-label="Heutiger Unterricht"
          className="space-y-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5 lg:col-span-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-2 text-base font-semibold">
                <CalendarDays size={20} className="text-[var(--accent)]" />
                Dein Unterricht
              </h2>
            </div>
            <span className="rounded-md bg-[var(--surface2)] px-2.5 py-1 text-xs font-medium text-[var(--text2)]">
              {dayLabel} · {p.freeDayGreeting ? 'Schulfrei' : `${p.todayLessonsList.length} ${p.todayLessonsList.length === 1 ? 'Stunde' : 'Stunden'}`}
            </span>
          </div>

          {p.freeDayGreeting ? (
            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface2)] p-4">
              <p className="text-sm font-semibold text-[var(--text)]">Heute ist kein regulärer Unterricht vorgesehen.</p>
              <p className="mt-1 text-sm text-[var(--text2)]">Dein Stundenplan und deine Planungen bleiben gespeichert.</p>
            </div>
          ) : p.todayLessonsList.length ? (
            <ol className="divide-y divide-[var(--border)]">
              {p.todayLessonsList.map((lesson, index) => (
                <li data-dashboard-day-lesson key={`${lesson.id ?? index}-${index}`}>
                  <button
                    type="button"
                    onClick={() => p.onNavigate('wochenplanung')}
                    className={`min-h-12 w-full rounded-lg border px-3 py-2 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
                      lesson.isCurrent
                        ? 'border-[var(--accent)]/30 bg-[var(--accent-soft)]'
                        : 'border-transparent bg-transparent hover:bg-[var(--surface2)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 sm:grid-cols-[6rem_minmax(0,1fr)] sm:gap-x-3">
                        <p className="py-0.5 whitespace-nowrap text-[11px] font-medium tabular-nums text-[var(--text3)] sm:text-xs">
                          {lesson.zeit || `${lesson.hourNum ?? index + 1}. Stunde`}
                        </p>
                        <p data-dashboard-day-subject className="break-words text-sm font-semibold text-[var(--text)]">
                          {lesson.fach || 'Unterricht'}
                        </p>
                        {lesson.thema && (
                          <p className="col-start-2 mt-1 break-words text-sm text-[var(--text2)]">
                            {p.privacyMode ? 'Thema verborgen' : lesson.thema}
                          </p>
                        )}
                      </div>
                      {lesson.isCurrent && (
                        <span className="shrink-0 rounded-full bg-[var(--accent)] px-2.5 py-1 text-xs font-bold text-white">
                          Jetzt
                        </span>
                      )}
                    </div>
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <div className="rounded-lg border border-dashed border-[var(--border)] bg-[var(--surface2)] p-4">
              <p className="text-sm font-medium text-[var(--text2)]">Für diesen Tag ist noch kein Unterricht eingetragen.</p>
              <p className="mt-1 text-sm text-[var(--text3)]">Du kannst den Tag direkt im Wochenplan ergänzen.</p>
            </div>
          )}

        </section>

        <section
          aria-label="Wichtig und offen"
          className="space-y-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5 lg:col-span-2"
        >
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold">
              <ClipboardList size={20} className="text-amber-600" />
              Offen & im Blick
            </h2>
          </div>

          <div className="space-y-4">
            {visibleTodayItems.length > 0 && (
              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-[var(--text)]">{isPreview ? 'Für diesen Tag' : 'Heute wichtig'}</p>
                  <span className="text-xs font-medium text-[var(--text3)]">{todayItems.length} Hinweise</span>
                </div>
                <ul className="space-y-2">
                  {visibleTodayItems.map(item => (
                    <li key={item.id}>
                      <button
                        type="button"
                        className="min-h-12 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-left text-sm leading-relaxed transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface2)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                        onClick={() => p.onNavigate(item.linkPage || 'orga')}
                      >
                        {item.category && (
                          <span className={item.type === 'birthday'
                            ? 'mb-1 block text-xs font-semibold text-amber-600'
                            : item.urgent
                              ? 'mb-1 block text-xs font-semibold text-rose-600'
                              : 'mb-1 block text-xs font-semibold text-[var(--text3)]'}>
                            {item.category}
                          </span>
                        )}
                        {p.privacyMode ? 'Privater Eintrag – zum Öffnen auswählen' : item.text}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {visiblePersonalItems.length > 0 && (
              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-[var(--text)]">Meine offenen Aufgaben</p>
                  <span className="text-xs font-medium text-[var(--text3)]">
                    {p.openTasksCount} {p.openTasksCount === 1 ? 'Aufgabe' : 'Aufgaben'} · {p.openCollectionsCount} {p.openCollectionsCount === 1 ? 'Sammlung' : 'Sammlungen'}
                  </span>
                </div>
                <ul className="space-y-2">
                  {visiblePersonalItems.map(item => (
                    <li key={item.id}>
                      <button
                        type="button"
                        className="min-h-12 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-left text-sm leading-relaxed transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface2)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                        onClick={() => p.onNavigate(item.linkPage || 'verhalten')}
                      >
                        {item.category && <span className="mb-1 block text-xs font-semibold text-[var(--text3)]">{item.category}</span>}
                        {p.privacyMode ? 'Privater Eintrag – zum Öffnen auswählen' : item.text}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {!visibleItemCount && (
              <div className="flex items-center gap-2 rounded-lg bg-[var(--surface2)] p-3 text-sm font-medium text-[var(--text2)]">
                <CheckCircle2 size={18} className="shrink-0" />
                Keine offenen Hinweise.
              </div>
            )}
          </div>

          {(showAllTasks || p.actionItems.length > visibleItemCount) && (
            <button
              type="button"
              className={button + ' w-full'}
              aria-expanded={showAllTasks}
              onClick={() => setShowAllTasks(value => !value)}
            >
              {showAllTasks ? 'Weniger Hinweise' : `Alle ${p.actionItems.length} Hinweise`}
            </button>
          )}

        </section>
      </div>

      <section aria-label="Schnellzugriff" data-dashboard-quick-actions
        className="flex flex-wrap items-center gap-3 border-t border-[var(--border)] px-1 py-3">
        <h2 className="mr-1 shrink-0 text-xs font-semibold text-[var(--text2)]">Schnellzugriff</h2>
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <button type="button" onClick={() => p.onNavigate('wochenplanung')}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface2)] px-3 text-sm font-semibold text-[var(--text)] transition-colors hover:border-[var(--accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
            <CalendarDays size={17} className="text-[var(--accent)]" />
            Wochenplan
          </button>
          <button type="button" onClick={() => p.onNavigate('verhalten')}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface2)] px-3 text-sm font-semibold text-[var(--text)] transition-colors hover:border-[var(--accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
            <StickyNote size={17} className="text-[var(--accent)]" />
            Notizen
          </button>
          <button type="button" onClick={() => p.onNavigate('orga')}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface2)] px-3 text-sm font-semibold text-[var(--text)] transition-colors hover:border-[var(--accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
            <Wallet size={17} className="text-[var(--accent)]" />
            Organisation
          </button>
          <button type="button" onClick={p.onSimpleModeToggle}
            className="ml-auto inline-flex min-h-11 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm font-semibold text-[var(--text2)] transition-colors hover:border-[var(--accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
            <Grid size={17} />
            Weitere Übersichten & Widgets
          </button>
        </div>
      </section>
    </section>
  );
}
