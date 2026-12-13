/**
 * Real Chrome mobile smoke test. Uses a throwaway local server, a fresh
 * vault and the explicitly selected demo class; reads only UI/layout.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { unlockAndDecryptBackup } from '../src/lib/backupCryptoService.ts';

const BASE_URL = process.env.KLASSIO_E2E_BASE_URL || 'http://127.0.0.1:3100/login';
const LEGACY_URL = process.env.KLASSIO_E2E_LEGACY_URL || BASE_URL;
const DEBUG_URL = process.env.KLASSIO_CHROME_DEBUG_URL || 'http://127.0.0.1:9282';
const CODE = process.env.KLASSIO_E2E_ACCESS_CODE || 'ci-mobile-audit-access-2026';
const PASSWORD = 'Klassio-Only-Demo-Mobile-2026!';
const OTHER_PASSWORD = 'Klassio-Other-Demo-Only-2026!';
const DOWNLOAD_DIR = '/tmp/klassio-fresh-restore-downloads';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const q = JSON.stringify;

class Client {
  constructor(url) { this.url=url; this.seq=0; this.pending=new Map(); this.dialogQueue=[]; this.dialogSeen=[]; this.dialogErrors=[]; this.allowReloadBeforeUnload=false; this.beforeUnloadCount=0; }
  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url); this.ws=ws;
      ws.onopen=resolve; ws.onerror=reject;
      ws.onmessage=e=>{
        const m=JSON.parse(String(e.data));
        if(m.method==='Page.javascriptDialogOpening'){
          if(m.params?.type==='beforeunload' && this.allowReloadBeforeUnload){
            this.beforeUnloadCount++;
            this.allowReloadBeforeUnload=false;
            void this.send('Page.handleJavaScriptDialog',{accept:true}).catch(()=>this.dialogErrors.push('Could not confirm explicit saved-data reload'));
            return;
          }
          const next=this.dialogQueue.shift();
          this.dialogSeen.push(m.params?.type||'unknown');
          const matches=next?.type===m.params?.type&&(!next?.message||next.message===m.params?.message);
          if(!matches) this.dialogErrors.push('Unexpected browser dialog: '+String(m.params?.type)+' '+String(m.params?.message));
          void this.send('Page.handleJavaScriptDialog', {
            accept: Boolean(next?.accept && matches),
            ...(next?.type==='prompt' ? {promptText:next.text||''} : {}),
          }).catch(()=>this.dialogErrors.push('Could not dismiss dialog'));
          return;
        }
        const p=this.pending.get(m.id);
        if(!p)return;
        clearTimeout(p.timer); this.pending.delete(m.id);
        if(m.error)p.reject(new Error(m.error.message));else p.resolve(m.result);
      };
      ws.onclose=()=>{for(const p of this.pending.values())p.reject(new Error('Chrome closed'));this.pending.clear();};
    });
  }
  send(method, params={}) {
    return new Promise((resolve,reject)=>{
      const id=++this.seq;
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('CDP timeout: '+method));},30000);
      this.pending.set(id,{resolve,reject,timer});
      this.ws.send(JSON.stringify({id,method,params}));
    });
  }
  close(){this.ws?.close();}
}
async function openBrowser(debugUrl=DEBUG_URL) {
  let target;
  for(let i=0;i<100;i++){
    try{
      const res=await fetch(debugUrl+'/json/new?'+encodeURIComponent(BASE_URL),{method:'PUT'});
      if(res.ok){target=await res.json();break;}
    }catch{}
    await sleep(250);
  }
  if(!target?.webSocketDebuggerUrl)throw new Error('Chrome target not available');
  const c=new Client(target.webSocketDebuggerUrl);await c.connect();
  await c.send('Page.enable');await c.send('Runtime.enable');
  await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:980,deviceScaleFactor:1,mobile:false});
  return c;
}
async function evalPage(c,expression){
  const r=await c.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});
  if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}
async function until(c,label,expr){
  for(let i=0;i<150;i++){
    try{if(await evalPage(c,expr)){console.log('PASS '+label);return;}}catch{}
    await sleep(200);
  }
  throw new Error('Timed out waiting for '+label);
}
async function click(c,selector){
  const ok=await evalPage(c,'(() => {const n=document.querySelector('+q(selector)+');if(!n||n.disabled)return false;n.click();return true;})()');
  if(!ok)throw new Error('Control not available: '+selector);
}
async function clickText(c,text){
  const ok=await evalPage(c,'(() => {const n=Array.from(document.querySelectorAll("button")).find(b=>b.textContent?.includes('+q(text)+')&&!b.disabled);if(!n)return false;n.click();return true;})()');
  if(!ok)throw new Error('Button not available: '+text);
}
async function fill(c,label,value) {
  const expr='(() => {' +
    'const norm=v=>String(v||"").replace(/\s+/g," ").trim().toLowerCase();' +
    'const expected=norm(' + q(label) + ');' +
    'const lab=Array.from(document.querySelectorAll("label")).find(el=>norm(el.textContent).includes(expected));' +
    'let f=lab?.querySelector("input,textarea,select")||null;' +
    'if(!f&&lab?.htmlFor)f=document.getElementById(lab.htmlFor);' +
    'if(!f&&lab?.parentElement)f=lab.parentElement.querySelector("input,textarea,select");' +
    'if(!f)f=Array.from(document.querySelectorAll("input,textarea,select")).find(el=>' +
    'norm(el.getAttribute("placeholder")).includes(expected)||norm(el.getAttribute("aria-label")).includes(expected));' +
    'if(!f)return false;' +
    'const proto=f instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:' +
    'f instanceof HTMLSelectElement?HTMLSelectElement.prototype:HTMLInputElement.prototype;' +
    'Object.getOwnPropertyDescriptor(proto,"value")?.set?.call(f,'+q(value)+');' +
    'f.dispatchEvent(new Event("input",{bubbles:true}));' +
    'f.dispatchEvent(new Event("change",{bubbles:true}));return true;})()';
  for(let i=0;i<50;i++){if(await evalPage(c,expr))return;await sleep(200);}
  throw new Error('Input not found: '+label);
}
async function usePhone(c){
  await c.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await c.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
  await sleep(400);
}


const markerA = 'Nur Gerät A – Sicherungstest';
const markerB = 'Nur Gerät B – vor Wiederherstellung';
const planA = { lesson: 'Atlas A – Unterrichtseinheit', homework: 'Atlas A – Hausübung' };
const planB = { lesson: 'Atlas B – Unterrichtseinheit', homework: 'Atlas B – Hausübung' };
const mondayButton = 'button[aria-label^="Hausübung für Montag"]';
const mondayDialog = '[role="dialog"][aria-label^="Hausübungen Montag"]';
const weekButton = '[data-weekly-header] button[title="Woche wählen"]';
const emptyWeeklyCell = 'Array.from(document.querySelectorAll("svg.lucide-plus")).map(svg=>{let n=svg.parentElement;while(n&&n!==document.body){if(String(n.className||"").includes("group/cell")&&String(n.className||"").includes("min-h-[5.3125rem]"))return n;n=n.parentElement;}return null;}).find(n=>n&&n.getClientRects().length)';
const lessonCell = marker => 'Array.from(document.querySelectorAll("div")).find(n=>String(n.className||"").includes("group/cell")&&String(n.className||"").includes("min-h-[5.3125rem]")&&n.textContent.includes('+q(marker)+'))';

async function openMondayHomework(c){
  await until(c,'Monday homework action available','Array.from(document.querySelectorAll('+q(mondayButton)+')).some(b=>b.getClientRects().length)');
  await evalPage(c,'Array.from(document.querySelectorAll('+q(mondayButton)+')).find(b=>b.getClientRects().length).click()');
  await until(c,'Monday homework editor opens','Boolean(document.querySelector('+q(mondayDialog)+'))');
}
async function setWeeklyEntries(c,markers){
  await goTo(c,'wochenplanung','Wochenplan');
  await until(c,'weekly grid ready','Boolean('+emptyWeeklyCell+')');
  const week=await evalPage(c,'document.querySelector('+q(weekButton)+')?.textContent.trim()');
  if(!week)throw new Error('Missing week label');
  await openMondayHomework(c);
  await fill(c,'z. B. Deutsch','Deutsch');
  await fill(c,'z. B. Arbeitsheft Seite 12',markers.homework);
  const due=await evalPage(c,'(() => {const input=document.querySelector('+q(mondayDialog+' input[type=date]')+');if(!input)return null;const d=new Date(input.min+"T12:00:00Z");d.setUTCDate(d.getUTCDate()+2);const value=d.toISOString().slice(0,10);Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,value);input.dispatchEvent(new Event("input",{bubbles:true}));input.dispatchEvent(new Event("change",{bubbles:true}));return value;})()');
  if(!due)throw new Error('Homework due date missing');
  await clickText(c,'Hausübung speichern');
  await until(c,'weekly homework saved','document.querySelector('+q(mondayDialog)+')?.textContent.includes('+q(markers.homework)+')');
  await click(c,'button[aria-label="Hausübungen schließen"]');
  await evalPage(c,'('+emptyWeeklyCell+').click()');
  await until(c,'weekly lesson editor opens','Boolean(document.querySelector("[data-weekly-lesson-editor]"))');
  await fill(c,'Was wird gelernt?',markers.lesson);
  if(await evalPage(c,'Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="Religion"&&!b.disabled)')){
    await evalPage(c,'Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==="Religion"&&!b.disabled).click()');
  }
  await clickText(c,'Einheit speichern');
  await until(c,'weekly lesson saved','!document.querySelector("[data-weekly-lesson-editor]") && Boolean('+lessonCell(markers.lesson)+')');
  const position=await evalPage(c,'(() => {const n='+lessonCell(markers.lesson)+';return [n.style.gridColumnStart,n.style.gridRowStart];})()');
  return {...markers,week,position,due};
}
async function assertWeeklyEntries(c,entry,absent){
  await goTo(c,'wochenplanung','Wochenplan');
  await until(c,'original week and lesson visible','document.querySelector('+q(weekButton)+')?.textContent.trim()==='+q(entry.week)+' && Boolean('+lessonCell(entry.lesson)+')');
  const actual=await evalPage(c,'(() => {const n='+lessonCell(entry.lesson)+';return [n.style.gridColumnStart,n.style.gridRowStart];})()');
  if(!isDeepStrictEqual(actual,entry.position))throw new Error('Lesson moved to another slot');
  if(absent && await evalPage(c,'Boolean('+lessonCell(absent.lesson)+')'))throw new Error('Unexpected weekly lesson from replaced or unimported state');
  await openMondayHomework(c);
  await until(c,'original Monday homework visible','document.querySelector('+q(mondayDialog)+')?.textContent.includes('+q(entry.homework)+')');
  if(absent && await evalPage(c,'document.querySelector('+q(mondayDialog)+')?.textContent.includes('+q(absent.homework)+')'))throw new Error('Unexpected homework from replaced or unimported state');
  await click(c,'button[aria-label="Hausübungen schließen"]');
}
async function comparePlanningBackup(c,before,password=OTHER_PASSWORD,compareTeachingData=false){
  const dir=path.join(DOWNLOAD_DIR,'restored');
  await fs.mkdir(dir,{recursive:true});
  await goTo(c,'datensicherung','Datensicherung');
  await c.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:dir});
  await clickText(c,'Sicherung herunterladen');
  let file;
  for(let i=0;i<100;i++){
    const files=(await fs.readdir(dir)).filter(n=>/^Klassio_Sicherung_.*\.json$/.test(n));
    if(files.length===1){file=path.join(dir,files[0]);break;}
    await sleep(200);
  }
  if(!file)throw new Error('Missing restored encrypted backup');
  const after=(await unlockAndDecryptBackup(JSON.parse(await fs.readFile(file,'utf8')),password)).appState;
  for(const key of ['wochenplanung','hausuebungen']){
    if(!isDeepStrictEqual(before[key],after[key]))throw new Error('Restored planning field differs: '+key);
  }
  if(!Array.isArray(before.classes)||!Array.isArray(after.classes)||before.classes.length!==after.classes.length)throw new Error('Class count changed');
  for(const oldClass of before.classes){
    const newClass=after.classes.find(c=>c.id===oldClass.id);
    if(!newClass)throw new Error('Class missing after restore');
    for(const key of ['wochenplanung','hausuebungen']){
      if(!isDeepStrictEqual(oldClass[key],newClass[key]))throw new Error('Restored class planning field differs: '+key);
    }
  }
  console.log('PASS All weekly-plan and homework fields match the original backup, including dates and class-local copies');
  if(compareTeachingData){
    // Compare every previously present class property, including unknown legacy
    // extension fields. Only live teamteaching transport metadata is excluded;
    // the durable teamTeachingSharedClassId pointer is still compared.
    const teachingFields = [
      'schueler','noten','notenMeta','notenGewichtung','saAssessments','jahresplanung','jahresplan_faecher',
      'klassenbuchErgaenzungen','stammplan','tageplan','anwesenheit','anwesenheitDetail','mitarbeit','mitarbeitLogs',
      'mitarbeit_settings','participationSettings','verhalten','karten','behavior_status','behavior_notes',
      'diagnostikTests','diagnostikErhebungen','diagnostikErgebnisse','diagnosticResults','ikmRecords','antolinRecords',
      'schuelerGoals','lernzielTracker','studentLernzielBewertungen','studentLernzielSemesterBewertungen','lernzielBewertungsmodell',
      'notes','notizen','journal','observations','portfolioEntries','kiPortfolioSummaries','oberauData',
      'elterngespraeche','kelGespraeche','jahresberichte','fachConfig','faecher','lernwoerter','klassenglas_count',
      'klassenglas_ziel','klassenglas_belohnung','klassenglas_missions','klassenglas_completed_missions',
      'savedWeekTemplates','parkgarage','wochenplanSyncSet','schuelerWochenplaene','sue_kontrolle','sitzplan_schueler',
      'sitzplan_objekte','sitzplanLayouts','sitzplanDefaultLayoutId','sitzplanRegeln','dienste','klassenkasse',
      'checklisten','customLists','studentDevelopmentLists','zugangsdaten','classContracts','councilNotes',
      'classMascot','statusLog','vertretungsVorbereitung','stundenentwuerfe','stundenZeiten','materialien',
      'termine','archivedClasses','retiredClasses','photoAlbums','dashboardTodos','customWebLinks','quickLinks',
      'wochenNotizen','wochenZiele','schuelerNotizen','morgenAufgaben','savedBoardTemplates','boardWidgets',
      'workspaceProfiles','cockpitLayout','cockpitLayoutA','cockpitLayoutB','cockpitLayoutC','boardSettings',
      'tafelVorlagen','calendarOverrides','calendarSettings'
    ];
    const hasContent=value=>value!==null&&value!==undefined&&value!==''&&
      (typeof value!=='object'||Object.keys(value).length>0);
    const compare=(oldValue,newValue,scope,fields)=>{
      const compared=[], populated=[], absent=[];
      for(const field of fields){
        if(!Object.hasOwn(oldValue,field)){absent.push(field);continue;}
        if(!Object.hasOwn(newValue,field)||!isDeepStrictEqual(oldValue[field],newValue[field]))
          throw new Error('Direct upgrade changed persisted teaching field: '+scope+'.'+field);
        compared.push(field);
        if(hasContent(oldValue[field]))populated.push(field);
      }
      console.log('Upgrade coverage '+scope+': '+JSON.stringify({compared,populated,absent}));
    };
    compare(before,after,'app',teachingFields);
    for(const [index,oldClass] of before.classes.entries()){
      const newClass=after.classes.find(c=>c.id===oldClass.id);
      if(!newClass)throw new Error('Class missing during complete class comparison');
      compare(oldClass,newClass,'class-'+index,Object.keys(oldClass).filter(key=>key!=='teamTeaching').sort());
    }
    console.log('PASS Existing persisted teaching fields unchanged after direct upgrade, including class-local copies');
  }
}

const ENTRY_DIR='/tmp/klassio-atlas-entry-visuals';
async function captureEntry(c, name, selector, checks=[]){
  await fs.mkdir(ENTRY_DIR,{recursive:true});
  for(const [width,height] of [[390,844],[820,1000],[1440,980]]){
    await c.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await until(c,name+' root visible at '+width, 'Boolean(document.querySelector('+q(selector)+')?.getClientRects().length)');
    await evalPage(c,'document.fonts.ready.then(()=>true)');
    await sleep(350);
    const geometry=await evalPage(c,`(() => {const root=document.querySelector(${q(selector)});return {viewport:innerWidth,document:document.documentElement.scrollWidth,root:root.clientWidth,content:root.scrollWidth};})()`);
    if(geometry.document>width+2||geometry.content>geometry.root+2)throw Error(name+' horizontal overflow at '+width+': '+JSON.stringify(geometry));
    for(const [label,expr] of checks)await until(c,name+' '+label+' at '+width,expr);
    const image=await c.send('Page.captureScreenshot',{format:'png',fromSurface:true,captureBeyondViewport:false});
    await fs.writeFile(path.join(ENTRY_DIR,name+'-'+width+'.png'),Buffer.from(image.data,'base64'));
    console.log('PASS '+name+' rendered screenshot '+width);
  }
  await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:980,deviceScaleFactor:1,mobile:false});
}
async function capturePublicEntry(c){
  await c.send('Page.navigate',{url:new URL('/',BASE_URL).href});
  await until(c,'public landing loaded','Boolean(document.querySelector("[data-atlas-public]"))');
  await captureEntry(c,'homepage','[data-atlas-public]',[
    ['hero actions fit','Array.from(document.querySelectorAll("[data-public-landing-hero] button")).every(b=>b.getBoundingClientRect().height>=44&&b.getBoundingClientRect().right<=innerWidth+1)']
  ]);
}
async function enterDemo(c, password, url=BASE_URL) {
  const visual=process.env.KLASSIO_ENTRY_VISUALS==='1' && password===PASSWORD && url===BASE_URL;
  if(visual)await capturePublicEntry(c);
  await c.send('Page.navigate',{url});
  await until(c,'access screen','document.body?.textContent.toLowerCase().includes("geschützter zugang")');
  if(visual){
    await until(c,'blank access-code form ready','Boolean(document.querySelector("#klassio-login-access"))');
    await captureEntry(c,'code-login','[data-klassio-login]',[
      ['blank code field fits','(() => {const n=document.querySelector("#klassio-login-access"),r=n.getBoundingClientRect();return !n.value&&r.height>=44&&r.left>=0&&r.right<=innerWidth+1;})()']
    ]);
  }
  await fill(c,'Zugangscode',CODE);
  await clickText(c,'Klassio öffnen');
  await until(c,'new vault setup','document.body?.textContent.toLowerCase().includes("tresor auf diesem gerät einrichten")');
  if(visual)await captureEntry(c,'vault-setup','[data-atlas-entry="vault"]',[
    ['password field empty and reachable','(() => {const n=document.querySelector("#vault-new-password"),r=n?.getBoundingClientRect();return !!r&&!n.value&&r.left>=0&&r.right<=innerWidth+1;})()']
  ]);
  await fill(c,'Eigenes Tresor-Passwort',password);
  await fill(c,'Passwort bestätigen',password);
  await clickText(c,'Weiter zum Wiederherstellungscode');
  await until(c,'recovery code setup','document.body?.textContent.toLowerCase().includes("dein einmaliger wiederherstellungscode")');
  const code=await evalPage(c,'(() => {const label=Array.from(document.querySelectorAll("label")).find(x=>x.textContent?.includes("Dein einmaliger Wiederherstellungscode"));return label?.nextElementSibling?.textContent?.trim()||null;})()');
  if(!code || code.replace(/[^A-Z0-9]/gi,'').length < 30)throw new Error('Synthetic recovery code could not be read from setup');
  const accepted=await evalPage(c,'(() => {const l=Array.from(document.querySelectorAll("label")).find(x=>x.textContent?.includes("Ich habe den Wiederherstellungscode sicher notiert"));const b=l?.querySelector("input[type=checkbox]");if(!b)return false;b.click();return b.checked;})()');
  if(!accepted)throw new Error('Recovery acknowledgement missing');
  await clickText(c,'Einrichtung abschließen');
  await until(c,'new demo setup','document.body?.textContent.toLowerCase().includes("willkommen bei klassio")');
  if(visual){
    await until(c,'wizard marker present','Boolean(document.querySelector("[data-atlas-setup]"))');
    await captureEntry(c,'setup-wizard','[data-atlas-setup]',[
      ['progress accessible','Boolean(document.querySelector("[role=progressbar][aria-label=Einrichtungsfortschritt][aria-valuenow=\\\"1\\\"]"))'],
      ['setup options fit','Array.from(document.querySelectorAll("[data-atlas-setup] button[aria-pressed]")).filter(b=>b.getClientRects().length).length>=2 && Array.from(document.querySelectorAll("[data-atlas-setup] button[aria-pressed]")).filter(b=>b.getClientRects().length).every(b=>b.getBoundingClientRect().height>=44&&b.getBoundingClientRect().right<=innerWidth+1)']
    ]);
  }
  await clickText(c,'Beispielklasse erkunden');
  await until(c,'demo dashboard','Array.from(document.querySelectorAll("button")).some(b=>b.textContent?.trim()==="Heute")');
  return code;
}
async function goTo(c,id,expected) {
  await until(c,'teacher navigation ready',
    'Boolean(document.querySelector("nav[aria-label=Hauptnavigation]"))');
  // Datensicherung lives in the distinct fixed "Persönlich & Daten" footer,
  // not in the expandable main navigation. Check the user-facing route.
  if(id==='datensicherung') {
    await click(c,'[aria-label="Persönlich und Daten"] button[title="Datensicherung"]');
    await until(c,'actual backup screen','Boolean(Array.from(document.querySelectorAll("h2")).find(h=>h.textContent.trim()==="Datensicherung"))');
    return;
  }
  if(!await evalPage(c,'Boolean(document.querySelector("[data-menu-id='+id+']"))')) {
    await click(c,'button[aria-label^="Mehr ("]');
  }
  await until(c,'sidebar '+id,'Boolean(document.querySelector("[data-menu-id='+id+']"))');
  await click(c,'[data-menu-id='+id+']');
  await until(c,expected, 'document.body?.textContent.includes('+q(expected)+')');
}
async function setAssessment(c,title) {
  await goTo(c,'noten','Notenmappe');
  await until(c,'gradebook open','Boolean(document.querySelector("[data-gradebook-scroll-container]"))');
  await click(c,'#gradebook-add-assessment-trigger');
  await until(c,'add-assessment choice','Boolean(document.querySelector("#gradebook-add-assessment-menu"))');
  await click(c,'#gradebook-add-assessment-menu button[aria-label="Lernzielkontrolle für die Klasse anlegen"]');
  await until(c,'assessment edit form','Boolean(document.querySelector("#assessment-item-modal-content"))');
  await fill(c,'Bezeichnung / Titel',title);
  await click(c,'#btn-save-assessment-modal');
  await until(c,'assessment title visible','document.body.textContent.includes('+q(title)+')');
  await until(c,'assessment closed','!document.querySelector("#assessment-item-modal-content")');
}
async function assertMarker(c,marker,present) {
  await goTo(c,'noten','Notenmappe');
  await until(c,'gradebook visible','Boolean(document.querySelector("[data-gradebook-scroll-container]"))');
  const value=await evalPage(c,'document.querySelector("[data-gradebook-scroll-container]")?.textContent.includes('+q(marker)+')');
  if(value!==present)throw new Error('Restore data marker mismatch for '+(present?'expected':'absent')+' marker');
}
async function chooseFile(c,fileName,dialogPlan) {
  c.dialogQueue.push(...dialogPlan);
  const doc=await c.send('DOM.getDocument');
  const input=await c.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'input[type="file"][aria-label^="Klassio-Sicherungsdatei"]'});
  if(!input.nodeId)throw new Error('Backup file input unavailable in UI');
  await c.send('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[fileName]});
  for(let count=0;count<180;count++){
    if(c.dialogQueue.length===0)break;
    await sleep(200);
  }
  if(c.dialogQueue.length || c.dialogErrors.length)throw new Error('Backup confirmation dialog sequence incomplete: '+JSON.stringify(c.dialogErrors));
  await until(c,'restore form available',
    'Array.from(document.querySelectorAll("button")).some(b=>b.textContent?.includes("Sicherungsdatei auswählen")&&!b.disabled)||Array.from(document.querySelectorAll("button")).some(b=>b.textContent?.includes("Wiederhergestellt"))');
  await sleep(200);
}
function plan(type,accept,text){return {type,accept,text};}

async function unlockExisting(c,password){
  await until(c,'existing login, vault or navigation', 'Boolean(document.querySelector("nav[aria-label=Hauptnavigation]")) || Array.from(document.querySelectorAll("h1")).some(h=>h.textContent.trim()==="Tresor entsperren") || Boolean(document.querySelector("#klassio-login-access"))');
  if(await evalPage(c,'Boolean(document.querySelector("#klassio-login-access"))')){
    await fill(c,'Zugangscode',CODE);await clickText(c,'Klassio öffnen');
    await until(c,'existing vault or navigation','Boolean(document.querySelector("nav[aria-label=Hauptnavigation]")) || Array.from(document.querySelectorAll("h1")).some(h=>h.textContent.trim()==="Tresor entsperren")');
  }
  if(await evalPage(c,'Array.from(document.querySelectorAll("h1")).some(h=>h.textContent.trim()==="Tresor entsperren")')){
    await fill(c,'Tresor-Passwort',password);await clickText(c,'Tresor entsperren');
  }
  await until(c,'existing vault unlocked without new setup','Boolean(document.querySelector("nav[aria-label=Hauptnavigation]"))');
}


const upgradeAbsenceNote='Atlas Upgrade – synthetischer Fehlgrund';
const upgradeObservation='Atlas Upgrade – synthetische Unterrichtsbeobachtung';
async function seedAdditionalTeachingData(c){
  await goTo(c,'anwesenheit','Anwesenheit');
  const row='[data-attendance-student]';
  await until(c,'attendance rows ready','Boolean(document.querySelector('+q(row+' button[aria-label="Notiz oder Grund eintragen"]')+'))');
  const pupil=await evalPage(c,`(() => {
    const row=document.querySelector('[data-attendance-student]');
    const name=Array.from(row.querySelectorAll('button')).find(b=>!b.querySelector('svg')&&b.textContent.trim());
    return {id:row.dataset.attendanceStudent,parts:name?.textContent.trim().split(/\\s+/)};
  })()`);
  if(!pupil?.id||!pupil.parts?.length)throw new Error('Missing synthetic attendance pupil identity');
  const date=await evalPage(c,`(() => {
    const input=document.querySelector('[aria-label="Anwesenheitsdatum"]');
    if(!input?.value)return null;
    const d=new Date(input.value+'T12:00:00Z');
    while([0,6].includes(d.getUTCDay()))d.setUTCDate(d.getUTCDate()-1);
    const value=d.toISOString().slice(0,10);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);
    input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
    return value;
  })()`);
  if(!date)throw new Error('Missing attendance date');
  await until(c,'weekday selected','document.querySelector(\'[aria-label="Anwesenheitsdatum"]\')?.value==='+q(date));
  const selectedRow=row+'[data-attendance-student='+q(pupil.id)+']';
  const absentClicked=await evalPage(c,`(() => {const r=document.querySelector(${q(selectedRow)});const b=Array.from(r?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='fehlt');if(!b||b.disabled)return false;b.click();return true;})()`);
  if(!absentClicked)throw new Error('Missing real absence action');
  await click(c,selectedRow+' button[aria-label="Notiz oder Grund eintragen"]');
  await fill(c,'Grund der Abwesenheit oder wichtige Notiz',upgradeAbsenceNote);
  await clickText(c,'Speichern');
  await until(c,'absence note editor closes','!document.querySelector(\'textarea[placeholder^="Grund der Abwesenheit"]\')');
  await goTo(c,'dossier','Schülerdossier');
  await until(c,'pupil picker','Boolean(document.querySelector(\'input[placeholder="Kind suchen …"]\'))');
  const found=await evalPage(c,`(() => {const parts=${q(pupil.parts)};const b=Array.from(document.querySelectorAll('button')).find(b=>b.querySelector('svg.lucide-chevron-right')&&parts.every(p=>b.innerText.includes(p)));if(!b)return false;b.click();return true;})()`);
  if(!found)throw new Error('Synthetic pupil not found in dossier');
  await until(c,'dossier opened','Boolean(document.querySelector(\'button[title="Zur Schülerauswahl"]\'))');
  await clickText(c,'Beobachtungen');
  await until(c,'observations ready','document.body.innerText.includes("Beobachtung notieren")');
  await clickText(c,'Pädagogische Notizen');
  await clickText(c,'Beobachtung notieren');
  await fill(c,'Konkrete, wertfreie Unterrichtsbeobachtung',upgradeObservation);
  await fill(c,'Pädagogische Einordnung','positiv');
  await clickText(c,'Beobachtung speichern');
  await until(c,'synthetic observation visibly saved','document.body.innerText.includes('+q(upgradeObservation)+')');
  return {pupilId:pupil.id,date};
}

function assertAdditionalSeed(state,seed){
  const has=(value,marker)=>JSON.stringify(value??null).includes(marker);
  const scope=state.classes?.find(c=>c.schueler?.some(s=>s.id===seed.pupilId));
  if(!scope)throw new Error('Seeded pupil missing from class snapshot');
  for(const [label,data] of [['app',state],['class',scope]]){
    const status=data.anwesenheit?.[seed.pupilId]?.[seed.date];
    if(!status||!Object.values(status).includes('e'))throw new Error('Missing seeded excused absence in '+label);
    if(!has(data.anwesenheitDetail?.[seed.pupilId]?.[seed.date],upgradeAbsenceNote))throw new Error('Missing seeded absence reason in '+label);
    if(!has(data.observations,upgradeObservation)&&!has(data.notes,upgradeObservation)&&!has(data.journal,upgradeObservation))throw new Error('Missing seeded pedagogical observation in '+label);
  }
  console.log('PASS Explicitly seeded attendance, reason and pedagogical observation exist in both exported scopes');
}


const upgradeBoardTask='Atlas Upgrade – individueller Tafelauftrag';
async function seedCockpitData(c){
  await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await c.send('Emulation.setTouchEmulationEnabled',{enabled:false});
  await goTo(c,'cockpit','Lehrercockpit');
  await until(c,'old cockpit board ready','Boolean(document.querySelector("#widget-board-stage")&&document.querySelector(\'[aria-label="Neue Tafelseite hinzufügen"]\'))');
  await click(c,'[aria-label="Neue Tafelseite hinzufügen"]');
  await until(c,'instruction shortcut ready','Boolean(document.querySelector(\'[data-dock-favorite-id="instruction"]\'))');
  await click(c,'[data-dock-favorite-id="instruction"]');
  const frame='#widget-board-stage [data-widget-type="instruction"]';
  const editor='[role="dialog"][aria-label="Arbeitsauftrag bearbeiten"]';
  await until(c,'old instruction editor or widget ready','Boolean(document.querySelector('+q(editor)+')||document.querySelector('+q(frame+' button[aria-label="Bearbeiten"]')+'))');
  if(!await evalPage(c,'Boolean(document.querySelector('+q(editor)+'))'))await click(c,frame+' button[aria-label="Bearbeiten"]');
  await fill(c,'Arbeitsauftrag Haupttext',upgradeBoardTask);
  const applied=await evalPage(c,`(() => {const e=document.querySelector(${q(editor)});const b=Array.from(e?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Anzeigen');if(!b||b.disabled)return false;b.click();return true;})()`);
  if(!applied)throw new Error('Cannot save old instruction settings');
  await until(c,'custom instruction visible','document.querySelector('+q(frame)+')?.textContent.includes('+q(upgradeBoardTask)+')&&!document.querySelector('+q(editor)+')');
  // Move the existing widget using real CDP pointer input; never inject layout state.
  const measure=`(() => {const w=document.querySelector(${q(frame)}),s=document.querySelector('#widget-board-stage');if(!w||!s)return null;const r=w.getBoundingClientRect(),b=s.getBoundingClientRect();const y=r.top+22;const x=[.56,.48,.64,.32,.14].map(f=>r.left+r.width*f).find(x=>{const target=document.elementFromPoint(x,y);return target&&w.firstElementChild.contains(target)&&!target.closest('button');});if(x===undefined)return null;const left=parseFloat(w.style.left),top=parseFloat(w.style.top);if(!Number.isFinite(left)||!Number.isFinite(top))return null;const toLeft=left>12?4:Math.min(16,100-r.width/s.clientWidth*100);const toTop=top>12?4:Math.min(16,100-r.height/s.clientHeight*100);return {x,y,toX:b.left+s.clientLeft+s.clientWidth*toLeft/100+x-r.left,toY:b.top+s.clientTop+s.clientHeight*toTop/100+22,left,top};})()`;
  await until(c,'custom widget header reachable',measure);
  const p=await evalPage(c,measure);
  await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:p.x,y:p.y});
  await c.send('Input.dispatchMouseEvent',{type:'mousePressed',x:p.x,y:p.y,button:'left',clickCount:1});
  try{
    await until(c,'old widget dragging','document.querySelector('+q(frame)+')?.dataset.widgetInteracting==="dragging"');
    for(const ratio of [.3,.6,1])await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:p.x+(p.toX-p.x)*ratio,y:p.y+(p.toY-p.y)*ratio,button:'left',buttons:1});
    await until(c,'old widget position changes',`(() => {const w=document.querySelector(${q(frame)});return Math.abs(parseFloat(w.style.left)-${p.left})>1||Math.abs(parseFloat(w.style.top)-${p.top})>1;})()`);
  }finally{await c.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:p.toX,y:p.toY,button:'left',clickCount:1});}
  await until(c,'custom widget position persisted','!document.querySelector('+q(frame)+')?.hasAttribute("data-widget-interacting")');
  const position=await evalPage(c,`(() => {const w=document.querySelector(${q(frame)});return {x:parseFloat(w.style.left),y:parseFloat(w.style.top)};})()`);
  if(!Number.isFinite(position.x)||!Number.isFinite(position.y))throw new Error('Invalid moved board coordinates');
  // The legacy implementation writes the live layout to cockpitLayout and
  // snapshots the current page into cockpitLayoutByBoardPage on tab change.
  // Exercise that actual save path and prove returning does not lose content.
  const tabs=await evalPage(c,`Array.from(document.querySelectorAll('[role="tablist"][aria-label="Tafelseiten"] [role="tab"]')).map((t,index)=>({index:index+1,active:t.getAttribute('aria-selected')==='true'}))`);
  const active=tabs.find(t=>t.active),other=tabs.find(t=>!t.active);
  if(!active||!other)throw new Error('Expected two distinct old board pages');
  const tabSelector=index=>'[role="tablist"][aria-label="Tafelseiten"] [role="tab"][aria-label^="Tafelseite '+index+' ·"]';
  await click(c,tabSelector(other.index));
  await until(c,'old alternate page selected','document.querySelector('+q(tabSelector(other.index))+')?.getAttribute("aria-selected")==="true"');
  await click(c,tabSelector(active.index));
  await until(c,'old custom page selected again','document.querySelector('+q(tabSelector(active.index))+')?.getAttribute("aria-selected")==="true"');
  await until(c,'old page round trip retains task and exact position',`(() => {const w=document.querySelector(${q(frame)});return w?.textContent.includes(${q(upgradeBoardTask)})&&Math.abs(parseFloat(w.style.left)-${position.x})<.5&&Math.abs(parseFloat(w.style.top)-${position.y})<.5;})()`);
  return {...position,pageIndex:active.index};
}
function assertCockpitSeed(state,position){
  const widget=state.cockpitLayout?.find(w=>w.type==='instruction'&&w.settings?.taskText===upgradeBoardTask);
  if(!widget||!widget.visible||Math.abs(widget.x-position.x)>.5||Math.abs(widget.y-position.y)>.5)throw new Error('Customized instruction or exact moved coordinates missing from exported old layout');
  const pages=state.boardSettings?.cockpitLayoutByBoardPage;
  if(!pages||!Object.values(pages).some(perClass=>Object.values(perClass).some(layout=>Array.isArray(layout)&&layout.some(w=>w.type==='instruction'&&w.settings?.taskText===upgradeBoardTask))))throw new Error('Customized board page missing from old export');
  console.log('PASS Explicitly seeded board page, custom instruction settings and moved widget coordinates exist in old encrypted backup');
}


const upgradeKelGoal='Atlas Upgrade – Silben sicher lesen';
const upgradeKelProgress='Atlas Upgrade – drei Silben selbstständig gelesen';
async function seedKelData(c){
  await goTo(c,'kel','KEL-Gespräche');
  await until(c,'old KEL page ready','Boolean(document.querySelector("[data-kel-shared-dossier-portal]"))||Array.from(document.querySelectorAll("button")).some(b=>b.textContent.includes("Neues Protokoll"))');
  if(await evalPage(c,'Array.from(document.querySelectorAll("button")).some(b=>b.textContent.includes("Zu den Protokollen"))'))await clickText(c,'Zu den Protokollen');
  else if(!await evalPage(c,'Array.from(document.querySelectorAll("button")).some(b=>b.textContent.includes("Neues Protokoll"))'))await clickText(c,'Protokolle');
  await until(c,'KEL protocols ready','Array.from(document.querySelectorAll("button")).some(b=>b.textContent.includes("Neues Protokoll")&&!b.disabled)');
  await clickText(c,'Neues Protokoll');
  await until(c,'old quick entry ready','Boolean(document.querySelector("[data-kel-quick-entry]"))');
  const pupilId=await evalPage(c,'document.querySelector("#kel-quick-student")?.options[1]?.value');
  if(!pupilId)throw new Error('No synthetic KEL pupil');
  const setControl=async(selector,value)=>{
    const changed=await evalPage(c,`(() => {const e=document.querySelector(${q(selector)});if(!e)return false;const proto=e instanceof HTMLSelectElement?HTMLSelectElement.prototype:e instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(e,${q(value)});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
    if(!changed)throw new Error('Missing old KEL control: '+selector);
  };
  await setControl('#kel-quick-student',pupilId);
  await click(c,'[data-kel-quick-add-goal]');
  await setControl('[data-kel-quick-goals] input[placeholder="Konkretes Ziel"]',upgradeKelGoal);
  await click(c,'[data-kel-open-completion-review]');
  await until(c,'KEL completion review','Boolean(document.querySelector("[data-kel-review-confirm-save]"))');
  await click(c,'[data-kel-review-confirm-save]');
  await until(c,'saved KEL protocol','Array.from(document.querySelectorAll("button")).some(b=>b.textContent.includes("Protokoll ansehen"))');
  await clickText(c,'Protokoll ansehen');
  await until(c,'KEL progress section','Boolean(document.querySelector("[data-kel-goal-progress-add]"))');
  await click(c,'[data-kel-goal-progress-add]');
  await until(c,'KEL progress editor','Boolean(document.querySelector("[data-kel-goal-progress-editor]"))');
  await setControl('[data-kel-goal-progress-editor] textarea',upgradeKelProgress);
  await click(c,'[data-kel-goal-progress-save]');
  await until(c,'saved dated KEL observation','document.querySelector("[data-kel-goal-progress-history]")?.textContent.includes('+q(upgradeKelProgress)+')');
  return pupilId;
}
function assertKelSeed(state,pupilId){
  const scope=state.classes?.find(c=>c.schueler?.some(s=>s.id===pupilId));
  if(!scope)throw new Error('KEL pupil missing from exported class');
  for(const [label,data] of [['app',state],['class',scope]]){
    const meeting=data.kelGespraeche?.find(m=>m.schuelerId===pupilId&&JSON.stringify(m).includes(upgradeKelGoal));
    if(!meeting||!JSON.stringify(meeting).includes(upgradeKelProgress))throw new Error('Saved KEL goal and dated progress missing in '+label);
  }
  console.log('PASS Explicitly seeded KEL goal and dated progress exist in both exported scopes');
}


const upgradeMaterialTitle='Atlas Upgrade – persönliches MINT-Material';
const upgradeMaterialLink='https://example.org/atlas-upgrade-mint';
const upgradeMaterialCollections=['Atlas Upgrade MINT','Atlas Upgrade Mathematik'];
async function seedMaterialData(c){
  await goTo(c,'materialien','Materialbibliothek');
  await until(c,'legacy material library ready','document.body.innerText.includes("Meine Materialbibliothek")&&document.body.innerText.includes("Material hinzufügen")');
  await clickText(c,'Material hinzufügen');
  await until(c,'material type picker','document.body.innerText.includes("Externen Link einfügen")');
  await clickText(c,'Externen Link einfügen');
  await until(c,'material editor ready','document.body.innerText.includes("Meine Sammlungen (optional)")');
  await fill(c,'URL / Link',upgradeMaterialLink);
  await fill(c,'Titel *',upgradeMaterialTitle);
  await fill(c,'Meine Sammlungen (optional)',upgradeMaterialCollections.join(', '));
  const saved=await evalPage(c,`(() => {const e=document.querySelector('[role="dialog"][aria-labelledby="material-dialog-title"]');const b=Array.from(e?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Speichern'&&!b.disabled);if(!b)return false;b.click();return true;})()`);
  if(!saved)throw new Error('Legacy material save unavailable');
  await until(c,'old material visibly saved','document.body.innerText.includes('+q(upgradeMaterialTitle)+')&&!document.querySelector(\'[role="dialog"][aria-labelledby="material-dialog-title"]\')');
  await assertMaterialUI(c);
}
async function assertMaterialUI(c){
  await until(c,'personal material collections available',`(() => {const s=document.querySelector('[aria-label="Persönliche Sammlung auswählen"]');return !!s&&${q(upgradeMaterialCollections)}.every(name=>Array.from(s.options).some(o=>o.value===name));})()`);
  await fill(c,'Persönliche Sammlung auswählen',upgradeMaterialCollections[0]);
  await until(c,'personal collection filters to saved material','document.body.innerText.includes('+q(upgradeMaterialTitle)+')&&document.querySelector(\'[aria-label="Persönliche Sammlung auswählen"]\')?.value==='+q(upgradeMaterialCollections[0]));
}
function assertMaterialSeed(state){
  const m=state.materialien?.find(m=>m.titel===upgradeMaterialTitle);
  if(!m||m.typ!=='link'||m.externerLink!==upgradeMaterialLink||!upgradeMaterialCollections.every(name=>m.sammlungen?.includes(name))||!m.id||!m.erstelltAm)throw new Error('Saved synthetic material and personal collections missing from legacy export');
  console.log('PASS Explicitly seeded personal material link, ID, date and collections exist in old encrypted backup');
}


const upgradeAppointment='Atlas Upgrade – synthetische Konferenz';
const fridayHeader=`Array.from(document.querySelectorAll('button')).find(b=>b.classList.contains('group/header')&&b.querySelector('span')?.textContent.trim()==='Freitag')`;
const fridaySchoolBadge=`Array.from((${fridayHeader})?.parentElement?.querySelectorAll('div.bg-emerald-500')||[]).some(el=>el.textContent.trim()==='Schultag'&&el.getClientRects().length>0)`;
async function seedCalendarData(c){
  await goTo(c,'wochenplanung','Wochenplan');
  await until(c,'Wednesday appointment action available','Boolean(document.querySelector(\'button[aria-label="Termin am Mittwoch hinzufügen"]\'))');
  await click(c,'button[aria-label="Termin am Mittwoch hinzufügen"]');
  await until(c,'legacy conference editor','document.body.innerText.includes("Termin / Konferenz planen")');
  await fill(c,'Beschreibung / Thema',upgradeAppointment);
  await fill(c,'Einheitstyp','konferenz');
  const saved=await evalPage(c,`(() => {const h=Array.from(document.querySelectorAll('h3')).find(h=>h.textContent.trim()==='Termin / Konferenz planen');const root=h?.parentElement?.parentElement?.parentElement;const b=Array.from(root?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Speichern'&&!b.disabled);if(!b)return false;b.click();return true;})()`);
  if(!saved)throw new Error('Legacy conference save unavailable');
  await until(c,'old conference visible','document.querySelector("#weekly-plan-grid")?.textContent.includes('+q(upgradeAppointment)+')&&!document.body.innerText.includes("Termin / Konferenz planen")');
  await until(c,'Friday date header ready','Boolean('+fridayHeader+')');
  const label=await evalPage(c,'('+fridayHeader+').innerText.trim()');
  await evalPage(c,'('+fridayHeader+').click()');
  await until(c,'calendar status menu ready','Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="Frei / Ferien")');
  const marked=await evalPage(c,`(() => {const parent=(${fridayHeader})?.parentElement;const b=Array.from(parent?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Schultag');if(!b||b.disabled)return false;b.click();return true;})()`);
  if(!marked)throw new Error('Legacy calendar override unavailable');
  await until(c,'Friday explicit school day visible',fridaySchoolBadge);
  return label;
}
function assertCalendarSeed(state){
  const hasAppointment=plan=>Object.values(plan||{}).some(week=>week?.Mittwoch?.zeitunabhaengig?.some(e=>e.thema===upgradeAppointment&&e.type==='konferenz'&&e.id));
  if(!hasAppointment(state.wochenplanung)||!state.classes?.some(c=>hasAppointment(c.wochenplanung)))throw new Error('Conference missing from old global or class weekly plan');
  const overrides=Object.entries(state.calendarOverrides||{}).filter(([date,status])=>status==='school'&&new Date(date+'T12:00:00Z').getUTCDay()===5);
  if(!overrides.length)throw new Error('Explicit Friday school-day override missing from old backup');
  console.log('PASS Explicitly seeded Wednesday conference and Friday calendar override exist in old encrypted backup');
}
async function assertCalendarUI(c,label){
  await goTo(c,'wochenplanung','Wochenplan');
  await until(c,'Atlas conference visible','document.querySelector("#weekly-plan-grid")?.textContent.includes('+q(upgradeAppointment)+')');
  await until(c,'Atlas preserves selected Friday date and explicit school day','Boolean('+fridayHeader+')&&('+fridayHeader+').innerText.trim()==='+q(label)+'&&('+fridaySchoolBadge+')');
}


const upgradeProfileName='Atlas Upgrade – persönlicher Arbeitsbereich';
const profileDialog='[role="dialog"][aria-label="Layouts und Schnell-Slots"]';
async function openProfileDialog(c){
  await until(c,'cockpit settings action available','Boolean(document.querySelector(\'button[aria-label="Cockpit-Einstellungen"]\')?.getClientRects().length)');
  await click(c,'button[aria-label="Cockpit-Einstellungen"]');
  await until(c,'cockpit settings menu open','Boolean(document.querySelector("#klassio-cockpit-settings"))');
  const opened=await evalPage(c,`(() => {const menu=document.querySelector('#klassio-cockpit-settings');const b=Array.from(menu?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Layouts & Schnell-Slots');if(!b||b.disabled)return false;b.click();return true;})()`);
  if(!opened)throw new Error('Workspace profile action unavailable');
  await until(c,'workspace profile dialog open','Boolean(document.querySelector('+q(profileDialog)+'))');
}
async function seedWorkspaceProfile(c){
  await openProfileDialog(c);
  await fill(c,'Neues Profil (z.B. Morgenkreis)',upgradeProfileName);
  const saved=await evalPage(c,`(() => {const dialog=document.querySelector(${q(profileDialog)});const b=Array.from(dialog?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Speichern'&&!b.disabled);if(!b)return false;b.click();return true;})()`);
  if(!saved)throw new Error('Workspace profile save unavailable');
  await until(c,'named workspace profile visibly saved','document.querySelector('+q(profileDialog)+')?.textContent.includes('+q(upgradeProfileName)+')');
  await click(c,'button[aria-label="Layouts und Schnell-Slots schließen"]');
}
function assertWorkspaceProfileSeed(state,position){
  const matches=(state.workspaceProfiles||[]).filter(p=>p.name===upgradeProfileName);
  if(matches.length!==1)throw new Error('Expected exactly one named legacy workspace profile');
  const p=matches[0];
  const w=p.layout?.find(w=>w.type==='instruction'&&w.settings?.taskText===upgradeBoardTask);
  if(!p.id||!p.createdAt||!w||!w.visible||Math.abs(w.x-position.x)>.5||Math.abs(w.y-position.y)>.5||!Number.isFinite(w.w)||!Number.isFinite(w.h))throw new Error('Saved workspace profile metadata or custom widget geometry/settings missing');
  if(!isDeepStrictEqual(p.layout,state.cockpitLayout))throw new Error('Legacy profile differs from active board at save');
  console.log('PASS Explicitly seeded personal workspace profile with complete layout and widget settings exists in old encrypted backup');
}
async function assertWorkspaceProfileUI(c,position){
  const frame='#widget-board-stage [data-widget-type="instruction"]';
  const other=await evalPage(c,`Array.from(document.querySelectorAll('[role="tablist"][aria-label="Tafelseiten"] [role="tab"]')).find(t=>t.getAttribute('aria-selected')!=='true')?.getAttribute('aria-label')`);
  if(!other)throw new Error('Alternate board page unavailable for profile loading check');
  const page='[role="tablist"][aria-label="Tafelseiten"] [role="tab"][aria-label='+q(other)+']';
  await click(c,page);
  await until(c,'alternate board selected before loading profile','document.querySelector('+q(page)+')?.getAttribute("aria-selected")==="true"');
  await until(c,'alternate board does not already display saved instruction','!document.querySelector('+q(frame)+')?.textContent.includes('+q(upgradeBoardTask)+')');
  await openProfileDialog(c);
  const loaded=await evalPage(c,`(() => {const d=document.querySelector(${q(profileDialog)});const title=Array.from(d?.querySelectorAll('span')||[]).find(n=>n.textContent.trim()===${q(upgradeProfileName)});const card=title?.parentElement?.parentElement;const b=Array.from(card?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Laden'&&!b.disabled);if(!b)return false;b.click();return true;})()`);
  if(!loaded)throw new Error('Saved workspace profile could not be loaded in Atlas');
  await until(c,'Atlas loads original named profile onto alternate board',`(() => {const w=document.querySelector(${q(frame)});return !document.querySelector(${q(profileDialog)})&&w?.textContent.includes(${q(upgradeBoardTask)})&&Math.abs(parseFloat(w.style.left)-${position.x})<.5&&Math.abs(parseFloat(w.style.top)-${position.y})<.5;})()`);
  console.log('PASS Atlas loads saved personal workspace profile with original task and coordinates');
}


const upgradeSeatingName='Atlas Upgrade – persönliche Sitzordnung';
const seatingStatus='[aria-label="Sitzplan-Status"]';
const seatingSelect='[aria-label="Gespeicherte Sitzordnung auswählen"]';
async function openSeatingEditor(c){
  await goTo(c,'sitzplan','Sitzplan');
  await until(c,'seating toolbar ready','Boolean(document.querySelector("[data-seating-toolbar]"))');
  const mode='[aria-label="Sitzplan-Modus"]';
  const plan=await evalPage(c,`(() => {const b=Array.from(document.querySelector(${q(mode)})?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Planen');if(!b)return false;if(b.getAttribute('aria-pressed')!=='true')b.click();return true;})()`);
  if(!plan)throw new Error('Seating editor unavailable');
  await until(c,'saved seating controls ready','Boolean(document.querySelector(\'[aria-label="Gespeicherte Sitzordnungen"]\'))');
}
async function seedSeatingData(c){
  await openSeatingEditor(c);
  const oldCount=await evalPage(c,`document.querySelector(${q(seatingStatus)})?.textContent.match(/(\\d+)\\/(\\d+) Kinder platziert/)?.slice(1).map(Number)`);
  if(!oldCount||!oldCount[1])throw new Error('Synthetic roster missing for seating plan');
  // An empty room hides the toolbar presets in Planen mode. Use the actual
  // visible starter card in Alltag instead of clicking a hidden control.
  const toolbarPreset='button[title="Raum-Vorlagen & Formationen"]';
  if(await evalPage(c,'Boolean(document.querySelector('+q(toolbarPreset)+')?.getClientRects().length)')){
    await click(c,toolbarPreset);
    await until(c,'room preset menu open','document.body.textContent.includes("Wähle eine Raumvorlage:")');
  }else{
    const everyday=await evalPage(c,`(() => {const b=Array.from(document.querySelector('[aria-label="Sitzplan-Modus"]')?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Alltag'&&b.getClientRects().length);if(!b)return false;b.click();return true;})()`);
    if(!everyday)throw new Error('Empty-room starter mode unavailable');
    await until(c,'visible empty-room starter',`Array.from(document.querySelectorAll('button')).some(b=>b.getClientRects().length&&b.textContent.includes('Klassische Reihen'))`);
  }
  // Select by the actual accessible label text, not the first nested span or
  // a particular explanatory subtitle. Both the empty-room starter and the
  // toolbar menu offer the same rows preset in the legacy implementation.
  const preset=`Array.from(document.querySelectorAll('button')).filter(b=>!b.disabled&&b.getClientRects().length&&b.textContent.includes('Klassische Reihen')).sort((a,b)=>a.textContent.length-b.textContent.length)[0]`;
  try{await until(c,'rows room preset available','Boolean('+preset+')');}
  catch(error){
    console.log('Room preset diagnostic:',await evalPage(c,`Array.from(document.querySelectorAll('button')).filter(b=>b.textContent.includes('Reihen')||b.textContent.includes('Raumvorlagen')).map(b=>({text:b.textContent.trim(),visible:b.getClientRects().length>0,disabled:b.disabled}))`));
    throw error;
  }
  // The old implementation prompts only when the room already contains seats or furniture.
  // Permit exactly the expected confirmation, if it appears; never accept arbitrary prompts.
  const before=c.dialogSeen.length;
  c.dialogQueue.push({type:'confirm',accept:true});
  await evalPage(c,'('+preset+').click()');
  if(c.dialogSeen.length===before)c.dialogQueue.pop();
  await until(c,'all synthetic pupils placed',`document.querySelector(${q(seatingStatus)})?.textContent.includes(${q(oldCount[1]+'/'+oldCount[1]+' Kinder platziert')})`);
  await openSeatingEditor(c);
  const previousDialogs=c.dialogSeen.length;
  c.dialogQueue.push({type:'prompt',accept:true,text:upgradeSeatingName});
  await clickText(c,'Aktuelle speichern');
  await until(c,'named seating layout selected',`document.querySelector(${q(seatingSelect)})?.selectedOptions[0]?.textContent.trim()===${q(upgradeSeatingName)}`);
  if(c.dialogSeen.length!==previousDialogs+1||c.dialogSeen.at(-1)!=='prompt')throw new Error('Expected named seating layout prompt');
  const id=await evalPage(c,'document.querySelector('+q(seatingSelect)+').value');
  if(!id)throw new Error('Missing saved seating ID');
  await clickText(c,'Als Standard');
  await until(c,'saved seating layout marked default',`document.querySelector(${q(seatingSelect)})?.selectedOptions[0]?.textContent.includes('★ Standard')&&document.querySelector(${q(seatingSelect)})?.value===${q(id)}`);
  return {id,count:oldCount[1]};
}
function assertSeatingSeed(state,seed){
  const scope=state.classes?.find(c=>c.sitzplanLayouts?.some(p=>p.id===seed.id));
  if(!scope)throw new Error('Saved seating layout missing from class snapshot');
  for(const [label,data] of [['app',state],['class',scope]]){
    const p=data.sitzplanLayouts?.find(p=>p.id===seed.id);
    if(!p||p.name!==upgradeSeatingName||!p.createdAt||data.sitzplanDefaultLayoutId!==seed.id||Object.keys(p.positions||{}).length!==seed.count||!p.objects?.some(o=>o.type==='blackboard')||!p.objects?.some(o=>o.type==='rectangle'))throw new Error('Incomplete saved seating arrangement in '+label);
    if(!isDeepStrictEqual(p.positions,data.sitzplan_schueler)||!isDeepStrictEqual(p.objects,data.sitzplan_objekte))throw new Error('Saved seating snapshot differs from room in '+label);
  }
  console.log('PASS Explicitly seeded student seats, classroom furniture, named seating snapshot and default ID exist in both exported scopes');
}
async function assertSeatingUI(c,seed){
  await openSeatingEditor(c);
  await until(c,'Atlas preserves default seating layout',`Array.from(document.querySelector(${q(seatingSelect)})?.options||[]).some(o=>o.value===${q(seed.id)}&&o.textContent.includes(${q(upgradeSeatingName)})&&o.textContent.includes('★ Standard'))`);
  await until(c,'Atlas shows all original students seated',`document.querySelector(${q(seatingStatus)})?.textContent.includes(${q(seed.count+'/'+seed.count+' Kinder platziert')})`);
}
const dutiesFrame='[data-widget-type="dienste"][data-widget-minimized="false"]';
const dutyAssignDialog='dialog[open][aria-label="Kinder zuordnen"]';
async function openDutiesWidget(c){
  await goTo(c,'cockpit','Lehrercockpit');
  await until(c,'cockpit ready for duties','Boolean(document.querySelector("#widget-board-stage"))');
  const ready='Boolean(document.querySelector('+q(dutiesFrame+' #widget-dienste-container')+')?.getClientRects().length)';
  if(!await evalPage(c,ready)){
    // Klassendienste belongs to the archive, not the regular teaching library.
    if(await evalPage(c,'Boolean(document.querySelector("#open-cockpit-widget-archive"))')){
      await click(c,'#open-cockpit-widget-archive');
    }else{
      await click(c,'button[aria-label="Cockpit-Einstellungen"]');
      await until(c,'cockpit settings menu open','Boolean(document.querySelector("#klassio-cockpit-settings"))');
      const opened=await evalPage(c,`(() => {const menu=document.querySelector('#klassio-cockpit-settings');const b=Array.from(menu?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Widget-Archiv');if(!b||b.disabled)return false;b.click();return true;})()`);
      if(!opened)throw new Error('Widget archive action unavailable');
    }
    const archive='dialog[open][aria-labelledby="cockpit-archive-title"]';
    await until(c,'widget archive open','Boolean(document.querySelector('+q(archive)+'))');
    const control=archive+' [data-archived-widget="dienste"]';
    await until(c,'class duty widget archive entry','Boolean(document.querySelector('+q(control)+'))');
    await click(c,control);
  }
  await until(c,'class duty widget opened',ready);
}
async function leaveDutiesArchive(c){
  if(await evalPage(c,'Boolean(document.querySelector("#open-cockpit-widget-archive"))')){
    await clickText(c,'Zurück zur Tafel');
    await until(c,'teaching board visible after duties','Boolean(document.querySelector(".klassio-widget-dock"))&&!document.querySelector("#open-cockpit-widget-archive")');
  }
}
async function openDutyAssignment(c,id){
  const edit='button[aria-label="Klassendienste bearbeiten"]';
  if(await evalPage(c,'Boolean(document.querySelector('+q(edit)+'))'))await click(c,edit);
  const trigger='#dienst-item-'+id+' button[title="Kinder zuordnen"]';
  await until(c,'specific class duty assignment action','Boolean(document.querySelector('+q(trigger)+'))');
  await click(c,trigger);
  await until(c,'class duty assignment roster open','Boolean(document.querySelector('+q(dutyAssignDialog)+'))');
}
async function seedDutiesData(c){
  await openDutiesWidget(c);
  if(await evalPage(c,'Boolean(document.querySelector("#dienste-empty-state"))'))await clickText(c,'Dienste einrichten');
  await until(c,'class duty overview available','Boolean(document.querySelector("[data-dienst-overview]"))');
  const dutyId=await evalPage(c,'document.querySelector("[data-dienst-overview]").dataset.dienstOverview');
  if(!dutyId)throw new Error('Missing real duty ID');
  await openDutyAssignment(c,dutyId);
  const pupil=await evalPage(c,`(() => {const d=document.querySelector(${q(dutyAssignDialog)});const b=Array.from(d?.querySelectorAll('[data-dienst-assign-student][aria-pressed="false"]')||[]).find(b=>!b.textContent.includes('fehlt'));return b?.dataset.dienstAssignStudent;})()`);
  if(!pupil)throw new Error('No unassigned synthetic pupil for duty');
  const button=dutyAssignDialog+' [data-dienst-assign-student='+q(pupil)+']';
  await click(c,button);
  await until(c,'synthetic duty assignment selected','document.querySelector('+q(button)+')?.getAttribute("aria-pressed")==="true"');
  await clickText(c,'Schließen ✕');
  await until(c,'duty assignment dialog closed','!document.querySelector('+q(dutyAssignDialog)+')');
  await leaveDutiesArchive(c);
  return {dutyId,pupil};
}
function assertDutiesSeed(state,seed){
  const scope=state.classes?.find(c=>c.dienste?.some(d=>d.id===seed.dutyId));
  if(!scope)throw new Error('Class duty missing from class backup');
  for(const [label,data] of [['app',state],['class',scope]]){
    const d=data.dienste?.find(d=>d.id===seed.dutyId);
    if(!d?.titel||!d.schuelerIds?.includes(seed.pupil))throw new Error('Saved class duty or student assignment missing in '+label);
  }
  console.log('PASS Explicitly seeded class duty and student assignment exist in both exported scopes');
}
async function assertDutiesUI(c,seed){
  await openDutiesWidget(c);
  await openDutyAssignment(c,seed.dutyId);
  const button=dutyAssignDialog+' [data-dienst-assign-student='+q(seed.pupil)+']';
  await until(c,'Atlas shows original assigned duty pupil','document.querySelector('+q(button)+')?.getAttribute("aria-pressed")==="true"');
  await clickText(c,'Schließen ✕');
  await until(c,'restored duty assignment dialog closed','!document.querySelector('+q(dutyAssignDialog)+')');
  await leaveDutiesArchive(c);
}


const upgradeCashIncome='Atlas Upgrade – synthetische Einnahme';
const upgradeCashExpense='Atlas Upgrade – synthetische Ausgabe';
const upgradeChecklistTitle='Atlas Upgrade – synthetischer Ausflug';
const upgradeChecklistDate='2027-02-10';
const checklistCard=`Array.from(document.querySelectorAll('h3')).find(h=>h.textContent.trim()===${q(upgradeChecklistTitle)})?.parentElement?.parentElement?.parentElement`;
async function openOrgaTab(c,tab){
  await goTo(c,'orga','Kasse & Orga');
  await until(c,'orga header ready','Array.from(document.querySelectorAll("h1")).some(h=>h.textContent.trim()==="Kasse & Orga")');
  if(await evalPage(c,`Array.from(document.querySelectorAll('h2')).some(h=>h.textContent.trim()===${q(tab)})`))return;
  const opened=await evalPage(c,`(() => {const h=Array.from(document.querySelectorAll('h1')).find(h=>h.textContent.trim()==='Kasse & Orga');let root=h;while(root&&!Array.from(root.querySelectorAll('button')).some(b=>b.textContent.trim()==='Mehr'&&b.getClientRects().length))root=root.parentElement;const b=Array.from(root?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Mehr'&&b.getClientRects().length);if(!b)return false;b.click();return true;})()`);
  if(!opened)throw new Error('Orga menu unavailable');
  await until(c,'orga menu ready','document.body.textContent.includes("Organisationsbereiche")');
  const selected=await evalPage(c,`(() => {const b=Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim().startsWith(${q(tab+' (')})&&b.getClientRects().length);if(!b)return false;b.click();return true;})()`);
  if(!selected)throw new Error('Orga tab unavailable: '+tab);
  await until(c,tab+' ready',`Array.from(document.querySelectorAll('h2')).some(h=>h.textContent.trim()===${q(tab)})`);
}
async function seedOrgaData(c){
  await openOrgaTab(c,'Kassenbuch & Journal');
  const balance=await evalPage(c,`Array.from(document.querySelectorAll('span')).find(s=>s.textContent.trim()==='Aktuelles Guthaben')?.nextElementSibling?.textContent.trim()`);
  if(balance===undefined)throw new Error('Initial cash balance unavailable');
  for(const [type,title,amount] of [['Einnahme (+)',upgradeCashIncome,'21,50'],['Ausgabe (-)',upgradeCashExpense,'7,25']]){
    await clickText(c,'Manuelle Buchung');
    await until(c,'manual transaction form ready','Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="Buchung eintragen")');
    await clickText(c,type);
    await fill(c,'Verwendungszweck',title);
    await fill(c,'Betrag (€)',amount);
    await clickText(c,'Buchung eintragen');
    await until(c,'synthetic transaction saved',`Array.from(document.querySelectorAll('div')).some(e=>e.childElementCount===0&&e.textContent===${q(title)})`);
    await until(c,'transaction editor closed','!Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="Buchung eintragen")');
  }
  const finalBalance=await evalPage(c,`Array.from(document.querySelectorAll('span')).find(s=>s.textContent.trim()==='Aktuelles Guthaben')?.nextElementSibling?.textContent.trim()`);
  const euros=t=>Number(t.replace(/[^0-9,.-]/g,'').replace(/\\./g,'').replace(',','.'));
  if(Math.abs(euros(finalBalance)-euros(balance)-14.25)>.001)throw new Error('Incorrect synthetic cash balance delta');
  await openOrgaTab(c,'Ausflüge & Checklisten');
  await clickText(c,'Neue Checkliste');
  await until(c,'checklist editor ready','Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="Checkliste anlegen")');
  await fill(c,'Titel des Ausflugs / der Aufgabe',upgradeChecklistTitle);
  await fill(c,'Termin (optional)',upgradeChecklistDate);
  await clickText(c,'Checkliste anlegen');
  await until(c,'synthetic checklist saved','Boolean('+checklistCard+')');
  const cell='('+checklistCard+').querySelector("tbody tr td:nth-child(2)")';
  await until(c,'synthetic checklist first pupil available','Boolean('+cell+')');
  const pupilName=await evalPage(c,'('+cell+').parentElement.firstElementChild.textContent.trim()');
  await evalPage(c,'('+cell+').click()');
  await until(c,'synthetic checklist entry checked','Boolean(('+cell+').querySelector(".bg-emerald-500 svg"))');
  return {balance:finalBalance,pupilName};
}
function assertOrgaSeed(state,seed){
  const scope=state.classes?.find(c=>c.checklisten?.some(p=>p.titel===upgradeChecklistTitle));
  if(!scope)throw new Error('Checklist missing from class snapshot');
  for(const [label,data] of [['app',state],['class',scope]]){
    const transactions=data.klassenkasse?.transaktionen||[];
    const income=transactions.find(t=>t.titel===upgradeCashIncome);
    const expense=transactions.find(t=>t.titel===upgradeCashExpense);
    if(!income?.id||!income.datum||income.betrag!==21.5||income.typ!=='plus'||!expense?.id||!expense.datum||expense.betrag!==7.25||expense.typ!=='minus')throw new Error('Missing synthetic cash transaction in '+label);
    const checklist=data.checklisten?.find(p=>p.titel===upgradeChecklistTitle);
    const column=checklist?.spalten?.find(p=>p.label==='Einverständnis');
    const pupil=data.schueler?.find(p=>(p.nachname+' '+p.vorname).trim()===seed.pupilName);
    if(!checklist?.id||!checklist.datum?.startsWith(upgradeChecklistDate)||checklist.spalten?.length!==2||!column||!pupil||checklist.eintraege?.[pupil.id]?.[column.id]!==true)throw new Error('Missing synthetic dated checklist and checked entry in '+label);
  }
  console.log('PASS Explicitly seeded income, expense, dated checklist and student checkmark exist in both exported scopes');
}
async function assertOrgaUI(c,seed){
  await openOrgaTab(c,'Kassenbuch & Journal');
  for(const title of [upgradeCashIncome,upgradeCashExpense])await until(c,'Atlas shows saved transaction '+title,`Array.from(document.querySelectorAll('div')).some(e=>e.childElementCount===0&&e.textContent===${q(title)})`);
  await until(c,'Atlas preserves exact cash balance',`Array.from(document.querySelectorAll('span')).find(s=>s.textContent.trim()==='Aktuelles Guthaben')?.nextElementSibling?.textContent.trim()===${q(seed.balance)}`);
  await openOrgaTab(c,'Ausflüge & Checklisten');
  await until(c,'Atlas preserves original checked checklist entry',`(() => {const card=${checklistCard};const row=Array.from(card?.querySelectorAll('tbody tr')||[]).find(r=>r.firstElementChild.textContent.trim()===${q(seed.pupilName)});return Boolean(row?.querySelector('td:nth-child(2) .bg-emerald-500 svg'));})()`);
}


const upgradeYearTopic='Atlas Upgrade – Jahresplanung Rechnen';
const upgradeYearMaterial='Atlas Upgrade – Rechenmaterial S. 42–45';
const yearCells='td[role="button"][aria-label]';
async function openYearPlan(c){
  await goTo(c,'jahresplanung','Jahresplanung');
  await until(c,'year planner header ready','Boolean(document.querySelector("[data-yearly-header]"))');
  const topics=await evalPage(c,`Array.from(document.querySelectorAll('[data-yearly-header] button')).find(b=>b.textContent.trim()==='Themen & Stoff')?.getAttribute('aria-pressed')`);
  if(topics==='false')await clickText(c,'Themen & Stoff');
  const table=await evalPage(c,`Array.from(document.querySelectorAll('[data-yearly-header] button')).find(b=>b.textContent.trim()==='Tabelle')?.getAttribute('aria-pressed')`);
  if(table==='false')await clickText(c,'Tabelle');
  await until(c,'year planner table ready','Boolean(document.querySelector('+q(yearCells)+'))');
}
async function seedYearPlan(c){
  await openYearPlan(c);
  const target=await evalPage(c,`(() => {const cells=Array.from(document.querySelectorAll(${q(yearCells)})).filter(e=>e.getClientRects().length&&e.getAttribute('aria-label').endsWith(': leer'));return (cells.find(e=>/Mathe/i.test(e.getAttribute('aria-label')))||cells[0])?.getAttribute('aria-label');})()`);
  if(!target)throw new Error('No empty legacy yearly plan cell');
  const selector=yearCells+'[aria-label='+q(target)+']';
  await click(c,selector);
  await until(c,'year plan editor ready','Array.from(document.querySelectorAll("h3")).some(h=>h.textContent.trim()==="Jahresplanung bearbeiten")');
  await fill(c,'Hauptthema / Inhalt',upgradeYearTopic);
  await fill(c,'Buch / Materialien / Seiten',upgradeYearMaterial);
  await clickText(c,'Plan speichern');
  await until(c,'synthetic annual plan saved',`Array.from(document.querySelectorAll(${q(yearCells)})).some(e=>e.getAttribute('aria-label').startsWith(${q(target.slice(0,-4))})&&e.getAttribute('aria-label').includes(${q(upgradeYearTopic)}))`);
  return target.slice(0,-4);
}
function assertYearPlanSeed(state,prefix){
  const week=prefix.split(',')[0].replace(/^KW /,'').trim();
  if(!week||!Number.isInteger(Number(week))||Number(week)<1||Number(week)>53)throw new Error('Year plan week not identified: '+prefix);
  const matches=data=>Object.entries(data.jahresplanung?.[week]||{}).filter(([,p])=>p.thema===upgradeYearTopic&&p.buch===upgradeYearMaterial&&p.type==='standard');
  const global=matches(state);
  if(global.length!==1||!state.classes?.some(c=>matches(c).some(([id,p])=>id===global[0][0]&&isDeepStrictEqual(p,global[0][1]))))throw new Error('Synthetic yearly plan missing from original week or class');
  console.log('PASS Explicitly seeded yearly plan topic and materials in original week and subject exist in both exported scopes');
}
async function assertYearPlanUI(c,prefix){
  await openYearPlan(c);
  const cell=`Array.from(document.querySelectorAll(${q(yearCells)})).find(e=>e.getAttribute('aria-label').startsWith(${q(prefix)})&&e.getAttribute('aria-label').includes(${q(upgradeYearTopic)}))`;
  await until(c,'Atlas preserves yearly plan in original week and subject','Boolean('+cell+')');
  await evalPage(c,'('+cell+').click()');
  await until(c,'Atlas shows saved year plan overview','document.body.textContent.includes("Jahresplanung · Übersicht")');
  await clickText(c,'Bearbeiten');
  await until(c,'Atlas year editor retains original material and topic',`Array.from(document.querySelectorAll('textarea')).some(e=>e.value===${q(upgradeYearTopic)})&&Array.from(document.querySelectorAll('textarea')).some(e=>e.value===${q(upgradeYearMaterial)})`);
  await clickText(c,'Abbrechen');
}


const upgradeTimetableSubject='Atlas Upgrade – individuelle Unterrichtsstunde';
const timetableSlot='button[aria-label="Freitag, 6. Stunde bearbeiten"]';
const timetableEditor='section[aria-label="Unterrichtsstunde bearbeiten"]';
async function openClassTimetable(c){
  await goTo(c,'klassenstundenplan','Klassenstundenplan');
  await until(c,'class timetable ready','Boolean(document.querySelector('+q(timetableSlot)+'))');
}
async function seedClassTimetable(c){
  await openClassTimetable(c);
  await click(c,timetableSlot);
  await until(c,'legacy timetable editor ready','Boolean(document.querySelector('+q(timetableEditor)+'))');
  const enabled=timetableEditor+' input[type="checkbox"]';
  if(!await evalPage(c,'document.querySelector('+q(enabled)+')?.checked'))await click(c,enabled);
  await until(c,'legacy timetable slot enabled','document.querySelector('+q(enabled)+')?.checked===true');
  await fill(c,'Fach / Unterricht',upgradeTimetableSubject);
  const saved=await evalPage(c,`(() => {const root=document.querySelector(${q(timetableEditor)});const b=Array.from(root?.querySelectorAll('button')||[]).find(b=>b.textContent.trim()==='Speichern'&&!b.disabled);if(!b)return false;b.click();return true;})()`);
  if(!saved)throw new Error('Legacy timetable save unavailable');
  await until(c,'individual timetable subject saved','document.querySelector('+q(timetableSlot)+')?.textContent.trim()==='+q(upgradeTimetableSubject)+'&&!document.querySelector('+q(timetableEditor)+')');
}
function assertTimetableSeed(state){
  const valid=data=>data.stammplan?.Freitag?.[6]===upgradeTimetableSubject&&data.tageplan?.Freitag?.stunden?.includes(6);
  if(!valid(state)||!state.classes?.some(valid))throw new Error('Individual timetable subject or active lesson missing from old global or class export');
  console.log('PASS Explicitly seeded class timetable subject and active Friday lesson exist in both exported scopes');
}
async function assertTimetableUI(c){
  await openClassTimetable(c);
  await until(c,'Atlas preserves individual Friday lesson','document.querySelector('+q(timetableSlot)+')?.textContent.trim()==='+q(upgradeTimetableSubject));
  await click(c,timetableSlot);
  await until(c,'Atlas preserves enabled lesson and editable subject',`(() => {const root=document.querySelector(${q(timetableEditor)});return root?.querySelector('input[type="checkbox"]')?.checked===true&&root?.querySelector('input[type="text"]')?.value===${q(upgradeTimetableSubject)};})()`);
  await clickText(c,'Abbrechen');
}


const upgradeWeightArea='Atlas Upgrade Lesen';
const weightFields='input[data-weight-subject="Deutsch"][data-weight-key]';
const weightAreaSection='section[aria-label="Teilbereiche in Deutsch"]';
const weightAreaInput=`Array.from(document.querySelector(${q(weightAreaSection)})?.querySelectorAll('li')||[]).find(li=>Array.from(li.querySelectorAll('span')).some(e=>e.textContent.trim()===${q(upgradeWeightArea)}))?.querySelector('input[type="number"]')`;
async function openWeightEditor(c){
  await goTo(c,'noten','Notenmappe');
  await until(c,'gradebook weighting trigger ready','Boolean(document.querySelector("[data-gradebook-weight-trigger]"))');
  if(!await evalPage(c,'Boolean(document.querySelector("#weight-subject"))'))await click(c,'[data-gradebook-weight-trigger]');
  await until(c,'subject weighting editor ready','Boolean(document.querySelector("#weight-subject"))');
  await fill(c,'Gewichtung für','Deutsch');
  await until(c,'German subject weighting ready','Boolean(document.querySelector('+q(weightAreaSection)+'))&&document.querySelector("#weight-subject").value==="Deutsch"');
}
async function readWeightValues(c){
  return evalPage(c,`Object.fromEntries(Array.from(document.querySelectorAll(${q(weightFields)})).map(e=>[e.dataset.weightKey,Number(e.value)]))`);
}
async function setWeightControl(c,expression,value){
  const changed=await evalPage(c,`(() => {const e=${expression};if(!e||e.disabled)return false;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${q(String(value))});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
  if(!changed)throw new Error('Weight control missing: '+expression);
  await until(c,'weight input accepts '+value,'Number(('+expression+')?.value)==='+value);
}
const validWeightTotal='Boolean(document.querySelector(\'[data-weight-distribution-preview][aria-label="Gewichtsverteilung für Deutsch: insgesamt 100 Prozent"]\'))';
async function seedWeights(c){
  await openWeightEditor(c);
  const old=await readWeightValues(c);
  if(!old||!Number.isFinite(old.lzk)||old.lzk<5)throw new Error('Legacy LZK weight cannot supply synthetic area');
  await clickText(c,'Teilbereich hinzufügen');
  await fill(c,'Eigener Teilbereich',upgradeWeightArea);
  await click(c,weightAreaSection+' form button[type="submit"]');
  await until(c,'custom learning area created','Boolean('+weightAreaInput+')');
  await setWeightControl(c,weightAreaInput,5);
  await setWeightControl(c,'document.querySelector('+q(weightFields+'[data-weight-key="lzk"]')+')',old.lzk-5);
  await until(c,'changed subject sums to 100 percent',validWeightTotal);
  await clickText(c,'Speichern');
  await until(c,'custom subject weighting saved','!document.querySelector("#weight-subject")');
  return {...old,lzk:old.lzk-5};
}
function assertWeightSeed(state,seed){
  const valid=data=>{
    const w=data.notenGewichtung?.Deutsch;
    return !!w&&Object.entries(seed).every(([key,value])=>(w[key]||0)===value)&&w.lzkAreas?.some(row=>row.area===upgradeWeightArea&&row.weight===5);
  };
  if(!valid(state)||!state.classes?.some(valid))throw new Error('Changed subject weights or custom learning area missing from global or class export');
  console.log('PASS Explicitly seeded subject weighting and named weighted learning area exist in both exported scopes');
}
async function assertWeightUI(c,seed){
  await openWeightEditor(c);
  await until(c,'Atlas preserves custom learning area weight','Number(('+weightAreaInput+')?.value)===5');
  if(!isDeepStrictEqual(await readWeightValues(c),seed))throw new Error('Atlas displayed subject weight values differ from legacy');
  await until(c,'Atlas preserves valid total weight',validWeightTotal);
  await clickText(c,'Abbrechen');
}


const upgradeDiagnosticNote='Atlas Upgrade – synthetische Diagnostiknotiz';
const upgradeDiagnosticStep='Atlas Upgrade – Rechenstrategien gezielt wiederholen';
async function diagnosticClick(c,selector,label){
  await until(c,label,'Boolean(document.querySelector('+q(selector)+')?.getClientRects().length)');
  await click(c,selector);
}
async function seedDiagnostic(c){
  await goTo(c,'diagnostik','Diagnostik');
  await diagnosticClick(c,'#card-diagnostic-individual','diagnostic individual entry ready');
  const student='button[id^="btn-select-student-"]';
  await until(c,'diagnostic student ready','Boolean(document.querySelector('+q(student)+'))');
  const id=await evalPage(c,'document.querySelector('+q(student)+').id.slice("btn-select-student-".length)');
  if(!id)throw new Error('Missing diagnostic student identity');
  await click(c,student);
  await diagnosticClick(c,'#btn-domain-mathematik','mathematics domain ready');
  await diagnosticClick(c,'#btn-area-ma-operationen','operations competency area ready');
  await diagnosticClick(c,'#btn-competency-ma-op-automatisierung','mental arithmetic competency ready');
  await diagnosticClick(c,'#btn-launch-1to1-test','individual diagnostic test launch');
  await diagnosticClick(c,'#btn-start-test-runner','diagnostic runner setup ready');
  await until(c,'diagnostic tasks ready','Boolean(document.querySelector("#btn-mark-correct")&&document.querySelector("#pill-jump-0"))');
  const count=await evalPage(c,'document.querySelectorAll("button[id^=pill-jump-]").length');
  if(!Number.isInteger(count)||count<2||count>100)throw new Error('Invalid diagnostic task count: '+count);
  for(let i=0;i<count;i++){
    await diagnosticClick(c,'#pill-jump-'+i,'diagnostic task '+(i+1)+' available');
    await diagnosticClick(c,i===1?'#btn-mark-incorrect':'#btn-mark-correct','record synthetic task response '+(i+1));
  }
  await diagnosticClick(c,'#btn-task-next','open diagnostic review');
  await until(c,'diagnostic result review ready','Boolean(document.querySelector("#textarea-next-step")&&document.querySelector("#input-general-notes"))');
  await fill(c,'Nächsten Schritt für die Förderung',upgradeDiagnosticStep);
  await fill(c,'Sehr motiviert mitgemacht',upgradeDiagnosticNote);
  await diagnosticClick(c,'#btn-save-diagnostic-result','save individual diagnostic result');
  await until(c,'individual diagnostic result saved','Boolean(document.querySelector("#btn-goto-results-overview"))');
  await click(c,'#btn-goto-results-overview');
  await assertDiagnosticDetail(c,{id,count});
  return {id,count};
}
function assertDiagnosticSeed(state,seed){
  const valid=data=>data.diagnosticResults?.some(r=>r.studentId===seed.id&&r.testId==='test-ma-kopfrechnen'&&r.notes===upgradeDiagnosticNote&&r.nextStep===upgradeDiagnosticStep&&r.rawScore===seed.count-1&&r.maxScore===seed.count&&r.competencyResults?.length>0&&r.id&&r.classId&&r.date&&r.createdAt);
  if(!valid(state)||!state.classes?.some(valid))throw new Error('Missing original diagnostic result, exact score, student link, note or next step in exported state');
  console.log('PASS Explicitly seeded diagnostic score, student assignment, teacher note and pedagogical next step exist in both exported scopes');
}
async function assertDiagnosticDetail(c,seed){
  await until(c,'diagnostic result perspective ready','Boolean(document.querySelector("#tab-perspective-kind"))');
  const student='button[id='+q('btn-select-student-'+seed.id)+']';
  await diagnosticClick(c,student,'original diagnostic student available');
  const resultCard=`(() => {const heading=Array.from(document.querySelectorAll('h4')).find(h=>h.textContent.trim()==='Letzte Diagnostik-Durchführungen');const section=heading?.parentElement?.parentElement?.parentElement;const title=Array.from(section?.querySelectorAll('span')||[]).find(e=>e.textContent.trim()==='Kopfrechnen');return title?.closest('.cursor-pointer');})()`;
  await until(c,'original arithmetic result card visible','Boolean('+resultCard+')');
  await evalPage(c,'('+resultCard+').click()');
  await until(c,'diagnostic detail dialog opened','Boolean(document.querySelector("#btn-close-result-detail-modal"))');
  await until(c,'diagnostic detail shows original note and next step',`document.body.textContent.includes(${q(upgradeDiagnosticNote)})&&document.body.textContent.includes(${q(upgradeDiagnosticStep)})`);
  await diagnosticClick(c,'#btn-close-result-detail-modal','close inspected diagnostic result');
}
async function assertDiagnosticUI(c,seed){
  await goTo(c,'diagnostik','Diagnostik');
  await until(c,'Atlas diagnostic page ready','Boolean(document.querySelector("#card-diagnostic-results")||document.querySelector("#tab-perspective-kind"))');
  if(await evalPage(c,'Boolean(document.querySelector("#card-diagnostic-results"))'))await click(c,'#card-diagnostic-results');
  await assertDiagnosticDetail(c,seed);
}


const upgradeGoalText='Atlas Upgrade – eigenes Lernziel Leseflüssigkeit';
const goalRatingLabel='Erreicht';
const goalMarker=`Array.from(document.querySelectorAll('div,span')).find(e=>e.childElementCount===0&&e.textContent.trim()===${q(upgradeGoalText)})`;
const goalWizard=`Array.from(document.querySelectorAll('h3')).find(h=>h.textContent.trim()==='Lehrplan-Wizard')?.parentElement?.parentElement?.parentElement?.parentElement`;
async function openGoalTracker(c){
  await goTo(c,'jahresplanung','Jahresplanung');
  await until(c,'goal tracker navigation ready','Boolean(document.querySelector("[data-yearly-header]"))');
  await clickText(c,'Lernziele-Tracker');
  await until(c,'German goal tracker ready','Array.from(document.querySelectorAll("h2")).some(h=>h.textContent.trim()==="Lernziele Deutsch")');
}
async function openGoalChecklist(c){
  await clickText(c,'Lehrplan-Wizard');
  await until(c,'goal wizard visible','Boolean('+goalWizard+')');
  await clickText(c,'Wochen-Checkliste');
  const goal=`Array.from((${goalWizard})?.querySelectorAll('span')||[]).find(e=>e.textContent.trim()===${q(upgradeGoalText)})`;
  await until(c,'custom goal in weekly checklist','Boolean('+goal+')');
  await evalPage(c,'('+goal+').closest(".cursor-pointer").click()');
  await until(c,'student rating rows ready',`Boolean((${goalWizard})?.querySelector('input[placeholder="Beobachtungsnotiz..."]'))`);
}
async function closeGoalWizard(c){
  const closed=await evalPage(c,`(() => {const h=Array.from(document.querySelectorAll('h3')).find(h=>h.textContent.trim()==='Lehrplan-Wizard');const b=h?.parentElement?.parentElement?.querySelector('button');if(!b)return false;b.click();return true;})()`);
  if(!closed)throw new Error('Goal wizard close action unavailable');
  await until(c,'goal wizard closed','!('+goalWizard+')');
}
async function seedLearningGoal(c){
  await openGoalTracker(c);
  await fill(c,'Eigenes Ziel...',upgradeGoalText);
  await click(c,'form:has(input[placeholder="Eigenes Ziel..."]) button[type="submit"]');
  await until(c,'custom weekly goal saved','Boolean('+goalMarker+')');
  await evalPage(c,'('+goalMarker+').closest(".cursor-pointer").click()');
  await until(c,'custom weekly goal marked complete','Boolean(('+goalMarker+')?.classList.contains("line-through"))');
  await openGoalChecklist(c);
  const firstRow=`(${goalWizard})?.querySelector('input[placeholder="Beobachtungsnotiz..."]')?.parentElement?.parentElement`;
  const name=await evalPage(c,'('+firstRow+')?.firstElementChild?.textContent.trim()');
  if(!name)throw new Error('Learning goal student name unavailable');
  const rating=`Array.from((${firstRow})?.querySelectorAll('button[aria-pressed]')||[]).find(b=>b.textContent.trim().endsWith(${q(goalRatingLabel)}))`;
  await until(c,'student goal rating action available','Boolean('+rating+')');
  await evalPage(c,'('+rating+').click()');
  await until(c,'student goal rating selected','('+rating+')?.getAttribute("aria-pressed")==="true"');
  await closeGoalWizard(c);
  return {name};
}
function assertLearningGoalSeed(state,seed){
  const valid=data=>{
    const goal=Object.entries(data.lernzielTracker?.Deutsch||{}).find(([,g])=>g.text===upgradeGoalText);
    const pupil=data.schueler?.find(p=>(p.vorname+' '+p.nachname).trim()===seed.name);
    return !!goal&&goal[1].isCustom===true&&goal[1].abgehakt===true&&!!goal[1].abgehaktAm&&Number.isInteger(goal[1].kw)&&!!pupil&&data.studentLernzielBewertungen?.[pupil.id]?.[goal[0]]===1&&data.studentLernzielSemesterBewertungen?.[pupil.id]?.['1']?.[goal[0]]===1;
  };
  if(!valid(state)||!state.classes?.some(valid))throw new Error('Missing custom completed learning goal or individual assessment in legacy and semester storage');
  console.log('PASS Explicitly seeded custom completed weekly goal and student rating in both exported scopes');
}
async function assertLearningGoalUI(c,seed){
  await openGoalTracker(c);
  await until(c,'Atlas preserves completed custom goal','Boolean(('+goalMarker+')?.classList.contains("line-through"))');
  await openGoalChecklist(c);
  const rating=`(() => {const rows=Array.from((${goalWizard})?.querySelectorAll('input[placeholder="Beobachtungsnotiz..."]')||[]).map(e=>e.parentElement.parentElement);const row=rows.find(e=>e.firstElementChild.textContent.trim()===${q(seed.name)});return Array.from(row?.querySelectorAll('button[aria-pressed]')||[]).find(b=>b.textContent.trim().endsWith(${q(goalRatingLabel)}));})()`;
  await until(c,'Atlas preserves original individual goal rating','('+rating+')?.getAttribute("aria-pressed")==="true"');
  await closeGoalWizard(c);
}


const upgradeBehaviorNote='Atlas Upgrade – synthetische private Verhaltensbeobachtung';
const publicBehaviorOption='[aria-label="Verhalten der Kinder öffentlich in der Schülerliste anzeigen"]';
const behaviorButton='.klassio-student-sidebar [aria-label="Öffentliche Schülerliste und Pluspunkte"] button[aria-label^="Verhalten von"]';
async function openBehaviorSidebar(c){
  await goTo(c,'cockpit','Lehrercockpit');
  await until(c,'student sidebar or open action available','Boolean(document.querySelector(\'.klassio-student-sidebar, button[aria-label="Schülerliste einblenden"]\'))');
  if(!await evalPage(c,'Boolean(document.querySelector(".klassio-student-sidebar")?.getClientRects().length)'))await click(c,'button[aria-label="Schülerliste einblenden"]');
  await until(c,'student sidebar visible','Boolean(document.querySelector(".klassio-student-sidebar")?.getClientRects().length)');
}
async function seedBehavior(c,studentId){
  await openBehaviorSidebar(c);
  await click(c,'button[aria-label="Cockpit-Einstellungen"]');
  await until(c,'behavior visibility preference ready','Boolean(document.querySelector('+q(publicBehaviorOption)+'))');
  if(!await evalPage(c,'document.querySelector('+q(publicBehaviorOption)+')?.checked'))await click(c,publicBehaviorOption);
  await until(c,'synthetic board behavior preference enabled','document.querySelector('+q(publicBehaviorOption)+')?.checked===true');
  await click(c,'button[aria-label="Cockpit-Einstellungen"]');
  await until(c,'behavior controls visible','Boolean(document.querySelector('+q(behaviorButton)+'))');
  const label=await evalPage(c,'document.querySelector('+q(behaviorButton)+').getAttribute("aria-label")');
  const prefix=label.split(':')[0]+':';
  const previous=label.slice(prefix.length).split(';')[0].trim();
  const control=`Array.from(document.querySelectorAll(${q(behaviorButton)})).find(b=>b.getAttribute('aria-label').startsWith(${q(prefix)}))`;
  await evalPage(c,'('+control+').click()');
  await until(c,'legacy behavior level changed',`(() => {const e=${control};return e&&e.getAttribute('aria-label')!==${q(label)};})()`);
  const changed=await evalPage(c,'('+control+').getAttribute("aria-label")');
  const stage=changed.slice(prefix.length).split(';')[0].trim();
  if(!stage||stage===previous)throw new Error('No recorded behavior change');
  // Return to full-width teaching board before subsequent real pointer-layout tests.
  await click(c,'button[aria-label="Schülerliste ausblenden"]');
  await until(c,'student sidebar hidden after behavior seed','!document.querySelector(".klassio-student-sidebar")?.getClientRects().length&&Boolean(document.querySelector(\'button[aria-label="Schülerliste einblenden"]\'))');
  await goTo(c,'verhalten','Notizen');
  await until(c,'private notes editor ready','Boolean(document.querySelector("#klassio-note-input"))');
  const selected=await evalPage(c,`(() => {const select=Array.from(document.querySelectorAll('select')).find(e=>Array.from(e.options).some(o=>o.value===${q(studentId)})&&e.querySelector('optgroup[label="Schüler/innen"]'));if(!select)return false;Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,${q(studentId)});select.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
  if(!selected)throw new Error('Private observation child selector unavailable');
  await fill(c,'Notizkategorie','Verhalten');
  await fill(c,'Notiztext',upgradeBehaviorNote);
  await clickText(c,'Notiz speichern');
  await until(c,'private behavior observation saved',`document.body.textContent.includes(${q(upgradeBehaviorNote)})`);
  const noteCard=`(() => {const p=Array.from(document.querySelectorAll('div,p')).find(e=>e.childElementCount===0&&e.textContent.trim()===${q(upgradeBehaviorNote)});let node=p;while(node&&!node.querySelector('button[aria-label="Notiz anheften"],button[aria-label="Notiz lösen"]'))node=node.parentElement;return node;})()`;
  await until(c,'private observation card ready','Boolean('+noteCard+')');
  await evalPage(c,'('+noteCard+').querySelector(\'button[aria-label="Notiz anheften"]\')?.click()');
  await until(c,'private observation pinned','Boolean(('+noteCard+')?.querySelector(\'button[aria-label="Notiz lösen"][aria-pressed="true"]\'))');
  return {prefix,stage,studentId};
}
function assertBehaviorSeed(state,seed){
  const valid=data=>{
    const log=(data.statusLog||[]).find(e=>e.id?.startsWith('cockpit-')&&data.behavior_status?.[e.schuelerId]===e.iconId&&e.datum&&e.timestamp);
    const note=(data.notes||[]).find(e=>e.inhalt===upgradeBehaviorNote&&e.schuelerId===seed.studentId&&e.kategorie==='Verhalten'&&e.pinned===true&&e.id&&e.datum);
    return !!log&&!!note&&(data.journal||[]).some(e=>e.id===note.id&&e.pinned===true&&e.inhalt===note.inhalt);
  };
  if(!valid(state)||!state.classes?.some(valid)||state.boardSettings?.showStudentBehaviorInPluspoints!==true)throw new Error('Missing behavior history, private pinned observation or explicit board preference');
  console.log('PASS Explicitly seeded behavior history and private pinned student observation exist in both exported scopes');
}
async function assertBehaviorUI(c,seed){
  await openBehaviorSidebar(c);
  await until(c,'Atlas preserves recorded behavior level and explicit visibility setting',`Array.from(document.querySelectorAll(${q(behaviorButton)})).some(b=>b.getAttribute('aria-label').startsWith(${q(seed.prefix+' '+seed.stage+';')}))`);
  if(await evalPage(c,`document.querySelector('.klassio-student-sidebar')?.textContent.includes(${q(upgradeBehaviorNote)})`))throw new Error('Private behavior observation leaked to public board');
  await goTo(c,'verhalten','Notizen');
  await until(c,'Atlas preserves private pinned behavior note',`(() => {const p=Array.from(document.querySelectorAll('div,p')).find(e=>e.childElementCount===0&&e.textContent.trim()===${q(upgradeBehaviorNote)});let node=p;while(node&&!node.querySelector('button[aria-label="Notiz lösen"][aria-pressed="true"]'))node=node.parentElement;return Boolean(node&&node!==document.body);})()`);
}


const upgradeSecondClass='1B Atlas QA';
const upgradeSecondPupil='Atlas Zweitklasse';
const classPicker='[aria-label="Klasse auswählen"]';
async function readActiveClassChoice(c){
  await goTo(c,'klasse','Klasse');
  await until(c,'class picker ready','Boolean(document.querySelector("#class-hub-picker"))');
  return evalPage(c,`(() => {const e=document.querySelector('#class-hub-picker');return {id:e.value,label:e.selectedOptions[0]?.textContent.trim()};})()`);
}
async function switchUpgradeClass(c,id){
  await readActiveClassChoice(c);
  const changed=await evalPage(c,`(() => {const e=document.querySelector('#class-hub-picker');if(!Array.from(e.options).some(o=>o.value===${q(id)}))return false;Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,${q(id)});e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
  if(!changed)throw new Error('Stored class ID unavailable: '+id);
  await until(c,'selected original class ID','document.querySelector("#class-hub-picker")?.value==='+q(id));
}
async function createUpgradeClass(c,name=upgradeSecondClass,pupilFirst='Atlas',pupilLast='Zweitklasse',legacyDemoPrompt=false){
  // The class hub intentionally hides its select when only one class exists.
  await goTo(c,'klasse','Klasse');
  await until(c,'original single class header ready','Boolean(document.querySelector("[data-class-hub] h1"))');
  const firstName=await evalPage(c,'document.querySelector("[data-class-hub] h1")?.textContent.trim().replace(/^Klasse /, "")');
  if(!firstName||firstName==='Deine Klasse')throw new Error('Missing first class name');
  await click(c,classPicker);
  await clickText(c,'Klasse hinzufügen');
  await until(c,'second class wizard ready','Boolean(document.querySelector(\'input[placeholder="z.B. 1A"]\'))');
  await fill(c,'Klassenbezeichnung',name);
  await clickText(c,'Nächster Schritt');
  await until(c,'second class subjects ready','!document.querySelector(\'input[placeholder="z.B. 1A"]\')');
  await clickText(c,'Nächster Schritt');
  await until(c,'second class timetable step ready','document.body.textContent.includes("Stundenplan")');
  await clickText(c,'Nächster Schritt');
  await until(c,'second class pupil setup ready','Array.from(document.querySelectorAll("h3")).some(h=>h.textContent.includes("Schülerliste (0)"))');
  await evalPage(c,`Array.from(document.querySelectorAll('h4')).find(h=>h.textContent.trim()==='Jetzt eingeben')?.click()`);
  await until(c,'manual pupil fields available','Boolean(document.querySelector(\'input[placeholder="Vorname"]\'))');
  await fill(c,'Vorname',pupilFirst);
  await fill(c,'Nachname',pupilLast);
  await clickText(c,'Hinzufügen');
  await until(c,'unique new pupil entered','Boolean(document.querySelector('+q('button[aria-label='+q(pupilFirst+' '+pupilLast+' entfernen')+']')+'))');
  await clickText(c,'Nächster Schritt');
  await until(c,'second class setup review','document.body.textContent.includes("Bereit für deine Klasse")');
  if(legacyDemoPrompt)c.dialogQueue.push({type:'confirm',accept:false,message:'Es sind noch Beispieldaten vorhanden. Sollen sie entfernt werden?'});
  await clickText(c,'Einrichtung abschließen');
  const second=await readActiveClassChoice(c);
  if(legacyDemoPrompt){
    if(c.dialogQueue.length||c.dialogErrors.length)throw new Error('Legacy keep-demo confirmation not handled exactly: '+JSON.stringify(c.dialogErrors));
    console.log('PASS Legacy demo deletion prompt explicitly declined; original class retained');
  }
  const first=await evalPage(c,`Array.from(document.querySelector('#class-hub-picker').options).filter(o=>o.value!==${q(second.id)}&&o.textContent.trim().split(' · ')[0]===${q(firstName)}).map(o=>({id:o.value,label:o.textContent.trim()}))[0]`);
  if(!first?.id||!second.id||first.id===second.id||!second.label.includes(name))throw new Error('Second class not created or not selected');
  return {first,second};
}
async function seedSecondClassBeforeFirst(c){
  // The actual old wizard has a proven class-root projection bug (run
  // 49161518380). Create both class identities BEFORE adding teaching markers,
  // then populate and switch them separately through the legacy UI.
  const {first,second}=await createUpgradeClass(c,upgradeSecondClass,'Atlas','Zweitklasse',true);
  await assertMarker(c,markerA,false);
  await setAssessment(c,markerB);
  const entry=await setWeeklyEntries(c,planB);
  await assertWeeklyEntries(c,entry,planA);
  await switchUpgradeClass(c,first.id);
  await assertMarker(c,markerB,false);
  return {first,second,entry};
}
function assertSecondClassSeed(state,seed){
  const first=state.classes?.find(c=>c.id===seed.first.id);
  const second=state.classes?.find(c=>c.id===seed.second.id);
  if(!first||!second||state.activeClassId!==first.id||second.name!==upgradeSecondClass||second.schueler?.length!==1||second.schueler[0].vorname+' '+second.schueler[0].nachname!==upgradeSecondPupil||first.schueler?.some(p=>p.id===second.schueler[0].id))throw new Error('Second class identity or isolated roster missing');
  for(const [room,own,other,mark,foreignMark] of [[first,planA,planB,markerA,markerB],[second,planB,planA,markerB,markerA]]){
    const plan=JSON.stringify(room.wochenplanung||{}), homework=JSON.stringify(room.hausuebungen||{}), assessments=JSON.stringify(room.notenMeta||{});
    if(!plan.includes(own.lesson)||plan.includes(other.lesson)||!homework.includes(own.homework)||homework.includes(other.homework)||!assessments.includes(mark)||assessments.includes(foreignMark))throw new Error('Missing or mixed second class planning/assessment markers: '+room.id);
  }
  console.log('PASS Two distinct class identities and rosters with isolated lesson, homework and assessment data exist in original export');
}
async function assertSecondClassUI(c,seed,firstEntry){
  await switchUpgradeClass(c,seed.second.id);
  await assertMarker(c,markerB,true);
  await assertMarker(c,markerA,false);
  await assertWeeklyEntries(c,seed.entry,firstEntry);
  await switchUpgradeClass(c,seed.first.id);
  await assertMarker(c,markerA,true);
  await assertMarker(c,markerB,false);
  await assertWeeklyEntries(c,firstEntry,seed.entry);
  console.log('PASS Atlas switches between both existing classes without leaking weekly entries or assessments');
}

async function directUpgradePhase(phase){
  if(!['seed','verify'].includes(phase))throw new Error('Invalid upgrade phase');
  const c=await openBrowser(process.env.KLASSIO_CHROME_A_URL||DEBUG_URL);
  const metaFile=path.join(DOWNLOAD_DIR,'upgrade-metadata.json');
  try{
    if(phase==='seed'){
      await enterDemo(c,PASSWORD);
      const secondClassSeed=await seedSecondClassBeforeFirst(c);
      await setAssessment(c,markerA);
      const entry=await setWeeklyEntries(c,planA);
      const additionalSeed=await seedAdditionalTeachingData(c);
      const kelSeed=await seedKelData(c);
      await seedMaterialData(c);
      const calendarSeed=await seedCalendarData(c);
      await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
      await c.send('Emulation.setTouchEmulationEnabled',{enabled:false});
      const seatingSeed=await seedSeatingData(c);
      const orgaSeed=await seedOrgaData(c);
      const yearSeed=await seedYearPlan(c);
      await seedClassTimetable(c);
      const weightSeed=await seedWeights(c);
      const diagnosticSeed=await seedDiagnostic(c);
      const learningGoalSeed=await seedLearningGoal(c);
      // The legacy archive only exposes previously opened or pinned widgets.
      // Establish a synthetic historical favorite in the isolated OLD browser,
      // using its actual persisted preference format. Duty assignments are
      // subsequently made through the old UI. Never seed or modify preferences
      // during verification on Atlas.
      await evalPage(c,`(() => {
        const key='cockpit_favorites_by_subject';
        const old=JSON.parse(localStorage.getItem(key)||'{"Allgemein":[]}');
        old.Allgemein=Array.from(new Set([...(old.Allgemein||[]),'dienste']));
        localStorage.setItem(key,JSON.stringify(old));
        return true;
      })()`);
      await until(c,'historical duty favorite persisted before upgrade',`JSON.parse(localStorage.getItem('cockpit_favorites_by_subject')||'{}').Allgemein?.includes('dienste')`);
      const dutiesSeed=await seedDutiesData(c);
      // Preserve the already validated pointer-layout sequence. Exercise the
      // independent sidebar and notes scenario only after geometry is saved.
      const cockpitSeed=await seedCockpitData(c);
      await seedWorkspaceProfile(c);
      const behaviorSeed=await seedBehavior(c,diagnosticSeed.id);
      await assertSecondClassUI(c,secondClassSeed,entry);
      await goTo(c,'datensicherung','Datensicherung');
      await c.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:DOWNLOAD_DIR});
      await clickText(c,'Sicherung herunterladen');
      let file;
      for(let i=0;i<100;i++){
        const files=(await fs.readdir(DOWNLOAD_DIR)).filter(n=>/^Klassio_Sicherung_.*\.json$/.test(n));
        if(files.length===1){file=path.join(DOWNLOAD_DIR,files[0]);break;}
        await sleep(200);
      }
      if(!file)throw new Error('Missing pre-upgrade encrypted backup');
      const original=(await unlockAndDecryptBackup(JSON.parse(await fs.readFile(file,'utf8')),PASSWORD)).appState;
      assertAdditionalSeed(original,additionalSeed);
      assertCockpitSeed(original,cockpitSeed);
      assertWorkspaceProfileSeed(original,cockpitSeed);
      assertSeatingSeed(original,seatingSeed);
      assertDutiesSeed(original,dutiesSeed);
      assertOrgaSeed(original,orgaSeed);
      assertYearPlanSeed(original,yearSeed);
      assertTimetableSeed(original);
      assertWeightSeed(original,weightSeed);
      assertDiagnosticSeed(original,diagnosticSeed);
      assertLearningGoalSeed(original,learningGoalSeed);
      assertBehaviorSeed(original,behaviorSeed);
      assertSecondClassSeed(original,secondClassSeed);
      assertKelSeed(original,kelSeed);
      assertMaterialSeed(original);
      assertCalendarSeed(original);
      const scripts=await evalPage(c,'Array.from(document.scripts).map(s=>s.src).filter(Boolean).sort()');
      if(!scripts.length)throw new Error('No old version script identity');
      const before=await evalPage(c,'performance.timeOrigin');
      c.allowReloadBeforeUnload=true;
      await c.send('Page.reload',{ignoreCache:true});
      await until(c,'old version reload completed','performance.timeOrigin>'+before);
      c.allowReloadBeforeUnload=false;
      await unlockExisting(c,PASSWORD);
      await assertMarker(c,markerA,true);
      await assertWeeklyEntries(c,entry);
      await fs.writeFile(metaFile,JSON.stringify({entry,file,scripts,additionalSeed,cockpitSeed,kelSeed,calendarSeed,seatingSeed,dutiesSeed,orgaSeed,yearSeed,weightSeed,diagnosticSeed,learningGoalSeed,behaviorSeed,secondClassSeed}));
      console.log('PASS Existing data persisted on old version before replacement');
    }else{
      const meta=JSON.parse(await fs.readFile(metaFile,'utf8'));
      // Revalidate the actual new document without touching cookies, IndexedDB or localStorage.
      await c.send('Network.enable');
      await c.send('Network.setCacheDisabled',{cacheDisabled:true});
      const previousTimeOrigin=await evalPage(c,'performance.timeOrigin');
      await c.send('Page.navigate',{url:BASE_URL});
      await until(c,'new document loaded at unchanged origin','performance.timeOrigin>'+previousTimeOrigin);
      await unlockExisting(c,PASSWORD);
      const bundlePaths=html=>Array.from(html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g),m=>new URL(m[1],BASE_URL).href).sort();
      const expected=bundlePaths(await fs.readFile('dist/index.html','utf8'));
      if(!expected.length||isDeepStrictEqual(expected,meta.scripts))throw new Error('Build output does not identify a different client version');
      const readScripts=()=>evalPage(c,'Array.from(document.scripts).map(s=>s.src).filter(Boolean).sort()');
      let scripts=await readScripts();
      if(!isDeepStrictEqual(scripts,expected)){
        // Exercise the browser's normal PWA update mechanism. Do not unregister
        // the worker, bypass it, delete caches or clear any user storage.
        const update=await evalPage(c,`(async()=>{const registration=await navigator.serviceWorker.getRegistration();if(!registration)return 'no registration';const active=registration.active;const changed=new Promise(resolve=>navigator.serviceWorker.addEventListener('controllerchange',()=>resolve('controller changed'),{once:true}));await registration.update();if(registration.active!==active)return 'new worker active';return await Promise.race([changed,new Promise(resolve=>setTimeout(()=>resolve('update check complete'),15000))]);})()`);
        console.log('PWA update check:',update);
        const beforeReload=await evalPage(c,'performance.timeOrigin');
        c.allowReloadBeforeUnload=true;
        await c.send('Page.reload',{ignoreCache:true});
        await until(c,'document reloaded after normal PWA update','performance.timeOrigin>'+beforeReload);
        c.allowReloadBeforeUnload=false;
        await unlockExisting(c,PASSWORD);
        scripts=await readScripts();
      }
      console.log('Upgrade bundle identity',JSON.stringify({old:meta.scripts,expected,new:scripts}));
      if(!isDeepStrictEqual(scripts,expected))throw new Error('New built client bundle not loaded after normal PWA update');
      await goTo(c,'noten','Notenmappe');
      await until(c,'Atlas navigation loaded','Boolean(document.querySelector("[data-atlas-sidebar]"))');
      await assertMarker(c,markerA,true);
      await assertWeeklyEntries(c,meta.entry);
      const original=(await unlockAndDecryptBackup(JSON.parse(await fs.readFile(meta.file,'utf8')),PASSWORD)).appState;
      assertAdditionalSeed(original,meta.additionalSeed);
      assertCockpitSeed(original,meta.cockpitSeed);
      assertWorkspaceProfileSeed(original,meta.cockpitSeed);
      assertSeatingSeed(original,meta.seatingSeed);
      assertDutiesSeed(original,meta.dutiesSeed);
      assertOrgaSeed(original,meta.orgaSeed);
      assertYearPlanSeed(original,meta.yearSeed);
      assertTimetableSeed(original);
      assertWeightSeed(original,meta.weightSeed);
      assertDiagnosticSeed(original,meta.diagnosticSeed);
      assertLearningGoalSeed(original,meta.learningGoalSeed);
      assertBehaviorSeed(original,meta.behaviorSeed);
      assertSecondClassSeed(original,meta.secondClassSeed);
      assertKelSeed(original,meta.kelSeed);
      assertMaterialSeed(original);
      assertCalendarSeed(original);
      await comparePlanningBackup(c,original,PASSWORD,true);
      // Verify the exact data comparison also corresponds to a usable board.
      await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
      await c.send('Emulation.setTouchEmulationEnabled',{enabled:false});
      await goTo(c,'cockpit','Lehrercockpit');
      const frame='#widget-board-stage [data-widget-type="instruction"]';
      const page='[role="tablist"][aria-label="Tafelseiten"] [role="tab"][aria-label^="Tafelseite '+meta.cockpitSeed.pageIndex+' ·"]';
      await until(c,'Atlas restores selected custom board page','document.querySelector('+q(page)+')?.getAttribute("aria-selected")==="true"');
      await until(c,'Atlas renders old instruction at saved coordinates',`(() => {const w=document.querySelector(${q(frame)});return w?.textContent.includes(${q(upgradeBoardTask)})&&Math.abs(parseFloat(w.style.left)-${meta.cockpitSeed.x})<.5&&Math.abs(parseFloat(w.style.top)-${meta.cockpitSeed.y})<.5;})()`);
      await assertWorkspaceProfileUI(c,meta.cockpitSeed);
      await goTo(c,'materialien','Materialbibliothek');
      await until(c,'Atlas material visible','document.body.innerText.includes('+q(upgradeMaterialTitle)+')');
      await assertMaterialUI(c);
      await assertCalendarUI(c,meta.calendarSeed);
      await assertSeatingUI(c,meta.seatingSeed);
      await until(c,'Atlas preserves previously pinned legacy duty widget preference',`JSON.parse(localStorage.getItem('cockpit_favorites_by_subject')||'{}').Allgemein?.includes('dienste')`);
      await assertDutiesUI(c,meta.dutiesSeed);
      await assertOrgaUI(c,meta.orgaSeed);
      await assertYearPlanUI(c,meta.yearSeed);
      await assertTimetableUI(c);
      await assertWeightUI(c,meta.weightSeed);
      await assertDiagnosticUI(c,meta.diagnosticSeed);
      await assertLearningGoalUI(c,meta.learningGoalSeed);
      await assertBehaviorUI(c,meta.behaviorSeed);
      await assertSecondClassUI(c,meta.secondClassSeed,meta.entry);
      // Regression: exercise the repaired wizard with a fully populated class.
      const third=await createUpgradeClass(c,'1C Atlas QA','Atlas','Drittklasse');
      await assertMarker(c,markerA,false);
      await assertMarker(c,markerB,false);
      await goTo(c,'wochenplanung','Wochenplan');
      await until(c,'new class weekly grid available','Boolean('+emptyWeeklyCell+')');
      if(await evalPage(c,'Boolean('+lessonCell(planA.lesson)+')||Boolean('+lessonCell(planB.lesson)+')'))throw new Error('New class inherited existing weekly lessons');
      await openMondayHomework(c);
      if(await evalPage(c,'document.querySelector('+q(mondayDialog)+')?.textContent.includes('+q(planA.homework)+')||document.querySelector('+q(mondayDialog)+')?.textContent.includes('+q(planB.homework)+')'))throw new Error('New class inherited existing homework');
      await click(c,'button[aria-label="Hausübungen schließen"]');
      await assertSecondClassUI(c,meta.secondClassSeed,meta.entry);
      console.log('PASS Atlas wizard adds an isolated third class without overwriting established classes');
      console.log('PASS Same browser profile and origin preserved old data without importing a backup');
    }
    if(c.dialogErrors.length||c.dialogQueue.length)throw new Error('Unexpected browser dialog during version upgrade: '+JSON.stringify(c.dialogErrors));
  }finally{
    try{await c.send('Page.close');}catch{}
    c.close();
  }
}

await fs.mkdir(DOWNLOAD_DIR,{recursive:true});
if(process.env.KLASSIO_DIRECT_UPGRADE_PHASE){
  await directUpgradePhase(process.env.KLASSIO_DIRECT_UPGRADE_PHASE);
}else{
const first=await openBrowser(process.env.KLASSIO_CHROME_A_URL||'http://127.0.0.1:9282');
const second=await openBrowser(process.env.KLASSIO_CHROME_B_URL||'http://127.0.0.1:9283');
try {
  const codeA=await enterDemo(first,PASSWORD,LEGACY_URL);
  await setAssessment(first,markerA);
  const existingPlan=await setWeeklyEntries(first,planA);
  await goTo(first,'datensicherung','Datensicherung');
  await first.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:DOWNLOAD_DIR});
  await clickText(first,'Sicherung herunterladen');
  let downloaded=null;
  for(let attempt=0;attempt<100;attempt++){
    const found=(await fs.readdir(DOWNLOAD_DIR)).filter(n=>/^Klassio_Sicherung_.*\.json$/.test(n));
    if(found.length===1){downloaded=path.join(DOWNLOAD_DIR,found[0]);break;}
    await sleep(200);
  }
  if(!downloaded)throw new Error('No physical encrypted backup was downloaded');
  const raw=await fs.readFile(downloaded,'utf8');
  const safe=JSON.parse(raw);
  if(safe.format!=='LehrerAPP_Encrypted_Backup'||safe.version!==1||!safe.encryptedState||!safe.vaultRecord||
     raw.includes(markerA)||raw.includes(planA.lesson)||raw.includes(planA.homework)||raw.includes(PASSWORD)||raw.includes(codeA))
    throw new Error('Downloaded file is missing encrypted format or leaks plaintext');
  console.log('PASS Device A creates a real encrypted, non-plaintext backup file');
  if(LEGACY_URL!==BASE_URL)console.log('PASS Backup was created by the independently built previous version');

  const originalState=(await unlockAndDecryptBackup(safe,PASSWORD)).appState;
  if(!JSON.stringify(originalState.wochenplanung).includes(planA.lesson)||!JSON.stringify(originalState.hausuebungen).includes(planA.homework))throw new Error('Original backup missing seeded planning entries');
  await enterDemo(second,OTHER_PASSWORD);
  await setAssessment(second,markerB);
  const localPlan=await setWeeklyEntries(second,planB);
  await assertMarker(second,markerB,true);
  await assertMarker(second,markerA,false);
  await goTo(second,'datensicherung','Datensicherung');

  // Wrong password must fail closed; keep all existing local data.
  await chooseFile(second,downloaded,[
    plan('prompt',true,'Demo-only-incorrect-password'),
    plan('alert',true),
  ]);
  await assertMarker(second,markerB,true);
  await assertMarker(second,markerA,false);
  await assertWeeklyEntries(second,localPlan,existingPlan);
  console.log('PASS Device B wrong backup password preserves its existing data');

  // Cancellation of the credential prompt also must not replace local data.
  await goTo(second,'datensicherung','Datensicherung');
  await chooseFile(second,downloaded,[plan('prompt',false)]);
  await assertMarker(second,markerB,true);
  await assertWeeklyEntries(second,localPlan,existingPlan);
  console.log('PASS Cancelling credential input preserves existing data');

  // The correct password is sufficient to decrypt, but replacing must be confirmed.
  await goTo(second,'datensicherung','Datensicherung');
  await chooseFile(second,downloaded,[
    plan('prompt',true,PASSWORD),
    plan('confirm',false),
  ]);
  await assertMarker(second,markerB,true);
  await assertMarker(second,markerA,false);
  await assertWeeklyEntries(second,localPlan,existingPlan);
  console.log('PASS Correct backup password followed by refusal keeps local data');

  // Recovery code from Device A restores on a second independent Chrome profile.
  await goTo(second,'datensicherung','Datensicherung');
  await chooseFile(second,downloaded,[
    plan('prompt',true,codeA),
    plan('confirm',true),
  ]);
  await assertMarker(second,markerA,true);
  await assertMarker(second,markerB,false);
  await assertWeeklyEntries(second,existingPlan,localPlan);
  console.log('PASS Recovery code restores Device A state on independent Device B');

  const originalPageStart=await evalPage(second,'performance.timeOrigin');
  second.allowReloadBeforeUnload=true;
  await second.send('Page.reload',{ignoreCache:true});
  await until(second,'real browser reload completed',
    'performance.timeOrigin>'+String(originalPageStart));
  second.allowReloadBeforeUnload=false;
  await until(second,'vault lock or real dashboard after reload',
    'Boolean(document.querySelector("nav[aria-label=Hauptnavigation]")) || Array.from(document.querySelectorAll("h1")).some(h=>h.textContent.trim()==="Tresor entsperren")');
  const isLocked=await evalPage(second,
    'Array.from(document.querySelectorAll("h1")).some(h=>h.textContent.trim()==="Tresor entsperren")');
  if(isLocked){
    await fill(second,'Tresor-Passwort',OTHER_PASSWORD);
    await clickText(second,'Tresor entsperren');
  }
  await until(second,'encrypted local state unlocked after browser restart',
    'Boolean(document.querySelector("nav[aria-label=Hauptnavigation]"))');
  await assertMarker(second,markerA,true);
  await assertMarker(second,markerB,false);
  await assertWeeklyEntries(second,existingPlan,localPlan);
  await comparePlanningBackup(second,originalState);
  console.log('PASS Fresh-device recovery survives an encrypted browser reload');

  if(first.dialogErrors.length || second.dialogErrors.length)throw new Error('Unexpected Chrome dialog during backup journey');
  console.log('PASS Two-profile file-based fresh-device recovery, cancellation and failure safety');
} finally {
  first.close();
  second.close();
}

}
