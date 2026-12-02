export type ArenaGrade = 1 | 2 | 3 | 4;
export type ArenaLevel = 1 | 2 | 3;
export type ArenaSubject = 'mathe' | 'deutsch';
export type ArenaGame = 'number' | 'calculate' | 'parts' | 'multiply' | 'letters' | 'syllables' | 'words' | 'grammar' | 'spelling' | 'sentences';
export interface LernarenaSettings { grade: ArenaGrade; rounds: 5 | 10 | 15; letters: string; celebration: boolean; numberLimit: number; enabledGames: ArenaGame[] }
export interface ArenaQuestion { prompt: string; display: string; choices: string[]; answer: string; hint: string; visual?: { kind: 'house'; total: number; part: number } | { kind: 'dots'; total: number; part: number; operation: 'plus' | 'minus' } }
export const ARENA_LEVELS = [1, 2, 3] as const;
export const ARENA_LEVEL_LABELS = ['Leicht', 'Mittel', 'Schwer'] as const;
export const ARENA_GAMES: Record<ArenaGame, { title: string; icon: string; subject: ArenaSubject }> = {
  number: { title: 'Zahlendetektive', icon: '🔢', subject: 'mathe' },
  calculate: { title: 'Rechenmeister', icon: '🧮', subject: 'mathe' },
  parts: { title: 'Zahlen zerlegen', icon: '🏠', subject: 'mathe' },
  multiply: { title: 'Mal und Geteilt', icon: '✖', subject: 'mathe' },
  letters: { title: 'Buchstabendetektive', icon: '🔎', subject: 'deutsch' },
  syllables: { title: 'Silbenwerkstatt', icon: '🔤', subject: 'deutsch' },
  words: { title: 'Wörter entdecken', icon: '📖', subject: 'deutsch' },
  grammar: { title: 'Wortarten', icon: '🧩', subject: 'deutsch' },
  spelling: { title: 'Rechtschreibprofis', icon: '✏', subject: 'deutsch' },
  sentences: { title: 'Satzwerkstatt', icon: '💬', subject: 'deutsch' },
};
export const ARENA_NUMBER_LIMITS: Record<ArenaGrade, readonly number[]> = {1:[5,10,20],2:[20,50,100],3:[100,500,1000],4:[1000,10000,100000,1000000]};
export const defaultArenaLimit = (grade: ArenaGrade) => ARENA_NUMBER_LIMITS[grade][1];
export function normalizeArenaSettings(raw: unknown, classGrade: unknown = 1): LernarenaSettings {
  const x = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const grade = Number(x.grade ?? classGrade);
  const rounds = Number(x.rounds);
  const letters = [...new Set(String(x.letters ?? 'AMISTOU').toUpperCase().replace(/[^A-ZÄÖÜ]/g, ''))].join('');
  const normalizedGrade = ([1, 2, 3, 4].includes(grade) ? grade : 1) as ArenaGrade;
  const allowed = ARENA_NUMBER_LIMITS[normalizedGrade];
  const limit = Number(x.numberLimit);
  const numberLimit = allowed.includes(limit) ? limit : defaultArenaLimit(normalizedGrade);
  const enabledGames = Array.isArray(x.enabledGames) ? Object.keys(ARENA_GAMES).filter(k => (x.enabledGames as unknown[]).includes(k)) as ArenaGame[] : Object.keys(ARENA_GAMES) as ArenaGame[];
  return { grade: normalizedGrade, numberLimit, enabledGames, rounds: ([5, 10, 15].includes(rounds) ? rounds : 10) as LernarenaSettings['rounds'], letters: letters.length >= 3 ? letters : 'AMISTOU', celebration: x.celebration !== false };
}
const knownWords = ['Auto','Maus','Oma','Mama','Tom','Tim','Susi','Mimi','Ast','Timo','Tina','Omi','Tasse','Sonne','Rose','Nase','Hase','Haus','Baum','Lama','Salat','Kino','Limo','Eis','Reis','Brot','Boot','Tor','Tat','Rat','Mus','Mut','Opa'];
function availableWords(letters: string): string[] { return knownWords.filter(w => [...w.toUpperCase()].every(c => letters.includes(c))); }
export function arenaGames(grade: ArenaGrade, subject: ArenaSubject, letters = 'AMISTOU'): ArenaGame[] {
  if (subject === 'mathe') return grade === 1 ? ['number', 'calculate', 'parts'] : ['number', 'calculate', 'multiply'];
  if (grade !== 1) return ['grammar', 'spelling', 'sentences'];
  const games: ArenaGame[] = ['letters'];
  if ([...letters].filter(c => !'AEIOUÄÖÜ'.includes(c)).length >= 3 && [...letters].some(c => 'AEIOUÄÖÜ'.includes(c))) games.push('syllables');
  if (new Set(availableWords(letters).map(w => w[0])).size >= 3) games.push('words');
  return games;
}
const ranges: Record<ArenaGrade, readonly [number, number, number]> = { 1: [5, 10, 20], 2: [20, 50, 100], 3: [100, 500, 1000], 4: [1000, 10000, 1000000] };
export const arenaRange = (grade: ArenaGrade, level: ArenaLevel) => ranges[grade][level - 1];
function shuffle<T>(values: readonly T[], random: () => number): T[] {
  const a = [...values];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function question(prompt: string, display: string, answer: string, distractors: string[], hint: string, random: () => number): ArenaQuestion {
  const other = shuffle([...new Set(distractors)].filter(v => v !== answer), random).slice(0, 2);
  if (other.length !== 2) throw new Error('Nicht genügend eindeutige Antwortmöglichkeiten');
  return { prompt, display, answer, choices: shuffle([answer, ...other], random), hint };
}
type TextTask = [string, string, string, string, string];
const spelling: Record<2 | 3 | 4, TextTask[][]> = {
  2: [[['Wie schreibt man das Wort?', '🐱', 'Katze', 'Kaze', 'Kattze'], ['Wie schreibt man das Wort?', '🐟', 'Fisch', 'Fis', 'Fiesch']], [['Welches Wort ist richtig geschrieben?', '', 'Schule', 'Schuhle', 'Schulle'], ['Welches Wort ist richtig geschrieben?', '', 'Ball', 'Bal', 'Bahl']], [['Welches Wort ist richtig geschrieben?', '', 'Mutter', 'Muter', 'Muhtter'], ['Welches Wort ist richtig geschrieben?', '', 'Wasser', 'Waser', 'Wassser']]],
  3: [[['Welches Wort ist richtig geschrieben?', '', 'Blume', 'Bluhme', 'Blumme'], ['Welches Wort ist richtig geschrieben?', '', 'kommen', 'komen', 'kohmen']], [['Welches Wort ist richtig geschrieben?', '', 'fahren', 'faren', 'fahrren'], ['Welches Wort ist richtig geschrieben?', '', 'spielen', 'spilen', 'spihlen']], [['Welches Wort ist richtig geschrieben?', '', 'Schmetterling', 'Schmeterling', 'Schmetterlieng'], ['Welches Wort ist richtig geschrieben?', '', 'Frühstück', 'Früstük', 'Frühstük']]],
  4: [[['Welches Wort ist richtig geschrieben?', '', 'Schlüssel', 'Schlüsel', 'Schlüßel'], ['Welches Wort ist richtig geschrieben?', '', 'Straße', 'Strase', 'Strahße']], [['Welches Wort ist richtig geschrieben?', '', 'plötzlich', 'plözlich', 'plötzlig'], ['Welches Wort ist richtig geschrieben?', '', 'nämlich', 'nähmlich', 'nämlichh']], [['Welches Wort ist richtig geschrieben?', '', 'Rhythmus', 'Rythmus', 'Rhytmus'], ['Welches Wort ist richtig geschrieben?', '', 'wahrscheinlich', 'warscheinlich', 'wahr scheinlich']]],
};
// Curated additional spelling sets: each distractor is a misspelling of the intended word.
const extraSpelling: Record<2 | 3 | 4, [string,string,string][][]> = {
  2: [[['Hund','Hunt','Hundd'],['Tisch','Tich','Tiesch'],['Apfel','Affel','Apfell'],['Nase','Naase','Nahse']], [['Puppe','Pupe','Puphe'],['Sonne','Sone','Sohnne'],['Zimmer','Zimer','Zihmmer'],['Tasse','Tase','Tahse']], [['Löffel','Löfel','Löhffel'],['Sommer','Somer','Sohmmer'],['Koffer','Kofer','Kohffer'],['Brille','Brile','Brielle']]],
  3: [[['Biene','Bienee','Biehne'],['Wiese','Wiiese','Wiehse'],['Riese','Rise','Riehse'],['Liebe','Libe','Liehbe']], [['Mädchen','Mädchenn','Mätchen'],['Bäume','Beume','Bäuhme'],['Häuser','Heuser','Häuhser'],['träumen','treumen','träuhmen']], [['Geburtstag','Geburztag','Geburtstak'],['Fahrrad','Farrad','Fahrad'],['Bäckerei','Bäkerei','Beckerei'],['Schulklasse','Schulklase','Schulklahsse']]],
  4: [[['Bibliothek','Bibiothek','Bibliotheck'],['Erlebnis','Erlebniss','Erlebbnis'],['Gedächtnis','Gedächtniss','Gedächnis'],['Gewitter','Gewiter','Gewihter']], [['Verständnis','Verständniss','Ferständnis'],['Entscheidung','Entscheitdung','Entschiedung'],['Geheimnis','Geheimniss','Gehaimnis'],['Begeisterung','Begeissterung','Begeisterrung']], [['interessant','interesant','interressant'],['Verantwortung','Ferantwortung','Verantwordung'],['Organisation','Organisazion','Organisatsion'],['Gelegenheit','Gelegenhait','Gelegenheid']]],
};
const grammarWords = [
  [['Hund', 'Baum', 'Haus'], ['laufen', 'malen', 'singen'], ['klein', 'rot', 'laut']],
  [['Freundschaft', 'Schule', 'Wasser'], ['springen', 'schreiben', 'denken'], ['freundlich', 'schnell', 'leise']],
  [['Hoffnung', 'Erlebnis', 'Geduld'], ['entdecken', 'erklären', 'vergleichen'], ['vorsichtig', 'neugierig', 'wertvoll']],
] as const;
const sentences: Record<2 | 3 | 4, TextTask[][]> = {
  2: [[['Welches Zeichen beendet einen neutralen Aussagesatz?', 'Die Katze schläft', '.', '?', ','], ['Was fehlt am Ende?', 'Wie heißt du', '?', '.', ',']], [['Welches Wort passt?', 'Der Hund ___ laut.', 'bellt', 'bellen', 'bellst'], ['Welches Wort passt?', 'Wir ___ im Garten.', 'spielen', 'spielt', 'spielst']], [['Welches Wort passt?', 'Die Kinder ___ ein Bild.', 'malen', 'malt', 'male'], ['Welches Wort passt?', 'Ich ___ ein Buch.', 'lese', 'liest', 'lesen']]],
  3: [[['Welche Zeitform?', 'Ich spiele.', 'Gegenwart', 'Mitvergangenheit', 'Zukunft'], ['Welche Zeitform?', 'Ich spielte.', 'Mitvergangenheit', 'Gegenwart', 'Zukunft']], [['Welche Zeitform?', 'Sie wird lesen.', 'Zukunft', 'Gegenwart', 'Mitvergangenheit'], ['Welche Zeitform?', 'Er ging nach Hause.', 'Mitvergangenheit', 'Gegenwart', 'Zukunft']], [['Wer oder was?', 'Der kleine Hund schläft.', 'Der kleine Hund', 'schläft', 'kleine'], ['Was tut das Kind?', 'Das Kind malt ein Bild.', 'malt', 'Das Kind', 'ein Bild']]],
  4: [[['Welche Zeitform?', 'Wir werden reisen.', 'Zukunft', 'Gegenwart', 'Mitvergangenheit'], ['Welche Zeitform?', 'Sie las ein Buch.', 'Mitvergangenheit', 'Gegenwart', 'Zukunft']], [['Welches Satzglied ist das Subjekt?', 'Am Morgen singt der Vogel.', 'der Vogel', 'Am Morgen', 'singt'], ['Welches Satzglied ist das Prädikat?', 'Der Hund rennt schnell.', 'rennt', 'Der Hund', 'schnell']], [['Welches Satzglied ist das Subjekt?', 'Im Garten pflanzt die Oma Blumen.', 'die Oma', 'Blumen', 'Im Garten'], ['Welches Satzglied ist das Prädikat?', 'Das Kind hat laut gelacht.', 'hat gelacht', 'Das Kind', 'laut']]],
};
export function makeArenaQuestion(game: ArenaGame, level: ArenaLevel, settings: LernarenaSettings, random = Math.random): ArenaQuestion {
  const { grade } = settings;
  if (!arenaGames(grade, ARENA_GAMES[game].subject, settings.letters).includes(game)) throw new Error('Spiel nicht für diese Stufe freigegeben');
  const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
  const pick = <T>(a: readonly T[]): T => a[int(0, a.length - 1)];
  const max = Math.min(settings.numberLimit, arenaRange(grade, level));
  const numeric = (prompt: string, display: string, answer: number, hint: string, bound = max) =>
    question(prompt, display, String(answer), [answer - 1, answer + 1, answer - 2, answer + 2, 0, bound].filter(n => n >= 0 && n <= bound).map(String), hint, random);
  if (game === 'number') {
    const step = level === 1 ? 1 : pick([1, ...[2,5,10,100].filter(s => s * 3 <= max && (level === 3 || s <= 2))]);
    const n = int(0, max - 2 * step), values = [n, n + step, n + 2 * step], hide = int(0, 2);
    return numeric('Welche Zahl fehlt in der gleichmäßigen Zahlenfolge?', values.map((v, i) => i === hide ? '?' : v).join('   ·   '), values[hide], 'Achte auf den Abstand zwischen den Zahlen.');
  }
  if (game === 'calculate') {
    const total = int(2, max), part = int(0, total), plus = random() < 0.5;
    const q = numeric('Rechne aus!', plus ? part + ' + ' + (total - part) + ' = ?' : total + ' − ' + part + ' = ?', plus ? total : total - part, plus ? 'Zähle beide Teile zusammen.' : 'Ziehe den zweiten Teil ab.');
    return grade === 1 && level < 3 && total <= 10 ? { ...q, visual: {kind:'dots', total, part, operation:plus?'plus':'minus'} } : q;
  }
  if (game === 'parts') {
    const total = int(2, max), part = int(0, total);
    return { ...numeric('Welche Zahl fehlt?', part + ' + ? = ' + total, total - part, 'Beide Teile ergeben die ganze Zahl.'), visual: {kind:'house',total,part} };
  }
  if (game === 'multiply') {
    const a = int(2, Math.min(level === 1 ? 5 : 10, max)), b = int(1, Math.min(level === 3 && grade >= 3 ? 20 : 10, Math.floor(max / a))), div = level > 1 && random() < .5;
    return numeric('Rechne aus!', div ? (a * b) + ' : ' + a + ' = ?' : a + ' · ' + b + ' = ?', div ? b : a * b, div ? 'Nutze die Umkehraufgabe.' : 'Denke an das Einmaleins.', max);
  }
  if (game === 'letters') {
    const letters = settings.letters.split(''), a = pick(letters), upper = level === 1 || random() < .5;
    const letter = upper ? a : a.toLowerCase();
    const opposite = level > 1 ? !upper : upper;
    const target = opposite ? a : a.toLowerCase();
    return question(level === 1 ? 'Tippe auf den gleichen Buchstaben.' : upper ? 'Finde den passenden Kleinbuchstaben.' : 'Finde den passenden Großbuchstaben.', letter, target, letters.filter(x => x !== a).map(x => opposite ? x : x.toLowerCase()), 'Vergleiche die Buchstaben genau.', random);
  }
  if (game === 'syllables') {
    const letters = settings.letters.split('').filter(c => !'AEIOUÄÖÜ'.includes(c)), vowel = pick(settings.letters.split('').filter(c => 'AEIOUÄÖÜ'.includes(c))).toLowerCase(), a = pick(letters), prefix = a.toLowerCase();
    const syllable = level === 3 ? vowel + prefix : prefix + vowel;
    return question(level === 3 ? 'Welche Silbe endet mit ' + a + '?' : 'Welche Silbe beginnt mit ' + a + '?', '', syllable, letters.filter(x => x !== a).map(x => level === 3 ? vowel + x.toLowerCase() : x.toLowerCase() + vowel), level === 3 ? 'Schau auf den letzten Buchstaben.' : 'Schau auf den ersten Buchstaben.', random);
  }
  if (game === 'words') {
    const words = availableWords(settings.letters), answer = pick(words);
    const distractors = words.filter(w => w[0] !== answer[0]);
    return question('Welches Wort beginnt mit ' + answer[0] + '?', '', answer, distractors, 'Lies den Anfang jedes Wortes.', random);
  }
  if (game === 'grammar') {
    const sets = grammarWords[Math.min(2, Math.max(grade - 2, level - 1))], kind = int(0, 2);
    return question('Welches Wort ist ein ' + ['Nomen', 'Verb', 'Adjektiv'][kind] + '?', '', pick<string>(sets[kind]), sets.flatMap((words, i) => i === kind ? [] : [...words]), 'Denke an die Bedeutung des Wortes.', random);
  }
  const bank = game === 'spelling' ? spelling : sentences;
  const items = bank[grade as 2 | 3 | 4][level - 1];
  const extra: TextTask[] = game === 'spelling' ? extraSpelling[grade as 2 | 3 | 4][level - 1].map(([a,b,c])=>['Welches Wort ist richtig geschrieben?', '', a,b,c]) : [];
  const [prompt, display, answer, wrong1, wrong2] = pick([...items,...extra]);
  return question(prompt, display, answer, [wrong1, wrong2], 'Lies noch einmal genau.', random);
}

export function enabledArenaGames(settings: LernarenaSettings, subject: ArenaSubject): ArenaGame[] {
  return arenaGames(settings.grade, subject, settings.letters).filter(g => settings.enabledGames.includes(g));
}
export function questionKey(q: ArenaQuestion): string { return JSON.stringify([q.prompt,q.display,q.answer]); }
export function nextArenaQuestion(game: ArenaGame, level: ArenaLevel, settings: LernarenaSettings, seen: readonly string[], random = Math.random): ArenaQuestion {
  let q = makeArenaQuestion(game,level,settings,random);
  let alternative = q;
  const last = seen[seen.length-1];
  for(let i=0;i<60;i++) {
    if(!seen.includes(questionKey(q))) return q;
    if(questionKey(q)!==last) alternative=q;
    q=makeArenaQuestion(game,level,settings,random);
  }
  return !seen.includes(questionKey(q)) || questionKey(q)!==last ? q : alternative;
}
