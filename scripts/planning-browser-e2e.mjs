import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const BASE_URL = process.env.KLASSIO_E2E_BASE_URL || 'http://localhost:3100';
const DEBUG_URL = process.env.KLASSIO_CHROME_DEBUG_URL || 'http://127.0.0.1:9242';
const ACCESS_CODE = process.env.KLASSIO_E2E_ACCESS_CODE || 'ci-planning-access-code-2026';
const VAULT_PASSWORD = process.env.KLASSIO_E2E_VAULT_PASSWORD || 'Klassio-Planning-E2E-2026!';
const SCREENSHOT_PATH = process.env.KLASSIO_E2E_SCREENSHOT || '/tmp/klassio-planning-e2e.png';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const q = value => JSON.stringify(value);

class CdpClient {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = null;
  }
  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.onopen = resolve;
      ws.onerror = reject;
      ws.onmessage = event => {
        const message = JSON.parse(String(event.data));
        if (message.id) {
          const pending = this.pending.get(message.id);
          if (!pending) return;
          this.pending.delete(message.id);
          if (message.error) pending.reject(new Error(message.error.message || 'CDP error'));
          else pending.resolve(message.result);
          return;
        }
        if (message.method) {
          for (const handler of this.listeners.get(message.method) || []) handler(message.params || {});
        }
      };
      ws.onclose = () => {
        for (const pending of this.pending.values()) pending.reject(new Error('Chrome DevTools connection closed.'));
        this.pending.clear();
      };
    });
  }
  on(method, handler) {
    const handlers = this.listeners.get(method) || [];
    handlers.push(handler);
    this.listeners.set(method, handlers);
  }
  send(method, params = {}) {
    if (!this.ws) throw new Error('CDP client is not connected.');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { this.ws?.close(); }
}

async function waitForChrome() {
  let lastError;
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const response = await fetch(DEBUG_URL + '/json/version');
      if (response.ok) return;
    } catch (error) { lastError = error; }
    await sleep(250);
  }
  throw new Error('Chrome DevTools endpoint did not become ready: ' + String(lastError || 'timeout'));
}

async function createClient() {
  await waitForChrome();
  const response = await fetch(DEBUG_URL + '/json/new?' + encodeURIComponent(BASE_URL), { method: 'PUT' });
  if (!response.ok) throw new Error('Could not create Chrome target: HTTP ' + response.status);
  const target = await response.json();
  const client = new CdpClient(target.webSocketDebuggerUrl);
  await client.connect();
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Network.enable');
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  return client;
}

async function evaluate(client, expression) {
  const result = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Browser evaluation failed.');
  return result.result?.value;
}

async function waitFor(client, description, expression, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() < deadline) {
    try {
      lastValue = await evaluate(client, expression);
      if (lastValue) {
        console.log('✓ ' + description);
        return lastValue;
      }
    } catch {}
    await sleep(200);
  }
  throw new Error('Timeout while waiting for ' + description + ' (last value: ' + String(lastValue) + ')');
}

async function setInputByLabel(client, labelText, value) {
  const expression =
    '(() => {' +
    'const norm=v=>String(v||"").replace(/\\s+/g," ").trim().toLowerCase();' +
    'const expected=norm(' + q(labelText) + ');' +
    'const label=Array.from(document.querySelectorAll("label")).find(item=>norm(item.textContent).includes(expected));' +
    'let input=label?.querySelector("input,textarea,select")||null;' +
    'if(!input&&label?.htmlFor)input=document.getElementById(label.htmlFor);' +
    'if(!input&&label?.parentElement)input=label.parentElement.querySelector("input,textarea,select");' +
    'if(!input)input=Array.from(document.querySelectorAll("input,textarea,select")).find(field=>norm(field.getAttribute("aria-label")).includes(expected)||norm(field.getAttribute("placeholder")).includes(expected));' +
    'if(!input)return false;' +
    'const proto=input instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:input instanceof HTMLSelectElement?HTMLSelectElement.prototype:HTMLInputElement.prototype;' +
    'const setter=Object.getOwnPropertyDescriptor(proto,"value")?.set;' +
    'if(setter)setter.call(input,' + q(value) + '); else input.value=' + q(value) + ';' +
    'input.focus();input.dispatchEvent(new Event("input",{bubbles:true}));input.dispatchEvent(new Event("change",{bubbles:true}));return true;' +
    '})()';
  if (!await evaluate(client, expression)) throw new Error('Could not fill field labelled "' + labelText + '".');
}

async function setInputByPlaceholder(client, placeholder, value) {
  const expression =
    '(() => {' +
    'const input=Array.from(document.querySelectorAll("input,textarea")).find(field=>String(field.getAttribute("placeholder")||"").includes(' + q(placeholder) + '));' +
    'if(!input)return false;' +
    'const proto=input instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;' +
    'const setter=Object.getOwnPropertyDescriptor(proto,"value")?.set;' +
    'if(setter)setter.call(input,' + q(value) + '); else input.value=' + q(value) + ';' +
    'input.focus();input.dispatchEvent(new Event("input",{bubbles:true}));input.dispatchEvent(new Event("change",{bubbles:true}));return true;' +
    '})()';
  if (!await evaluate(client, expression)) throw new Error('Could not fill field with placeholder "' + placeholder + '".');
}

async function clickButton(client, text, exact = false) {
  const comparison = exact ? 'current===expected' : 'current.includes(expected)';
  const expression =
    '(() => {' +
    'const norm=v=>String(v||"").replace(/\\s+/g," ").trim(); const expected=' + q(text) + ';' +
    'const node=Array.from(document.querySelectorAll("button")).find(el=>{' +
      'const current=norm(el.textContent); if(!(' + comparison + '))return false;' +
      'const style=getComputedStyle(el); const rect=el.getBoundingClientRect();' +
      'return !el.disabled&&style.visibility!=="hidden"&&style.display!=="none"&&rect.width>0&&rect.height>0;});' +
    'if(!node)return false;node.click();return true;' +
    '})()';
  if (!await evaluate(client, expression)) throw new Error('Could not click button "' + text + '".');
}

async function clickSidebar(client, label) {
  const visible = await evaluate(client,
    'Array.from(document.querySelectorAll("button")).some(button=>{' +
    'const text=String(button.textContent||"").replace(/\\s+/g," ").trim();' +
    'const style=getComputedStyle(button);const rect=button.getBoundingClientRect();' +
    'return text===' + q(label) + '&&style.visibility!=="hidden"&&style.display!=="none"&&rect.width>0&&rect.height>0;})'
  );
  if (!visible) {
    const hasMore = await evaluate(client,
      'Array.from(document.querySelectorAll("button")).some(button=>String(button.textContent||"").replace(/\\s+/g," ").trim().startsWith("Mehr"))'
    );
    if (hasMore) {
      await clickButton(client, 'Mehr');
      await sleep(250);
    }
  }
  await clickButton(client, label, true);
  await waitFor(client, 'sidebar page ' + label,
    'Array.from(document.querySelectorAll("button[aria-current=page]")).some(current=>String(current.textContent||"").replace(/\\s+/g," ").trim()===' + q(label) + ')'
  );
}

async function clickCheckboxNearText(client, text) {
  const expression =
    '(() => {' +
    'const norm=v=>String(v||"").replace(/\\s+/g," ").trim();const expected=' + q(text) + ';' +
    'const label=Array.from(document.querySelectorAll("label")).find(item=>norm(item.textContent).includes(expected));' +
    'const checkbox=label?.querySelector("input[type=checkbox]");if(!checkbox)return false;checkbox.click();return checkbox.checked;' +
    '})()';
  if (!await evaluate(client, expression)) throw new Error('Could not tick checkbox near "' + text + '".');
}

async function clickFirstSchedulableWeeklyCell(client) {
  const expression =
    '(() => {' +
    'const svgs=Array.from(document.querySelectorAll("svg"));' +
    'for(const svg of svgs){' +
      'if(!String(svg.getAttribute("class")||"").includes("lucide-plus"))continue;' +
      'let node=svg.parentElement;' +
      'while(node&&node!==document.body){' +
        'if(String(node.className||"").includes("group/cell")&&String(node.className||"").includes("min-h-[5.3125rem]")){node.click();return true;}' +
        'node=node.parentElement;' +
      '}' +
    '}' +
    'return false;' +
    '})()';
  if (!await evaluate(client, expression)) throw new Error('Could not find a schedulable empty weekly-plan cell.');
}

async function clickText(client, text) {
  const expression =
    '(() => {' +
    'const norm=v=>String(v||"").replace(/\\s+/g," ").trim();const expected=' + q(text) + ';' +
    'const nodes=Array.from(document.querySelectorAll("div,span,p,h1,h2,h3,h4"));' +
    'const node=nodes.find(el=>norm(el.textContent)===expected&&getComputedStyle(el).visibility!=="hidden"&&el.getBoundingClientRect().width>0);' +
    'if(!node)return false;node.click();return true;' +
    '})()';
  if (!await evaluate(client, expression)) throw new Error('Could not click text "' + text + '".');
}

async function saveScreenshot(client, path = SCREENSHOT_PATH) {
  const screenshot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await fs.writeFile(path, Buffer.from(screenshot.data, 'base64'));
}

