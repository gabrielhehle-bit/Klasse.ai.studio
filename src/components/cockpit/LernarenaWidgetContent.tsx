import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, Calculator, Check, Star } from 'lucide-react';
import { ARENA_GAMES, ARENA_LEVELS, ARENA_LEVEL_LABELS, arenaGames, enabledArenaGames, nextArenaQuestion, questionKey, ARENA_NUMBER_LIMITS, defaultArenaLimit, normalizeArenaSettings, type ArenaGame, type ArenaLevel, type ArenaQuestion, type ArenaSubject, type LernarenaSettings } from '../../lib/lernarenaModel';

interface Props {
  profile?: LernarenaSettings;
  classGrade?: number;
  onSave: (profile: LernarenaSettings) => void;
  showSettings: boolean;
  onCloseSettings: () => void;
}
function ArenaVisual({ visual }: { visual: NonNullable<ArenaQuestion['visual']> }) {
  if (visual.kind === 'house') return <svg data-arena-house viewBox="0 0 240 160" role="img" aria-label={'Zahlenhaus mit Dachzahl '+visual.total+', Teil '+visual.part+' und fehlendem Teil'} className="w-full min-h-0 flex-1 max-h-[34cqh]">
    <path d="M25 67 L120 5 L215 67 Z" fill="#466eb1"/>
    <rect x="34" y="67" width="172" height="85" rx="4" fill="#e1ebfb" stroke="#466eb1" strokeWidth="2"/>
    <path d="M120 67V152" stroke="#466eb1" strokeWidth="2"/>
    <g fontSize="33" fontWeight="bold" textAnchor="middle"><text x="120" y="58" fill="white">{visual.total}</text><text x="77" y="122" fill="#233952">{visual.part}</text><text x="163" y="122" fill="#233952">?</text></g>
  </svg>;
  return <svg viewBox="0 0 330 76" role="img" aria-label={visual.operation==='plus'?'Zwei Plättchengruppen':'Plättchen mit durchgestrichenen Plättchen'} className="w-full min-h-0 flex-1 max-h-[17cqh]">
    {Array.from({length:10},(_,i)=>{const x=17+i*32+(i>=5?8:0), filled=i<visual.total, crossed=visual.operation==='minus'&&i>=visual.total-visual.part&&filled;return <g key={i}><rect x={x-14} y="14" width="28" height="42" rx="4" fill="none" stroke="#94a3b8"/>{filled&&<circle cx={x} cy="35" r="10" fill={visual.operation==='plus'&&i>=visual.part?'#e98a43':'#3976ba'}/>} {crossed&&<path d={'M'+(x-10)+' 25 L'+(x+10)+' 45 M'+(x+10)+' 25 L'+(x-10)+' 45'} stroke="#a51f33" strokeWidth="3"/>}</g>})}
  </svg>;
}
const button = 'min-h-11 rounded-xl border border-current/20 px-3 py-2 font-semibold transition-colors hover:bg-current/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2';
export default function LernarenaWidgetContent({ profile, classGrade, onSave, showSettings, onCloseSettings }: Props) {
  const config = normalizeArenaSettings(profile, classGrade);
  const [draft, setDraft] = useState(config);
  const [subject, setSubject] = useState<ArenaSubject | null>(null);
  const [game, setGame] = useState<ArenaGame | null>(null);
  const [level, setLevel] = useState<ArenaLevel>(1);
  const [question, setQuestion] = useState<ArenaQuestion | null>(null);
  const [done, setDone] = useState(0);
  const [stars, setStars] = useState(0);
  const [wrong, setWrong] = useState<string[]>([]);
  const [solved, setSolved] = useState(false);
  const [hint, setHint] = useState(false);
  const [finished, setFinished] = useState(false);
  const [setupDismissed, setSetupDismissed] = useState(false);
  const seen = useRef<string[]>([]);
  const answered = useRef(false);
  const wrongRef = useRef<string[]>([]);
  const advancing = useRef(false);
  const [firstTry,setFirstTry] = useState(0);
  const [setupPage,setSetupPage]=useState(0);
  useEffect(() => { if (showSettings) { setDraft(normalizeArenaSettings(profile, classGrade)); setSetupPage(0); } }, [showSettings, profile, classGrade]);
  const configKey = JSON.stringify(config);
  useEffect(() => { setSubject(null); setGame(null); setQuestion(null); setFinished(false); }, [configKey]);
  function home() { setSubject(null); setGame(null); setQuestion(null); setFinished(false); }
  function newQuestion(g:ArenaGame,l:ArenaLevel) {
    const q=nextArenaQuestion(g,l,config,seen.current);
    seen.current.push(questionKey(q)); answered.current=false; wrongRef.current=[]; advancing.current=false; setQuestion(q);
  }
  function start(g: ArenaGame, l: ArenaLevel) {
    setGame(g); setLevel(l); setDone(0); setStars(0); setFinished(false);
    setWrong([]); setSolved(false); setHint(false); seen.current=[]; setFirstTry(0); newQuestion(g,l);
  }
  function next() {
    if (!game || !solved || !answered.current || advancing.current) return;
    advancing.current=true;
    if (done + 1 >= config.rounds) { setFinished(true); return; }
    setDone(n => n + 1); setWrong([]); setSolved(false); setHint(false); newQuestion(game,level);
  }
  function answer(value: string) {
    if (!question || solved || answered.current || wrongRef.current.includes(value)) return;
    if (value === question.answer) { answered.current=true; setSolved(true); setStars(s => s + 1); if(!wrongRef.current.length) setFirstTry(n=>n+1); }
    else { wrongRef.current=[...wrongRef.current,value]; setWrong(wrongRef.current); }
  }
  const title = 'text-[clamp(1rem,4cqh,2.4rem)] font-bold leading-tight';
  const bigText = 'text-[clamp(1.2rem,7cqh,4rem)] leading-tight font-bold';
  if (showSettings || (!profile && !setupDismissed)) return <section data-arena-setup aria-label="Lernarena einrichten" className="h-full min-h-0 flex flex-col gap-2 p-2 overflow-hidden" style={{containerType:'size'}}>
    <h2 className={title}>Lernarena einmal einrichten</h2>
    <p className="text-sm opacity-80">Diese Einstellungen bleiben für die Klasse gespeichert – auch auf anderen Tafelseiten.</p>
    <div className="flex items-center justify-between shrink-0"><span className="text-sm font-bold">{setupPage===0?"1/2 · Grundlagen":"2/2 · Spiele freigeben"}</span><button className={button} onClick={()=>setSetupPage(p=>1-p)}>{setupPage===0?"Spiele auswählen":"Grundlagen"}</button></div>
    {setupPage===0?<div className="grid grid-cols-2 gap-2 flex-1 min-h-0 content-center">
      <label className="font-semibold">Schulstufe<select className={button+' block w-full bg-transparent'} value={draft.grade} onChange={e=>{const grade=Number(e.target.value) as LernarenaSettings['grade'];setDraft({...draft,grade,numberLimit:defaultArenaLimit(grade)});}}>{[1,2,3,4].map(g=><option key={g} value={g}>{g}. Klasse</option>)}</select></label>
      <label className="font-semibold">Aufgaben pro Runde<select className={button+' block w-full bg-transparent'} value={draft.rounds} onChange={e=>setDraft({...draft,rounds:Number(e.target.value) as LernarenaSettings['rounds']})}>{[5,10,15].map(n=><option key={n}>{n}</option>)}</select></label>
      <label className="font-semibold">Zahlenraum bis<select className={button+' block w-full bg-transparent'} value={draft.numberLimit} onChange={e=>setDraft({...draft,numberLimit:Number(e.target.value)})}>{ARENA_NUMBER_LIMITS[draft.grade].map(n=><option key={n}>{n}</option>)}</select></label>
      {draft.grade===1 && <label className="col-span-2 font-semibold">Bereits gelernte Buchstaben (mindestens drei)<input className={button+' block w-full bg-transparent'} value={draft.letters} maxLength={29} onChange={e=>setDraft({...draft,letters:e.target.value.toUpperCase()})}/></label>}
      <label className="col-span-2 flex items-center gap-2 min-h-11"><input type="checkbox" checked={draft.celebration} onChange={e=>setDraft({...draft,celebration:e.target.checked})}/> Sterne anzeigen</label>
    </div>:<div className="grid grid-cols-2 gap-2 flex-1 min-h-0">{(['mathe','deutsch'] as const).map(s=><div key={s} className="min-w-0 flex flex-col gap-1"><h3 className="font-bold">{s==='mathe'?'Mathematik':'Deutsch'}</h3>{arenaGames(draft.grade,s,draft.letters).map(g=><label key={g} className="flex items-center gap-2 min-h-11 rounded-lg border border-current/15 px-2 text-sm"><input type="checkbox" checked={draft.enabledGames.includes(g)} onChange={e=>setDraft({...draft,enabledGames:e.target.checked?[...draft.enabledGames,g]:draft.enabledGames.filter(x=>x!==g)})}/>{ARENA_GAMES[g].title}</label>)}</div>)}</div>}
    <div className="flex gap-2 justify-end"><button className={button} onClick={()=>{setSetupDismissed(true);onCloseSettings();}}>Abbrechen</button><button className={button+' bg-accent text-white'} disabled={draft.grade===1&&new Set(draft.letters.toUpperCase().replace(/[^A-ZÄÖÜ]/g,'')).size<3} onClick={()=>{onSave(normalizeArenaSettings(draft,classGrade));home();onCloseSettings();}}>Speichern & starten</button></div>
  </section>;
  return <section data-practice-root="lernarena" aria-label="Lernarena" className="h-full min-h-0 min-w-0 flex flex-col gap-2 p-2 overflow-hidden" style={{containerType:'size'}}>
    <header className="flex items-center justify-between gap-2 shrink-0">
      <button className={button} aria-label="Zurück" disabled={!subject} onClick={()=>game?(setGame(null),setQuestion(null),setFinished(false)):home()}><ArrowLeft size={20}/></button>
      <h2 className={title}>{game?ARENA_GAMES[game].title:subject==='mathe'?'Mathematik':subject==='deutsch'?'Deutsch':'Lernarena'}</h2>
      <span data-arena-grade className="text-sm font-bold">{config.grade}. Klasse</span>
    </header>
    {!subject ? <div className="grid grid-cols-2 gap-3 flex-1 min-h-0">
      {([{id:'mathe',label:'Mathematik',Icon:Calculator},{id:'deutsch',label:'Deutsch',Icon:BookOpen}] as const).map(s=><button key={s.id} className={button+' flex flex-col items-center justify-center gap-3 rounded-2xl '+(s.id==='mathe'?'bg-blue-500/10':'bg-emerald-500/10')} onClick={()=>setSubject(s.id)}><s.Icon className="w-[clamp(2rem,15cqh,6rem)] h-[clamp(2rem,15cqh,6rem)]"/><span className={title}>{s.label}</span></button>)}
    </div> : !game ? <div className="grid grid-rows-3 gap-2 flex-1 min-h-0">
      {enabledArenaGames(config,subject).length===0&&<p className="col-span-full self-center text-center font-semibold">Für dieses Fach sind noch keine Spiele freigegeben.</p>}
      {enabledArenaGames(config,subject).map(g=><article key={g} className="rounded-2xl border border-current/20 grid grid-cols-[1fr_1.5fr] items-center gap-2 p-2 min-h-0">
        <h3 className="font-bold text-[clamp(1rem,3.8cqh,2rem)] leading-tight"><span aria-hidden="true">{ARENA_GAMES[g].icon} </span>{ARENA_GAMES[g].title}</h3>
        <div className="grid grid-cols-3 gap-1">{ARENA_LEVELS.map(l=><button key={l} aria-label={ARENA_GAMES[g].title+' – '+ARENA_LEVEL_LABELS[l-1]} className={button+' text-[clamp(.75rem,2.5cqh,1.3rem)] '+(['bg-emerald-500/10','bg-amber-500/10','bg-indigo-500/10'][l-1])} onClick={()=>start(g,l)}>{ARENA_LEVEL_LABELS[l-1]}</button>)}</div>
      </article>)}
    </div> : finished ? <div className="flex flex-col items-center justify-center flex-1 gap-3 min-h-0" role="status"><Star className="text-amber-500 w-16 h-16"/><h3 className={bigText}>Runde geschafft!</h3><p className={title}>{stars} von {config.rounds} Aufgaben gelöst</p><p className="text-center">{firstTry} davon beim ersten Versuch.</p><div className="flex gap-2"><button className={button} onClick={()=>{setGame(null);setFinished(false);}}>Andere Spiele</button><button className={button} onClick={()=>start(game,level)}>Noch einmal</button></div></div> : question && <div className="flex flex-col flex-1 min-h-0 gap-2">
      <div className="flex justify-between items-center text-sm font-bold"><span>{ARENA_LEVEL_LABELS[level-1]} · {done+1}/{config.rounds}</span>{config.celebration&&<span data-arena-stars className="flex items-center gap-1"><Star className="text-amber-500" size={18}/>{stars}</span>}</div>
      <div className="rounded-2xl border border-current/15 flex flex-col items-center justify-center text-center flex-1 min-h-0 p-2 gap-2"><h3 className={title}>{question.prompt}</h3>{question.visual&&<ArenaVisual visual={question.visual}/>} {question.display&&question.visual?.kind!=='house'&&<div className={question.visual?'text-[clamp(1rem,4cqh,2.4rem)] font-bold':bigText} style={{overflowWrap:'anywhere'}}>{question.display}</div>}</div>
      <div className="grid grid-cols-3 gap-2 shrink-0">{question.choices.map(value=><button key={value} data-arena-choice={value} disabled={solved||wrong.includes(value)} onClick={()=>answer(value)} className={button+' min-h-[clamp(44px,11cqh,100px)] text-[clamp(1rem,4cqh,2.1rem)] leading-tight break-words '+(solved&&value===question.answer?'bg-emerald-500/20 border-emerald-500':wrong.includes(value)?'opacity-50 bg-rose-500/10':'')}>{value}</button>)}</div>
      <div className="min-h-11 text-center flex items-center justify-center font-semibold" role="status" data-arena-feedback>{solved?<span className="text-emerald-600 flex items-center gap-2"><Check size={24}/>{config.celebration?'Richtig! Ein Stern für euch.':'Richtig!'}</span>:hint?question.hint:wrong.length?'Versuche es noch einmal.':' '}</div>
      <div className="flex justify-between shrink-0"><button className={button} onClick={()=>setHint(v=>!v)} disabled={solved}>Tipp</button><button className={button+' flex items-center gap-2'} disabled={!solved} onClick={next}>{done+1===config.rounds?'Abschluss':'Weiter'}<ArrowRight size={20}/></button></div>
    </div>}
  </section>;
}