async function main() {
  const client = await createClient();
  const uncaught = [];
  const topic = 'E2E Planungscheck ' + Date.now();
  const childInstruction = 'Lege 15 Plättchen und zeichne sie ins Heft.';
  const requiredTopic = 'Lies drei Silben laut.';

  try {
    client.on('Runtime.exceptionThrown', params => {
      const details = params.exceptionDetails || {};
      uncaught.push(details.exception?.description || details.text || 'Unknown browser exception');
    });

    await client.send('Page.navigate', { url: BASE_URL });
    await waitFor(client, 'Klassio access gate', 'document.body?.innerText.toLowerCase().includes("geschützter zugang")');
    // The access-gate heading appears before the async login choices settle.
    // Wait for either valid choice rather than racing the first render.
    await waitFor(client, 'access-code login option',
      'Array.from(document.querySelectorAll("input")).some(el=>String(el.placeholder||"").includes("Zugangscode eingeben"))||Array.from(document.querySelectorAll("button")).some(el=>String(el.textContent||"").includes("Nur Zugangscode verwenden"))');
    const accessCodeVisible = await evaluate(client,
      'Array.from(document.querySelectorAll("input")).some(el=>String(el.placeholder||"").includes("Zugangscode eingeben"))');
    if (!accessCodeVisible) {
      await clickButton(client, 'Nur Zugangscode verwenden');
      await waitFor(client, 'access code input',
        'Array.from(document.querySelectorAll("input")).some(el=>String(el.placeholder||"").includes("Zugangscode eingeben"))');
    }
    await setInputByLabel(client, 'Zugangscode', ACCESS_CODE);
    await clickButton(client, 'Klassio öffnen');

    await waitFor(client, 'local vault setup', 'document.body?.innerText.toLowerCase().includes("tresor auf diesem gerät einrichten")', 30000);
    await setInputByLabel(client, 'Eigenes Tresor-Passwort', VAULT_PASSWORD);
    await setInputByLabel(client, 'Passwort bestätigen', VAULT_PASSWORD);
    await clickButton(client, 'Weiter zum Wiederherstellungscode');
    await waitFor(client, 'recovery code screen', 'document.body?.innerText.toLowerCase().includes("dein einmaliger wiederherstellungscode")', 30000);
    await clickCheckboxNearText(client, 'Ich habe den Wiederherstellungscode sicher notiert');
    await clickButton(client, 'Einrichtung abschließen');
    await waitFor(client, 'first setup', 'document.body?.innerText.toLowerCase().includes("klassio passt sich dir an")||document.body?.innerText.toLowerCase().includes("willkommen bei klassio")', 30000);

    const canExplore = await evaluate(client, 'Array.from(document.querySelectorAll("button")).some(b=>String(b.textContent||"").includes("Beispielklasse erkunden"))');
    if (canExplore) await clickButton(client, 'Beispielklasse erkunden');
    else {
      const canSkip = await evaluate(client, 'Array.from(document.querySelectorAll("button")).some(b=>String(b.textContent||"").trim()==="Überspringen")');
      if (canSkip) await clickButton(client, 'Überspringen', true);
    }
    await waitFor(client, 'daily dashboard', 'Array.from(document.querySelectorAll("button")).some(button=>String(button.textContent||"").trim()==="Heute")', 30000);

    await clickSidebar(client, 'Wochen-Check');
    await waitFor(client, 'week check renders instead of duplicate daily editor',
      'Array.from(document.querySelectorAll("h1")).some(h=>h.textContent?.trim()==="Wochen-Check")&&document.body?.innerText.includes("Eingetragene Unterrichtsstunden")&&document.body?.innerText.includes("Eingetragene Stunden ohne Thema")');
    const truthfulWeekCheck = await evaluate(client,
      '(() => {const t=document.body?.innerText||"";return t.includes("Leere Stundenplanfelder werden hier nicht automatisch als offene Vorbereitung gewertet")&&!t.includes("Was ist heute geplant?")&&!t.includes("Morgen stehen 6 Stunden an");})()'
    );
    if (!truthfulWeekCheck) throw new Error('Wochen-Check still contains duplicate planning UI or misleading preparation status.');
    console.log('✓ week check uses the selected plan without invented daily status');
    await clickButton(client, 'Wochenplan öffnen', true);
    await waitFor(client, 'weekly plan after week check',
      'document.body?.innerText.toLowerCase().includes("wochenplan")');
    console.log('✓ week check links directly to the single weekly editing surface');

    await clickSidebar(client, 'Wochenplan');
    await waitFor(client, 'weekly plan', 'document.body?.innerText.toLowerCase().includes("wochenplan")||document.body?.innerText.toLowerCase().includes("wochenplanung")');

    // A sidebar route can become active before the lazy-loaded weekly grid
    // finishes rendering. Wait for a real editable cell instead of clicking
    // immediately and misreporting missing planning functionality.
    await waitFor(client, 'weekly editing grid with an empty, schedulable cell',
      'Array.from(document.querySelectorAll("svg.lucide-plus")).some(svg=>{let n=svg.parentElement;while(n&&n!==document.body){if(String(n.className||"").includes("group/cell")&&String(n.className||"").includes("min-h-[5.3125rem]"))return true;n=n.parentElement;}return false;})', 30000);
    // Homework has a standalone day-level action and must not require a lesson.
    const openedHomework = await evaluate(client, '(() => {const b=Array.from(document.querySelectorAll("button[aria-label^=\\\"Hausübung für Montag\\\"]")).find(b=>b.getBoundingClientRect().width>0);if(!b)return false;b.click();return true;})()');
    if (!openedHomework) throw new Error('Daily homework button under Monday date is missing.');
    await waitFor(client, 'independent dated homework editor',
      'Boolean(document.querySelector("[role=dialog][aria-label^=\\\"Hausübungen Montag\\\"]"))');
    const dayHomework = 'Synthetische Hausübung: Arbeitsheft Seite 14';
    await setInputByPlaceholder(client, 'z. B. Deutsch', 'Deutsch');
    await setInputByPlaceholder(client, 'z. B. Arbeitsheft Seite 12', dayHomework);
    const dueSet = await evaluate(client,
      '(() => {const input=document.querySelector("[role=dialog][aria-label^=\\\"Hausübungen Montag\\\"] input[type=date]");if(!input)return false;const d=new Date(input.min+"T12:00:00Z");d.setUTCDate(d.getUTCDate()+2);const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")?.set;const value=d.toISOString().slice(0,10);if(setter)setter.call(input,value);else input.value=value;input.dispatchEvent(new Event("input",{bubbles:true}));input.dispatchEvent(new Event("change",{bubbles:true}));return true;})()');
    if (!dueSet) throw new Error('Homework due date input is missing.');
    await clickButton(client, 'Hausübung speichern');
    await waitFor(client, 'new standalone homework visible in day editor',
      'document.querySelector("[role=dialog][aria-label^=\\\"Hausübungen Montag\\\"]")?.textContent.includes(' + q(dayHomework) + ')', 12000);
    await evaluate(client, 'Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === "Hausübungen schließen")?.click()');
    console.log('✓ independent day-level homework saved without a lesson');
    await clickFirstSchedulableWeeklyCell(client);
    await waitFor(client, 'large weekly editor', 'document.body?.innerText.includes("Einheit planen")');
    const weeklyLarge = await evaluate(client,
      '(() => {const heading=Array.from(document.querySelectorAll("h3")).find(el=>el.textContent?.trim()==="Einheit planen");const node=heading?.closest(".max-w-none");if(!node)return false;const r=node.getBoundingClientRect();return r.width>1000&&r.height>window.innerHeight*0.85;})()'
    );
    if (!weeklyLarge) {
      const diagnostic = await evaluate(client,
        '(() => ({viewport: [innerWidth,innerHeight], headings: Array.from(document.querySelectorAll("h3")).filter(e=>String(e.textContent).includes("Einheit planen")).map(e=>({text:e.textContent,classes:e.parentElement?.className,outer:e.closest(".max-w-none")?.className,rect:(()=>{const r=e.closest(".max-w-none")?.getBoundingClientRect();return r?[r.width,r.height]:null;})()})), largeCandidates:Array.from(document.querySelectorAll("div.max-w-none")).slice(0,5).map(e=>({classes:e.className,rect:[e.getBoundingClientRect().width,e.getBoundingClientRect().height]}))}))()'
      );
      throw new Error('Weekly editor did not open in the expected large layout: ' + JSON.stringify(diagnostic));
    }
    console.log('✓ weekly editor uses the large planning workspace');
    const obsoleteLessonHomework = await evaluate(client,
      'Boolean(document.querySelector("[role=dialog] textarea[placeholder*=\\\"Hausaufgabe notieren\\\"]"))');
    if (obsoleteLessonHomework) throw new Error('Homework field still attached to lesson planning.');


    await setInputByPlaceholder(client, 'Was wird gelernt?', topic);
    const religionVisible = await evaluate(client, 'Array.from(document.querySelectorAll("button")).some(b=>String(b.textContent||"").replace(/\\s+/g," ").trim()==="Religion"&&!b.disabled)');
    if (religionVisible) await clickButton(client, 'Religion', true);
    await clickButton(client, '4 · Ablauf & Optionen');
    await waitFor(client, 'child weekly-plan option',
      'Boolean(document.querySelector("section[aria-label=\\\"Kinder-Wochenplan\\\"] input[type=checkbox]"))');
    await clickCheckboxNearText(client, 'Im Wochenplan der Kinder anzeigen');
    await setInputByLabel(client, 'Aufgabenart', 'wahl');
    await setInputByLabel(client, 'Auftrag für die Kinder', childInstruction);
    await setInputByPlaceholder(client, 'z. B. Arbeitsheft S. 12', 'Arbeitsheft Seite 12');
    await clickButton(client, 'Einheit speichern');
    await waitFor(client, 'weekly editor closed after save',
      '!Array.from(document.querySelectorAll("h3")).some(e=>e.textContent?.trim()==="Einheit planen")');
    const savedHourlyCell =
      'Array.from(document.querySelectorAll("div")).find(el=>String(el.className||"").includes("group/cell")&&String(el.className||"").includes("min-h-[5.3125rem]")&&String(el.textContent||"").includes(' + q(topic) + '))';
    await waitFor(client, 'saved topic visible in the actual hourly weekly grid', 'Boolean(' + savedHourlyCell + ')', 20000);
    // The Fachfarbe is a functional reading aid: verify the actual rendered
    // background, not merely the presence of a color class or a CSS variable.
    const desktopSubjectTint = await evaluate(client,
      '(() => {const cell=(' + savedHourlyCell + ');const card=cell?.querySelector("[data-klassio-subject-card]");' +
      'if(!card)return {card:false};const css=getComputedStyle(card);const expected=css.getPropertyValue("--fach-card-bg").trim();' +
      'const probe=document.createElement("span");probe.style.backgroundColor=expected;document.body.appendChild(probe);' +
      'const normalized=getComputedStyle(probe).backgroundColor;probe.remove();' +
      'return {card:true,fach:card.getAttribute("data-klassio-subject-card"),expected:normalized,actual:css.backgroundColor,match:!!expected&&normalized===css.backgroundColor};})()');
    if (!desktopSubjectTint?.match) throw new Error('Weekly desktop card lost its subject background: ' + JSON.stringify(desktopSubjectTint));
    console.log('✓ desktop lesson card keeps its configured subject tint after theme overrides');
    await waitFor(client, 'published lesson has one-click control in weekly planning',
      'Boolean((' + savedHourlyCell + ')?.querySelector("button[aria-label=\\\"Aus Kinderplan entfernen\\\"]"))');
    const removedFromBoard = await evaluate(client,
      '(() => {const b=(' + savedHourlyCell + ')?.querySelector("button[aria-label=\\\"Aus Kinderplan entfernen\\\"]");if(!b)return false;b.click();return true;})()');
    if (!removedFromBoard) throw new Error('One-click unpublishing from teacher weekly grid failed.');
    await waitFor(client, 'weekly plan task can be added back directly',
      'Boolean((' + savedHourlyCell + ')?.querySelector("button[aria-label=\\\"Zum Kinderplan hinzufügen\\\"]"))');
    const addedToBoard = await evaluate(client,
      '(() => {const b=(' + savedHourlyCell + ')?.querySelector("button[aria-label=\\\"Zum Kinderplan hinzufügen\\\"]");if(!b)return false;b.click();return true;})()');
    if (!addedToBoard) throw new Error('One-click publishing from teacher weekly grid failed.');
    await waitFor(client, 'one-click published lesson visible in weekly plan',
      'Boolean((' + savedHourlyCell + ')?.querySelector("button[aria-label=\\\"Aus Kinderplan entfernen\\\"]"))');
    await clickFirstSchedulableWeeklyCell(client);
    await waitFor(client, 'a second weekly lesson can be published', `Boolean(document.querySelector('[data-weekly-lesson-editor]'))`);
    await setInputByPlaceholder(client, 'Was wird gelernt?', requiredTopic);
    if (religionVisible) await clickButton(client, 'Religion', true);
    await clickButton(client, '4 · Ablauf & Optionen');
    await clickCheckboxNearText(client, 'Im Wochenplan der Kinder anzeigen');
    await waitFor(client, 'new tasks default to Pflichtaufgabe',
      `document.querySelector('[aria-label="Kinder-Wochenplan"] select')?.value === 'pflicht'`);
    await clickButton(client, 'Einheit speichern');
    await waitFor(client, 'the required task was saved',
      `!document.querySelector('[data-weekly-lesson-editor]') && document.body.innerText.includes(${q(requiredTopic)})`);
    // Exercise safe carry-forward through the genuine menu and browser confirm,
    // with an existing target lesson in the same slot as the first source lesson.
    const sourceWeekLabel = await evaluate(client, `document.querySelector('[data-weekly-header] button[title="Woche wählen"]')?.textContent.trim()`);
    const sourceGridPosition = await evaluate(client, '(() => {const cell=(' + savedHourlyCell + ');return cell ? [cell.style.gridColumnStart, cell.style.gridRowStart] : null;})()');
    if (!sourceGridPosition) throw new Error('Missing source grid position for carry-forward');
    const targetCell = `[...document.querySelectorAll('div.group\\\\/cell')].find(cell=>cell.style.gridColumnStart===${q(sourceGridPosition[0])}&&cell.style.gridRowStart===${q(sourceGridPosition[1])})`;
    await evaluate(client, `document.querySelector('[data-weekly-header] button[aria-label="Nächste Woche"]').click()`);
    await waitFor(client, 'next week opens before carry-forward', `document.querySelector('[data-weekly-header] button[title="Woche wählen"]')?.textContent.trim()!==${q(sourceWeekLabel)} && Boolean((${targetCell})?.querySelector('svg.lucide-plus'))`);
    await evaluate(client, `(${targetCell}).click()`);
    await waitFor(client, 'target collision editor opens', `Boolean(document.querySelector('[data-weekly-lesson-editor]'))`);
    const existingTarget = 'E2E bestehende Zielstunde ' + Date.now();
    await setInputByPlaceholder(client, 'Was wird gelernt?', existingTarget);
    if (religionVisible) await clickButton(client, 'Religion', true);
    await clickButton(client, 'Einheit speichern');
    await waitFor(client, 'target lesson saved in the colliding slot', `!document.querySelector('[data-weekly-lesson-editor]') && (${targetCell})?.textContent.includes(${q(existingTarget)})`);
    let acceptCarry = false;
    let carryDialog = null;
    client.on('Page.javascriptDialogOpening', event => {
      carryDialog = event.message;
      void client.send('Page.handleJavaScriptDialog', {accept: acceptCarry && event.type === 'confirm'});
    });
    const runCarry = async (accept) => {
      acceptCarry = accept;
      carryDialog = null;
      await evaluate(client, `document.querySelector('[data-weekly-header] button[aria-label="Weitere Wochenplan-Werkzeuge"]').click()`);
      await clickButton(client, 'Offene Stunden aus Vorwoche ergänzen', true);
      if (!carryDialog || !carryDialog.includes('Bereits geplante Stunden bleiben erhalten')) throw new Error('Missing safe carry-forward confirmation: ' + carryDialog);
    };
    await runCarry(false);
    await sleep(250);
    if (await evaluate(client, `document.body.innerText.includes(${q(requiredTopic)})`)) throw new Error('Cancelled carry-forward changed the target week');
    await runCarry(true);
    await waitFor(client, 'safe carry-forward retains existing target and copies free lesson', `(${targetCell})?.textContent.includes(${q(existingTarget)}) && document.body.innerText.includes(${q(requiredTopic)}) && !document.body.innerText.includes(${q(topic)})`);
    const carriedCell = `[...document.querySelectorAll('div.group\\\\/cell')].find(cell=>cell.textContent.includes(${q(requiredTopic)}))`;
    await waitFor(client, 'carried task is not automatically published to children', `Boolean((${carriedCell})?.querySelector('button[aria-label="Zum Kinderplan hinzufügen"]'))`);
    await evaluate(client, `document.querySelector('[data-weekly-header] button[aria-label="Vorherige Woche"]').click()`);
    await waitFor(client, 'original week and published lesson remain unchanged', `document.querySelector('[data-weekly-header] button[title="Woche wählen"]')?.textContent.trim()===${q(sourceWeekLabel)} && Boolean((${savedHourlyCell})?.querySelector('button[aria-label="Aus Kinderplan entfernen"]')) && document.body.innerText.includes(${q(requiredTopic)})`);
    console.log('✓ Safe carry-forward: cancel, existing slot protection, free lesson, child publication guard and original week verified.');
    // End-to-end teaching journey: one real synthetic pupil confirms one lesson
    // at the board; the shared plan never publishes individual feedback.
    await clickSidebar(client, 'Klassenliste');
    // Demo classrooms already contain synthetic pupils; the old test assumed an empty class.
    // Accept both supported student-list states, then add one synthetic pupil for the journey.
    await waitFor(client, 'pupil list ready',
      'document.body?.innerText.includes("Willkommen in deiner neuen Klasse!")||Array.from(document.querySelectorAll("button")).some(b=>String(b.textContent||"").trim()==="Schüler hinzufügen")', 20000);
    const emptyStudentList = await evaluate(client,
      'document.body?.innerText.includes("Willkommen in deiner neuen Klasse!")');
    await clickButton(client, emptyStudentList ? 'Schüler:in hinzufügen' : 'Schüler hinzufügen');
    await waitFor(client, 'new pupil form', 'document.body?.innerText.includes("Neuer Schüler")');
    await setInputByPlaceholder(client, 'z.B. Lukas', 'Testkind');
    await setInputByPlaceholder(client, 'z.B. Müller', 'Wochenplan');
    await clickButton(client, 'Weiter', true);
    await clickButton(client, 'Weiter', true);
    await clickButton(client, 'Anlegen', true);
    await waitFor(client, 'synthetic pupil saved', '!document.querySelector("#student-dialog-title")', 15000);
    // A second fictional pupil will request help. Never touch live class records.
    await clickButton(client, 'Schüler hinzufügen');
    await waitFor(client, 'second synthetic pupil form', 'document.body?.innerText.includes("Neuer Schüler")');
    await setInputByPlaceholder(client, 'z.B. Lukas', 'Hilfekind');
    await setInputByPlaceholder(client, 'z.B. Müller', 'Beispiel');
    await clickButton(client, 'Weiter', true);
    await clickButton(client, 'Weiter', true);
    await clickButton(client, 'Anlegen', true);
    await waitFor(client, 'second synthetic pupil saved', '!document.querySelector("#student-dialog-title")', 15000);
    await clickSidebar(client, 'Lehrercockpit');
    await waitFor(client, 'white classroom board', 'Boolean(document.getElementById("widget-board-stage"))', 30000);
    await clickButton(client, 'Widget hinzufügen');
    await setInputByLabel(client, 'Widget suchen', 'Wochenplan der Kinder');
    await waitFor(client, 'classroom weekly-plan picker entry',
      'Boolean(document.querySelector("[data-testid=\\"cockpit-core-group-classweeklyplan\\"] button[data-widget-card-action=\\"primary\\"]"))');
    const addedWidget = await evaluate(client, '(() => {const b=document.querySelector("[data-testid=\\"cockpit-core-group-classweeklyplan\\"] button[data-widget-card-action=\\"primary\\"]");if(!b)return false;b.click();return true;})()');
    if (!addedWidget) throw new Error('Could not add weekly-plan widget.');
    const board = `document.querySelector('[aria-label="Wochenplan der Klasse"]')`;
    await waitFor(client, 'published task visible on public board',
      '(() => {const b=document.querySelector("[aria-label=\\\"Wochenplan der Klasse\\\"]");return !!b&&b.textContent.includes(' + q(topic) + ')&&b.textContent.includes("Arbeitsheft Seite 12")&&!!b.querySelector("button")&&!b.textContent.includes("Das war sehr schwer");})()', 20000);
    await waitFor(client, 'standalone homework visible in weekly-plan widget',
      '(() => {const b=document.querySelector("[aria-label=\\\"Wochenplan der Klasse\\\"]");return !!b&&b.querySelector("[aria-label=\\\"Hausübungen im Wochenplan\\\"]")?.textContent.includes(' + q(dayHomework) + ');})()', 20000);
    await waitFor(client, 'board groups required and optional tasks without displaying private feedback',
      `${board}.querySelector('[aria-label="Pflichtaufgaben"]').textContent.includes(${q(requiredTopic)}) &&
       ${board}.querySelector('[aria-label="Wahlaufgaben"]').textContent.includes(${q(topic)}) &&
       !${board}.textContent.includes(${q(childInstruction)}) && !${board}.textContent.includes('Testkind')`);
    await waitFor(client, 'required and optional tasks sit side by side on a wide board', `(() => {
      const left = ${board}.querySelector('[aria-label="Pflichtaufgaben"]').getBoundingClientRect();
      const right = ${board}.querySelector('[aria-label="Wahlaufgaben"]').getBoundingClientRect();
      return left.right < right.left && Math.abs(left.top - right.top) < 2;
    })()`);
    await waitFor(client, 'the shared checkmark action is touchable above the widget dock', `(() => {
      const button = ${board}.querySelector('[aria-label="Aufgabe abschließen"] button');
      const rect = button.getBoundingClientRect();
      return rect.height >= 44 && button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    })()`);
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-kinderwochenplan.png'));
    await evaluate(client, `Array.from(${board}.querySelectorAll('[aria-label="Wahlaufgaben"] button')).find(button => button.textContent.includes(${q(topic)})).click()`);
    await waitFor(client, 'tapping a Wahlaufgabe reveals its actual instruction and materials',
      `document.querySelector('dialog[open][aria-label="Auftrag lesen"]')?.textContent.includes(${q(childInstruction)}) &&
       document.querySelector('dialog[open][aria-label="Auftrag lesen"]').textContent.includes('Arbeitsheft Seite 12')`);
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-kinderwochenplan-auftrag.png'));
    await clickButton(client, 'Aufgabe abhaken', true);
    await waitFor(client, 'child selection',
      'Boolean(document.querySelector("[role=dialog] [aria-label=\\\"Kind auswählen\\\"]"))');
    const choseChild = await evaluate(client,
      '(() => {const b=Array.from(document.querySelectorAll("[aria-label=\\\"Kind auswählen\\\"] button")).find(b=>b.textContent.trim().startsWith("Testkind"));if(!b)return false;b.click();return true;})()');
    if (!choseChild) throw new Error('Could not select synthetic pupil for task feedback.');
    await waitFor(client, 'child feedback options',
      'Array.from(document.querySelectorAll("[role=dialog] button")).some(b=>b.getAttribute("aria-label")==="Aufgabe fertig: Das war sehr schwer")');
    const feedbackSaved = await evaluate(client,
      '(() => {const b=Array.from(document.querySelectorAll("[role=dialog] button")).find(b=>b.getAttribute("aria-label")==="Aufgabe fertig: Das war sehr schwer");if(!b)return false;b.click();return true;})()');
    if (!feedbackSaved) throw new Error('Could not submit synthetic pupil feedback.');
    await waitFor(client, 'public board restored without individual feedback',
      '(() => {const b=document.querySelector("[aria-label=\\\"Wochenplan der Klasse\\\"]");return !!b&&b.textContent.includes(' + q(topic) + ')&&!document.querySelector("[role=dialog][aria-label=\\\"Ich bin fertig mit einer Aufgabe\\\"]")&&!b.textContent.includes("Das war sehr schwer");})()');
    await client.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 720, deviceScaleFactor: 1, mobile: false });
    await evaluate(client, `Array.from(${board}.querySelectorAll('[aria-label="Pflichtaufgaben"] button')).find(button => button.textContent.includes(${q(requiredTopic)})).click()`);
    await waitFor(client, 'the Pflichtaufgabe opens as its own detail', `document.querySelector('dialog[open][aria-label="Auftrag lesen"]')?.textContent.includes(${q(requiredTopic)})`);
    await waitFor(client, 'the reading dialog and its checkmark fit the tablet viewport', `(() => {
      const dialog = document.querySelector('dialog[open][aria-label="Auftrag lesen"]');
      const bounds = dialog.getBoundingClientRect();
      const action = dialog.querySelector('footer button').getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight && action.height >= 44;
    })()`);
    await clickButton(client, 'Aufgabe abhaken', true);
    await waitFor(client, 'name selection starts immediately from the assignment', `Boolean(document.querySelector('dialog[open] [aria-label="Kind auswählen"]'))`);
    await evaluate(client, `Array.from(document.querySelectorAll('dialog[open] [aria-label="Kind auswählen"] button')).find(button => button.textContent.trim().startsWith('Testkind')).click()`);
    await clickButton(client, 'Nur abhaken', true);
    await waitFor(client, 'the pupil can check off a task without an assessment',
      `!document.querySelector('dialog[open]') && ${board}.querySelector('header [role="status"]')?.textContent === 'Aufgabe abgehakt.'`);
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    // Save a different child's genuine help request through the same on-board
    // workflow, never by writing directly to local storage or mutating state.
    await clickButton(client, 'Ich bin fertig mit einer Aufgabe');
    await waitFor(client, 'task selection for help request',
      'Boolean(document.querySelector("[role=dialog][aria-label=\\\"Ich bin fertig mit einer Aufgabe\\\"] [aria-label=\\\"Aufgabe auswählen\\\"]"))');
    const helpTaskSelected = await evaluate(client,
      '(() => {const b=Array.from(document.querySelectorAll("[aria-label=\\\"Aufgabe auswählen\\\"] button")).find(b=>b.textContent.includes(' + q(topic) + '));if(!b)return false;b.click();return true;})()');
    if (!helpTaskSelected) throw new Error('Could not choose task for synthetic help request.');
    await waitFor(client, 'child selector for help request',
      'Boolean(document.querySelector("[role=dialog] [aria-label=\\\"Kind auswählen\\\"]"))');
    const helpChildSelected = await evaluate(client,
      '(() => {const b=Array.from(document.querySelectorAll("[aria-label=\\\"Kind auswählen\\\"] button")).find(b=>b.textContent.trim().startsWith("Hilfekind"));if(!b)return false;b.click();return true;})()');
    if (!helpChildSelected) throw new Error('Could not choose second synthetic child.');
    await waitFor(client, 'help request option',
      'Array.from(document.querySelectorAll("[role=dialog] button")).some(b=>b.textContent.includes("noch nicht fertig und brauche Hilfe"))');
    await clickButton(client, 'Ich bin noch nicht fertig und brauche Hilfe');
    await waitFor(client, 'help request saved in teacher state',
      '!document.querySelector("[role=dialog][aria-label=\\\"Ich bin fertig mit einer Aufgabe\\\"]")', 15000);
    console.log('✓ two fictional children saved completion and open help request through the real board');
    console.log('✓ real Chrome: classroom task, pupil feedback and private board verified');
    const closedCockpit = await evaluate(client,
      '(() => {const b=document.querySelector("button[aria-label=\\\"Lehrercockpit schließen · Zurück zu Heute\\\"]");if(!b)return false;b.click();return true;})()');
    if (!closedCockpit) throw new Error('Cannot return to planning after cockpit weekly-plan use.');
    await waitFor(client, 'dashboard after classroom board',
      'Array.from(document.querySelectorAll("button[aria-current=page]")).some(b=>b.textContent.trim()==="Heute")');
    await clickSidebar(client, 'Wochenplan');
    await waitFor(client, 'saved selected week after cockpit journey', 'Boolean(' + savedHourlyCell + ')', 20000);
    await waitFor(client, 'individual child completion reflected in teacher weekly planning',
      '(() => {const cell=' + savedHourlyCell + ';const b=cell?.querySelector("button[aria-label=\\\"Aus Kinderplan entfernen\\\"]");return !!b&&b.textContent.includes("1/2 fertig");})()', 12000);
    await waitFor(client, 'the simple checkmark also reaches the correct teacher lesson',
      `Array.from(document.querySelectorAll('button[aria-label="Aus Kinderplan entfernen"]')).some(button =>
        button.closest('[class~="group/cell"]')?.textContent.includes(${q(requiredTopic)}) && button.textContent.includes('1/2 fertig'))`);
    if (!await evaluate(client, '(() => {const cell=' + savedHourlyCell + ';if(!cell)return false;cell.click();return true;})()'))
      throw new Error('Could not open the saved hourly lesson.');
    try {
      await waitFor(client, 'planned lesson overview', 'document.body?.innerText.toLocaleLowerCase("de").includes("geplante einheit")&&document.body?.innerText.includes("Bearbeiten")', 6000);
    } catch (error) {
      const details = await evaluate(client, '(() => ({overview:document.body?.innerText.includes("Geplante Einheit"),editor:Array.from(document.querySelectorAll("h3")).some(e=>e.textContent?.trim()==="Einheit planen"),savedCells:Array.from(document.querySelectorAll("div")).filter(el=>String(el.className||"").includes("group/cell")&&String(el.className||"").includes("min-h-[5.3125rem]")&&String(el.textContent||"").includes(' + q(topic) + ')).map(el=>({text:el.textContent?.slice(0,140),class:el.className,rect:[el.getBoundingClientRect().width,el.getBoundingClientRect().height]})),visibleDialogs:Array.from(document.querySelectorAll("[role=dialog]")).map(el=>el.getAttribute("aria-label")),bodyTail:document.body?.innerText.slice(-650)}))()');
      throw new Error('Planned lesson overview not available after clicking saved hourly card: ' + JSON.stringify(details) + ' / ' + String(error));
    }
    const syncState = await evaluate(client,
      '(() => {const text=document.body?.innerText||"";if(text.includes("In Jahresplan übernehmen"))return "available";if(text.includes("bereits belegt"))return "occupied";return "missing";})()'
    );
    if (syncState === 'available') {
      await clickButton(client, 'In Jahresplan übernehmen');
      await waitFor(client, 'weekly to yearly sync confirmation', 'document.body?.innerText.includes("Im Jahresplan ergänzt")');
      console.log('✓ weekly lesson added to an empty yearly-plan cell');
    } else if (syncState === 'occupied') {
      console.log('✓ occupied yearly-plan cell is protected against overwrite');
    } else {
      throw new Error('Weekly→yearly sync state was not rendered.');
    }

    await clickButton(client, 'Bearbeiten');
    await waitFor(client, 'editor reopened from overview', 'document.body?.innerText.includes("Einheit planen")');
    const reopenedLarge = await evaluate(client,
      '(() => {const heading=Array.from(document.querySelectorAll("h3")).find(el=>el.textContent?.trim()==="Einheit planen");const node=heading?.closest(".max-w-none");if(!node)return false;const r=node.getBoundingClientRect();return r.width>1000&&r.height>window.innerHeight*0.85;})()'
    );
    if (!reopenedLarge) throw new Error('Weekly editor was not large after overview → edit.');
    await clickButton(client, 'Einheit speichern');

    await clickSidebar(client, 'Jahresplanung');
    await waitFor(client, 'yearly plan', 'document.body?.innerText.toLowerCase().includes("jahresplan")||document.body?.innerText.toLowerCase().includes("jahresplanung")');
    if (syncState === 'available') {
      // The toast may also contain the saved topic; only the actual year-plan
      // table cell may be used to open a saved lesson.
      const syncedYearCell = 'Array.from(document.querySelectorAll("td[role=button][aria-label]")).find(el=>String(el.getAttribute("aria-label")||"").includes(' + q(topic) + '))';
      await waitFor(client, 'synced topic visible in actual yearly table', 'Boolean(' + syncedYearCell + ')', 20000);
      if (!await evaluate(client, '(() => {const cell=' + syncedYearCell + ';if(!cell)return false;cell.click();return true;})()')) {
        throw new Error('Could not open the saved lesson in the yearly table.');
      }
      await waitFor(client, 'yearly overview', 'document.body?.innerText.toLocaleLowerCase("de").includes("jahresplanung · übersicht")&&document.body?.innerText.includes("Bearbeiten")');
      await clickButton(client, 'Bearbeiten');
      await waitFor(client, 'large yearly editor', 'Array.from(document.querySelectorAll("h3")).some(el=>el.textContent?.trim()==="Jahresplanung bearbeiten"&&el.closest(".max-w-none"))');
      const yearlyLarge = await evaluate(client,
        '(() => {const heading=Array.from(document.querySelectorAll("h3")).find(el=>el.textContent?.trim()==="Jahresplanung bearbeiten");const node=heading?.closest(".max-w-none");if(!node)return false;const r=node.getBoundingClientRect();return r.width>950&&r.height>window.innerHeight*0.82;})()'
      );
      if (!yearlyLarge) throw new Error('Yearly editor did not open in the expected large layout.');
      console.log('✓ yearly overview → edit opens the large yearly workspace');
    }

    await saveScreenshot(client);
    // Check the actual planner surfaces after the editing journey, with its saved data.
    if (await evaluate(client, 'Array.from(document.querySelectorAll("h3")).some(h=>h.textContent?.trim()==="Jahresplanung bearbeiten")')) {
      await clickButton(client, 'Abbrechen');
    }
    let savedLessonStripe;
    for (const [page, selector, key] of [
      ['Jahresplanung', '[data-yearly-header]', 'yearly'],
      ['Wochenplan', '[data-weekly-header]', 'weekly'],
      ['Planung', '[data-planning-hub]', 'hub'],
    ]) {
      await client.send('Emulation.setDeviceMetricsOverride', {width:1440,height:1000,deviceScaleFactor:1,mobile:false});
      await clickSidebar(client, page);
      await waitFor(client, page+' surface ready', 'Boolean(document.querySelector('+q(selector)+')?.querySelector("h1"))');
      if (key === 'hub') {
        await waitFor(client, 'planning home renders all five saved-day summaries',
          'document.querySelectorAll("[data-planning-week-overview] [data-planning-day-summary]").length===5');
        await waitFor(client, 'planning home reflects the saved weekly lesson and not just the empty timetable',
          'Array.from(document.querySelectorAll("[data-planning-day-summary]")).some(day=>day.textContent.includes('+q(topic)+'))');
        await waitFor(client, 'planning preview uses the same subject stripe as the saved weekly lesson', `(() => {
          const lesson = [...document.querySelectorAll('[data-planning-day-summary] [data-klassio-subject-card]')].find(entry => entry.textContent.includes(${q(topic)}));
          return lesson && getComputedStyle(lesson).borderLeftColor === ${q(savedLessonStripe)} && parseFloat(getComputedStyle(lesson).borderLeftWidth) >= 4;
        })()`);
        console.log('✓ planning home mirrors the actual stored weekly plan in five daily summaries');
      }
      if (key === 'weekly') {
        await evaluate(client, 'Array.from(document.querySelectorAll("[data-planning-view] button")).find(b=>b.textContent.trim()==="Tag")?.click()');
        await waitFor(client, 'daily lesson list', 'Array.from(document.querySelectorAll("section")).some(s=>s.getAttribute("aria-label")==="Tagesansicht des Wochenplans")');
        await evaluate(client, 'Array.from(document.querySelectorAll("[data-planning-view] button")).find(b=>b.textContent.trim()==="Wochenplan")?.click()');
      }
      if (key === 'yearly') {
        await clickButton(client, 'Monatsübersicht');
        await waitFor(client, 'month view selected', 'Array.from(document.querySelectorAll("[data-yearly-header] button")).some(b=>b.textContent.trim()==="Monatsübersicht"&&b.getAttribute("aria-pressed")==="true")');
        await clickButton(client, 'Tabelle', true);
      }
      for (const width of [390,820,1440]) {
        await client.send('Emulation.setDeviceMetricsOverride', {width,height:1000,deviceScaleFactor:1,mobile:false});
        await sleep(400);
        if (key === 'weekly' && width === 390) {
          // Exercise the mobile day-card surface in real Chrome, not just the
          // wide grid's horizontal scrolling layout.
          await evaluate(client,
            'Array.from(document.querySelectorAll("[data-planning-view] button")).find(b=>b.textContent.trim()==="Tag")?.click()');
          await waitFor(client, 'readable mobile day cards',
            'document.querySelectorAll("[data-weekly-day-cards] [data-weekly-day-card]").length>=1');
          const dayControls = await evaluate(client,
            '(() => {const cards=Array.from(document.querySelectorAll("[data-weekly-day-card]"));' +
            'const buttons=cards.flatMap(card=>Array.from(card.querySelectorAll("button")));' +
            'return {count:cards.length,small:buttons.filter(b=>b.getBoundingClientRect().height<43).map(b=>b.textContent.trim()),' +
            'nested:buttons.some(b=>b.querySelector("button")),' +
            'hasHour:cards.some(c=>c.textContent.includes("Stunde")),' +
            'horizontalOverflow:document.documentElement.scrollWidth>innerWidth+3};})()');
          if(dayControls.count<1 || dayControls.small.length || dayControls.nested ||
             !dayControls.hasHour || dayControls.horizontalOverflow) {
            throw new Error('Mobile weekly day cards are inaccessible: '+JSON.stringify(dayControls));
          }
          // The synthetic task was published and finished earlier in this
          // journey. Find its actual weekday instead of assuming Monday.
          let lessonFound = false;
          for (let dayIndex = 0; dayIndex < 5 && !lessonFound; dayIndex++) {
            const selected = await evaluate(client,
              '(() => {const tabs=document.querySelectorAll("section[aria-label=\\\"Tagesansicht des Wochenplans\\\"] [aria-label=\\\"Wochentag auswählen\\\"] button");' +
              'const tab=tabs[' + dayIndex + '];if(!tab)return false;tab.click();return true;})()');
            if (!selected) throw new Error('Mobile weekday selector was not clickable.');
            await sleep(170);
            lessonFound = await evaluate(client,
              'Array.from(document.querySelectorAll("[data-weekly-day-card]")).some(card=>card.textContent.includes(' +
              q(topic) + ')&&card.querySelector("[data-weekly-mobile-child-toggle]")&&card.querySelector("[data-weekly-mobile-copy]"))');
          }
          if (!lessonFound) throw new Error('Mobile lesson card cannot access the previously saved teaching task.');
          const mobileFachTint = await evaluate(client,
            '(() => {const card=Array.from(document.querySelectorAll("[data-weekly-day-card]")).find(el=>el.textContent.includes(' + q(topic) + '));' +
            'if(!card)return {card:false};const css=getComputedStyle(card);const expected=css.getPropertyValue("--fach-card-bg").trim();' +
            'const stripe=css.getPropertyValue("--fach-card-stripe").trim();' +
            'const probe=document.createElement("span");probe.style.backgroundColor=expected;probe.style.borderLeft="5px solid "+stripe;' +
            'document.body.appendChild(probe);const colors=getComputedStyle(probe);' +
            'const result={card:true,fach:card.getAttribute("data-klassio-subject-card"),background:css.backgroundColor,expectedBackground:colors.backgroundColor,' +
            'border:css.borderLeftColor,expectedBorder:colors.borderLeftColor,actualWidth:parseFloat(css.borderLeftWidth)};probe.remove();' +
            'return result;})()');
          if (!mobileFachTint?.card || mobileFachTint.background !== mobileFachTint.expectedBackground ||
              mobileFachTint.border !== mobileFachTint.expectedBorder || mobileFachTint.actualWidth < 4) {
            throw new Error('Mobile lesson card lost its fach tint or stripe: ' + JSON.stringify(mobileFachTint));
          }
          savedLessonStripe = mobileFachTint.border;
          console.log('✓ mobile day card keeps its subject background and stripe in actual Chrome CSS');
          const weekdayHelpBadge = await evaluate(client,
            '(() => {const tabs=Array.from(document.querySelectorAll("section[aria-label=\\\"Tagesansicht des Wochenplans\\\"] [aria-label=\\\"Wochentag auswählen\\\"] button"));' +
            'const badged=tabs.filter(tab=>!!tab.querySelector("[data-weekly-day-help-count]"));' +
            'return tabs.length===5&&badged.length===1&&badged[0].getAttribute("aria-pressed")==="true"&&' +
            'badged[0].querySelector("[data-weekly-day-help-count]")?.textContent.includes("1 Hilfe")&&' +
            'badged[0].getAttribute("aria-label")?.includes("1 offener Hilferuf")&&' +
            'tabs.every(tab=>tab.getAttribute("aria-label")?.includes("Hilferuf"))&&' +
            'tabs.every(tab=>!tab.textContent.includes("Hilfekind"));})()');
          if (!weekdayHelpBadge) {
            throw new Error('Weekday navigation must show exactly one accessible pending-help indicator, without child names.');
          }
          const mobileSourceCard =
            'Array.from(document.querySelectorAll("[data-weekly-day-card]")).find(card=>card.textContent.includes(' +
            q(topic) + ')&&card.querySelector("[data-weekly-mobile-child-toggle]"))';
          const initiallyPublished = await evaluate(client,
            '(' + mobileSourceCard + ')?.querySelector("[data-weekly-mobile-child-toggle]")?.getAttribute("aria-pressed")');
          if (initiallyPublished !== 'true') {
            throw new Error('Mobile child-plan control did not reflect the published saved task.');
          }
          const dailyHelpOverview = await evaluate(client,
            '(() => {const o=document.querySelector("[data-weekly-mobile-help-overview]");' +
            'const shortcuts=o?.querySelectorAll("[data-weekly-mobile-help-shortcut]");' +
            'return !!o&&o.textContent.includes("1 offener Hilferuf")&&' +
            'o.textContent.includes("1 Kind")&&o.textContent.includes("1 Unterrichtsstunde")&&' +
            'shortcuts?.length===1&&!o.textContent.includes("Hilfekind");})()');
          if (!dailyHelpOverview) {
            throw new Error('Teacher day help summary must show accurate totals without pupil names.');
          }
          const jumpedToHelp = await evaluate(client,
            '(() => {const shortcut=document.querySelector("[data-weekly-mobile-help-shortcut]");' +
            'const card=(' + mobileSourceCard + ');if(!shortcut||!card)return false;' +
            'shortcut.click();return document.activeElement===card;})()');
          if (!jumpedToHelp) throw new Error('Day help shortcut did not focus the correct lesson card.');
          const childProgressVisible = await evaluate(client,
            '(() => {const card=(' + mobileSourceCard + ');' +
            'const panel=card?.querySelector("[data-weekly-mobile-child-progress]");' +
            'const bar=panel?.querySelector("[role=progressbar]");' +
            'return !!panel&&!!bar&&bar.getAttribute("aria-valuenow")==="1"&&' +
            'bar.getAttribute("aria-valuemax")==="2"&&' +
            'panel.textContent.includes("1 von 2 erledigt")&&' +
            'panel.querySelector("[data-weekly-mobile-help-needed]")?.textContent.includes("1 Kind braucht noch Hilfe");})()');
          if (!childProgressVisible) {
            throw new Error('Mobile weekly day card does not show the saved pupil completion correctly.');
          }
          const collapsedHelp = await evaluate(client,
            '(() => {const card=(' + mobileSourceCard + ');' +
            'const details=card?.querySelector("[data-weekly-mobile-help-details]");' +
            'const names=details?.querySelector("[data-weekly-mobile-help-children]");' +
            'return !!details&&!details.open&&!!names&&names.textContent.includes("Hilfekind Beispiel");})()');
          if (!collapsedHelp) throw new Error('Pending help names must be hidden by default.');
          const openedHelp = await evaluate(client,
            '(() => {const details=(' + mobileSourceCard + ')?.querySelector("[data-weekly-mobile-help-details]");' +
            'if(!details)return false;details.querySelector("summary")?.click();return details.open;})()');
          if (!openedHelp) throw new Error('Teacher cannot reveal pending-help child names.');
          const detailsVisible = await evaluate(client,
            '(() => {const details=(' + mobileSourceCard + ')?.querySelector("[data-weekly-mobile-help-details]");' +
            'const list=details?.querySelector("[data-weekly-mobile-help-children]");' +
            'return !!details?.open&&!!list&&list.getBoundingClientRect().height>0&&list.textContent.includes("Hilfekind Beispiel")&&' +
            '!list.textContent.includes("Testkind Wochenplan");})()');
          if (!detailsVisible) throw new Error('Expanded help panel lists the wrong children.');
          await evaluate(client,
            '(() => {const details=(' + mobileSourceCard + ')?.querySelector("[data-weekly-mobile-help-details]");' +
            'details?.querySelector("summary")?.click();return !details?.open;})()');
          const publishedParkingBlocked = await evaluate(client,
            '(() => {const card=(' + mobileSourceCard + ');' +
            'const park=card?.querySelector("[data-weekly-mobile-park]");' +
            'return !!park&&park.disabled&&card.querySelector("[data-weekly-mobile-parking-explanation]")?.textContent.includes("veröffentlicht");})()');
          if (!publishedParkingBlocked) {
            throw new Error('Published child task could be parked from mobile planning.');
          }
          await evaluate(client,
            '(() => {const b=(' + mobileSourceCard + ')?.querySelector("[data-weekly-mobile-child-toggle]");if(!b)return false;b.click();return true;})()');
          await waitFor(client, 'mobile unpublish retains teaching card',
            '(' + mobileSourceCard + ')?.querySelector("[data-weekly-mobile-child-toggle]")?.getAttribute("aria-pressed")==="false"');
          await waitFor(client, 'feedback still prevents parking after unpublishing',
            '(() => {const card=(' + mobileSourceCard + ');' +
            'const park=card?.querySelector("[data-weekly-mobile-park]");' +
            'return !!park&&park.disabled&&card.querySelector("[data-weekly-mobile-parking-explanation]")?.textContent.includes("Kinder-Rückmeldungen");})()');
          await evaluate(client,
            '(() => {const b=(' + mobileSourceCard + ')?.querySelector("[data-weekly-mobile-child-toggle]");if(!b)return false;b.click();return true;})()');
          await waitFor(client, 'mobile republish restores existing child task',
            '(' + mobileSourceCard + ')?.querySelector("[data-weekly-mobile-child-toggle]")?.getAttribute("aria-pressed")==="true"');
          await waitFor(client, 'mobile republish retains original pupil completion',
            '(' + mobileSourceCard + ')?.textContent.includes("1/2 fertig")');
          await evaluate(client,
            '(() => {const b=(' + mobileSourceCard + ')?.querySelector("[data-weekly-mobile-copy]");if(!b)return false;b.click();return true;})()');
          await waitFor(client, 'mobile copied lesson banner',
            'document.body?.innerText.includes("Zum Einfügen bereit:") && document.body?.innerText.includes("Bisherige Kinder-Rückmeldungen werden nicht mitkopiert")');
          let pasteReady = false;
          for (let dayIndex = 0; dayIndex < 5 && !pasteReady; dayIndex++) {
            await evaluate(client,
              '(() => {const tabs=document.querySelectorAll("section[aria-label=\\\"Tagesansicht des Wochenplans\\\"] [aria-label=\\\"Wochentag auswählen\\\"] button");' +
              'const tab=tabs[' + dayIndex + '];if(!tab)return false;tab.click();return true;})()');
            await sleep(120);
            pasteReady = await evaluate(client, 'Boolean(document.querySelector("[data-weekly-mobile-paste]:not([disabled])"))');
          }
          if (!pasteReady) throw new Error('No safely pasteable mobile weekday or hour was found.');
          const pasted = await evaluate(client,
            '(() => {const b=document.querySelector("[data-weekly-mobile-paste]:not([disabled])");if(!b)return false;b.click();return true;})()');
          if (!pasted) throw new Error('Mobile safe paste button did not work.');
          await waitFor(client, 'mobile copied task inserted safely',
            '!document.body?.innerText.includes("Zum Einfügen bereit:") && Array.from(document.querySelectorAll("[data-weekly-day-card]")).some(card=>card.textContent.includes(' + q(topic) + '))');
          console.log('✓ mobile child publishing, copy and guarded paste work in Chrome while preserving saved lesson details.');
          await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-weekly-day-390.png'));
          await evaluate(client,
            'Array.from(document.querySelectorAll("[data-planning-view] button")).find(b=>b.textContent.trim()==="Wochenplan")?.click()');
          console.log('✓ mobile lesson cards render with readable controls and no nested buttons or overflow.');
        }
        if(width === 390 && key !== 'hub') {
          const toolsLabel = key === 'weekly' ? 'Mehr' : 'Weitere Werkzeuge';
          const expanded = await evaluate(client, '(() => {const header=document.querySelector('+q(selector)+');const button=Array.from(header.querySelectorAll("button")).find(b=>b.textContent.trim()==='+q(toolsLabel)+');if(!button)return false;button.click();return true;})()');
          if(!expanded) throw new Error(page+' mobile tools trigger missing.');
          await sleep(200);
          const toolsAvailable = await evaluate(client, '(() => {const header=document.querySelector('+q(selector)+');const required='+q(key === 'weekly' ? ['Excel importieren','Mehrere Stunden übernehmen'] : ['Excel importieren','Zum Druckzentrum'])+';return required.every(label=>Array.from(header.querySelectorAll("button")).some(b=>b.textContent.trim()===label&&b.getBoundingClientRect().width>0));})()');
          if(!toolsAvailable) throw new Error(page+' mobile tools are inaccessible.');
          await evaluate(client, 'Array.from(document.querySelector('+q(selector)+').querySelectorAll("button")).find(b=>b.textContent.trim()==='+q(key === 'weekly' ? 'Mehr' : 'Werkzeuge schließen')+')?.click()');
          await sleep(200);
          if(key === 'yearly' && !await evaluate(client, 'document.querySelector(".yearly-plan-shell table").parentElement.getBoundingClientRect().height>=400')) throw new Error('Yearly mobile table is too short to work in.');
        }
        const layout = await evaluate(client, '(() => {const surface=document.querySelector('+q(selector)+');const controls=Array.from(surface.querySelectorAll("button, #planning-week-picker")).filter(b=>b.getBoundingClientRect().width>0);return {overflow:document.documentElement.scrollWidth>innerWidth+3,heading:surface.querySelector("h1")?.textContent.trim(),smallTargets:controls.filter(b=>b.getBoundingClientRect().height<43).map(b=>b.getAttribute("id")||b.textContent.trim()),selected:Array.from(surface.querySelectorAll("[data-planning-view] button[aria-pressed=true]")).map(b=>b.textContent.trim())};})()');
        if(layout.overflow || !layout.heading || layout.smallTargets.length) throw new Error(page+' layout at '+width+': '+JSON.stringify(layout));
        if (key === 'yearly') {
          await waitFor(client,'V2 yearly table scroll region at '+width+'px',`(() => {
            const root=document.querySelector('[data-klassio-design-pilot="v2-jahresplan"]');
            const scroll=root?.querySelector('[data-yearly-table-scroll]');
            const bounds=scroll?.getBoundingClientRect();
            return !!root && !!scroll && scroll.tabIndex===0 && bounds.width>0 && bounds.right<=innerWidth+3;
          })()`);
          await clickButton(client,'Monatsübersicht');
          await waitFor(client,'V2 yearly month cards at '+width+'px',`(() => {
            const grid=document.querySelector('[data-yearly-month-grid]');
            const cards=[...(grid?.querySelectorAll('[data-yearly-month]')||[])];
            return cards.length>0 && cards.every(card=>card.getBoundingClientRect().right<=innerWidth+3 && card.scrollWidth<=card.clientWidth+2);
          })()`);
          await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-design-v2-yearly-month-'+width+'.png'));
          await clickButton(client,'Tabelle',true);
          await waitFor(client,'yearly table restored',`Boolean(document.querySelector('[data-yearly-table-scroll]'))`);
        }
        if (key === 'hub' || key === 'weekly') {
          const pilotSelector = '[data-klassio-design-pilot="' + (key === 'hub' ? 'v2-planung' : 'v2-wochenplan') + '"]';
          await waitFor(client, 'V2 '+key+' design surface at '+width+'px', `(() => {
            const root=document.querySelector(${q(pilotSelector)});
            return !!root && root.getBoundingClientRect().right<=innerWidth+3;
          })()`);
          await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-design-v2-'+key+'-'+width+'.png'));
        }
        await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-'+key+'-'+width+'.png'));
      }
      console.log('✓ '+page+': responsive controls and no page overflow at 390/820/1440px.');
    }
    const originalWeek = await evaluate(client, `document.querySelector('#planning-week-picker').value`);
    const alternateWeek = await evaluate(client, `(() => {
      const picker = document.querySelector('#planning-week-picker');
      const next = [...picker.options].find(option => option.value !== picker.value);
      if (!next) return null;
      picker.value = next.value;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
      return next.value;
    })()`);
    if (!alternateWeek) throw new Error('The planning page has no alternative week to choose.');
    await waitFor(client, 'week selector changes the preview to the selected week', `document.querySelector('#planung-wochenblick').textContent.trim().endsWith('KW ${alternateWeek}') && !document.querySelector('[data-planning-week-overview]').textContent.includes(${q(topic)})`);
    await evaluate(client, `document.querySelector('[data-planning-next-actions] button').click()`);
    await waitFor(client, 'weekly plan opens in the chosen week', `document.querySelector('[data-weekly-header] button[title="Woche wählen"]')?.textContent.trim() === 'KW ${alternateWeek}'`);
    await clickSidebar(client, 'Planung');
    await waitFor(client, 'planning preview keeps the chosen week on return', `document.querySelector('#planning-week-picker')?.value === ${q(alternateWeek)}`);
    // A selected non-current week must survive both handoffs, including
    // the mount effect of the real weekly editor, on desktop and phone.
    for (const width of [1440, 390]) {
      await clickButton(client, 'Wochen-Check öffnen', true);
      await waitFor(client, 'week check displays selected alternative week', `document.querySelector('.planning-center-header')?.textContent.includes('KW ${alternateWeek} ·')`);
      await client.send('Emulation.setDeviceMetricsOverride', {width,height:1000,deviceScaleFactor:1,mobile:false});
      await clickButton(client, 'Wochenplan öffnen', true);
      await waitFor(client, 'weekly header after week check', 'Boolean(document.querySelector("[data-weekly-header] button[title=\\\"Woche wählen\\\"]"))');
      await sleep(350);
      const handoff = await evaluate(client, `document.querySelector('[data-weekly-header] button[title="Woche wählen"]')?.textContent.trim()`);
      if (handoff !== 'KW ' + alternateWeek) throw new Error('Wochen-Check changed the selected week at ' + width + 'px: ' + handoff);
      console.log('✓ Wochen-Check preserves the selected week at ' + width + 'px.');
      await client.send('Emulation.setDeviceMetricsOverride', {width:1440,height:1000,deviceScaleFactor:1,mobile:false});
      await clickSidebar(client, 'Planung');
      await waitFor(client, 'planning preview retains week after week-check journey', `document.querySelector('#planning-week-picker')?.value === ${q(alternateWeek)}`);
    }
    await clickButton(client, 'Diese Woche', true);
    await waitFor(client, 'current week restores the original saved preview', `document.querySelector('#planning-week-picker')?.value === ${q(originalWeek)} && document.querySelector('[data-planning-week-overview]')?.textContent.includes(${q(topic)})`);
    const clickedLesson = await evaluate(client, `(() => {
      const card = [...document.querySelectorAll('[data-planning-lesson]')].find(button => button.textContent.includes(${q(topic)}));
      if (!card) return null;
      const [day, hour] = card.dataset.planningLesson.split('-');
      card.click();
      return { day, hour };
    })()`);
    if (!clickedLesson) throw new Error('Saved lesson has no shortcut to its editor');
    await waitFor(client, 'lesson shortcut opens the correct day, hour, week and saved topic', `(() => {
      const editor = document.querySelector('[data-weekly-lesson-editor]');
      return editor?.textContent.includes(${q(clickedLesson.day + ' • ' + clickedLesson.hour + '. Stunde • KW ' + originalWeek)}) &&
        [...editor.querySelectorAll('input,textarea')].some(field => field.value === ${q(topic)});
    })()`);
    // Handover uses the same class-local weekly plan, but stores edits by
    // exact local date and hour. Check the real editor, not just its helper.
    const closedEditor = await evaluate(client, `(() => {
      const close = document.querySelector('[data-weekly-lesson-editor] #weekly-lesson-editor-heading')?.parentElement?.parentElement?.querySelector('button');
      if (!close) return false;
      close.click();
      return true;
    })()`);
    if (!closedEditor) throw new Error('Weekly editor close control missing');
    await waitFor(client, 'weekly lesson editor closed without changes', `!document.querySelector('[data-weekly-lesson-editor]')`);
    // Preview a real saved teaching day through the existing date controls.
    // On the same weekday, use the already saved lesson in the following week.
    const previewOffset = await evaluate(client, `(() => {
      const now = new Date();
      const names = ['Montag','Dienstag','Mittwoch','Donnerstag','Freitag'];
      const idx = names.indexOf(${q(clickedLesson.day)});
      if (idx < 0) return null;
      const delta = idx - ((now.getDay()+6)%7);
      return delta === 0 ? 7 : delta;
    })()`);
    if (previewOffset === null) throw new Error('Cannot identify the dashboard preview day');
    const previewTopic = previewOffset === 7 ? existingTarget : topic;
    await client.send('Emulation.setDeviceMetricsOverride', {width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await clickSidebar(client, 'Heute');
    await waitFor(client, 'compact Heute view renders', `Boolean(document.querySelector('[data-dashboard-overview]'))`);
    await clickButton(client, 'Weitere Übersichten & Widgets', true);
    await waitFor(client, 'extended Heute date controls render', `Boolean(document.querySelector('button[title="Gestern"]')) && !document.querySelector('[data-dashboard-overview]')`);
    for (let step=0;step<Math.abs(previewOffset);step++) {
      const moved = await evaluate(client, `(() => {const button = document.querySelector('button[title="' + ${q(previewOffset<0?'Gestern':'Morgen')} + '"]'); if(!button)return false;button.click();return true;})()`);
      if (!moved) throw new Error('Dashboard date navigation missing');
      await sleep(120);
    }
    const previewCheck = `(() => {
      const lessons = [...document.querySelectorAll('[data-dashboard-day-lesson]')];
      const first = lessons[0]?.querySelector('[data-dashboard-day-subject]')?.textContent.trim();
      const primary = document.querySelector('[data-dashboard-primary-subject]')?.textContent.trim();
      return Boolean(first && primary === first && lessons.some(el=>el.textContent.includes(${q(previewTopic)})) &&
        lessons.every(el=>!['frei','pause','unterrichtsfrei'].includes(el.querySelector('[data-dashboard-day-subject]')?.textContent.trim().toLowerCase())));
    })()`;
    await waitFor(client, 'extended Heute preview focuses first actual lesson on selected day', previewCheck);
    await clickButton(client, 'Zur kompakten Startseite', true);
    await waitFor(client, 'compact Heute preview agrees with extended view', `Boolean(document.querySelector('[data-dashboard-overview]')) && ${previewCheck}`);
    await client.send('Emulation.setDeviceMetricsOverride',{width:390,height:900,deviceScaleFactor:1,mobile:false});
    await waitFor(client, 'compact Heute preview remains correct on mobile', previewCheck);
    // Responsive sidebar animates out for 300ms after desktop-to-phone resize.
    // If it is explicitly open, close it using the real backdrop control.
    await sleep(400);
    await evaluate(client, `(() => {
      const nav = document.querySelector('nav[aria-label="Hauptnavigation"]');
      const sidebar = nav?.closest('aside');
      const backdrop = sidebar?.previousElementSibling;
      if (sidebar?.getBoundingClientRect().right > 1 && backdrop && getComputedStyle(backdrop).pointerEvents !== 'none') backdrop.click();
      return true;
    })()`);
    await waitFor(client, 'mobile Heute sidebar is fully closed', `(() => {
      const sidebar = document.querySelector('nav[aria-label="Hauptnavigation"]')?.closest('aside');
      return Boolean(sidebar && sidebar.getBoundingClientRect().right <= 1);
    })()`);
    await waitFor(client, 'mobile Heute focus is visible and not covered by navigation', `(() => {
      const el = document.querySelector('[data-dashboard-primary-subject]');
      if (!el) return false;
      el.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
      const rect = el.getBoundingClientRect();
      const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth + 1 && el.contains(top) && document.documentElement.scrollWidth <= innerWidth + 1;
    })()`);
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-heute-preview-390.png'));
    await client.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    console.log('PASS Heute preview: matching lesson focus in both views, saved topic and mobile viewport.');
    // Design pilot: review the actual application at all three screen sizes.
    for(const width of [1440,820,390]) {
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await waitFor(client,'Heute V2 design at '+width+'px',`(() => {
        const root = document.querySelector('[data-klassio-design-pilot="v2-heute"]');
        const priority = root?.querySelector('[data-dashboard-day-priority]');
        const cards = priority ? [...priority.children] : [];
        if(cards.length!==2) return false;
        const bounds = priority.getBoundingClientRect();
        const a=cards[0].getBoundingClientRect(), b=cards[1].getBoundingClientRect();
        const vertical = b.top >= a.bottom-1;
        const horizontal = b.left >= a.right-1;
        return root.scrollWidth<=root.clientWidth+2 && bounds.right<=innerWidth+2 &&
          a.left>=bounds.left-2 && b.right<=bounds.right+2 &&
          (innerWidth<640 ? vertical : (vertical || horizontal)) &&
          [...priority.querySelectorAll('button')].every(button=>button.getBoundingClientRect().height>=44);
      })()`);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-design-v2-heute-'+width+'.png'));
    }
    await client.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    console.log('PASS Heute V2 pilot: responsive priority cards, readable width and touch targets at 1440, 820 and 390px.');
    // Preserve desktop rail preference while opening the full mobile drawer.
    await evaluate(client, `document.querySelector('button[aria-label="Seitenleiste einklappen"]')?.click()`);
    await waitFor(client,'desktop collapsed rail', `document.querySelector('[data-klassio-design-navigation]')?.dataset.compactRail === 'true'`);
    await client.send('Emulation.setDeviceMetricsOverride',{width:390,height:900,deviceScaleFactor:1,mobile:false});
    await evaluate(client, `document.querySelector('button[aria-label="Navigation öffnen"]')?.click()`);
    await waitFor(client,'mobile drawer restores labels despite collapsed desktop preference', `(() => {
      const rail = document.querySelector('[data-klassio-design-navigation]');
      const item = rail?.querySelector('[data-menu-id="klasse"]');
      const r=rail?.getBoundingClientRect();
      return rail?.dataset.compactRail==='false' && item?.textContent.trim()==='Klasse' && r?.left>=-1 && r?.right<=innerWidth+1;
    })()`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-design-v2-navigation-390.png'));
    await evaluate(client, `document.querySelector('[data-menu-id="klasse"]')?.click()`);
    await waitFor(client,'mobile drawer navigates to class',`Boolean(document.querySelector('[data-class-hub]'))`);
    await client.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await waitFor(client,'desktop rail preference still saved',`document.querySelector('[data-klassio-design-navigation]')?.dataset.compactRail==='true'`);
    await evaluate(client,`document.querySelector('button[aria-label="Seitenleiste ausklappen"]')?.click()`);
    await waitFor(client,'desktop sidebar restored',`document.querySelector('[data-klassio-design-navigation]')?.dataset.compactRail==='false'`);
    await setInputByPlaceholder(client,'z. B. Sitzplan, Ausflug, Eltern, Checkliste','Sitzplan');
    await waitFor(client,'class function search remains usable',`Boolean(document.querySelector('[data-class-module="sitzplan"]')) && document.querySelectorAll('[data-class-module]').length===1`);
    await evaluate(client,`document.querySelector('button[aria-label="Funktionssuche leeren"]')?.click()`);
    for(const width of [1440,820,390]) {
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await waitFor(client,'class V2 responsive at '+width+'px',`(() => {
        const root = document.querySelector('[data-klassio-design-pilot="v2-klasse"]');
        const cards = [...(root?.querySelectorAll('[data-class-module]') || [])];
        return !!root && cards.length>=6 && root.scrollWidth<=root.clientWidth+2 &&
          cards.every(card=>card.getBoundingClientRect().right<=innerWidth+2 && card.getBoundingClientRect().height>=44);
      })()`);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-design-v2-klasse-'+width+'.png'));
    }
    await client.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    console.log('PASS V2 navigation and class: mobile labels, desktop preference, search and responsive module cards.');
    await evaluate(client,`document.querySelector('[data-class-module="schueler"]')?.click()`);
    await waitFor(client,'V2 class list opens',`Boolean(document.querySelector('[data-klassio-design-pilot="v2-klassenliste"]'))`);
    await clickButton(client,'Liste',true);
    await waitFor(client,'V2 student table displays fictional children',`Boolean(document.querySelector('[data-student-list-scroll] tbody tr'))`);
    for(const width of [1440,820,390]) {
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await waitFor(client,'V2 class list controls and name column at '+width+'px',`(() => {
        const region = document.querySelector('[data-student-list-scroll]');
        const name = region?.querySelector('tbody tr td:nth-child(2)');
        const dossier = name?.querySelector('button[title="Schülerdossier öffnen"]');
        const search = document.querySelector('input[placeholder="Name oder Schülernummer suchen..."]');
        const bounds=region?.getBoundingClientRect();
        return !!name && !!search && bounds?.right<=innerWidth+2 &&
          getComputedStyle(name).position==='sticky' && dossier?.getBoundingClientRect().height>=44 &&
          search.getBoundingClientRect().height>=44;
      })()`);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-design-v2-klassenliste-'+width+'.png'));
    }
    await client.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    console.log('PASS V2 class list: sticky student names, touch targets and responsive scroll region.');


    await clickSidebar(client, 'Vertretung & Übergabe');
    await waitFor(client, 'handover editor opens', `Boolean(document.querySelector('.handover-folder-shell input[aria-label="Vertretungsdatum"]'))`);
    const handoverDate = await evaluate(client, `(() => {
      const now = new Date();
      const names = ['Montag','Dienstag','Mittwoch','Donnerstag','Freitag'];
      const idx = names.indexOf(${q(clickedLesson.day)});
      if (idx < 0) return null;
      now.setDate(now.getDate() - ((now.getDay()+6)%7) + idx);
      return [now.getFullYear(),String(now.getMonth()+1).padStart(2,'0'),String(now.getDate()).padStart(2,'0')].join('-');
    })()`);
    if (!handoverDate) throw new Error('Missing local handover date');
    const topicLabel = clickedLesson.hour + '. Stunde ' + handoverDate + ' Thema';
    const instructionLabel = clickedLesson.hour + '. Stunde ' + handoverDate + ' Arbeitsauftrag';
    const instruction = 'Synthetische Vertretungsnotiz ' + Date.now();
    const field = label => `document.querySelector('[aria-label="' + ${q(label)} + '"]')`;
    await setInputByLabel(client, 'Vertretungsdatum', handoverDate);
    await waitFor(client, 'handover imports the original weekly topic on the correct date', `(${field(topicLabel)})?.value === ${q(topic)}`);
    await setInputByLabel(client, instructionLabel, instruction);
    await waitFor(client, 'handover instruction entered', `(${field(instructionLabel)})?.value === ${q(instruction)}`);
    const oldDate = (Number(handoverDate.slice(0,4))-1) + handoverDate.slice(4);
    await setInputByLabel(client, 'Vertretungsdatum', oldDate);
    await waitFor(client, 'wrong school year does not import current weekly lessons', `document.querySelector('.handover-folder-shell')?.textContent.includes('außerhalb der Planungswochen des ausgewählten Schuljahres') && ![...document.querySelectorAll('.handover-folder-shell input,.handover-folder-shell textarea')].some(el=>el.value===${q(topic)}||el.value===${q(instruction)})`);
    await setInputByLabel(client, 'Vertretungsdatum', handoverDate);
    await waitFor(client, 'handover note remains on its original date', `(${field(instructionLabel)})?.value === ${q(instruction)}`);
    await clickSidebar(client, 'Planung');
    await waitFor(client, 'weekly topic remains unchanged after preparing cover', `document.querySelector('[data-planning-week-overview]')?.textContent.includes(${q(topic)})`);
    await clickSidebar(client, 'Vertretung & Übergabe');
    await waitFor(client, 'handover date and instruction persist after leaving the editor', `document.querySelector('input[aria-label="Vertretungsdatum"]')?.value === ${q(handoverDate)} && (${field(instructionLabel)})?.value === ${q(instruction)}`);
    await client.send('Emulation.setDeviceMetricsOverride', {width:390,height:900,deviceScaleFactor:1,mobile:false});
    await waitFor(client, 'handover note is still accessible at 390px', `(${field(instructionLabel)})?.value === ${q(instruction)} && (${field(instructionLabel)})?.getBoundingClientRect().width > 0`);
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-handover-390.png'));
    console.log('✓ Handover: exact local date, other school year guard, class-local draft after remount and mobile editor verified.');
    // A remount is not proof of persistence. Reload the document and unlock
    // the local encrypted vault if requested before checking the saved draft.
    await client.send('Emulation.setDeviceMetricsOverride', {width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await sleep(1200);
    await evaluate(client, 'window.__klassioBeforeHandoverReload = true');
    await client.send('Page.reload', {ignoreCache:true});
    await waitFor(client, 'new document after handover reload', 'document.readyState === "complete" && window.__klassioBeforeHandoverReload !== true', 45000);
    await waitFor(client, 'local vault prompt or restored dashboard', 'Boolean(document.querySelector("input[placeholder=\\\"Passwort eingeben\\\"]")) || [...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Heute")', 45000);
    if (await evaluate(client, 'Boolean(document.querySelector("input[placeholder=\\\"Passwort eingeben\\\"]"))')) {
      await setInputByLabel(client, 'Passwort eingeben', VAULT_PASSWORD);
      await clickButton(client, 'Tresor entsperren');
    }
    await waitFor(client, 'application ready after handover reload', '[...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Heute")', 45000);
    await clickSidebar(client, 'Vertretung & Übergabe');
    await waitFor(client, 'saved handover survives full reload and vault unlock when required', `document.querySelector('input[aria-label="Vertretungsdatum"]')?.value===${q(handoverDate)} && (${field(instructionLabel)})?.value===${q(instruction)} && (${field(topicLabel)})?.value===${q(topic)}`, 30000);
    await clickButton(client, 'Vertretungsunterlagen ansehen & drucken', true);
    const printDialog = 'document.querySelector(\'[role="dialog"][aria-labelledby="handover-print-dialog-title"]\')';
    await waitFor(client, 'handover preview contains restored weekly topic and instruction', `(${printDialog})?.textContent.includes(${q(topic)}) && (${printDialog})?.textContent.includes(${q(instruction)})`);
    await waitFor(client, 'print-only handover pages contain saved instruction and topic', `[...document.querySelectorAll('.handover-folder-shell .print-only .printable-page')].some(page=>page.textContent.includes(${q(instruction)})&&page.textContent.includes(${q(topic)}))`);
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-handover-print-preview.png'));
    console.log('✓ Handover reload and actual print content verified.');
    // Print the real application to an A4 PDF, not a reconstruction of its HTML.
    // The test fixture uses only synthetic pupils and lesson notes.
    const pdfPath = SCREENSHOT_PATH.replace(/\.png$/, '-handover-a4.pdf');
    await client.send('Emulation.setEmulatedMedia', {media:'print'});
    const printedHandover = await client.send('Page.printToPDF', {
      printBackground: true, preferCSSPageSize: true,
      paperWidth: 210 / 25.4, paperHeight: 297 / 25.4,
    });
    const pdfBytes = new Uint8Array(Buffer.from(printedHandover.data,'base64'));
    await fs.writeFile(pdfPath,pdfBytes);
    const loadingTask = getDocument({data:pdfBytes,useSystemFonts:true,disableFontFace:true});
    const pdf = await loadingTask.promise;
    const handoverPages = [];
    for(let pageNo=1; pageNo<=pdf.numPages; pageNo++) {
      const page = await pdf.getPage(pageNo);
      const view = page.getViewport({scale:1});
      const items = (await page.getTextContent()).items;
      handoverPages.push({
        width: view.width, height: view.height,
        text: items.map(item=>'str' in item?item.str:'').join(' '),
      });
    }
    const normalized = value => String(value).replace(/\s+/g,'');
    console.log('Handover A4 PDF diagnostic:', JSON.stringify({
      pages: handoverPages.map((p,i)=>({
        page:i+1, width:p.width, height:p.height, characters:p.text.trim().length,
        topic:normalized(p.text).includes(normalized(topic)),
        instruction:normalized(p.text).includes(normalized(instruction)),
        excerpt:p.text.slice(0,160),
      })),
    }));
    // Export actual PDF page images into the existing screenshot diagnostics.
    // No new workflow permissions or artifact paths are required.
    const render = spawnSync('pdftoppm', ['-r','120','-png',pdfPath,SCREENSHOT_PATH.replace(/\.png$/,'-handover-a4-page')], {encoding:'utf8'});
    if (render.error || render.status!==0) console.warn('Optional PDF image rendering unavailable:', render.error?.message || render.stderr);
    await loadingTask.destroy();
    await client.send('Emulation.setEmulatedMedia', {media:''});
    if (handoverPages.some(p=>Math.abs(p.width-595.28)>3 || Math.abs(p.height-841.89)>3))
      throw new Error('Handover print output is not portrait A4');
    if(handoverPages.some(p=>!p.text.trim()) || handoverPages.length!==2)
      throw new Error('One-day handover with cover must print exactly two non-blank A4 pages');
    if(!handoverPages.some(p=>normalized(p.text).includes(normalized(topic))&&normalized(p.text).includes(normalized(instruction))))
      throw new Error('Handover PDF separates or loses the saved lesson and instruction');
    console.log('PASS real handover A4 PDF: two non-blank pages, saved lesson and instruction together.');



    // Exercise the real diagnostic start page and each destination, without
    // creating any additional diagnostic records.
    await clickSidebar(client,'Leistungen');
    await waitFor(client,'performance hub ready',`Boolean(document.querySelector('[data-performance-hub]'))`);
    await evaluate(client,`[...document.querySelectorAll('[data-performance-hub] button')].find(b=>b.textContent.includes('Diagnostik'))?.click()`);
    await waitFor(client,'V2 diagnostic home',`Boolean(document.querySelector('[data-klassio-design-pilot="v2-diagnostik"]'))`);
    for(const width of [1440,820,390]){
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await waitFor(client,'V2 diagnostic cards at '+width+'px',`(() => {
        const root=document.querySelector('[data-klassio-design-pilot="v2-diagnostik"]');
        const cards=[...(root?.querySelectorAll('button[data-diagnostic-mode]')||[])];
        return cards.length===3 && cards.every(b=>{const r=b.getBoundingClientRect();return r.height>=44 && r.right<=innerWidth+2 && r.left>=-1;});
      })()`);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-design-v2-diagnostik-'+width+'.png'));
    }
    for(const [mode,selector] of [['individual','#input-search-student-diagnostic'],['class','[id^="btn-class-domain-"]'],['results','#tab-perspective-kind']]){
      await evaluate(client,`document.querySelector('[data-diagnostic-mode="'+${q(mode)}+'"]')?.click()`);
      await waitFor(client,'V2 diagnostic destination '+mode,`Boolean(document.querySelector(${q(selector)})) && document.querySelector('#btn-diagnostic-back')?.getBoundingClientRect().height>=44`);
      await evaluate(client,`document.querySelector('#btn-diagnostic-back')?.click()`);
      await waitFor(client,'diagnostic back '+mode,`Boolean(document.querySelector('[data-klassio-design-pilot="v2-diagnostik"]'))`);
    }
    await client.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    console.log('PASS V2 diagnostic navigation and responsive cards.');
    if (uncaught.length) throw new Error('Uncaught browser exceptions:\n' + uncaught.join('\n---\n'));
    console.log('Klassio planning browser E2E passed.');
  } catch (error) {
    try { await saveScreenshot(client); } catch {}
    throw error;
  } finally {
    client.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
