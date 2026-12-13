import fs from 'node:fs/promises';

const BASE_URL = process.env.KLASSIO_E2E_BASE_URL || 'http://localhost:3100';
const DEBUG_URL = process.env.KLASSIO_CHROME_DEBUG_URL || 'http://127.0.0.1:9242';
const ACCESS_CODE = process.env.KLASSIO_E2E_ACCESS_CODE || 'ci-planning-access-code-2026';
const VAULT_PASSWORD = process.env.KLASSIO_E2E_VAULT_PASSWORD || 'Klassio-Planning-E2E-2026!';
const SCREENSHOT_PATH = process.env.KLASSIO_E2E_SCREENSHOT || '/tmp/klassio-mobile-attendance-e2e.png';

const WIDTH = Number(process.env.KLASSIO_E2E_WIDTH || 360);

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
          clearTimeout(pending.timer);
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
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP command timed out: ' + method));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { this.ws?.close(); }
}

async function waitForChrome() {
  let lastError;
  for (let attempt = 0; attempt < 180; attempt++) {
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
  // Keep the attendance and duty fixtures on the same school day on weekend CI runs.
  // Shift the browser calendar only; elapsed time and native timers still advance.
  await client.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    const NativeDate = Date, now = new NativeDate(), schoolDay = new NativeDate(now);
    const weekday = now.getDay();
    if (weekday !== 0 && weekday !== 6) return;
    schoolDay.setDate(now.getDate() - (weekday === 6 ? 1 : 2));
    const offset = schoolDay.getTime() - now.getTime();
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [NativeDate.now() + offset])); }
      static now() { return NativeDate.now() + offset; }
    };
  })()` });
  client.navigationCount = 0;
  client.on('Page.frameNavigated', event => {
    if (!event.frame?.parentId) client.navigationCount += 1;
  });
  // Synthetic E2E may explicitly approve only the known gradebook warning.
  // Production continues to require a real teacher's confirmation.
  client.approveExpectedGradebookMaxPoints = false;
  client.approvedGradebookMaxPointsCount = 0;
  client.approveExpectedProtectedModeAlert = false;
  client.protectedModeAlertCount = 0;
  client.on('Page.javascriptDialogOpening', event => {
    if (event.type === 'confirm' && event.message.startsWith('Für diese Bewertung sind bereits ') &&
        event.message.includes('Maximalpunkten ändern sich die Prozentwerte')) {
      const approve = client.approveExpectedGradebookMaxPoints === true;
      client.approveExpectedGradebookMaxPoints = false;
      if (approve) client.approvedGradebookMaxPointsCount += 1;
      console.log('Gradebook max-points safety prompt:', approve ? 'approved explicitly by synthetic test' : 'rejected');
      void client.send('Page.handleJavaScriptDialog', { accept: approve }).catch(() => {});
    } else if (event.type === 'alert' &&
        event.message.startsWith('Für "Mathematik" sind bereits Noten, Punkte oder Mitarbeitwerte gespeichert.') &&
        event.message.includes('Die Bewertungsart bleibt unverändert')) {
      // Test an explicit safeguard, not a forced migration of existing grades.
      const expected = client.approveExpectedProtectedModeAlert === true;
      client.approveExpectedProtectedModeAlert = false;
      if (expected) client.protectedModeAlertCount += 1;
      console.log('Protected grade-mode change alert:', expected ? 'acknowledged by synthetic test' : 'unexpected');
      void client.send('Page.handleJavaScriptDialog', { accept: expected }).catch(() => {});
    } else if (event.type === 'alert' && event.message === 'Gewichtungen erfolgreich gespeichert!') {
      void client.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    } else if (event.type === 'beforeunload') {
      // Keep the page open while its encrypted write finishes, then retry reload.
      void client.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    }
  });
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
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Browser evaluation failed.');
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



async function openPage(client, label) {
  const toggle = await evaluate(client, '(() => { const b=document.querySelector("button[aria-label=\\"Navigation öffnen\\"]"); if (!b || !b.getBoundingClientRect().width) return false; b.click(); return true; })()');
  await clickSidebar(client, label);
}
async function clickSelector(client, selector) {
  if (!await evaluate(client, '(() => { const b=document.querySelector(' + q(selector) + '); if (!b) return false; b.scrollIntoView({block:"center"}); b.click(); return true; })()')) {
    throw new Error('Missing control: ' + selector);
  }
}
async function openPupil(client, nameParts) {
  await openPage(client, 'Schülerdossier');
  await waitFor(client, 'pupil selection', 'Boolean(document.querySelector("input[placeholder=\\"Kind suchen …\\"]"))');
  const expression='(() => { const parts=' + q(nameParts) + '; const b=Array.from(document.querySelectorAll("button")).find(b=>b.querySelector("svg.lucide-chevron-right") && parts.every(p=>b.innerText.includes(p))); if (!b) return false; b.scrollIntoView({block:"center"}); b.click(); return true; })()';
  if (!await evaluate(client, expression)) throw new Error('Test pupil missing from dossier selection.');
  await waitFor(client, 'dossier opened', 'Boolean(document.querySelector("button[title=\\"Zur Schülerauswahl\\"]"))');
}
async function openObservations(client) {
  await clickButton(client, 'Beobachtungen', true);
  await waitFor(client, 'observation page', 'document.body.innerText.includes("Beobachtung notieren")');
  await clickButton(client, 'Pädagogische Notizen');
}
async function reloadAndUnlock(client) {
  const before = client.navigationCount;
  for (let attempt = 0; attempt < 20 && client.navigationCount === before; attempt++) {
    await client.send('Page.reload');
    await sleep(500);
  }
  if (client.navigationCount === before) throw new Error('Encrypted save did not permit a safe real reload.');
  await waitFor(client, 'reload reached vault or app', 'Boolean(document.querySelector("input[placeholder=\\"Passwort eingeben\\"]")) || Boolean(document.querySelector(".topbar"))', 30000);
  if (await evaluate(client, 'Boolean(document.querySelector("input[placeholder=\\"Passwort eingeben\\"]"))')) {
    await setInputByPlaceholder(client, 'Passwort eingeben', VAULT_PASSWORD);
    await clickButton(client, 'Tresor entsperren');
  }
  await waitFor(client, 'app restored after reload', 'Boolean(document.querySelector(".topbar"))', 30000);
}
async function checkRoutine(client) {
  const pupilParts = await evaluate(client, '(() => { const note=document.querySelector("button[aria-label=\\"Notiz oder Grund eintragen\\"]"); let row=note; const nameButton=el=>Array.from(el?.querySelectorAll("button")||[]).find(b=>!b.querySelector("svg") && b.textContent.trim()); while(row && !nameButton(row)) row=row.parentElement; return nameButton(row)?.textContent.trim().split(/\\s+/); })()');
  if (!pupilParts?.length) throw new Error('Cannot identify attendance pupil.');
  const moodSelector='[data-attendance-student] select[aria-label^="Befinden für"]';
  const attendanceDate = await evaluate(client, `document.querySelector('[aria-label="Anwesenheitsdatum"]').value`);
  await evaluate(client, `(() => {const select=document.querySelector(${q(moodSelector)});select.value='2';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await waitFor(client, 'daily mood shown in attendance', `document.querySelector(${q(moodSelector)})?.value === '2'`);

  await clickButton(client, 'fehlt', true);
  // Clicking "fehlt" records an excused absence; dismiss its reason menu by opening the note.
  await clickSelector(client, 'button[aria-label="Notiz oder Grund eintragen"]');
  await setInputByPlaceholder(client, 'Grund der Abwesenheit oder wichtige Notiz', 'Synthetischer Browser-Testgrund');
  await clickButton(client, 'Speichern', true);
  await openPupil(client, pupilParts);
  await waitFor(client, 'attendance mood reaches shared pupil dossier', `document.querySelector('[data-dossier-overview]')?.innerText.includes('🙂 Gut')`);
  await waitFor(client, 'dossier overview charts', 'Boolean(document.querySelector("[data-dossier-overview]")) && document.body.innerText.includes("Alle Fächer auf einen Blick") && document.body.innerText.includes("Befinden")');
  const assertWellbeingAxis = async () => {
    await evaluate(client, `document.querySelector('[data-dossier-trend-card="wellbeing"]').scrollIntoView({block:'center'})`);
    try {
    await waitFor(client, 'dossier places positive behavior and mood values at the top', `(() => {
      const ticks=Array.from(document.querySelectorAll('[data-dossier-trend-card="wellbeing"] .recharts-cartesian-axis-tick-value'));
      const good=ticks.find(t=>t.textContent.trim()==='1'),poor=ticks.find(t=>t.textContent.trim()==='5');
      return Boolean(good && poor && good.getBoundingClientRect().y < poor.getBoundingClientRect().y);
    })()`);
    } catch (error) {
      console.log('Wellbeing axis diagnostics',await evaluate(client, `document.querySelector('[data-dossier-trend-card="wellbeing"]').outerHTML.slice(0,12000)`));
      throw error;
    }
    await waitFor(client, 'dossier names both wellbeing lines', `document.querySelector('[aria-label="Legende für Verhalten und Befinden"]')?.textContent.includes('Verhalten') && document.querySelector('[aria-label="Legende für Verhalten und Befinden"]')?.textContent.includes('Befinden')`);
  };
  await assertWellbeingAxis();
  const overviewOrder = await evaluate(client, `Boolean(document.querySelector('[data-dossier-trend-card="attendance"]').compareDocumentPosition(document.querySelector('[data-dossier-subject-grid]')) & Node.DOCUMENT_POSITION_FOLLOWING)`);
  if (!overviewOrder) throw new Error('Dossier overview must show everyday charts before detailed subject cards.');
  for (const label of ['Schuljahr', '6 Wochen']) {
    await evaluate(client, `Array.from(document.querySelectorAll('[aria-label="Zeitraum der Alltagsdiagramme"] button')).find(b=>b.textContent===${q(label)}).click()`);
    await waitFor(client, 'dossier calendar covers ' + label, `(() => {
      const calendar=document.querySelector('[data-attendance-heatmap]');
      const dates=Array.from(calendar.querySelectorAll('[data-attendance-day]')).map(day=>day.dataset.date);
      const start=calendar.dataset.periodStart,end=calendar.dataset.periodEnd;
      const count=Math.round((Date.parse(end+'T00:00:00Z')-Date.parse(start+'T00:00:00Z'))/86400000)+1;
      return dates.length===Math.max(0,count) && (!dates.length || (dates[0]===start && dates.at(-1)===end));
    })()`);
  }
  const overviewWidth = await evaluate(client, 'document.documentElement.scrollWidth');
  if (overviewWidth > WIDTH + 5) throw new Error('Dossier overview overflows viewport: ' + overviewWidth);
  await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-dossier.png'));
  await client.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 1000, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  await assertWellbeingAxis();
  await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-dossier-desktop.png'));
  await client.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: 1000, deviceScaleFactor: 1, mobile: true });
  await clickSelector(client, '[data-dossier-overview] section[aria-label="Notenstand aller Fächer"] .grid button');
  await waitFor(client, 'direct subject entry with chart', 'Boolean(document.querySelector("[data-dossier-assessment-chart]")) && Boolean(document.querySelector("select[aria-label=\\"Fach auswählen\\"]"))');
  const firstSubject = await evaluate(client, 'document.querySelector("select[aria-label=\\"Fach auswählen\\"]").value');
  await clickSelector(client, 'button[aria-label="Nächstes Fach"]');
  await waitFor(client, 'next subject updates selection', 'document.querySelector("select[aria-label=\\"Fach auswählen\\"]")?.value !== ' + q(firstSubject));
  await clickSelector(client, 'button[aria-label="Vorheriges Fach"]');
  await waitFor(client, 'previous subject restores selection', 'document.querySelector("select[aria-label=\\"Fach auswählen\\"]")?.value === ' + q(firstSubject));
  for (const assessment of [{ label: 'Späterer Test', date: '2026-09-22', grade: '2' }, { label: 'Früherer Test', date: '2026-09-08', grade: '4' }]) {
    await clickButton(client, 'Leistungsnachweis eintragen');
    await waitFor(client, 'assessment form', 'Boolean(document.querySelector("input[type=date]"))');
    await setInputByLabel(client, 'Bezeichnung', assessment.label);
    await setInputByLabel(client, 'Datum', assessment.date);
    await setInputByLabel(client, 'Note (1 bis 5)', assessment.grade);
    await clickButton(client, 'Speichern', true);
    await waitFor(client, 'assessment form closed', '!document.querySelector("input[type=date]")');
  }
  await waitFor(client, 'dated grade dots visible in chronological order', '(() => { const c=document.querySelector("[data-dossier-assessment-chart]"); const dots=Array.from(c?.querySelectorAll(".recharts-line-dot")||[]); return dots.length===2 && Number(dots[0].getAttribute("cy")) > Number(dots[1].getAttribute("cy")) && c.innerText.indexOf("08.09.") < c.innerText.indexOf("22.09."); })()');
  const subjectWidth = await evaluate(client, 'document.documentElement.scrollWidth');
  if (subjectWidth > WIDTH + 5) throw new Error('Subject detail overflows viewport: ' + subjectWidth);
  await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-subject.png'));
  await client.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 1000, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-subject-desktop.png'));
  await client.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: 1000, deviceScaleFactor: 1, mobile: true });
  await clickButton(client, 'Beobachtungen', true);
  await waitFor(client, 'observation charts shown first', 'Boolean(document.querySelector("[data-dossier-observation-charts]")) && Boolean(document.querySelector("[data-observation-attendance] .recharts-bar"))');
  await clickButton(client, 'Gesamtes Schuljahr', true);
  await waitFor(client, 'school year selected', 'document.querySelector("[aria-label=\\"Beobachtungszeitraum\\"] button[aria-pressed=true]")?.innerText === "Gesamtes Schuljahr"');
  await clickButton(client, 'Letzte 6 Wochen', true);
  await clickSelector(client, '[aria-label="Tagesdaten auswählen"] button:last-child');
  await waitFor(client, 'attendance day and reason shown', 'document.querySelector("[data-observation-records]")?.innerText.includes("Synthetischer Browser-Testgrund") && document.querySelector("[data-observation-records]")?.innerText.includes("Entschuldigt")');
  if (await evaluate(client, 'document.documentElement.scrollWidth') > WIDTH + 5) throw new Error('Observation charts overflow viewport.');
  await evaluate(client, 'document.querySelectorAll(".custom-scrollbar").forEach(el => el.scrollTop = 0)');
  await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-observations.png'));
  await client.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 1000, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-observations-desktop.png'));
  await client.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: 1000, deviceScaleFactor: 1, mobile: true });
  await openObservations(client);
  await clickButton(client, 'Beobachtung notieren');
  await setInputByPlaceholder(client, 'Konkrete, wertfreie Unterrichtsbeobachtung', 'Synthetische Browser-Testnotiz');
  await setInputByLabel(client, 'Pädagogische Einordnung', 'positiv');
  await clickButton(client, 'Beobachtung speichern');
  await waitFor(client, 'positive note visibly saved', 'document.body.innerText.includes("Synthetische Browser-Testnotiz") && document.body.innerText.includes("Stärke / Ressource")');
  await clickSelector(client, 'button[aria-label="Beobachtung bearbeiten"]');
  await setInputByPlaceholder(client, 'Konkrete, wertfreie Unterrichtsbeobachtung', 'Synthetische Browser-Testnotiz korrigiert');
  await clickButton(client, 'Beobachtung speichern');
  await waitFor(client, 'note edited without duplication', 'Array.from(document.querySelectorAll("p")).filter(p=>p.textContent.includes("Synthetische Browser-Testnotiz")).length === 1 && document.body.innerText.includes("Synthetische Browser-Testnotiz korrigiert")');
  // Navigate to another pupil through the actual selector and ensure no note leakage.
  const selectionBefore = await evaluate(client, 'Array.from(document.querySelectorAll("select")).find(s=>Array.from(s.options).some(o=>' + q(pupilParts) + '.every(p=>o.textContent.includes(p))))?.value');
  const next = await evaluate(client, '(() => { const b=document.querySelector("button[aria-label^=\\"Nächstes Kind:\\"]") || document.querySelector("button[aria-label^=\\"Vorheriges Kind:\\"]"); if (!b) return false; b.click(); return true; })()');
  if (!next) throw new Error('No second sample pupil available.');
  await waitFor(client, 'selected pupil changed', 'Array.from(document.querySelectorAll("select")).some(s=>Array.from(s.options).some(o=>' + q(pupilParts) + '.every(p=>o.textContent.includes(p))) && s.value!==' + q(selectionBefore) + ')');
  await openObservations(client);
  // The previous child's card may remain briefly during the exit animation.
  await waitFor(client, 'note absent from the other pupil', '!document.body.innerText.includes("Synthetische Browser-Testnotiz")');
  // Return using the selection screen, then verify a real encrypted IndexedDB reload.
  await clickSelector(client, 'button[title="Zur Schülerauswahl"]');
  await openPupil(client, pupilParts);
  await openObservations(client);
  await waitFor(client, 'original pupil note still present', 'document.body.innerText.includes("Synthetische Browser-Testnotiz")');
  await reloadAndUnlock(client);
  await openPupil(client, pupilParts);
  await openObservations(client);
  await waitFor(client, 'positive note restored after encrypted reload', 'document.body.innerText.includes("Synthetische Browser-Testnotiz") && document.body.innerText.includes("Stärke / Ressource")');
  const width = await evaluate(client, 'document.documentElement.scrollWidth');
  if (width > WIDTH + 5) throw new Error('Dossier overflows viewport: ' + width + ' > ' + WIDTH);
  await openPage(client, 'Anwesenheit & Befinden');
  await waitFor(client, 'attendance restored', 'Boolean(document.querySelector("button[aria-label=\\"Notiz oder Grund eintragen\\"]"))');
  await waitFor(client, 'daily mood survives encrypted reload', `document.querySelector(${q(moodSelector)})?.value === '2'`);
  await evaluate(client, `Array.from(document.querySelectorAll('header')).find(header=>header.querySelector('h1')?.textContent.trim()==='Anwesenheit').querySelector('button svg.lucide-ellipsis').closest('button').click()`);
  await waitFor(client, 'attendance report menu', `Array.from(document.querySelectorAll('button')).some(button=>button.textContent.trim()==='Statistik & Monatsübersicht')`);
  await clickButton(client, 'Statistik & Monatsübersicht', true);
  await waitFor(client, 'attendance period filter', `Boolean(document.querySelector('[aria-label="Zeitraum der Fehlstunden"]'))`);
  await evaluate(client, `(() => {const select=document.querySelector('[aria-label="Zeitraum der Fehlstunden"]');select.value='custom';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await setInputByLabel(client, 'Fehlstunden von', attendanceDate);
  await setInputByLabel(client, 'Fehlstunden bis', attendanceDate);
  await waitFor(client, 'custom period shows the selected absence', `document.querySelector('[data-attendance-range-label]')?.textContent.includes(${q(attendanceDate.split('-').reverse().join('.'))}) && Number(document.querySelector('[data-attendance-period-table] tbody tr td:nth-child(6)')?.textContent) > 0`);
  await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-attendance-period.png'));
  await setInputByLabel(client, 'Fehlstunden bis', '1900-01-01');
  await waitFor(client, 'invalid period is empty without changing attendance', `!document.querySelector('[data-attendance-range-label]') && Array.from(document.querySelectorAll('[data-attendance-period-table] tbody td:not(:first-child)')).every(cell=>Number(cell.textContent)===0)`);
  await evaluate(client, `(() => {const select=document.querySelector('[aria-label="Zeitraum der Fehlstunden"]');select.value='year';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await waitFor(client, 'school year totals return after invalid range', `Number(document.querySelector('[data-attendance-period-table] tbody tr td:nth-child(6)')?.textContent) > 0`);
  await evaluate(client, `Array.from(document.querySelectorAll('button')).find(button=>button.textContent.trim()==='Schließen ✕').click()`);

  await clickSelector(client, 'button[aria-label="Notiz oder Grund eintragen"]');
  await waitFor(client, 'absence reason restored after reload', 'document.querySelector("textarea")?.value === "Synthetischer Browser-Testgrund"');
  await clickButton(client, 'Abbrechen', true);
  await saveScreenshot(client);
  console.log('Classroom routine passed at ' + WIDTH + 'px: absence, reason, pupil isolation, positive note and encrypted reload.');
}

async function main() {
  const client = await createClient();
  try {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH, height: 1000, deviceScaleFactor: 1, mobile: true,
    });
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await client.send('Page.navigate', { url: BASE_URL });
    await waitFor(client, 'access gate', 'document.body?.innerText.toLowerCase().includes("geschützter zugang")', 30000);
    await waitFor(client, 'access input',
      'Array.from(document.querySelectorAll("input")).some(i=>String(i.placeholder||"").includes("Zugangscode eingeben"))', 30000);
    await setInputByLabel(client, 'Zugangscode', ACCESS_CODE);
    await clickButton(client, 'Klassio öffnen');
    await waitFor(client, 'new encrypted vault',
      'document.body?.innerText.toLowerCase().includes("tresor auf diesem gerät einrichten")', 30000);
    await setInputByLabel(client, 'Eigenes Tresor-Passwort', VAULT_PASSWORD);
    await setInputByLabel(client, 'Passwort bestätigen', VAULT_PASSWORD);
    await clickButton(client, 'Weiter zum Wiederherstellungscode');
    await waitFor(client, 'vault recovery screen',
      'document.body?.innerText.toLowerCase().includes("dein einmaliger wiederherstellungscode")', 30000);
    await clickCheckboxNearText(client, 'Ich habe den Wiederherstellungscode sicher notiert');
    await clickButton(client, 'Einrichtung abschließen');
    await waitFor(client, 'first-run setup',
      'document.body?.innerText.toLowerCase().includes("willkommen bei klassio")', 30000);
    await clickButton(client, 'Beispielklasse erkunden');
    await waitFor(client, 'dashboard ready',
      'Array.from(document.querySelectorAll("button")).some(b=>String(b.textContent||"").trim()==="Heute")', 30000);
    await waitFor(client, 'today shows lesson focus and attendance above the full plan', `(() => {
      const overview = document.querySelector('[data-dashboard-overview]');
      const priorities = overview?.querySelector('[data-dashboard-day-priority]');
      const fullPlan = overview?.querySelector('[aria-label="Heutiger Unterricht"]');
      return Boolean(priorities?.querySelector('button') &&
        priorities?.querySelector('[data-dashboard-attendance-status] [role=status]') &&
        fullPlan && (priorities.compareDocumentPosition(fullPlan) & Node.DOCUMENT_POSITION_FOLLOWING));
    })()`);
    for (const width of [360, 820, 1360]) {
      await client.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width < 768 });
      await waitFor(client, `today priority cards fit with 44px targets at ${width}px`, `(() => {
        const cards = document.querySelector('[data-dashboard-day-priority]');
        const bounds = cards?.getBoundingClientRect();
        const buttons = Array.from(cards?.querySelectorAll('button') ?? []);
        return innerWidth === ${width} && bounds?.width > 0 && bounds.left >= -1 && bounds.right <= innerWidth + 1 &&
          buttons.length > 0 && buttons.every(button => {
            const rect = button.getBoundingClientRect();
            return rect.width >= 43.5 && rect.height >= 43.5 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
          });
      })()`);
    }
    await client.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: 1000, deviceScaleFactor: 1, mobile: true });
    await waitFor(client, 'phone navigation toggle',
      'Boolean(document.querySelector("button[aria-label=\\\"Navigation öffnen\\\"]"))', 15000);
    const menuOpened = await evaluate(client,
      '(() => {const b=document.querySelector("button[aria-label=\\\"Navigation öffnen\\\"]");if(!b)return false;b.click();return true;})()');
    if (!menuOpened) throw new Error('Phone navigation is not accessible.');
    await clickSidebar(client, 'Anwesenheit & Befinden');
    await waitFor(client, 'attendance ready',
      'Array.from(document.querySelectorAll("h1")).some(h=>String(h.textContent||"").trim()==="Anwesenheit")', 30000);
    const result = await evaluate(client, `(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const c = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && c.visibility !== 'hidden' && c.display !== 'none';
      };
      const phone = innerWidth;
      const topbar = document.querySelector('.topbar');
      const mainHeader = Array.from(document.querySelectorAll('header')).find(h =>
        Array.from(h.querySelectorAll('h1')).some(t => t.textContent.trim() === 'Anwesenheit'));
      const rows = Array.from(document.querySelectorAll('button')).filter(b =>
        b.getAttribute('aria-label')?.includes('Fehlstunden'));
      const firstStudent = rows[0]?.closest('[data-attendance-student]');
      const summary = mainHeader?.nextElementSibling;
      const headerActions = Array.from(mainHeader?.querySelectorAll('button') || []);
      const filterButton = headerActions.find(b => b.textContent.includes('Nur offene zeigen') || b.textContent.includes('Alle Kinder anzeigen'));
      const confirm = headerActions.find(b => b.textContent.includes('Offene als anwesend bestätigen') || b.textContent.includes('Alle erfasst'));
      const more = headerActions.find(b => b.textContent.includes('Mehr') || b.querySelector('svg.lucide-ellipsis'));
      const topbarButtons = Array.from(topbar?.querySelectorAll('button') || []).filter(visible);
      const rect = el => { const r=el?.getBoundingClientRect(); return r ? { x:r.x,right:r.right,width:r.width,height:r.height } : null; };
      return {
        phone, docWidth: document.documentElement.scrollWidth,
        topbarWidth: rect(topbar),
        header: rect(mainHeader),
        rowCount: rows.length,
        row: rect(firstStudent),
        filter: rect(filterButton), confirm: rect(confirm),
        topbarVisible: topbarButtons.map(b => ({ label: b.getAttribute('aria-label') || b.title || '', r:rect(b) })),
        hasOpenFilter: !!mainHeader?.querySelector('button[aria-pressed]'),
        summary: summary?.textContent?.slice(0,90),
      };
    })()`);
    console.log('Synthetic 360px phone layout metrics:', JSON.stringify(result));
    if (result.phone !== WIDTH || result.docWidth > WIDTH + 5) throw new Error('Phone layout overflows the viewport.');
    if (!result.header || result.header.width > WIDTH || result.header.height > 260) throw new Error('Attendance header is oversized on the phone.');
    if (!result.rowCount || !result.hasOpenFilter) throw new Error('Student actions or open-only filter are missing.');
    if (!result.filter || !result.confirm || result.filter.height < 40 || result.confirm.height < 40) {
      throw new Error('Phone attendance filter and confirmation are not accessible touch targets.');
    }
    const topButtons = result.topbarVisible.filter(x => !x.label.includes('Navigation'));
    if (topButtons.some(x => x.r && x.r.right > WIDTH + 3)) throw new Error('Phone toolbar action is clipped.');
    await checkRoutine(client);
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 1000, deviceScaleFactor: 1, mobile: false });
    await openPage(client, 'Klasse');
    await waitFor(client, 'class overview opens with a student dossier search', `Boolean(document.querySelector('#class-student-search'))`);
    await setInputByLabel(client, 'Schülerdossier finden', 'Pichler, anna');
    const studentResult = 'section[aria-labelledby="class-student-search-label"] li button';
    await waitFor(client, 'class search finds Anna Pichler in reverse order', `document.querySelector(${q(studentResult)})?.textContent.trim() === 'Anna Pichler'`);
    for (const width of [360, 820, 1360]) {
      await client.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width < 768 });
      await waitFor(client, `class search stays tappable at ${width}px`, `(() => {
        const input = document.querySelector('#class-student-search').getBoundingClientRect();
        const result = document.querySelector(${q(studentResult)}).getBoundingClientRect();
        return innerWidth === ${width} && [input, result].every(rect => rect.height >= 43.5 && rect.left >= 0 && rect.right <= innerWidth + 1);
      })()`);
    }
    await clickSelector(client, studentResult);
    await waitFor(client, 'class search opens the matching dossier directly', `Boolean(document.querySelector('[data-student-dossier-nav]')?.textContent.includes('Anna Pichler'))`);
    await clickSelector(client, '[data-student-dossier-nav] button[aria-label="Zur Klassenübersicht"]');
    await waitFor(client, 'class overview restores the student search on return', `document.querySelector('#class-student-search')?.value === 'Pichler, anna'`);
    // Exercise the single sidebar view switch twice at a normal laptop viewport.
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 720, deviceScaleFactor: 1, mobile: false,
    });
    await clickSidebar(client, 'Lehrercockpit');
    await waitFor(client, 'student sidebar or its open action', 'Boolean(document.querySelector(".klassio-student-sidebar, button[aria-label=\\\"Schülerliste einblenden\\\"]"))', 30000);
    await evaluate(client, 'document.querySelector("button[aria-label=\\\"Schülerliste einblenden\\\"]")?.click()');
    await waitFor(client, 'student sidebar', 'Boolean(document.querySelector(".klassio-student-sidebar"))', 30000);
    for (const entry of ['first', 'second']) {
      await evaluate(client, `(() => {
        const sidebar = document.querySelector('.klassio-student-sidebar');
        const button = sidebar.querySelector('button[aria-label="Schüler-Seitenleiste kompakt anzeigen"]');
        if (!button) throw new Error('Compact entry missing');
        button.click();
      })()`);
      await waitFor(client, 'whole class fits compact sidebar', `(() => {
        const list = document.querySelector('.klassio-student-sidebar [data-compact-student-grid]');
        if (!list) return false;
        const bounds = list.getBoundingClientRect();
        const cards = Array.from(list.querySelectorAll('[role=listitem]'));
        return cards.length > 0 && list.scrollHeight <= list.clientHeight + 1 && cards.every(card => {
          const r = card.getBoundingClientRect();
          const plus = card.querySelector('button[aria-label^="Pluspunkt für"]')?.getBoundingClientRect();
          return r.top >= bounds.top - 1 && r.bottom <= bounds.bottom + 1 && plus && plus.bottom <= r.bottom + 1;
        });
      })()`, 15000);
      await evaluate(client, 'document.querySelector("button[aria-label=\\\"Schüler-Seitenleiste groß anzeigen\\\"]").click()');
      await waitFor(client, 'expanded sidebar restored', `Boolean(document.querySelector('.klassio-student-sidebar button[aria-label="Schüler-Seitenleiste kompakt anzeigen"]'))`);
    }
    const tidyHeader = await evaluate(client, `(() => {
      const sidebar = document.querySelector('.klassio-student-sidebar');
      const list = sidebar.querySelector('[role=list]');
      return { headerHeight: list.getBoundingClientRect().top - sidebar.getBoundingClientRect().top,
        closeButtons: document.querySelectorAll('button[data-cockpit-student-toggle][aria-expanded="true"][aria-controls="klassio-cockpit-students"]').length,
        extraHeading: sidebar.textContent.includes('Unsere Pluspunkte'),
        settingHint: sidebar.textContent.includes('Name antippen') };
    })()`);
    console.log('Compact cockpit controls:', JSON.stringify(tidyHeader));
    await waitFor(client, 'cockpit header omits save and team status', `(() => {
      const header = document.querySelector('.klassio-cockpit-shell > header');
      return header && !header.querySelector('[data-save-sync-status], [data-team-sync-status]');
    })()`);
    if (tidyHeader.headerHeight > 132 || tidyHeader.closeButtons !== 1 || tidyHeader.extraHeading || tidyHeader.settingHint) throw new Error('Student sidebar header must stay compact with one toolbar toggle.');
    const studentName = await evaluate(client, `document.querySelector('.klassio-student-sidebar button[aria-label^="Pluspunkt für"]').getAttribute('aria-label').replace('Pluspunkt für ', '').replace(' vergeben', '')`);
    const leaveCockpit = () => evaluate(client, `document.querySelector('button[aria-label^="Lehrercockpit schließen"]').click()`);
    const openGradebook = async () => {
      await leaveCockpit();
      await waitFor(client, 'dashboard after cockpit', `Boolean(document.querySelector('button[aria-current=page]'))`);
      await waitFor(client, 'local save remains available in the regular app header',
        `Boolean(document.querySelector('header.topbar details[data-local-save-status="saved"] summary')?.getClientRects().length)`);
      await clickSidebar(client, 'Notenmappe');
      try {
        await waitFor(client, 'gradebook subject selection', `Boolean(document.querySelector('#gradebook-active-subject'))`);
      } catch (error) {
        // Preserve the actual route and mounted view at the moment of failure.
        // A sidebar highlight alone is not proof that its page rendered.
        console.log('Gradebook navigation diagnostic:', JSON.stringify(await evaluate(client, `(() => ({
          selectedPage: document.querySelector('button[aria-current="page"]')?.textContent.trim(),
          gradebookMounted: Boolean(document.querySelector('[data-gradebook]')),
          activeDialog: document.querySelector('[role="dialog"]')?.getAttribute('aria-label'),
          visibleHeading: document.querySelector('main h1')?.textContent.trim(),
          message: document.body.innerText.slice(-350)
        }))()`)));
        await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-gradebook-navigation-failure.png'));
        throw error;
      }
      await evaluate(client, `(() => { const select = document.querySelector('#gradebook-active-subject'); select.value = 'Deutsch'; select.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await clickButton(client, 'Mitarbeit');
      await waitFor(client, 'German participation rows', `document.querySelector('#gradebook-active-subject')?.value === 'Deutsch' && Boolean(document.querySelector('input[data-quick-entry="mitarbeit"]'))`);
    };
    const bookPointsExpression = `Number(Array.from(document.querySelectorAll('tbody tr')).find(row => row.textContent.includes(${q(studentName)}))?.querySelector('input[data-quick-entry="mitarbeit"]')?.value || 0)`;
    await openGradebook();
    const initialBookPoints = await evaluate(client, bookPointsExpression);
    await clickSidebar(client, 'Lehrercockpit');
    await waitFor(client, 'student sidebar restored', `Boolean(document.querySelector('.klassio-student-sidebar button[aria-label^="Pluspunkt für"]'))`);
    await evaluate(client, `document.querySelector('button[aria-label="Mitarbeit-Einstellungen der Schüler-Seitenleiste öffnen"]').click()`);
    await waitFor(client, 'simple sidebar participation settings', `Boolean(document.querySelector('.klassio-student-sidebar [role=dialog][aria-label="Mitarbeit einstellen"]'))`);
    const settingsAreLocal = await evaluate(client, `!document.body.innerText.includes('Widget-Bibliothek')`);
    if (!settingsAreLocal) throw new Error('Participation settings must not open the widget library.');
    await evaluate(client, `document.querySelector('.klassio-student-sidebar input[type=radio][value=choose]').click()`);
    await clickButton(client, 'Fertig');
    const pointsExpression = `Number(document.querySelector('.klassio-student-sidebar [role=listitem] [aria-label$="Pluspunkte"]').textContent.match(/\\d+/)?.[0] || 0)`;
    const initialPoints = await evaluate(client, pointsExpression);
    const clickPlus = () => evaluate(client, `document.querySelector('.klassio-student-sidebar button[aria-label^="Pluspunkt für"]').click()`);
    await clickPlus();
    await waitFor(client, 'inline subject picker', `Boolean(document.querySelector('.klassio-student-sidebar [role=dialog][aria-label="Fach für Mitarbeit auswählen"]'))`);
    if (await evaluate(client, pointsExpression) !== initialPoints) throw new Error('Opening subject picker must not award a point.');
    await clickButton(client, 'Abbrechen');
    if (await evaluate(client, pointsExpression) !== initialPoints) throw new Error('Cancelling subject picker must not award a point.');
    await clickPlus();
    await waitFor(client, 'subject picker reopened', `Boolean(document.querySelector('.klassio-student-sidebar [role=dialog][aria-label="Fach für Mitarbeit auswählen"]'))`);
    await evaluate(client, `Array.from(document.querySelectorAll('.klassio-student-sidebar [role=dialog] button')).find(button => button.textContent.trim() === 'Deutsch').click()`);
    await waitFor(client, 'chosen subject commits one participation point', pointsExpression + ' === ' + (initialPoints + 1));
    await evaluate(client, `document.querySelector('button[aria-label="Mitarbeit-Einstellungen der Schüler-Seitenleiste öffnen"]').click()`);
    await waitFor(client, 'settings reopened', `Boolean(document.querySelector('.klassio-student-sidebar input[type=radio][value=current]'))`);
    await evaluate(client, `document.querySelector('.klassio-student-sidebar input[type=radio][value=current]').click()`);
    const automaticSubject = await evaluate(client, `document.querySelector('.klassio-student-sidebar [role=dialog] strong').textContent`);
    await clickButton(client, 'Fertig');
    await clickPlus();
    const fallbackPickerOpen = await evaluate(client, `Boolean(document.querySelector('[role=dialog][aria-label="Fach für Mitarbeit auswählen"]'))`);
    if (fallbackPickerOpen) {
      // A placeholder like Unterricht must never silently receive Fachpunkte.
      await evaluate(client, `Array.from(document.querySelectorAll('.klassio-student-sidebar [role=dialog] button')).find(b => b.textContent.trim() === 'Deutsch').click()`);
    }
    await waitFor(client, 'valid subject or explicitly chosen fallback awards once', pointsExpression + ' === ' + (initialPoints + 2));
    const awardedSubject = fallbackPickerOpen ? 'Deutsch' : automaticSubject;
    await clickButton(client, 'Sozialverhalten');
    await waitFor(client, 'social star counter', `document.querySelector('.klassio-student-sidebar [role=listitem] [aria-label$="Pluspunkte"]').textContent.includes('⭐') && !document.querySelector('.klassio-student-sidebar [role=listitem] [aria-label$="Pluspunkte"]').textContent.includes('/10')`);
    for (let stars = 1; stars <= 10; stars++) {
      await evaluate(client, `document.querySelector('.klassio-student-sidebar button[aria-label^="Sozialpunkt für"]').click()`);
      await waitFor(client, 'social star ' + stars, pointsExpression + ' === ' + stars);
      const hasBadge = await evaluate(client, `Boolean(document.querySelector('.klassio-student-sidebar [role=listitem] [aria-label="Badge für 10 soziale Sterne"]'))`);
      if (hasBadge) throw new Error('Social stars must never award automatic badges.');
    }
    await evaluate(client, `document.querySelector('.klassio-student-sidebar button[aria-label^="Letzten Pluspunkt"]').click()`);
    await waitFor(client, 'social correction removes tenth star', pointsExpression + ` === 9 && !document.querySelector('.klassio-student-sidebar [role=listitem] [aria-label="Badge für 10 soziale Sterne"]')`);
    await evaluate(client, `document.querySelector('.klassio-student-sidebar button[aria-label^="Sozialpunkt für"]').click()`);
    await waitFor(client, 'social tenth star without an automatic badge', pointsExpression + ` === 10 && document.querySelectorAll('.klassio-student-sidebar [role=listitem] [aria-label="Badge für 10 soziale Sterne"]').length === 0`);
    await clickButton(client, 'Mitarbeit');
    await waitFor(client, 'subject and social counters remain separate', pointsExpression + ' === ' + (initialPoints + 2));
    await evaluate(client, `document.querySelector('.klassio-student-sidebar button[aria-label^="Badges für"]').click()`);
    await waitFor(client, 'badge picker opened by student name', `Boolean(document.querySelector('.klassio-student-sidebar [role=dialog][aria-label^="Badges für"]'))`);
    await clickButton(client, 'Sport');
    await evaluate(client, `document.querySelector('.klassio-student-sidebar button[aria-label^="Fußball-Badge an"]').click()`);
    await waitFor(client, 'football badge awarded once', `document.querySelector('.klassio-student-sidebar button[aria-label^="Fußball-Badge an"]')?.disabled === true`);
    await clickButton(client, 'Deutsch');
    await evaluate(client, `document.querySelector('.klassio-student-sidebar button[aria-label^="Leseratte an"]').click()`);
    await waitFor(client, 'reading badge awarded', `document.querySelector('.klassio-student-sidebar button[aria-label^="Leseratte an"]')?.disabled === true`);
    await clickButton(client, 'Fertig');
    await waitFor(client, 'manual badges leave participation points unchanged', pointsExpression + ' === ' + (initialPoints + 2));
    // Sidebar overview uses the same journal as awarding and gradebook updates.
    const chooseSidebarStars = async (label, value) => {
      await evaluate(client, `(() => { const select = Array.from(document.querySelectorAll('select')).find(el => el.getAttribute('aria-label') === ${q(label)}); select.value = ${q(value)}; select.dispatchEvent(new Event('change', { bubbles:true })); })()`);
    };
    await chooseSidebarStars('Widget der Seitenleiste', 'stars');
    await waitFor(client, 'sidebar stars chart visible', `Boolean(document.querySelector('[aria-label="Balkendiagramm der gesammelten Sterne pro Kind"]'))`);
    await chooseSidebarStars('Sterne auswählen', 'social');
    await waitFor(client, 'social journal totals appear in chart', `Array.from(document.querySelectorAll('[aria-label="Balkendiagramm der gesammelten Sterne pro Kind"] > div')).some(el=>el.getAttribute('aria-label')?.endsWith(': 10 Sterne'))`);
    for (const period of ['all', 'month', 'semester', 'week']) {
      await chooseSidebarStars('Zeitraum der Sterne', period);
      await waitFor(client, 'star chart period ' + period, `document.querySelector('select[aria-label="Zeitraum der Sterne"]').value === ${q(period)}`);
    }
    await chooseSidebarStars('Sterne auswählen', 'subject:Deutsch');
    await waitFor(client, 'subject chart excludes social stars', `document.querySelector('select[aria-label="Sterne auswählen"]').value === 'subject:Deutsch'`);
    await chooseSidebarStars('Sterne auswählen', 'unassigned');
    await chooseSidebarStars('Widget der Seitenleiste', 'students');
    await waitFor(client, 'student list restored after chart', pointsExpression + ' === ' + (initialPoints + 2));
    console.log('✓ Sidebar: all/social/unassigned/subject stars with total/month/semester/week chart; gradebook still shares awarded subject data.');
    await openGradebook();
    const expectedBookPoints = initialBookPoints + 1 + (awardedSubject === 'Deutsch' ? 1 : 0);
    await waitFor(client, 'subject awards appear in gradebook and social stars do not change it', bookPointsExpression + ' === ' + expectedBookPoints);
    await clickSidebar(client, 'Lehrercockpit');
    await waitFor(client, 'cockpit reopened for multiple-point correction', `Boolean(document.querySelector('.klassio-student-sidebar button[aria-label^="Pluspunkt für"]'))`);
    await evaluate(client, `document.querySelector('button[aria-label="Mitarbeit-Einstellungen der Schüler-Seitenleiste öffnen"]').click()`);
    await waitFor(client, 'targeted correction child selection', `Boolean(document.querySelector('select[aria-label="Kind für Sterne zurücksetzen"]'))`);
    await evaluate(client, `(() => {const child=document.querySelector('select[aria-label="Kind für Sterne zurücksetzen"]'); child.value=Array.from(child.options).find(option=>option.textContent === ${q(studentName)}).value;child.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(client, 'subject correction selector', `Boolean(document.querySelector('select[aria-label="Fach für Punktekorrektur"]'))`);
    await evaluate(client, `(() => {const subject=document.querySelector('select[aria-label="Fach für Punktekorrektur"]');subject.value='Deutsch';subject.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(client, 'German correction enabled', `document.querySelector('button[aria-label="1 Deutsch korrigieren"]')?.disabled === false`);
    await evaluate(client, `document.querySelector('button[aria-label="1 Deutsch korrigieren"]').click()`);
    await clickButton(client, 'Fertig', true);
    await waitFor(client, 'one subject point corrected in sidebar', pointsExpression + ' === ' + (initialPoints + 1));
    await openGradebook();
    await waitFor(client, 'targeted correction also reaches gradebook', bookPointsExpression + ' === ' + (expectedBookPoints - 1));
    await clickSidebar(client, 'Lehrercockpit');
    await waitFor(client, 'cockpit restored before bulk reset', `Boolean(document.querySelector('button[aria-label="Mitarbeit-Einstellungen der Schüler-Seitenleiste öffnen"]'))`);
    const resetStars = async kind => {
      await evaluate(client, `document.querySelector('button[aria-label="Mitarbeit-Einstellungen der Schüler-Seitenleiste öffnen"]').click()`);
      await waitFor(client, 'reset controls available in participation settings', `Boolean(document.querySelector('select[aria-label="Kind für Sterne zurücksetzen"]'))`);
      await evaluate(client, `(() => {
        const kindSelect = document.querySelector('select[aria-label="Art der Sterne zurücksetzen"]');
        kindSelect.value = ${q(kind)}; kindSelect.dispatchEvent(new Event('change', {bubbles:true}));
        const child = document.querySelector('select[aria-label="Kind für Sterne zurücksetzen"]');
        child.value = Array.from(child.options).find(option => option.textContent === ${q(studentName)}).value;
        child.dispatchEvent(new Event('change', {bubbles:true}));
      })()`);
      await evaluate(client, `Array.from(document.querySelectorAll('section[aria-label="Sterne zurücksetzen"] button')).find(button => button.textContent.includes('Sterne zurücksetzen')).click()`);
      await waitFor(client, 'reset confirmation names its scope', `Boolean(document.querySelector('[aria-label="Zurücksetzen bestätigen"]'))`);
      await clickButton(client, 'Abbrechen', true);
      await evaluate(client, `Array.from(document.querySelectorAll('section[aria-label="Sterne zurücksetzen"] button')).find(button => button.textContent.includes('Sterne zurücksetzen')).click()`);
      await clickButton(client, 'Jetzt zurücksetzen', true);
      await clickButton(client, 'Fertig', true);
    };
    await resetStars('subject');
    await waitFor(client, 'multiple subject errors reset the counter', pointsExpression + ' === 0');
    await clickButton(client, 'Sozialverhalten');
    await waitFor(client, 'subject reset preserves social stars', pointsExpression + ' === 10');
    await resetStars('social');
    await waitFor(client, 'social counter resets independently', pointsExpression + ' === 0');
    await evaluate(client, `document.querySelector('.klassio-student-sidebar button[aria-label^="Badges für"]').click()`);
    await waitFor(client, 'manual badges survive resetting stars', `document.querySelector('.klassio-student-sidebar button[aria-label^="Fußball-Badge an"]')?.disabled === true`);
    await clickButton(client, 'Fertig', true);
    await openGradebook();
    await waitFor(client, 'reset also corrects subject participation in the gradebook', bookPointsExpression + ' === ' + initialBookPoints);
    await clickSidebar(client, 'Lehrercockpit');
    await client.send('Emulation.setDeviceMetricsOverride', { width:1366, height:768, deviceScaleFactor:1, mobile:false });
    const openTeachingWidgetPicker = async () => {
      if (await evaluate(client, `Boolean(document.querySelector('#open-cockpit-widget-archive'))`)) {
        await clickButton(client, 'Zurück zur Tafel', true);
      }
      const selector = '.klassio-widget-dock button[aria-label="Weitere Widgets hinzufügen"]';
      await waitFor(client, 'teaching dock add control visible and enabled', `(() => {const button=document.querySelector(${q(selector)});return Boolean(button && !button.disabled && button.getClientRects().length);})()`);
      await clickSelector(client, selector);
    };
    // The normal picker stays small; exact legacy names remain available separately.
    await openTeachingWidgetPicker();
    await clickButton(client, 'Kernwidgets');
    await waitFor(client, 'regular picker has six core entries', `document.querySelectorAll('[data-testid^="cockpit-core-group-"]').length === 6`);
    await waitFor(client, 'student-list resize grip is removed while choosing widgets', `!document.querySelector('[aria-label="Breite der Schülerliste ändern"]')`);
    await sleep(250);
    await evaluate(client, `document.querySelector('button[aria-label="Widget-Voreinstellungen öffnen"]').click()`);
    await waitFor(client, 'widget settings have an opaque background even with a translucent accent', `(() => {const panel=document.querySelector('#cockpit-widget-settings');if(!panel||getComputedStyle(panel).display==='none')return false;panel.style.setProperty('--accent-soft','rgba(0, 180, 255, 0.12)');const color=getComputedStyle(panel).backgroundColor;return color==='rgb(255, 255, 255)' && !document.querySelector('[aria-label="Breite der Schülerliste ändern"]');})()`);
    await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-widget-settings-opaque.png'));
    await evaluate(client, `document.querySelector('button[aria-label="Widget-Voreinstellungen schließen"]').click()`);
    await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-widget-catalog.png'));
    await client.send('Emulation.setDeviceMetricsOverride', { width:820, height:900, deviceScaleFactor:1, mobile:false });
    // Below 768px the app deliberately switches from the cockpit to phone quick mode.
    await sleep(250);
    await waitFor(client, 'regular picker fits the supported tablet viewport', `(() => {const dialog=document.querySelector('[role=dialog][aria-label="Widget-Bibliothek"]');if(!dialog)return false;const rect=dialog.getBoundingClientRect();return rect.left>=-1 && rect.right<=innerWidth+1 && rect.top>=0 && rect.bottom<=innerHeight+1 && document.querySelectorAll('[data-testid^="cockpit-core-group-"]').length===6;})()`);
    await waitFor(client, 'tablet picker controls are unobstructed', `(() => {
      const dialog=document.querySelector('[role=dialog][aria-label="Widget-Bibliothek"]'),content=dialog.querySelector('main').getBoundingClientRect();
      const actions=Array.from(dialog.querySelectorAll('[data-widget-card-action="primary"], [data-widget-library-action]')).filter(button=>{const r=button.getBoundingClientRect(),y=r.top+r.height/2;return r.width>0 && y>=content.top && y<=content.bottom || button.hasAttribute('data-widget-library-action');});
      return actions.length>=3 && actions.every(button=>{const r=button.getBoundingClientRect(),top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return top===button || button.contains(top);});
    })()`);
    await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-widget-catalog-compact.png'));
    await client.send('Emulation.setDeviceMetricsOverride', { width:1366, height:768, deviceScaleFactor:1, mobile:false });
    await sleep(250);
    await setInputByLabel(client, 'Widget suchen', 'Zahlenstrahl');
    await waitFor(client, 'number line search routes to the reusable number space',
      `document.querySelectorAll('[data-testid^="cockpit-core-group-"]').length === 1 && Boolean(document.querySelector('[data-testid="cockpit-core-group-zahlenraum"]'))`);
    await setInputByLabel(client, 'Widget suchen', 'Zahnputz');
    await waitFor(client, 'retired tools are not offered in the teaching picker',
      `document.querySelector('.klassio-widget-library-content [role="status"]')?.textContent.includes('Keine passenden Widgets')
        && !document.querySelector('.klassio-widget-library-sidebar')?.textContent.includes('Weitere Widgets')`);
    await evaluate(client, `document.querySelector('button[aria-label="Widget-Bibliothek schließen"]').click()`);
    await waitFor(client, 'student-list resize grip returns after closing the picker', `Boolean(document.querySelector('[aria-label="Breite der Schülerliste ändern"]'))`);
    await openTeachingWidgetPicker();
    await clickButton(client, 'Kernwidgets');
    await setInputByLabel(client, 'Widget suchen', 'Shy Safari');
    await waitFor(client, 'Waldruhe is listed as a core widget', `Boolean(document.querySelector('button[aria-label="Waldruhe (Shy Safari) öffnen"]'))`);
    await clickSelector(client, 'button[aria-label="Waldruhe (Shy Safari) öffnen"]');
    const waldruheWidget = '[data-widget-type="waldruhe"]';
    const waldruhePanel = `document.querySelector('[data-practice-root="waldruhe"]')`;
    await waitFor(client, 'Waldruhe opens on the classroom board', `Boolean(${waldruhePanel})`);
    await waitFor(client, 'Atlas widget frame remains compact with touch-safe controls', `(() => {
      const frame=document.querySelector('${waldruheWidget}[data-atlas-widget-frame]');
      if(!frame)return false;
      const style=getComputedStyle(frame);
      const controls=[...frame.querySelectorAll('.cockpit-widget-menu-trigger,.cockpit-widget-settings-trigger')];
      return parseFloat(style.borderTopLeftRadius)<=12 &&
        controls.length===2 && controls.every(button=>{
          const rect=button.getBoundingClientRect();
          return rect.width>=43.5 && rect.height>=43.5;
        });
    })()`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-atlas-waldruhe.png'));
    await clickButton(client, 'Ohne Mikrofon testen', true);
    await waitFor(client, 'the first animal appears during quiet', `${waldruhePanel}?.textContent.includes('1 von 5 Tieren')`);
    await clickButton(client, 'Laut', true);
    await waitFor(client, 'Waldruhe waits when the class gets louder', `${waldruhePanel}?.textContent.includes('Der Wald wartet')`);
    await clickSelector(client, waldruheWidget + ' .cockpit-widget-settings-trigger');
    await clickSelector(client, waldruheWidget + ' input[aria-label="Tiere verstecken sich bei Lärm"]');
    await waitFor(client, 'the animal hides when that option is enabled', `${waldruhePanel}?.textContent.includes('0 von 5 Tieren')`);
    await clickButton(client, 'Test beenden', true);
    await clickSelector(client, waldruheWidget + ' button[aria-label="Widget-Menü öffnen"]');
    await clickButton(client, 'Widget schließen', true);
    await waitFor(client, 'Waldruhe closes cleanly', `!${waldruhePanel}`);
    const archiveElement = 'dialog[aria-labelledby="cockpit-archive-title"]';
    const archiveDialog = 'dialog[open][aria-labelledby="cockpit-archive-title"]';
    const openArchiveCatalog = async () => {
      if (await evaluate(client, `Boolean(document.querySelector(${q(archiveDialog)}))`)) return;
      // Native dialog.close() clears the open attribute before the asynchronous
      // close event unmounts the React portal. Reopening before that event can
      // race with onClose and immediately close the new archive.
      await waitFor(client, 'previous archive portal unmounted', `!document.querySelector(${q(archiveElement)})`);
      // Sidebar selection can precede mounting the cockpit after vault unlock.
      await waitFor(client, 'cockpit archive entry controls mounted', `Array.from(document.querySelectorAll('#open-cockpit-widget-archive, button[aria-label="Cockpit-Einstellungen"]')).some(b=>!b.disabled&&b.getClientRects().length)`);
      if (await evaluate(client, `Boolean(document.querySelector('#open-cockpit-widget-archive'))`)) {
        await clickSelector(client, '#open-cockpit-widget-archive');
      } else {
        const menu = '#klassio-cockpit-settings';
        if (!await evaluate(client, `Boolean(document.querySelector(${q(menu)}))`)) {
          await clickSelector(client, 'button[aria-label="Cockpit-Einstellungen"]');
        }
        await waitFor(client, 'cockpit settings menu open', `Boolean(document.querySelector(${q(menu)}))`);
        const opened = await evaluate(client, `(() => {
          const button=[...document.querySelectorAll('#klassio-cockpit-settings button')]
            .find(b=>b.textContent.trim()==='Widget-Archiv'&&!b.disabled);
          if(!button)return false;
          button.click();return true;
        })()`);
        if(!opened)throw new Error('Archive action missing from cockpit settings.');
      }
      await waitFor(client, 'archive is open', `Boolean(document.querySelector(${q(archiveDialog)}))`);
    };
    // The full legacy audit represents an existing teacher's saved board, not
    // a new board. Retired tools must not be added through the teaching dock.
    // Seed only prior-open metadata in this synthetic browser fixture; do not
    // alter settings, geometry, visibility, or the real archive access rules.
    const teachingTypes = ['kidattendance','waldruhe','timeline','instruction','timer','groups',
      'tischcheck','classweeklyplan','zahlenraum','kopfrechnen','geometry',
      'vocabulary','wortsatzwerkstatt','compass','watercycle','sounds','dice','randomname','pet'];
    const legacyFixtureTypes = await evaluate(client, `(() => {
      const dock=document.querySelector('.klassio-widget-dock');
      const key=Object.keys(dock||{}).find(k=>k.startsWith('__reactFiber$'));
      for(let f=dock?.[key];f;f=f.return){
        for(let h=f.memoizedState;h;h=h.next){
          const layout=h.memoizedState;
          if(!Array.isArray(layout)||!layout.some(w=>w?.type==='dienste'&&w?.id==='widget-dienste')||
            !layout.every(w=>w&&typeof w.id==='string'&&typeof w.type==='string'&&typeof w.visible==='boolean')||
            typeof h.queue?.dispatch!=='function')continue;
          const regular=new Set(${q(teachingTypes)});
          const archived=layout.filter(w=>!regular.has(w.type)&&w.type!=='studentlist');
          h.queue.dispatch(previous=>previous.map(w=>!regular.has(w.type)&&w.type!=='studentlist'
            ? {...w,hasBeenOpened:true}:w));
          return archived.map(w=>w.type);
        }
      }
      throw Error('Could not seed the synthetic saved legacy board layout');
    })()`);
    if(!legacyFixtureTypes.includes('dienste'))throw new Error('Legacy duty fixture missing.');
    await openArchiveCatalog();
    await waitFor(client,'saved legacy duty is available in archive',
      'Boolean(document.querySelector(\'[data-archived-widget="dienste"]\'))');
    const archivedTypes = new Set(await evaluate(client, `Array.from(document.querySelectorAll('[data-archived-widget]'), node => node.dataset.archivedWidget)`));
    if(!archivedTypes.has('dienste'))throw new Error('Saved duty unavailable in archive.');
    await clickSelector(client, 'button[aria-label="Widget-Archiv schließen"]');
    await waitFor(client, 'archive catalogue closes and restores focus', `!document.querySelector(${q(archiveElement)}) &&
      document.activeElement===document.querySelector('button[aria-label="Cockpit-Einstellungen"]')`);

    const openAuditWidget = async (type) => {
      const frame = `Array.from(document.querySelectorAll('[data-widget-type=${q(type)}][data-widget-minimized="false"]')).some(el=>el.getClientRects().length)`;
      if (await evaluate(client, frame)) return;
      if (archivedTypes.has(type)) {
        await openArchiveCatalog();
        await clickSelector(client, `[data-archived-widget="${type}"]`);
      } else {
        if (await evaluate(client, `Boolean(document.querySelector('#open-cockpit-widget-archive'))`)) {
          await clickButton(client, 'Zurück zur Tafel', true);
          await waitFor(client, 'teaching dock returns', `Boolean(document.querySelector('.klassio-widget-dock'))`);
        }
        // A minimized regular widget has a real restore control, even if it is
        // not a favorite. Use that control instead of a potentially stale React
        // toggle callback, which can incorrectly minimize it again.
        const minimized = `Boolean(document.querySelector('[data-widget-type=${q(type)}][data-widget-minimized="true"]'))`;
        const restore = `[data-dock-restore-type="${type}"], [data-dock-favorite-id="${type}"][data-minimized="true"]`;
        if (await evaluate(client, minimized)) {
          await waitFor(client, 'minimized '+type+' restore control mounted', `Boolean(document.querySelector(${q(restore)}))`);
          await clickSelector(client, restore);
        } else {
          await evaluate(client, `(() => {
            const dock = document.querySelector('.klassio-widget-dock');
            const favorite = dock?.querySelector('[data-dock-favorite-id=${q(type)}]');
            if(favorite && !favorite.disabled){favorite.click();return;}
            const fiberKey = Object.keys(dock || {}).find(key => key.startsWith('__reactFiber
      }
      try {
        await waitFor(client, 'widget audit opens ' + type, frame);
      } catch(error) {
        console.log('Widget reopen diagnostic',type,await evaluate(client,`JSON.stringify(Array.from(document.querySelectorAll('[data-widget-type]'),el=>({type:el.dataset.widgetType,minimized:el.dataset.widgetMinimized,visible:Boolean(el.getClientRects().length)})))`));
        throw error;
      }
    };
    const auditMenu = async (type, action) => {
      await evaluate(client, `Array.from(document.querySelectorAll('[data-widget-type=${q(type)}]')).find(el=>el.getClientRects().length).querySelector('button[aria-label="Widget-Menü öffnen"]').click()`);
      await clickButton(client, action, true);
    };
    const readLongWidgetText = async (type, text, title) => {
      const trigger = `[data-widget-type="${type}"] [data-widget-text-reader="true"]`;
      await waitFor(client, 'long '+title+' has explicit reading action', `Boolean(document.querySelector('${trigger}'))`);
      await clickSelector(client, trigger);
      await waitFor(client, 'complete '+title+' opens in modal', `document.querySelector('dialog[open] [data-widget-full-text]')?.textContent === ${q(text)}`);
      // Smartphone quick mode intentionally leaves the cockpit below 768px.
      // Exercise a 390px reader within a supported tablet viewport instead.
      for (const [width, readerWidth] of [[820, 390], [820, null], [1366, null]]) {
        await client.send('Emulation.setDeviceMetricsOverride', {width,height:768,deviceScaleFactor:1,mobile:false});
        await evaluate(client, `document.querySelector('dialog[open]').style.width = ${q(readerWidth ? readerWidth+'px' : '')}`);
        await sleep(150);
        const fits = await evaluate(client, `(() => {
          const dialog=document.querySelector('dialog[open]'),body=dialog.querySelector('[data-widget-full-text]'),close=dialog.querySelector('button');
          const r=dialog.getBoundingClientRect(),b=close.getBoundingClientRect();body.scrollTop=body.scrollHeight;
          const range=document.createRange();range.setStart(body.firstChild,body.firstChild.length-12);range.setEnd(body.firstChild,body.firstChild.length);
          const end=range.getBoundingClientRect(),content=body.getBoundingClientRect();
          return (${readerWidth ? 'Math.abs(r.width-390)<1' : 'true'}) && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight && b.height>=44 && b.bottom<=r.bottom && body.scrollWidth<=body.clientWidth+1 && end.top>=content.top && end.bottom<=content.bottom+1;
        })()`);
        if (!fits) throw new Error(title+' full text or closing action is clipped at '+width+'px.');
      }
      await client.send('Input.dispatchKeyEvent', {type:'keyDown',key:'Escape',code:'Escape'});
      await client.send('Input.dispatchKeyEvent', {type:'keyUp',key:'Escape',code:'Escape'});
      await waitFor(client, 'reading closes and returns keyboard focus', `!document.querySelector('dialog[open]') && document.activeElement?.matches('${trigger}')`);
      await sleep(250);
    };
    const auditDutyOverview = async (count, suffix) => {
      await waitFor(client,'every duty visible together without pages or scrolling',`(() => {
        const body=document.querySelector('#dienste-content-scrollable'),r=body?.getBoundingClientRect(),cards=Array.from(document.querySelectorAll('[data-dienst-overview]'));
        return cards.length===${count} && !document.querySelector('[aria-label="Klassendienste-Seiten"]') && body.scrollHeight<=body.clientHeight+1 && body.scrollWidth<=body.clientWidth+1 && cards.every(card=>{
          const c=card.getBoundingClientRect();return c.height>=44 && c.left>=r.left && c.right<=r.right+1 && c.top>=r.top && c.bottom<=r.bottom+1 && Array.from(card.querySelectorAll('[data-dienst-overview-title],[data-dienst-overview-student]')).every(text=>{const t=text.getBoundingClientRect();return t.left>=c.left && t.right<=c.right+1 && t.bottom<=c.bottom && parseFloat(getComputedStyle(text).fontSize)>=14;});
        });
      })()`);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-overview'+suffix+'.png'));
    };
    await openAuditWidget('dienste','Klassendienste');
    if (await evaluate(client,"Boolean(document.querySelector('#dienste-empty-state'))")) await clickButton(client,'Dienste einrichten',true);
    await auditDutyOverview(8,'');
    const overviewDuties=await evaluate(client,"Array.from(document.querySelectorAll('[data-dienst-overview]')).map(e=>e.dataset.dienstOverview)");
    await clickSelector(client,'[data-dienst-overview]');
    await waitFor(client,'empty overview card opens assignment',"Boolean(document.querySelector('dialog[open][aria-label=\"Kinder zuordnen\"]'))");
    await clickButton(client,'Schließen ✕',true);
    await waitFor(client,'closing returns to overview card',"document.activeElement.matches('[data-dienst-overview]')");
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    if (await evaluate(client,"Boolean(document.querySelector('#dienste-empty-state'))")) await clickButton(client,'Dienste einrichten',true);
    const firstDienst = await evaluate(client,"document.querySelector('#dienste-content-scrollable [id^=dienst-item-]').id");
    await clickSelector(client,'#'+firstDienst+' button[title="Kinder zuordnen"]');
    const drawer='#'+firstDienst.replace('dienst-item-','dienst-assign-drawer-');
    await waitFor(client,'duty assignment roster available',"document.querySelectorAll("+q(drawer+' button[aria-pressed]')+").length >= 2");
    const assignmentDialog='dialog[open][aria-label="Kinder zuordnen"]';
    const assignmentTrigger='#'+firstDienst+' button[title="Kinder zuordnen"]';
    const auditDutyAssignment=async suffix => {
      await waitFor(client,'assignment opens outside the duty card',"Boolean(document.querySelector("+q(assignmentDialog)+")) && !document.querySelector("+q('#'+firstDienst)+").contains(document.querySelector("+q(assignmentDialog)+"))");
      for(const [width,dialogWidth] of [[820,390],[820,null],[1366,null]]){
        await client.send('Emulation.setDeviceMetricsOverride',{width,height:768,deviceScaleFactor:1,mobile:false});
        await evaluate(client,"document.querySelector("+q(assignmentDialog)+").style.width = "+q(dialogWidth ? dialogWidth+'px' : ''));
        await sleep(150);
        const fits=await evaluate(client,"(() => {const d=document.querySelector("+q(assignmentDialog)+"),r=d.getBoundingClientRect(),body=d.querySelector('[data-dienst-assignment-list]'),header=d.querySelector('header'),close=header.querySelector('button').getBoundingClientRect(),search=header.querySelector('input').getBoundingClientRect(),buttons=Array.from(body.querySelectorAll('[data-dienst-assign-student]'));buttons.at(-1).scrollIntoView({block:'end'});const last=buttons.at(-1).getBoundingClientRect(),b=body.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && close.height>=44 && close.top>=r.top && close.bottom<=r.bottom && search.height>=44 && search.bottom<=b.top+1 && body.scrollWidth<=body.clientWidth+1 && last.top>=b.top && last.bottom<=b.bottom+1 && buttons.every(button=>{const t=button.getBoundingClientRect(),name=button.querySelector('span').getBoundingClientRect();return t.height>=44 && name.width>=100 && t.left>=r.left && t.right<=r.right;});})()");
        if(!fits) throw new Error('Duty assignment clips names, search or touch controls at '+width+'px.');
        if(dialogWidth) await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-assignment-narrow'+suffix+'.png'));
      }
      await evaluate(client,"document.querySelector("+q(assignmentDialog+' [data-dienst-assignment-list]')+").scrollTop=0");
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-assignment'+suffix+'.png'));
    };
    await auditDutyAssignment('');
    while(await evaluate(client,"Boolean(document.querySelector("+q(drawer+' button[aria-pressed="true"]')+"))")) await clickSelector(client,drawer+' button[aria-pressed="true"]');
    const searchCandidate=await evaluate(client,"(() => {const button=Array.from(document.querySelectorAll("+q(drawer+' [data-dienst-assign-student]')+")).find(b=>!b.textContent.includes('fehlt'));return {id:button.dataset.dienstAssignStudent,name:button.querySelector('span').textContent};})()");
    await setInputByLabel(client,'Dienstkinder suchen','  '+searchCandidate.name.toUpperCase()+'  ');
    await waitFor(client,'search finds child regardless of case and surrounding spaces',"document.querySelectorAll("+q(drawer+' [data-dienst-assign-student]')+").length===1 && document.querySelector("+q(drawer+' [data-dienst-assign-student]')+").dataset.dienstAssignStudent === "+q(searchCandidate.id));
    await clickSelector(client,drawer+' [data-dienst-assign-student='+q(searchCandidate.id)+']');
    await waitFor(client,'filtered child selection is visibly retained',"document.querySelector("+q(drawer+' [data-dienst-assign-student]')+").getAttribute('aria-pressed')==='true'");
    await setInputByLabel(client,'Dienstkinder suchen','KeinTestkindMitDiesemNamen');
    await waitFor(client,'empty search gives explicit feedback',"document.querySelector("+q(drawer+' [role="status"]')+")?.textContent === 'Keine Kinder gefunden.' && document.querySelector("+q(drawer+' header')+").textContent.includes('1 Kind zugeteilt')");
    await setInputByLabel(client,'Dienstkinder suchen','');
    await waitFor(client,'clearing search keeps selected child',"document.querySelectorAll("+q(drawer+' [data-dienst-assign-student]')+").length>=12 && document.querySelector("+q(drawer+' [data-dienst-assign-student='+q(searchCandidate.id)+']')+").getAttribute('aria-pressed')==='true'");
    await clickSelector(client,drawer+' [data-dienst-assign-student='+q(searchCandidate.id)+']');
    await setInputByLabel(client,'Dienstkinder suchen',searchCandidate.name);
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    await waitFor(client,'closing assignment returns keyboard focus',"!document.querySelector("+q(assignmentDialog.replace('[open]',''))+") && document.activeElement.matches("+q(assignmentTrigger)+")");
    await clickSelector(client,assignmentTrigger);
    await waitFor(client,'reopening assignment resets search and keeps empty selection',"document.querySelector("+q(drawer+' input')+").value==='' && document.querySelectorAll("+q(drawer+' [data-dienst-assign-student]')+").length>=12 && !document.querySelector("+q(drawer+' [aria-pressed="true"]')+")");
    const absentDienstStudents=await evaluate(client,"Array.from(document.querySelectorAll("+q(drawer+' button[data-dienst-assign-student]')+")).filter(b=>b.textContent.includes('fehlt')).map(b=>b.dataset.dienstAssignStudent)");
    const dienstRosterCount=await evaluate(client,"document.querySelectorAll("+q(drawer+' button[data-dienst-assign-student]')+").length");
    if(!absentDienstStudents.length) throw new Error('Substitution fixture needs the excused absence created through Attendance.');
    const selectedChildren=await evaluate(client,"Array.from(document.querySelectorAll("+q(drawer+' button[aria-pressed]')+")).sort((a,b)=>Number(b.textContent.includes('fehlt'))-Number(a.textContent.includes('fehlt'))).slice(0,2).map(b=>b.getAttribute('aria-label'))");
    for (const label of selectedChildren) await clickSelector(client,drawer+' button[aria-label='+q(label)+']');
    await clickButton(client,'Schließen ✕',true);
    const assignedState="JSON.stringify(Array.from(document.querySelectorAll("+q('#'+firstDienst+' [data-dienst-student]')+")).map(e=>[e.dataset.dienstStudent,e.dataset.dienstSubstitute||null]))";
    await waitFor(client,'two children assigned to duty',assignedState+".length > 2 && document.querySelectorAll("+q('#'+firstDienst+' [data-dienst-student]')+").length === 2");
    const dutyState=await evaluate(client,assignedState);
    await auditMenu('dienste','Minimieren');
    await openAuditWidget('dienste','Klassendienste');
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    await waitFor(client,'duty assignments survive restore',assignedState+" === "+q(dutyState));
    const longDienstTitle='Synthetischer Dienst '+('a'.repeat(59));
    await clickSelector(client,'#'+firstDienst+' button[title="Dienst umbenennen"]');
    await setInputByLabel(client,'Diensttitel bearbeiten',longDienstTitle);
    await clickSelector(client,'#'+firstDienst+' button[title="Speichern"]');
    await waitFor(client,'long duty title saved',"document.querySelector("+q('#'+firstDienst+' [data-widget-text-preview]')+").textContent === "+q(longDienstTitle));
    // Restoring the widget animates its scale; measure the settled touch targets.
    await waitFor(client,'duty title reading action and controls fit after restore',"(() => {const root=document.querySelector("+q('#'+firstDienst)+"),r=root.getBoundingClientRect(),reader=root.querySelector('[data-widget-text-preview]').closest('button');return reader.getBoundingClientRect().width>=100 && Array.from(root.querySelectorAll('button[title=\"Kinder zuordnen\"],button[title=\"Dienst umbenennen\"],button[title=\"Dienst löschen\"]')).every(b=>{const t=b.getBoundingClientRect();return t.height>=44 && t.left>=r.left && t.right<=r.right+1;});})()");
    const dutyFits="(() => {const root=document.querySelector('#widget-dienste-container'),body=document.querySelector('#dienste-content-scrollable'),b=body.getBoundingClientRect(),r=root.getBoundingClientRect(),pages=root.querySelector('[aria-label=\"Klassendienste-Seiten\"]'),p=pages?.getBoundingClientRect(),controls=Array.from(body.querySelectorAll('button'));return body.scrollHeight<=body.clientHeight+1 && body.scrollWidth<=body.clientWidth+1 && controls.every(control=>{const c=control.getBoundingClientRect();return c.height>=44 && c.left>=b.left && c.right<=b.right+1 && c.top>=b.top && c.bottom<=b.bottom+1;}) && (!pages || (!body.contains(pages) && p.top>=b.bottom-1 && p.bottom<=r.bottom+1 && Array.from(pages.querySelectorAll('button')).every(button=>button.getBoundingClientRect().height>=44)));})()";
    const assertDutyFits=async () => {
      try { await waitFor(client,'duty content and page controls fit without scrolling',dutyFits); }
      catch(error){ console.log('Duty layout failure',await evaluate(client,"(() => {const body=document.querySelector('#dienste-content-scrollable'),root=document.querySelector('#widget-dienste-container');return {body:body.getBoundingClientRect().toJSON(),scrollHeight:body.scrollHeight,clientHeight:body.clientHeight,root:root.getBoundingClientRect().toJSON(),buttons:Array.from(body.querySelectorAll('button')).map(b=>({title:b.title,label:b.getAttribute('aria-label'),r:b.getBoundingClientRect().toJSON()}))};})()"));throw error; }
    };
    const resizeDuty=async (width,height) => {
      await waitFor(client,'duty resize interaction settled',"!document.querySelector('[data-widget-type=\"dienste\"]').hasAttribute('data-widget-interacting')");
      await sleep(300);
      const box=await evaluate(client,"(() => {const root=document.querySelector('[data-widget-type=\"dienste\"]'),r=root.getBoundingClientRect(),handle=root.querySelector('[data-widget-resize=\"se\"]'),h=handle.getBoundingClientRect(),x=h.x+h.width/2,y=h.y+h.height/2;return {x,y,width:r.width,height:r.height,hit:document.elementFromPoint(x,y)?.closest('[data-widget-resize]')?.dataset.widgetResize};})()");
      if(box.hit!=='se') throw new Error('Duty resize handle is covered.');
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:box.x,y:box.y});
      await client.send('Input.dispatchMouseEvent',{type:'mousePressed',x:box.x,y:box.y,button:'left',clickCount:1});
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:box.x+width-box.width,y:box.y+height-box.height,button:'left',buttons:1});
      await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:box.x+width-box.width,y:box.y+height-box.height,button:'left',clickCount:1});
      await sleep(350);
      await waitFor(client,'requested duty widget dimensions reached',"(() => {const r=document.querySelector('[data-widget-type=\"dienste\"]').getBoundingClientRect();return Math.abs(r.width-"+width+")<3 && Math.abs(r.height-"+height+")<3;})()");
      await assertDutyFits();
      if(await evaluate(client,assignedState)!==dutyState) throw new Error('Resizing duties changes the original assignments.');
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-layout-'+width+'x'+height+'.png'));
    };
    for(const [width,height] of [[640,560],[760,560],[880,560],[640,560]]) await resizeDuty(width,height);
    await readLongWidgetText('dienste',longDienstTitle,'Diensttitel');
    await waitFor(client,'reading duty title keeps assignments',assignedState+" === "+q(dutyState));
    const absentDienstId=await evaluate(client,"Array.from(document.querySelectorAll("+q('#'+firstDienst+' [data-dienst-student]')+")).find(e=>e.textContent.includes('abwesend')).dataset.dienstStudent");
    const absentChip='#'+firstDienst+' [data-dienst-student='+q(absentDienstId)+']';
    const substitutionTrigger=absentChip+' button[title="Heutige Vertretung auswählen"]';
    await clickSelector(client,substitutionTrigger);
    const substituteDialog='dialog[open][aria-label="Vertretung auswählen"]';
    await waitFor(client,'substitution selection opens as native modal',"Boolean(document.querySelector("+q(substituteDialog)+"))");
    const substituteChoices=await evaluate(client,"Array.from(document.querySelectorAll("+q(substituteDialog+' [data-dienst-substitute-choice]')+")).map(b=>b.dataset.dienstSubstituteChoice)");
    if(substituteChoices.length!==dienstRosterCount-absentDienstStudents.length || substituteChoices.some(id=>absentDienstStudents.includes(id))) throw new Error('Substitution selection includes absent children or hides a present child.');
    for(const width of [820,1366]){
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:768,deviceScaleFactor:1,mobile:false});
      await sleep(150);
      const fits=await evaluate(client,"(() => {const d=document.querySelector("+q(substituteDialog)+"),r=d.getBoundingClientRect(),close=d.querySelector('[aria-label=\"Vertretungsauswahl schließen\"]').getBoundingClientRect(),cancel=Array.from(d.querySelectorAll('button')).find(b=>b.textContent.trim()==='Abbrechen').getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && close.height>=44 && close.bottom<=r.bottom && cancel.height>=44 && cancel.bottom<=r.bottom && Array.from(d.querySelectorAll('[data-dienst-substitute-choice]')).every(b=>b.getBoundingClientRect().height>=44);})()");
      if(!fits) throw new Error('Substitution dialog clips its closing controls or touch targets.');
    }
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-substitution.png'));
    const originalAssignedIds=JSON.parse(dutyState).map(row=>row[0]);
    const substituteId=substituteChoices.find(id=>!originalAssignedIds.includes(id));
    if(!substituteId) throw new Error('No independent present substitute available.');
    await clickSelector(client,substituteDialog+' [data-dienst-substitute-choice='+q(substituteId)+']');
    await waitFor(client,'temporary substitution assigned',"!document.querySelector("+q(substituteDialog)+") && document.querySelector("+q(absentChip)+").dataset.dienstSubstitute === "+q(substituteId));
    await assertDutyFits();
    const substitutionState=await evaluate(client,assignedState);
    await clickSelector(client,'button[aria-label="Alle Klassendienste anzeigen"]');
    await auditDutyOverview(8,'-substitution');
    await waitFor(client,'overview visibly retains absent child and today substitute',"(() => {const chip=document.querySelector("+q('[data-dienst-overview-student='+q(absentDienstId)+']')+");return chip?.dataset.dienstSubstitute === "+q(substituteId)+" && chip.textContent.includes('(fehlt)') && chip.textContent.includes('→') && Boolean(chip.querySelector('.line-through'));})()");
    await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    await waitFor(client,'return from overview preserves substitution',assignedState+" === "+q(substitutionState));

    await auditMenu('dienste','Minimieren');
    await openAuditWidget('dienste','Klassendienste');
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    await waitFor(client,'substitution and long title survive restore',assignedState+" === "+q(substitutionState)+" && document.querySelector("+q('#'+firstDienst+' [data-widget-text-preview]')+").textContent === "+q(longDienstTitle));
    await clickSelector(client,absentChip+' button[title="Vertretung aufheben"]');
    await waitFor(client,'removing substitute preserves original duties',assignedState+" === "+q(dutyState));
    await clickSelector(client,substitutionTrigger);
    await waitFor(client,'substitution selection reopened',"Boolean(document.querySelector("+q(substituteDialog)+"))");
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    await waitFor(client,'cancel substitution returns focus without assigning',"!document.querySelector("+q(substituteDialog)+") && document.activeElement.matches("+q(substitutionTrigger)+") && "+assignedState+" === "+q(dutyState));
    await clickSelector(client,'[data-widget-type="dienste"] button[aria-label$="Einstellungen öffnen"]');
    await clickButton(client,'Zuweisungen leeren',true);
    await waitFor(client,'clearing duties requires confirmation',"document.querySelector('#dienste-manage-dropdown').textContent.includes('Wirklich alle Zuweisungen leeren?')");
    await clickButton(client,'Nein',true);
    await clickSelector(client,'[data-widget-type="dienste"] button[aria-label$="Einstellungen schließen"]');
    await waitFor(client,'cancel clearing keeps duty assignments',assignedState+" === "+q(dutyState));
    // Assign the entire fixture through the UI: the card must not grow with the roster.
    await clickSelector(client,'#'+firstDienst+' button[title="Kinder zuordnen"]');
    await auditDutyAssignment('-long-title');
    const allDutyIds=await evaluate(client,"Array.from(document.querySelectorAll("+q(drawer+' [data-dienst-assign-student]')+")).map(b=>b.dataset.dienstAssignStudent)");
    let threeChildrenHeight;
    for(const id of allDutyIds){
      const choice=drawer+' [data-dienst-assign-student='+q(id)+']';
      if(!await evaluate(client,"document.querySelector("+q(choice)+").getAttribute('aria-pressed') === 'true'")) await clickSelector(client,choice);
      const count=await evaluate(client,"document.querySelectorAll("+q(drawer+' [aria-pressed="true"]')+").length");
      if(count===3) threeChildrenHeight=await evaluate(client,"document.querySelector("+q('#'+firstDienst+' [data-dienst-children-summary]')+").getBoundingClientRect().height");
    }
    await clickButton(client,'Schließen ✕',true);
    const childrenSummary='#'+firstDienst+' [data-dienst-children-summary]';
    await waitFor(client,'large duty list stays compact',"document.querySelector("+q(childrenSummary)+").textContent.includes("+q('Alle '+dienstRosterCount+' Kinder ansehen')+") && document.querySelectorAll("+q('#'+firstDienst+' [data-dienst-student]')+").length === 0");
    const fullSummaryHeight=await evaluate(client,"document.querySelector("+q(childrenSummary)+").getBoundingClientRect().height");
    if(!threeChildrenHeight || Math.abs(fullSummaryHeight-threeChildrenHeight)>1) throw new Error('Duty summary grows with the number of assigned children.');
    await clickSelector(client,'button[aria-label="Alle Klassendienste anzeigen"]');
    await auditDutyOverview(8,'-all-children');
    const overviewChildrenSelector='[data-dienst-overview='+q(firstDienst.replace('dienst-item-',''))+'] [data-dienst-overview-student]';
    const overviewChildren=await evaluate(client,'Array.from(document.querySelectorAll('+q(overviewChildrenSelector)+')).map(e=>e.dataset.dienstOverviewStudent)');
    if(overviewChildren.length!==dienstRosterCount || allDutyIds.some(id=>!overviewChildren.includes(id))) throw new Error('Overview hides assigned children behind a count or dialog.');
    await clickSelector(client,'[data-dienst-overview='+q(firstDienst.replace('dienst-item-',''))+']');
    await waitFor(client,'assigned overview card opens children',"Boolean(document.querySelector('dialog[open][aria-label=\"Eingeteilte Kinder\"]'))");
    await clickSelector(client,'dialog[open][aria-label="Eingeteilte Kinder"] header button');
    await waitFor(client,'children list returns to overview card',"document.activeElement.matches('[data-dienst-overview]')");
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    await clickSelector(client,childrenSummary);
    const childrenDialog='dialog[open][aria-label="Eingeteilte Kinder"]';
    const childrenRows=childrenDialog+' [data-dienst-student]';
    await waitFor(client,'all assigned children available in full list',"document.querySelectorAll("+q(childrenRows)+").length === "+dienstRosterCount);
    const allAssignedState="JSON.stringify(Array.from(document.querySelectorAll("+q(childrenRows)+")).map(e=>[e.dataset.dienstStudent,e.dataset.dienstSubstitute||null]))";
    const allAssigned=await evaluate(client,allAssignedState);
    if(new Set(JSON.parse(allAssigned).map(row=>row[0])).size!==dienstRosterCount) throw new Error('Assigned children are duplicated or missing.');
    for(const [width,listWidth] of [[820,390],[820,null],[1366,null]]){
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:768,deviceScaleFactor:1,mobile:false});
      await evaluate(client,"document.querySelector("+q(childrenDialog)+").style.width = "+q(listWidth ? listWidth+'px' : ''));
      await sleep(150);
      const fits=await evaluate(client,"(() => {const d=document.querySelector("+q(childrenDialog)+"),r=d.getBoundingClientRect(),body=d.querySelector('[data-dienst-children-list]'),close=d.querySelector('header button').getBoundingClientRect();const cards=Array.from(body.querySelectorAll('[data-dienst-student]'));cards.at(-1).scrollIntoView({block:'end'});const last=cards.at(-1).getBoundingClientRect(),b=body.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && close.height>=44 && close.top>=r.top && close.bottom<=r.bottom && body.scrollWidth<=body.clientWidth+1 && last.bottom<=b.bottom+1 && last.top>=b.top && cards.every(card=>{const c=card.getBoundingClientRect(),name=card.querySelector('span').getBoundingClientRect();return name.width>=100 && Array.from(card.querySelectorAll('button')).every(button=>{const t=button.getBoundingClientRect();return t.height>=44 && t.left>=c.left && t.right<=c.right+1;});});})()");
      if(!fits) throw new Error('Full duty children list clips names, touch targets or closing action at '+width+'px.');
      if(listWidth) await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-children-narrow.png'));
    }
    await evaluate(client,"document.querySelector("+q(childrenDialog+' [data-dienst-children-list]')+").scrollTop=0");
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-children.png'));
    const nestedSubstituteTrigger=childrenDialog+' [data-dienst-student='+q(absentDienstId)+'] button[title="Heutige Vertretung auswählen"]';
    await clickSelector(client,nestedSubstituteTrigger);
    await waitFor(client,'substitution opens above assigned children',"Boolean(document.querySelector("+q(substituteDialog)+"))");
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    await waitFor(client,'Escape returns to unchanged full children list',"!document.querySelector("+q(substituteDialog)+") && document.activeElement.matches("+q(nestedSubstituteTrigger)+") && "+allAssignedState+" === "+q(allAssigned));
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    await waitFor(client,'closing children list returns focus to summary',"!document.querySelector("+q(childrenDialog.replace('[open]',''))+") && document.activeElement.matches("+q(childrenSummary)+")");
    await clickSelector(client,childrenSummary);
    await waitFor(client,'children list can be reopened',"document.querySelectorAll("+q(childrenRows)+").length === "+dienstRosterCount);
    const lastDutyChild=allDutyIds.at(-1);
    await clickSelector(client,childrenDialog+' [data-dienst-student='+q(lastDutyChild)+'] button[title="Schüler abteilen"]');
    await waitFor(client,'removing child updates full list and compact summary',"document.querySelectorAll("+q(childrenRows)+").length === "+(dienstRosterCount-1)+" && document.querySelector("+q(childrenSummary)+").textContent.includes("+q('Alle '+(dienstRosterCount-1)+' Kinder ansehen')+")");
    for(const id of allDutyIds.filter(id=>!originalAssignedIds.includes(id) && id!==lastDutyChild)){
      await clickSelector(client,childrenDialog+' [data-dienst-student='+q(id)+'] button[title="Schüler abteilen"]');
    }
    await waitFor(client,'reducing full list keeps two original children',allAssignedState+" === "+q(dutyState)+" && !document.querySelector("+q(childrenSummary)+")");
    await clickSelector(client,childrenDialog+' header button');
    await waitFor(client,'closing reduced list returns focus to assignment action',"!document.querySelector("+q(childrenDialog.replace('[open]',''))+") && document.activeElement.matches("+q('#'+firstDienst+' button[title="Kinder zuordnen"]')+") && "+assignedState+" === "+q(dutyState));
    const turnDutyPage=async selector => {
      const before=await evaluate(client,"document.querySelector('#dienste-content-scrollable [id^=dienst-item-]').id");
      await clickSelector(client,selector);
      await waitFor(client,'duty page changed',"document.querySelector('#dienste-content-scrollable [id^=dienst-item-]').id !== "+q(before));
      await assertDutyFits();
    };
    const readDuties=async () => {
      while(await evaluate(client,"Boolean(document.querySelector('[aria-label=\"Vorherige Klassendienste\"]:not(:disabled)'))")) await turnDutyPage('[aria-label="Vorherige Klassendienste"]');
      const duties=[];
      for(let page=0;page<30;page++){
        const rows=await evaluate(client,"Array.from(document.querySelectorAll('#dienste-content-scrollable [id^=dienst-item-]')).map(e=>e.id)");
        duties.push(...rows);
        if(!await evaluate(client,"Boolean(document.querySelector('[aria-label=\"Weitere Klassendienste\"]:not(:disabled)'))")) break;
        await turnDutyPage('[aria-label="Weitere Klassendienste"]');
      }
      return duties;
    };
    const allDuties=await readDuties();
    if(allDuties.length<8 || new Set(allDuties).size!==allDuties.length) throw new Error('Duty pagination duplicates or hides a default service.');
    await auditMenu('dienste','Minimieren');
    await openAuditWidget('dienste','Klassendienste');
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    if(JSON.stringify(await readDuties())!==JSON.stringify(allDuties)) throw new Error('Duty pages change on restore.');
    const addDutyDialog='dialog[open][aria-label="Neuen Dienst hinzufügen"]';
    const openAddDuty=async () => {
      await clickSelector(client,'[data-widget-type="dienste"] button[aria-label$="Einstellungen öffnen"]');
      await clickButton(client,'Dienst hinzufügen',true);
      await waitFor(client,'new duty opens outside widget frame',"Boolean(document.querySelector("+q(addDutyDialog)+")) && !document.querySelector("+q('[data-widget-type="dienste"]')+").contains(document.querySelector("+q(addDutyDialog)+"))");
    };
    const addDutyClosed="!document.querySelector('#dienste-add-modal') && document.activeElement.matches('[data-widget-type=\"dienste\"] button[aria-label$=\"Einstellungen öffnen\"]')";
    await openAddDuty();
    await waitFor(client,'empty duty title cannot be added',"document.querySelector("+q(addDutyDialog+' button[type="submit"]')+").disabled");
    await setInputByLabel(client,'Diensttitel','   ');
    await waitFor(client,'whitespace duty title cannot be added',"document.querySelector("+q(addDutyDialog+' button[type="submit"]')+").disabled");
    await setInputByLabel(client,'Diensttitel','Dieser Entwurf wird abgebrochen');
    const newDutyEmoji=await evaluate(client,"Array.from(document.querySelector("+q(addDutyDialog+' select')+").options).find(o=>o.value!=='🧽').value");
    await setInputByLabel(client,'Dienstsymbol',newDutyEmoji);
    await clickSelector(client,addDutyDialog+' footer button[type="button"]');
    await waitFor(client,'cancel adding returns focus without creating duty',addDutyClosed);
    if(JSON.stringify(await readDuties())!==JSON.stringify(allDuties)) throw new Error('Cancelled duty changed the existing services.');
    await openAddDuty();
    await waitFor(client,'cancelled draft is cleared on reopening',"document.querySelector("+q(addDutyDialog+' input')+").value==='' && document.querySelector("+q(addDutyDialog+' select')+").value==='🧽'");
    await setInputByLabel(client,'Diensttitel','Auch dieser Entwurf wird nicht gespeichert');
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    await waitFor(client,'Escape adding returns focus without creating duty',addDutyClosed);
    await openAddDuty();
    const newDutyTitle='Neuer Dienst '+('b'.repeat(67));
    await setInputByLabel(client,'Diensttitel',newDutyTitle);
    await setInputByLabel(client,'Dienstsymbol',newDutyEmoji);
    for(const [width,dialogWidth] of [[820,390],[820,null],[1366,null]]){
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:768,deviceScaleFactor:1,mobile:false});
      await evaluate(client,"document.querySelector("+q(addDutyDialog)+").style.width = "+q(dialogWidth ? dialogWidth+'px' : ''));
      await sleep(150);
      const fits=await evaluate(client,"(() => {const d=document.querySelector("+q(addDutyDialog)+"),r=d.getBoundingClientRect(),controls=Array.from(d.querySelectorAll('input,select,button'));return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && d.scrollWidth<=d.clientWidth+1 && d.querySelector('input').maxLength===80 && controls.every(control=>{const c=control.getBoundingClientRect();return c.height>=44 && c.left>=r.left && c.right<=r.right && c.top>=r.top && c.bottom<=r.bottom;});})()");
      if(!fits) throw new Error('Adding duty clips labelled fields or action controls at '+width+'px.');
      if(dialogWidth) await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-add-narrow.png'));
    }
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-add.png'));
    await clickSelector(client,addDutyDialog+' button[type="submit"]');
    await waitFor(client,'adding saves and returns focus',addDutyClosed);
    const dutiesAfterAdd=await readDuties();
    const newDutyIds=dutiesAfterAdd.filter(id=>!allDuties.includes(id));
    if(dutiesAfterAdd.length!==allDuties.length+1 || newDutyIds.length!==1 || !allDuties.every(id=>dutiesAfterAdd.includes(id))) throw new Error('Adding duty duplicates or changes an existing service.');
    const newDutySelector='#'+newDutyIds[0];
    // The new service is appended and is reachable on the final page.
    await waitFor(client,'new duty keeps long title, symbol and empty assignments',"document.querySelector("+q(newDutySelector+' [data-widget-text-preview]')+").textContent==="+q(newDutyTitle)+" && document.querySelector("+q(newDutySelector+' [role="img"]')+").textContent==="+q(newDutyEmoji)+" && document.querySelectorAll("+q(newDutySelector+' [data-dienst-student]')+").length===0");
    await auditMenu('dienste','Minimieren');
    await openAuditWidget('dienste','Klassendienste');
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    if(JSON.stringify(await readDuties())!==JSON.stringify(dutiesAfterAdd)) throw new Error('New duty does not survive restore.');
    await clickSelector(client,'button[aria-label="Alle Klassendienste anzeigen"]');
    await auditDutyOverview(9,'-added');
    const finalOverview=await evaluate(client,"Array.from(document.querySelectorAll('[data-dienst-overview]')).map(e=>e.dataset.dienstOverview)");
    if(!overviewDuties.every(id=>finalOverview.includes(id)) || finalOverview.length!==9) throw new Error('Added duty missing from complete overview.');
    await auditMenu('dienste','Minimieren');
    await openAuditWidget('dienste','Klassendienste');
    await auditDutyOverview(9,'-restored');
    await auditMenu('dienste','Widget schließen');
    if (process.env.KLASSIO_E2E_WIDGET_FOCUS === 'dienste') {
      console.log('Klassendienste browser audit passed at '+WIDTH+'px: all services and children, substitution, native dialogs, resize and restore.');
      return;
    }


    await openAuditWidget('instruction','Arbeitsauftrag');
    if(!await evaluate(client,"Boolean(document.querySelector('[role=dialog][aria-label=\\\"Arbeitsauftrag bearbeiten\\\"]'))")) await clickSelector(client,'[data-widget-type="instruction"] button[aria-label$="Einstellungen öffnen"]');
    await waitFor(client,'assignment editor available',"Boolean(document.querySelector('[role=dialog][aria-label=\"Arbeitsauftrag bearbeiten\"]'))");
    const assignmentText='Synthetischer Arbeitsauftrag: '+('Lies die Silben laut und zeichne das passende Bild. ').repeat(10)+'ENDE DES ARBEITSAUFTRAGS';
    await setInputByLabel(client,'Arbeitsauftrag Haupttext',assignmentText);
    await clickButton(client,'Anzeigen',true);
    const instructionRoot='[data-widget-type="instruction"]';
    await waitFor(client,'long assignment has text pages',"Boolean(document.querySelector("+q(instructionRoot+' [aria-label="Arbeitsauftrag-Textseiten"]')+"))");
    await sleep(250);
    const pages=[];
    for(let page=0;page<40;page++){
      pages.push(await evaluate(client,"document.querySelector('[data-instruction-text-page]').textContent"));
      const fits=await evaluate(client,"(() => {const text=document.querySelector('[data-instruction-text-page]'),root=document.querySelector("+q(instructionRoot)+"),r=root.getBoundingClientRect(),t=text.getBoundingClientRect();return t.top>=r.top && t.bottom<=r.bottom+1 && t.left>=r.left && t.right<=r.right+1 && Array.from(root.querySelectorAll('[aria-label=\"Arbeitsauftrag-Textseiten\"] button')).every(b=>{const t=b.getBoundingClientRect();return t.height>=44 && t.bottom<=r.bottom+1;});})()");
      if(!fits) throw new Error('Assignment text or page controls are clipped.');
      const next=instructionRoot+' [aria-label="Arbeitsauftrag-Textseiten"] button:last-child';
      if(await evaluate(client,"document.querySelector("+q(next)+").disabled")) break;
      await clickSelector(client,next);
    }
    if(pages.length<2 || pages.join('')!==assignmentText) throw new Error('Assignment pages lose original words.');
    const lastAssignmentPage=await evaluate(client,"document.querySelector('[data-instruction-text-page]').textContent");
    await auditMenu('instruction','Minimieren');
    await openAuditWidget('instruction','Arbeitsauftrag');
    await waitFor(client,'assignment restores selected text page',"document.querySelector('[data-instruction-text-page]').textContent === "+q(lastAssignmentPage));
    await clickSelector(client,instructionRoot+' button[aria-label$="Einstellungen öffnen"]');
    await setInputByLabel(client,'Arbeitsauftrag Haupttext','Lies die Silben.');
    for(let index=1;index<=8;index++){
      await setInputByPlaceholder(client,'Schritt hinzufügen','Synthetischer Schritt '+index);
      await evaluate(client,"Array.from(document.querySelectorAll('[role=dialog][aria-label=\"Arbeitsauftrag bearbeiten\"] button')).find(b=>b.textContent.trim()==='Hinzufügen').click()");
    }
    await clickButton(client,'Anzeigen',true);
    await waitFor(client,'assignment checklist displayed',"Boolean(document.querySelector("+q(instructionRoot+' button[aria-pressed]')+"))");
    await clickSelector(client,instructionRoot+' button[aria-pressed]');
    const readSteps=async () => {
      const group=instructionRoot+' [aria-label="Arbeitsschritte-Seiten"]';
      const turn=async selector => {
        const old=await evaluate(client,"document.querySelector("+q(instructionRoot+' button[aria-pressed]')+").getAttribute('aria-label')");
        await clickSelector(client,selector);
        await waitFor(client,'assignment checklist page changed',"document.querySelector("+q(instructionRoot+' button[aria-pressed]')+").getAttribute('aria-label') !== "+q(old));
      };
      while(await evaluate(client,"Boolean(document.querySelector("+q(group+' button:first-child:not(:disabled)')+"))")) await turn(group+' button:first-child');
      const result=[];
      for(let page=0;page<30;page++){
        const rows=await evaluate(client,"Array.from(document.querySelectorAll("+q(instructionRoot+' button[aria-pressed]')+")).map(b=>[b.getAttribute('aria-label'),b.getAttribute('aria-pressed')])");
        const fits=await evaluate(client,"(() => {const root=document.querySelector("+q(instructionRoot)+"),r=root.getBoundingClientRect();return Array.from(root.querySelectorAll('button[aria-pressed]')).every(b=>{const t=b.getBoundingClientRect();return t.height>=44 && t.top>=r.top && t.bottom<=r.bottom+1;});})()");
        if(!fits) throw new Error('Assignment checklist actions are clipped or smaller than touch targets.');
        result.push(...rows);
        if(!await evaluate(client,"Boolean(document.querySelector("+q(group+' button:last-child:not(:disabled)')+"))")) break;
        await turn(group+' button:last-child');
      }
      return result;
    };
    const checkedSteps=await readSteps();
    if(checkedSteps.length!==8 || checkedSteps.filter(row=>row[1]==='true').length!==1) throw new Error('Assignment checklist hides steps or loses completion.');
    await auditMenu('instruction','Minimieren');
    await openAuditWidget('instruction','Arbeitsauftrag');
    if(JSON.stringify(await readSteps())!==JSON.stringify(checkedSteps)) throw new Error('Assignment checklist loses state on restore.');
    await auditMenu('instruction','Widget schließen');

    for (const mode of ['Analog', 'Digital']) {
      await openAuditWidget('clock', 'Uhrzeit & Datum');
      const root='[data-widget-type="clock"]';
      await clickSelector(client, root+' button[aria-label$="Einstellungen öffnen"]');
      await clickButton(client,mode,true);
      await clickSelector(client,root+' [aria-label="Einstellungen schließen"]');
      const face="document.querySelector("+q(root+' svg[viewBox="0 0 100 100"]')+")";
      const display=mode==='Analog' ? "Boolean("+face+") && Array.from("+face+".querySelectorAll('text')).map(e=>e.textContent).join(',') === '12,1,2,3,4,5,6,7,8,9,10,11'" : "!"+face+" && Boolean(document.querySelector("+q(root+' [role="region"][aria-label^="Uhrzeit "]')+"))";
      await waitFor(client,mode+' clock displayed',display);
      await auditMenu('clock','Minimieren');
      await openAuditWidget('clock','Uhrzeit & Datum');
      await waitFor(client,mode+' clock survives restore',display);
      await auditMenu('clock','Widget schließen');
    }
    await openAuditWidget('wordclock','Deutsche Wort-Uhr');
    const wordRoot='[data-widget-type="wordclock"]';
    const wordText="document.querySelector("+q(wordRoot)+").textContent";
    await clickSelector(client,wordRoot+' button[aria-label$="Einstellungen öffnen"]');
    await clickButton(client,'💡 Üben',true);
    for (const [hour,minute,spoken] of [[23,55,'Fünf vor 12'],[23,30,'Halb 12'],[0,0,'Punkt 12 Uhr'],[10,15,'Viertel nach 10']]) {
      await setInputByLabel(client,'Stunde',String(hour));
      await setInputByLabel(client,'Minute',String(minute));
      await clickButton(client,'Fertig',true);
      const time=String(hour).padStart(2,'0')+':'+String(minute).padStart(2,'0');
      await waitFor(client,'word-clock practice '+time,wordText+".includes("+q(spoken)+") && "+wordText+".includes("+q(time)+")");
      if (hour !== 10) await clickSelector(client,wordRoot+' button[aria-label$="Einstellungen öffnen"]');
    }
    const practiceState=await evaluate(client,wordText);
    await auditMenu('wordclock','Minimieren');
    await openAuditWidget('wordclock','Deutsche Wort-Uhr');
    await waitFor(client,'word-clock practice survives restore',wordText+" === "+q(practiceState));
    await clickSelector(client,wordRoot+' button[aria-label$="Einstellungen öffnen"]');
    await clickButton(client,'⏱️ Echtzeit',true);
    await clickButton(client,'Fertig',true);
    await waitFor(client,'word-clock returns to live mode',wordText+".includes('⏱️ Echtzeit') && !"+wordText+".includes('💡 Übungsmodus')");
    await auditMenu('wordclock','Widget schließen');

    await openAuditWidget('calculator', 'Grundschulrechner');
    const calculatorFits = await evaluate(client, `(() => {const root=document.querySelector('#smartboard-calculator');const r=root.getBoundingClientRect();return Array.from(root.querySelector('[data-calculator-keypad]').querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.top>=r.top && t.bottom<=r.bottom+1 && t.height>=43;});})()`);
    if(!calculatorFits) throw new Error('Calculator clips a key or shrinks a touch target in its default size.');
    for(const [kind,value] of [['digit','2'],['selector','button[title="Addition (+)"]'],['digit','3'],['selector','button[title="Gleich (= / Enter)"]']]) {
      await evaluate(client, `(() => {const root=document.querySelector('#smartboard-calculator');const b=${q(kind)} === 'digit' ? Array.from(root.querySelectorAll('button')).find(b=>b.textContent.trim()===${q(value)}) : root.querySelector(${q(value)});b.click();})()`);
    }
    await waitFor(client, 'calculator result before minimize', `Boolean(document.querySelector('#smartboard-calculator div[title="5"]'))`);
    const calculatorState = await evaluate(client, `document.querySelector('#smartboard-calculator').textContent`);
    await auditMenu('calculator', 'Minimieren');
    await openAuditWidget('calculator', 'Grundschulrechner');
    if(await evaluate(client, `document.querySelector('#smartboard-calculator').textContent`) !== calculatorState) throw new Error('Calculator loses its state on restore.');
    await auditMenu('calculator', 'Größe');
    await clickButton(client, 'Tafelfläche', true);
    await evaluate(client, `document.querySelector('[data-widget-type="calculator"] button[aria-label="Größeneinstellung schließen"]').click()`);
    await sleep(400);
    await waitFor(client, 'board-size preset leaves room for lower grips within the available board', `(() => {
      const widget = document.querySelector('[data-widget-type="calculator"]');
      const stage = document.querySelector('#widget-board-stage');
      if(!widget || !stage) return false;
      const frame = widget.getBoundingClientRect();
      const board = stage.getBoundingClientRect();
      const dock = document.querySelector('.klassio-widget-dock');
      const archive = document.querySelector('#open-cockpit-widget-archive');
      // The legacy calculator lives in the archive, where the normal dock
      // is intentionally absent. Continue checking real clearance in both views.
      if(!dock && !archive) return false;
      const strips = [...(stage.closest('.klassio-cockpit-shell')?.querySelectorAll('.klassio-widget-dock, .klassio-minimized-strip') || [])]
        .map(el=>el.getBoundingClientRect()).filter(r=>r.height>0 && r.top>board.top);
      const bottom = Math.min(board.bottom, ...strips.map(r=>r.top));
      const grips = ['s','sw','se'].map(direction=>widget.querySelector('[data-widget-resize="'+direction+'"]'));
      return frame.bottom + 12 <= bottom && grips.every(grip=>{
        if(!grip)return false;
        const r=grip.getBoundingClientRect();
        const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
        return r.width>0 && r.height>0 && r.bottom<=bottom && Boolean(hit && grip.contains(hit));
      });
    })()`);
    const resizeBox = () => evaluate(client, `(() => {const r=document.querySelector('[data-widget-type="calculator"]').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};})()`);
    const dragResize = async (direction, dx, dy) => {
      await waitFor(client, 'resize interaction settled', `!document.querySelector('[data-widget-type="calculator"]').hasAttribute('data-widget-interacting')`);
      await sleep(300);
      const point = await evaluate(client, `(() => {const handle=document.querySelector('[data-widget-type="calculator"] [data-widget-resize=${q(direction)}]');const r=handle.getBoundingClientRect();for(const fraction of [0.5,0.2,0.8,0.05,0.95]){const x=r.x+r.width*(r.width>r.height?fraction:0.5),y=r.y+r.height*(r.height>r.width?fraction:0.5);const hit=document.elementFromPoint(x,y)?.closest('[data-widget-resize]')?.getAttribute('data-widget-resize');if(hit===${q(direction)})return {x,y,hit};}return {hit:null};})()`);
      if(point.hit !== direction) throw new Error('Resize handle is covered: ' + direction + ' hit ' + point.hit);
      await client.send('Input.dispatchMouseEvent', {type:'mouseMoved',x:point.x,y:point.y});
      await client.send('Input.dispatchMouseEvent', {type:'mousePressed',x:point.x,y:point.y,button:'left',clickCount:1});
      await client.send('Input.dispatchMouseEvent', {type:'mouseMoved',x:point.x+dx,y:point.y+dy,button:'left',buttons:1});
      await client.send('Input.dispatchMouseEvent', {type:'mouseReleased',x:point.x+dx,y:point.y+dy,button:'left',clickCount:1});
      await sleep(350);
    };
    for (const direction of ['n','ne','e','se','s','sw','w','nw']) {
      const before = await resizeBox();
      const dx = direction.includes('w') ? -12 : direction.includes('e') ? 12 : 0;
      const dy = direction.includes('n') ? -12 : direction.includes('s') ? 12 : 0;
      await dragResize(direction, dx, dy);
      await waitFor(client, 'widget grows from ' + direction, `(() => {const r=document.querySelector('[data-widget-type="calculator"]').getBoundingClientRect();return ${dx ? 'r.width > ' + (before.w+8) : 'Math.abs(r.width - ' + before.w + ') < 3'} && ${dy ? 'r.height > ' + (before.h+8) : 'Math.abs(r.height - ' + before.h + ') < 3'};})()`);
      const grown = await resizeBox();
      const anchorX = direction.includes('w') ? grown.x+grown.w : grown.x;
      const anchorY = direction.includes('n') ? grown.y+grown.h : grown.y;
      if(Math.abs(anchorX-(direction.includes('w') ? before.x+before.w : before.x)) > 3 || Math.abs(anchorY-(direction.includes('n') ? before.y+before.h : before.y)) > 3) throw new Error('Resize moves opposite edge: ' + direction);
      await dragResize(direction, -dx, -dy);
      console.log('Resize round trip', direction, {before, grown, shrunk:await resizeBox()});
      await waitFor(client, 'widget shrinks from ' + direction, `(() => {const r=document.querySelector('[data-widget-type="calculator"]').getBoundingClientRect();return Math.abs(r.width-${before.w})<3 && Math.abs(r.height-${before.h})<3 && !document.querySelector('[data-widget-type="calculator"]').hasAttribute('data-widget-interacting');})()`);
    }
    console.log('✓ Widget resizes from all four sides and all four corners; opposite edges remain anchored.');
    await auditMenu('calculator', 'Widget schließen');
    await openAuditWidget('compass', 'Geographie-Kompass');
    for(const zoom of [1,1.25,1.5]) {
      await evaluate(client, `document.documentElement.style.zoom=${q(String(zoom))}`);
      const overlap = await evaluate(client, `(() => {const a=document.querySelector('[data-compass-instrument]').getBoundingClientRect(),b=document.querySelector('[data-compass-explanation]').getBoundingClientRect();return Math.min(a.right,b.right)>Math.max(a.left,b.left)+1 && Math.min(a.bottom,b.bottom)>Math.max(a.top,b.top)+1;})()`);
      if(overlap) throw new Error('Compass covers its explanation at zoom ' + zoom);
    }
    await evaluate(client, `document.documentElement.style.zoom='1'`);
    const compassModeButton = '[data-widget-type="compass"] [aria-label="Lernmodus"] button';
    await clickSelector(client, compassModeButton+':nth-child(2)');
    await waitFor(client, 'compass practice task', `(() => {
      const root=document.querySelector('[data-widget-type="compass"]');
      const panel=root?.querySelector('[data-compass-explanation]');
      return Boolean(root?.querySelector('[aria-label="Lernmodus"] button:nth-child(2)[aria-pressed="true"]') &&
        panel?.querySelector('h3')?.textContent.trim() && panel?.textContent.includes('Aufgabe'));
    })()`);
    const compassDrag=await evaluate(client,`(() => {const r=document.querySelector('[data-widget-type="compass"]').getBoundingClientRect();return {x:r.x+80,y:r.y+23};})()`);
    await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...compassDrag});
    await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...compassDrag,button:'left',clickCount:1});
    await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:compassDrag.x,y:compassDrag.y+100,button:'left',buttons:1});
    await sleep(100);
    await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:compassDrag.x,y:compassDrag.y+100,button:'left',clickCount:1});
    await waitFor(client,'compass drag ends before closing',`!document.querySelector('[data-widget-type="compass"]').hasAttribute('data-widget-interacting')`);

    await auditMenu('compass', 'Widget schließen');
    await openAuditWidget('qrcode', 'QR-Code & Link', 'QR-Code');
    await setInputByLabel(client, 'URL oder Text für den QR-Code', 'Aufgabe Regenbogen 3');
    await waitFor(client, 'readable QR preview', `document.querySelector('#qrcode-canvas-wrapper canvas')?.getBoundingClientRect().width >= 159`);
    await evaluate(client, `document.querySelector('#qrcode-zoom-btn').click()`);
    await waitFor(client, 'QR dialog has current content and no stale preset title', `Boolean(document.querySelector('#qrcode-lightbox-dialog')) && document.querySelector('#qrcode-lightbox-dialog').textContent.includes('Aufgabe Regenbogen 3') && !document.querySelector('#qrcode-lightbox-dialog h3').textContent.includes('Lernportal Anton')`);
    await evaluate(client, `document.querySelector('#qrcode-lightbox-close-btn').click()`);
    await clickButton(client, 'Meine Links', true);
    await auditMenu('qrcode', 'Minimieren');
    await openAuditWidget('qrcode', 'QR-Code & Link', 'QR-Code');
    if(await evaluate(client, `document.querySelector('[aria-label="QR-Code und Links"] button[aria-pressed=true]').textContent.trim()`) !== 'Meine Links') throw new Error('QR mode resets after restoring.');
    await auditMenu('qrcode', 'Widget schließen');
    for(const [type,search,label] of [['timer','Timer / Sanduhr','Timer / Sanduhr'],['timeline','Tagesablauf','Tagesablauf'],['fractionvisualizer','Bruch-Visualisierer','Bruch-Visualisierer'],['fractions','Bruch-Visualisierer · Vergleich','Bruch-Visualisierer · Vergleich'],['wheel','Glücksrad','Glücksrad']]) {
      await openAuditWidget(type,search,label);
      if(type === 'timer') {
        const setTimerTime = async (minutes,seconds) => {
          await evaluate(client, `(() => {const root=document.querySelector('[data-widget-type="timer"]');const own=Array.from(root.querySelectorAll('button')).find(b=>b.getClientRects().length && b.textContent.includes('Eigene Zeit'));if(own)own.click();else root.querySelector('[aria-label="Weitere Optionen"]').click();})()`);
          if(!await evaluate(client, `Boolean(document.querySelector('[aria-label="Timer-Minuten"]'))`)) {
            await waitFor(client,'timer quick menu',`Boolean(document.querySelector('[role="dialog"][aria-label="Timer-Schnellauswahl"]'))`);
            await clickButton(client,'Eigene Zeit eingeben',true);
          }
          await waitFor(client,'custom timer dialog',`Boolean(document.querySelector('[role="dialog"][aria-label="Eigene Timer-Zeit"]'))`);
          await setInputByLabel(client,'Timer-Minuten',minutes);
          await setInputByLabel(client,'Timer-Sekunden',seconds);
          await evaluate(client, `Array.from(document.querySelectorAll('[aria-label="Eigene Timer-Zeit"] button')).find(b=>b.textContent.includes('Übernehmen')).click()`);
          await waitFor(client,'custom timer accepted',`!document.querySelector('[aria-label="Timer-Minuten"]')`);
        };
        await setTimerTime('720','0');
        const maximumText=await evaluate(client,`document.querySelector('[data-widget-type="timer"] [data-widget-content]').textContent`);
        await evaluate(client,`document.querySelector('[data-widget-type="timer"] button[title="1 Minute hinzufügen"]').click()`);
        if(await evaluate(client,`document.querySelector('[data-widget-type="timer"] [data-widget-content]').textContent`) !== maximumText) throw new Error('Timer exceeds twelve hours via minute control.');
        await setTimerTime('0','30');
        if(!await evaluate(client,`document.querySelector('[data-widget-type="timer"] button[title="1 Minute abziehen"]').disabled`)) throw new Error('Ready timer allows subtracting its last minute.');
        await clickButton(client,'Start',true);await clickButton(client,'Pause',true);
        await waitFor(client,'paused timer before restore',`document.querySelector('[data-widget-type="timer"]').textContent.includes('Weiter')`);
      }
      const restoreStateExpression = type === 'timer'
        ? `(() => {const root=document.querySelector('[data-widget-type="timer"] [data-widget-content]');return JSON.stringify({time:[...new Set(root.textContent.match(/[0-9]{2}:[0-9]{2}(?::[0-9]{2})?/g))],action:['Start','Pause','Weiter','Nochmals'].filter(action=>Array.from(root.querySelectorAll('button')).some(button=>button.textContent.trim()===action)),muted:Boolean(root.querySelector('button svg.lucide-volume-x'))});})()`
        : `document.querySelector('[data-widget-type=${q(type)}] [data-widget-content]').textContent`;
      const stateBefore = await evaluate(client, restoreStateExpression);
      await auditMenu(type,'Minimieren');
      await openAuditWidget(type,search,label);
      if(type !== 'timeline') {
        // Restoring a hidden widget triggers ResizeObserver and its responsive layout.
        // Timer layouts have different labels: compare its displayed time, action and sound state.
        // Other static widgets still require their complete original content after layout settles.
        await waitFor(client, type + ' restores its complete state after resize',
          `(${restoreStateExpression}) === ${q(stateBefore)}`);
      }
      await auditMenu(type,'Widget schließen');
    }
    // The regular time entry is one working tool, with independent state per mode.
    await openTeachingWidgetPicker();
    await clickButton(client, 'Kernwidgets');
    await setInputByLabel(client, 'Widget suchen', 'Stoppuhr');
    await waitFor(client, 'time search opens one integrated entry', `document.querySelectorAll('[data-testid^="cockpit-core-group-"]').length===1 && !document.querySelector('[data-testid="cockpit-core-group-timer"] [data-widget-card-action="variants"]')`);
    await clickSelector(client, '[data-testid="cockpit-core-group-timer"] [data-widget-card-action="primary"]');
    const timeRoot = '[data-widget-type="timer"]';
    const timePanel = mode => `${timeRoot} [data-time-tool-panel="${mode}"]`;
    const selectTimeTool = async mode => {
      await clickSelector(client, `${timeRoot} [data-time-tool-mode="${mode}"]`);
      await waitFor(client, 'time tool selected: '+mode, `document.querySelector('${timeRoot} [data-time-tool-mode="${mode}"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${timePanel(mode)}')?.getClientRects().length>0`);
    };
    await selectTimeTool('timer');
    await evaluate(client, `document.querySelector('${timePanel('timer')} button[title="Zurücksetzen"]').click()`);
    await evaluate(client, `Array.from(document.querySelectorAll('${timePanel('timer')} button')).find(b=>b.textContent.trim()==='Start').click()`);
    const countdownBefore = await evaluate(client, `document.querySelector('${timePanel('timer')}').textContent.match(/[0-9]{2}:[0-9]{2}/)?.[0]`);
    if (!countdownBefore) throw new Error('Running countdown has no readable time.');
    await selectTimeTool('stopwatch');
    await clickSelector(client, `${timePanel('stopwatch')} [data-stopwatch-action="start"]`);
    await selectTimeTool('clock');
    await waitFor(client, 'clock is functional within the time tool', `Boolean(document.querySelector('${timePanel('clock')} [aria-label^="Uhrzeit "]'))`);
    await clickSelector(client, `${timeRoot} button[aria-label$="Einstellungen öffnen"]`);
    await waitFor(client, 'active clock settings open through the shared gear', `Boolean(document.querySelector('${timePanel('clock')} [aria-label="Uhr-Einstellungen"]'))`);
    await waitFor(client, 'clock settings are opaque', `getComputedStyle(document.querySelector('${timePanel('clock')} [aria-label="Uhr-Einstellungen"]')).backgroundColor==='rgb(255, 255, 255)'`);
    await clickSelector(client, `${timePanel('clock')} [aria-label="Einstellungen schließen"]`);
    await sleep(1200);
    await selectTimeTool('timer');
    await waitFor(client, 'countdown continues across tool changes', `document.querySelector('${timePanel('timer')}').textContent.includes('Pause') && document.querySelector('${timePanel('timer')}').textContent.match(/[0-9]{2}:[0-9]{2}/)?.[0] !== ${q(countdownBefore)}`);
    await evaluate(client, `Array.from(document.querySelectorAll('${timePanel('timer')} button')).find(b=>b.textContent.trim()==='Pause').click()`);
    await selectTimeTool('stopwatch');
    await waitFor(client, 'hidden stopwatch elapsed time advances', `Array.from(document.querySelectorAll('${timePanel('stopwatch')} .tabular-nums')).some(span=>/^[0-9]{2}:[0-9]{2}$/.test(span.textContent.trim()) && span.textContent.trim()!=='00:00')`);
    await clickSelector(client, `${timePanel('stopwatch')} [data-stopwatch-action="stop"]`);
    await waitFor(client, 'stopwatch also continues and pauses independently', `document.querySelector('${timePanel('stopwatch')}').textContent.includes('Weiter')`);
    for (const [width,height] of [[1366,768],[820,900]]) {
      await client.send('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:false});
      await sleep(250);
      await waitFor(client, 'time mode controls fit at '+width, `(() => {const buttons=Array.from(document.querySelectorAll('${timeRoot} [data-time-tool-mode]'));return buttons.length===3 && buttons.every(button=>{const r=button.getBoundingClientRect(),top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return r.height>=44 && r.width>=44 && (top===button || button.contains(top));});})()`);
      await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-time-tools-'+width+'.png'));
    }
    await client.send('Emulation.setDeviceMetricsOverride', {width:1366,height:768,deviceScaleFactor:1,mobile:false});
    await sleep(250);
    await auditMenu('timer', 'Minimieren');
    await openAuditWidget('timer', 'Timer', 'Timer');
    await waitFor(client, 'selected time mode and paused stopwatch survive minimize', `document.querySelector('${timeRoot} [data-time-tool-mode="stopwatch"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${timePanel('stopwatch')}').textContent.includes('Weiter')`);
    await selectTimeTool('timer');
    await auditMenu('timer', 'Widget schließen');
    for(const [type,search] of [['stopwatch','Stoppuhr'],['trafficlight','Status-Ampel'],['todo','Aufgaben-Checkliste'],['links','Materialien & Links']]) {
      await openAuditWidget(type,search);
      const root = `[data-widget-type="${type}"] [data-widget-content]`;
      const taskStateExpression = `JSON.stringify(Array.from(document.querySelectorAll('${root} button[aria-pressed][aria-label^="Aufgabe "]')).map(b=>[b.getAttribute('aria-label'),b.getAttribute('aria-pressed')]))`;
      if(type === 'stopwatch') {
        await evaluate(client, `document.querySelector('${root} [data-stopwatch-action="start"]').click()`);
        await sleep(350);
        await evaluate(client, `document.querySelector('${root} [data-stopwatch-action="stop"]').click()`);
        await waitFor(client,'stopwatch paused',`document.querySelector('${root}').textContent.includes('Weiter')`);
      }
      if(type === 'trafficlight') {
        await evaluate(client, `Array.from(document.querySelectorAll('${root} button')).find(b=>b.textContent.trim()==='Lautstärke').click()`);
        await waitFor(client,'traffic light scale mode',`Array.from(document.querySelectorAll('${root} button')).some(b=>b.textContent.trim()==='Lautstärke' && b.getAttribute('aria-pressed')==='true')`);
      }
      if(type === 'todo') {
        for (const task of ['Synthetischer Schritt: Seite 24 lesen', 'Synthetischer Zusatz: Bild zeichnen']) {
          if (task.includes('Zusatz')) await clickSelector(client, `${root} [aria-label="Neue Aufgabe als Zusatzaufgabe"]`);
          await setInputByLabel(client, 'Neuer Aufgabenschritt', task);
          await clickSelector(client, `${root} [aria-label="Schritt zur Liste hinzufügen"]`);
          await waitFor(client, 'own task is added once', `document.querySelectorAll('${root} button[aria-label=${q('Aufgabe '+task+' als erledigt markieren')}]').length === 1`);
        }
        const originalTask = 'Synthetischer Zusatz: Bild zeichnen';
        const correctedTask = 'Synthetischer Zusatz: Zwei Bilder zeichnen';
        const originalCheckbox = `${root} button[aria-label=${q('Aufgabe '+originalTask+' als erledigt markieren')}]`;
        await clickSelector(client, originalCheckbox);
        await waitFor(client, 'own task completion is stored', `document.querySelector('${root} button[aria-label=${q('Aufgabe '+originalTask+' als offen markieren')}]')?.getAttribute('aria-pressed') === 'true'`);
        await clickSelector(client, '[data-widget-type="todo"] button[aria-label$="Einstellungen öffnen"]');
        await evaluate(client, `document.querySelector('${root} button[aria-label=${q('Aufgabe '+originalTask+' als offen markieren')}]').closest('.group').querySelector('button[title="Text korrigieren"]').click()`);
        await setInputByLabel(client, 'Aufgabentext bearbeiten', correctedTask);
        await clickSelector(client, `${root} [aria-label="Aufgabentext speichern"]`);
        await clickSelector(client, `${root} [aria-label="Aufgaben-Einstellungen schließen"]`);
        await waitFor(client, 'editing preserves completed task', `document.querySelector('${root} button[aria-label=${q('Aufgabe '+correctedTask+' als offen markieren')}]')?.getAttribute('aria-pressed') === 'true'`);
        const editedState = await evaluate(client, taskStateExpression);
        await clickSelector(client, `${root} [aria-label="Neue Aufgabenliste anlegen"]`);
        await waitFor(client, 'reset requires confirmation', `document.querySelector('${root}').textContent.includes('Aktuelle Liste leeren?')`);
        await evaluate(client, `Array.from(document.querySelectorAll('${root} button')).find(b=>b.textContent.trim()==='Abbrechen').click()`);
        await waitFor(client, 'cancel reset preserves own tasks', `${taskStateExpression} === ${q(editedState)}`);
        const addControlsFit = await evaluate(client, `(() => {const root=document.querySelector('${root}'),r=root.getBoundingClientRect();return Array.from(root.querySelectorAll('form input,form button')).every(e=>{const b=e.getBoundingClientRect();return b.height>=44 && b.bottom<=r.bottom+1 && b.left>=r.left && b.right<=r.right+1;});})()`);
        if (!addControlsFit) throw new Error('Task entry controls are clipped or smaller than 44px.');
        const longTask = 'Synthetischer Langtext: '+('Lies die Silben laut und zeichne das passende Bild. '+ 'https://beispiel.test/'+ 'a'.repeat(90)+' ').repeat(12)+'ENDE DER AUFGABE';
        await setInputByLabel(client, 'Neuer Aufgabenschritt', longTask);
        await clickSelector(client, `${root} [aria-label="Schritt zur Liste hinzufügen"]`);
        await readLongWidgetText('todo', longTask, 'Aufgabe');
        await waitFor(client, 'reading long task never marks it complete', `document.querySelector('${root} button[aria-label=${q('Aufgabe '+longTask+' als erledigt markieren')}]')?.getAttribute('aria-pressed') === 'false'`);
      }
      if(type === 'links') {
        await waitFor(client,'link page navigation',`Boolean(document.querySelector('[aria-label="Linkseiten"]'))`);
        await evaluate(client,`document.querySelector('[aria-label="Nächste Linkseite"]').click()`);
        await waitFor(client,'second link page',`document.querySelector('[aria-label="Linkseiten"]').textContent.includes('Seite 2')`);
        const fits = await evaluate(client,`(() => {const root=document.querySelector('#widget-links-container'),r=root.getBoundingClientRect();return Array.from(root.querySelectorAll('[id^="link-open-btn"],[id^="link-qr-btn"],nav button')).every(b=>{const t=b.getBoundingClientRect();return t.height>=43 && t.bottom<=r.bottom+1 && t.top>=r.top;});})()`);
        if(!fits) throw new Error('Link actions or page controls are clipped.');
        const scroll = await evaluate(client,`(() => {const e=document.querySelector('#links-content-scrollable');return e.scrollHeight>e.clientHeight+2;})()`);
        if(scroll) throw new Error('Teaching links still require inner scrolling.');
      }
      const stateExpression = type === 'todo' ? taskStateExpression : `document.querySelector('${root}').textContent`;
      const before = await evaluate(client, stateExpression);
      await auditMenu(type,'Minimieren');
      await openAuditWidget(type,search);
      await waitFor(client, type+' restores its saved state after layout settles', `${stateExpression} === ${q(before)}`);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-widget-'+type+'.png'));
      await auditMenu(type,'Widget schließen');
    }
    await openAuditWidget('groups', 'Gruppen-Einteiler');
    await clickButton(client, 'Gruppen bilden', true);
    await waitFor(client, 'groups formed inside widget without automatic full screen', `Boolean(document.querySelector('[data-widget-type="groups"] [role="listitem"]')) && !document.querySelector('[role="dialog"][aria-label="Gruppen groß anzeigen"]')`);
    const readAllGroupAssignments = async () => {
      await clickSelector(client, '[data-widget-type="groups"] [aria-label="Alle Gruppen anzeigen"]');
      const state = await waitFor(client, 'all group assignments are available for comparison', `(() => {
        const dialog=document.querySelector('[role="dialog"][aria-label="Gruppen groß anzeigen"]');
        if(!dialog)return false;
        const assignments=Array.from(dialog.querySelectorAll('[data-group-id] [data-group-student]')).map(child=>[child.closest('[data-group-id]').dataset.groupId,child.dataset.groupStudent]);
        return assignments.length>0 && JSON.stringify(assignments.sort((a,b)=>a.join(':').localeCompare(b.join(':'))));
      })()`);
      await evaluate(client, `Array.from(document.querySelectorAll('[role="dialog"][aria-label="Gruppen groß anzeigen"] button')).find(b=>b.textContent.trim()==='Zurück zur Widgetgröße').click()`);
      await waitFor(client, 'groups return to widget size', `!document.querySelector('[role="dialog"][aria-label="Gruppen groß anzeigen"]')`);
      return state;
    };
    const groupState = await readAllGroupAssignments();
    await auditMenu('groups', 'Minimieren');
    await openAuditWidget('groups', 'Gruppen-Einteiler');
    if (await readAllGroupAssignments() !== groupState) throw new Error('Group membership changes after minimize and restore.');
    console.log('✓ all group assignments survive minimize');
    await auditMenu('groups', 'Widget schließen');

    await openAuditWidget('wheel', 'Glücksrad');
    await evaluate(client, `document.querySelector('[data-widget-type="wheel"] button[aria-label="Glücksrad drehen"]').click()`);
    await waitFor(client, 'wheel finishes a real draw', `Boolean(document.querySelector('[data-widget-type="wheel"] [title="Klicken für nochmal drehen"]'))`, 30000);
    const winner = await evaluate(client, `document.querySelector('[data-widget-type="wheel"] [title="Klicken für nochmal drehen"]').textContent`);
    await auditMenu('wheel', 'Minimieren');
    await openAuditWidget('wheel', 'Glücksrad');
    await waitFor(client, 'wheel winner survives minimize', `document.querySelector('[data-widget-type="wheel"] [title="Klicken für nochmal drehen"]')?.textContent === ${q(winner)}`);
    await auditMenu('wheel', 'Widget schließen');

    await openAuditWidget('starsreview', 'Sterne der Woche');
    if (await evaluate(client, `Boolean(document.querySelector('[data-stars-student]'))`)) throw new Error('Star rankings are revealed before consent.');
    await evaluate(client, `document.querySelector('[data-widget-type="starsreview"] button[aria-label$="Einstellungen öffnen"]').click()`);
    await waitFor(client, 'star ranking settings', `Boolean(document.querySelector('[aria-label="Sterne-Auswertung konfigurieren"]'))`);
    await clickButton(client, 'Alle Kinder', true);
    await clickButton(client, 'Fertig', true);
    await clickButton(client, '⭐ Ergebnisse jetzt zeigen', true);
    await waitFor(client, 'star results and pages', `Boolean(document.querySelector('[data-stars-results] [data-stars-student]'))`);
    const expectedStars = await evaluate(client, `Number(document.querySelector('[data-stars-results] > p').textContent.match(/(\\d+) Kinder/)[1])`);
    const starChildren = new Set();
    for (let page = 0; page < expectedStars; page++) {
      const layout = await waitFor(client, 'star rows and page controls fit without inner scrolling', `(() => {
        const root=document.querySelector('[data-stars-results]'),r=root.getBoundingClientRect();
        const rows=Array.from(root.querySelectorAll('[data-stars-student]'));
        const controls=Array.from(root.querySelectorAll('nav button'));
        const fits=root.scrollHeight<=root.clientHeight+2 && rows.length>0 && [...rows,...controls].every(e=>{const b=e.getBoundingClientRect();return b.top>=r.top && b.bottom<=r.bottom+1 && b.height>=44;});
        return fits && rows.map(e=>e.dataset.starsStudent);
      })()`);
      layout.forEach(id => starChildren.add(id));
      const hasNext = await evaluate(client, `Boolean(document.querySelector('[aria-label="Nächste Sterneseite"]:not(:disabled)'))`);
      if (!hasNext) break;
      const beforePage=await evaluate(client, `document.querySelector('[aria-label="Sterneseiten"]').textContent`);
      await clickSelector(client, '[aria-label="Nächste Sterneseite"]');
      await waitFor(client, 'next star page selected', `document.querySelector('[aria-label="Sterneseiten"]').textContent !== ${q(beforePage)}`);
    }
    if (starChildren.size !== expectedStars) throw new Error('Star pages omit or duplicate children: '+starChildren.size+'/'+expectedStars);
    const starsState=await evaluate(client, `Array.from(document.querySelectorAll('[data-stars-student]')).map(e=>e.dataset.starsStudent).join(',')`);
    await auditMenu('starsreview', 'Minimieren');
    await openAuditWidget('starsreview', 'Sterne der Woche');
    await waitFor(client, 'star page survives minimize', `Array.from(document.querySelectorAll('[data-stars-student]')).map(e=>e.dataset.starsStudent).join(',') === ${q(starsState)}`);
    await auditMenu('starsreview', 'Widget schließen');
    await openAuditWidget('kidattendance', 'Ich bin da!', 'Ich bin da!');
    const checkInRoot = `Array.from(document.querySelectorAll('[data-widget-type="kidattendance"]')).find(el=>el.getClientRects().length)`;
    // Compare every child's actual attendance status in the teacher view,
    // not responsive text that changes when the widget is resized.
    const checkInDialog = '[role="dialog"][aria-label="Lehrer-Anwesenheitskorrektur"]';
    const attendanceSnapshot = async () => {
      await evaluate(client, `${checkInRoot}.querySelector('button[aria-label="Anwesenheit bearbeiten: Da, Fehlt oder Entschuldigt"]').click()`);
      await waitFor(client, 'check-in correction lists children', `Boolean(document.querySelector(${q(checkInDialog+' [role="group"][aria-label^="Anwesenheit von "]')}))`);
      const snapshot = await evaluate(client, `JSON.stringify(Array.from(document.querySelectorAll(${q(checkInDialog+' [role="group"][aria-label^="Anwesenheit von "]')}), group => ({name:group.getAttribute('aria-label'),status:group.previousElementSibling.textContent.trim(),choices:Array.from(group.querySelectorAll('button[aria-pressed]'), button=>[button.getAttribute('aria-label'),button.getAttribute('aria-pressed')])})))`);
      await evaluate(client, `Array.from(document.querySelectorAll(${q(checkInDialog+' button')})).find(b=>b.textContent.trim()==='Schließen').click()`);
      await waitFor(client, 'check-in correction closes', `!document.querySelector(${q(checkInDialog)})`);
      return snapshot;
    };
    const checkInBefore = await attendanceSnapshot();
    const statsTabs = `${checkInRoot}?.querySelector('[data-presence-behavior-stats] [role="tablist"]')`;
    for (let attempt = 0; attempt < 2; attempt++) {
      await evaluate(client, `${checkInRoot}.querySelector('button[aria-label="Ich bin da Statistik öffnen"]').click()`);
      await waitFor(client, 'check-in statistics opens with recent weeks', `${statsTabs}?.querySelector('[aria-selected="true"]')?.textContent === 'Letzte 6 Wochen'`);
      await evaluate(client, `Array.from(${statsTabs}.querySelectorAll('[role="tab"]')).find(b=>b.textContent==='Gesamtes Schuljahr').click()`);
      await waitFor(client, 'check-in statistics selects school year', `${statsTabs}?.querySelector('[aria-selected="true"]')?.textContent === 'Gesamtes Schuljahr'`);
      if (attempt === 0) {
        await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-checkin-statistics.png'));
        await auditMenu('kidattendance', 'Minimieren');
        await openAuditWidget('kidattendance', 'Ich bin da!', 'Ich bin da!');
        await waitFor(client, 'check-in school year survives minimize and restore', `${statsTabs}?.querySelector('[aria-selected="true"]')?.textContent === 'Gesamtes Schuljahr'`);
      }
      await evaluate(client, `Array.from(${statsTabs}.querySelectorAll('[role="tab"]')).find(b=>b.textContent==='Letzte 6 Wochen').click()`);
      await waitFor(client, 'check-in statistics returns to recent weeks', `${statsTabs}?.querySelector('[aria-selected="true"]')?.textContent === 'Letzte 6 Wochen'`);
      await evaluate(client, `Array.from(${checkInRoot}.querySelectorAll('button')).find(b=>b.textContent.trim()==='Zur Anwesenheit zurück').click()`);
      await waitFor(client, 'check-in attendance view returns', `! ${checkInRoot}?.querySelector('[data-presence-behavior-stats]') && Boolean(${checkInRoot}?.querySelector('button[aria-label="Ich bin da Statistik öffnen"]'))`);
      if (await attendanceSnapshot() !== checkInBefore) throw new Error('Check-in attendance changed during statistics round trip.');
    }
    await auditMenu('kidattendance', 'Widget schließen');
    console.log('✓ Check-in widget: statistics opens twice, recent/year switches, selected year survives minimize, attendance remains unchanged.');
    await openPage(client, 'Wochenplan');
    await waitFor(client, 'weekly planner week selector', `Boolean(document.querySelector('button[title="Woche wählen"]'))`);
    const currentWidgetWeek = await evaluate(client, `Number(document.querySelector('button[title="Woche wählen"]').textContent.match(/KW\\s+(\\d+)/)[1])`);
    const ownHomework = 'Synthetische Widget-Hausübung: '+('Lies die Silben und erkläre das passende Bild. '+ 'https://beispiel.test/'+ 'b'.repeat(90)+' ').repeat(10)+'ENDE DER HAUSÜBUNG';
    await clickSelector(client, 'button[aria-label^="Hausübung für Montag"]');
    await waitFor(client, 'widget homework day editor', `Boolean(document.querySelector('[role="dialog"][aria-label^="Hausübungen Montag"]'))`);
    await setInputByPlaceholder(client, 'z. B. Deutsch', 'Deutsch');
    await setInputByLabel(client, 'Welche Hausübung?', ownHomework);
    const homeworkIssueDate = await evaluate(client, `document.querySelector('[role="dialog"][aria-label^="Hausübungen Montag"] input[type="date"]').min`);
    await setInputByLabel(client, 'Bis wann?', homeworkIssueDate);
    await clickButton(client, 'Hausübung speichern', true);
    await waitFor(client, 'own homework saved for current week', `Array.from(document.querySelectorAll('[role="dialog"][aria-label^="Hausübungen Montag"] [aria-label="Eingetragene Hausübungen"] article')).some(article=>article.textContent.includes(${q(ownHomework)}))`);
    await clickSelector(client, '[aria-label="Hausübungen schließen"]');
    await clickSelector(client, 'button[aria-label="Nächste Woche"]');
    await waitFor(client, 'teacher planner intentionally moved ahead', `Number(document.querySelector('button[title="Woche wählen"]')?.textContent.match(/KW\\s+(\\d+)/)[1]) !== ${currentWidgetWeek}`);
    await clickSidebar(client, 'Lehrercockpit');
    for (const [type, search, boardSelector, nextLabel, todayLabel] of [
      ['homework', 'Hausübungen', '.classroom-homework-widget', 'Nächste HÜ-Woche', null],
      ['classweeklyplan', 'Wochenplan der Kinder', '.classroom-weekly-plan', 'Nächste Woche', 'Aktuelle Woche anzeigen'],
    ]) {
      await openAuditWidget(type, search);
      const board = `[data-widget-type="${type}"] ${boardSelector}`;
      const weekExpression = `Number(document.querySelector('${board}')?.querySelector('p')?.textContent.match(/KW\\s+(\\d+)/)?.[1])`;
      await waitFor(client, type+' starts with actual week despite teacher planning ahead', `${weekExpression} === ${currentWidgetWeek} && document.querySelector('${board}').textContent.includes(${q(ownHomework)})`);
      await clickSelector(client, `${board} [aria-label="${nextLabel}"]`);
      await waitFor(client, type+' permits deliberate week navigation', `${weekExpression} !== ${currentWidgetWeek} && !document.querySelector('${board}').textContent.includes(${q(ownHomework)})`);
      const navigatedWeek = await evaluate(client, weekExpression);
      await auditMenu(type, 'Minimieren');
      await openAuditWidget(type, search);
      await waitFor(client, type+' chosen week survives minimize', `${weekExpression} === ${navigatedWeek}`);
      await evaluate(client, `Array.from(document.querySelectorAll('${board} button')).find(b=>${todayLabel ? `b.getAttribute('aria-label') === ${q(todayLabel)}` : `b.textContent.trim() === 'Heute'`}).click()`);
      await waitFor(client, type+' returns to current homework', `${weekExpression} === ${currentWidgetWeek} && document.querySelector('${board}').textContent.includes(${q(ownHomework)})`);
      await readLongWidgetText(type, ownHomework, 'Hausübung');
      await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-'+type+'.png'));
      await auditMenu(type, 'Widget schließen');
    }
    console.log('✓ Homework/children weekly plan: current week despite teacher planning ahead, own homework, navigation and restore.');
    await openAuditWidget('scoreboard', 'Gruppen-Punkte');
    const scoreRoot = '[data-widget-type="scoreboard"]';
    const readScores = `Array.from(document.querySelectorAll('${scoreRoot} [data-scoreboard-team]')).map(row=>({id:row.dataset.scoreboardTeam,score:Number(row.querySelector('[data-scoreboard-score]').textContent),winner:row.dataset.scoreboardWinner==='true'}))`;
    const teams = await evaluate(client, readScores);
    if(teams.length < 2 || teams.some(t=>t.score!==0)) throw new Error('Expected fresh scoreboard teams.');
    const teamRoot = id => scoreRoot+' [data-scoreboard-team='+q(id)+']';
    await clickSelector(client, teamRoot(teams[0].id)+' button[aria-label$="Punkt hinzufügen"]');
    await clickSelector(client, teamRoot(teams[0].id)+' button[aria-label$="Punkt hinzufügen"]');
    await clickSelector(client, teamRoot(teams[0].id)+' button[aria-label$="Punkt korrigieren"]');
    await clickSelector(client, teamRoot(teams[1].id)+' button[aria-label$="Punkt hinzufügen"]');
    await waitFor(client, 'scoreboard corrections produce a tie', `(${readScores}).slice(0,2).every(t=>t.score===1)`);
    await clickSelector(client, scoreRoot+' button[aria-label="Runde beenden"]');
    await waitFor(client, 'scoreboard highlights both tied winners', `(${readScores}).filter(t=>t.winner).length===2 && document.querySelector('${scoreRoot}').textContent.includes('Gleichstand!')`);
    const tiedScores = await evaluate(client, readScores);
    await auditMenu('scoreboard', 'Minimieren');
    await openAuditWidget('scoreboard', 'Gruppen-Punkte');
    await waitFor(client, 'scoreboard scores and winners survive restore', `JSON.stringify(${readScores})===${q(JSON.stringify(tiedScores))}`);
    await clickSelector(client, scoreRoot+' button[aria-label="Neue Runde starten"]');
    await waitFor(client, 'new round confirmation has usable targets', `Array.from(document.querySelectorAll('${scoreRoot} button[aria-label="Neue Runde bestätigen"],${scoreRoot} button[aria-label="Abbrechen"]')).length===2 && Array.from(document.querySelectorAll('${scoreRoot} button[aria-label="Neue Runde bestätigen"],${scoreRoot} button[aria-label="Abbrechen"]')).every(b=>{const r=b.getBoundingClientRect();return r.width>=44&&r.height>=44;})`);
    await clickSelector(client, scoreRoot+' button[aria-label="Abbrechen"]');
    if(JSON.stringify(await evaluate(client, readScores))!==JSON.stringify(tiedScores)) throw new Error('Cancelled round changes scores.');
    await clickSelector(client, scoreRoot+' button[aria-label="Neue Runde starten"]');
    await clickSelector(client, scoreRoot+' button[aria-label="Neue Runde bestätigen"]');
    await waitFor(client, 'new round preserves teams and clears scores and winners', `(${readScores}).every(t=>t.score===0&&!t.winner) && JSON.stringify((${readScores}).map(t=>t.id))===${q(JSON.stringify(teams.map(t=>t.id)))}`);
    await clickSelector(client, scoreRoot+' button[aria-label$="Einstellungen öffnen"]');
    await clickSelector(client, scoreRoot+' button[aria-label="Schrittweite +5"]');
    await waitFor(client, 'scoreboard step selection is announced', `document.querySelector('${scoreRoot} [aria-label="Schrittweite +5"]')?.getAttribute('aria-pressed')==='true'`);
    await clickSelector(client, scoreRoot+' button[aria-label="Scoreboard Optionen schließen"]');
    await clickSelector(client, teamRoot(teams[0].id)+' button[aria-label$="Punkt hinzufügen"]');
    await clickSelector(client, teamRoot(teams[0].id)+' button[aria-label$="Punkt korrigieren"]');
    await waitFor(client, 'step five adds five but correction removes one', `(${readScores})[0].score===4`);
    await auditMenu('scoreboard', 'Minimieren');
    await openAuditWidget('scoreboard', 'Gruppen-Punkte');
    await waitFor(client, 'scoreboard step and score survive restore', `(${readScores})[0].score===4 && document.querySelector('${scoreRoot}').textContent.includes('Schritt +5')`);
    await sleep(500); // Let the restored frame and closing options drawer finish animating.
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-scoreboard.png'));
    await auditMenu('scoreboard', 'Widget schließen');
    for (const [type, search, style, styleLabel] of [
      ['klassenglas', 'Klassenziel', 'jar', 'Belohnungsglas'],
      ['thermometer', 'Ziel-Thermometer', 'thermometer', 'Ziel-Thermometer'],
      ['classtarget', 'Klassen-Ziel', 'barometer', 'Fortschritts-Ring'],
      ['piggybank', 'Klassen-Sparschwein', 'jar', 'Belohnungsglas'],
    ]) {
      await openAuditWidget(type, search);
      const goalRoot = `[data-widget-type="${type}"] #class-reward-widget-root`;
      const settings = '[role="dialog"][aria-label="Klassenziel anpassen"]';
      const symbolLabel = type === 'piggybank' ? 'Münze (Sparschwein)' : 'Stern';
      const goalState = `(() => {const r=document.querySelector('${goalRoot}');return r&&{count:Number(r.dataset.classGoalCount),goal:Number(r.dataset.classGoalGoal),style:r.dataset.classGoalStyle};})()`;
      await clickSelector(client, `[data-widget-type="${type}"] button[aria-label$="Einstellungen öffnen"]`);
      await waitFor(client, type+' settings open', `Boolean(document.querySelector('${settings}'))`);
      await setInputByLabel(client, 'Zielanzahl', '0');
      await evaluate(client, `Array.from(document.querySelectorAll('${settings} button')).find(b=>b.textContent.trim()==='Speichern').click()`);
      await waitFor(client, type+' rejects an invalid goal without closing', `Boolean(document.querySelector('${settings} [role="alert"]'))`);
      await setInputByLabel(client, 'Zielanzahl', '3');
      await setInputByLabel(client, 'Belohnung / Ziel-Name', 'Gemeinsames Testziel');
      await clickSelector(client, settings+' button[aria-label='+q(symbolLabel)+']');
      await clickSelector(client, settings+' button[aria-label='+q(styleLabel)+']');
      await waitFor(client, type+' symbol and style selections are announced', `document.querySelector('${settings} [aria-label=${q(symbolLabel)}]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${settings} [aria-label=${q(styleLabel)}]')?.getAttribute('aria-pressed')==='true'`);
      await evaluate(client, `Array.from(document.querySelectorAll('${settings} button')).find(b=>b.textContent.trim()==='Speichern').click()`);
      await waitFor(client, type+' saves goal and its visualization', `!document.querySelector('${settings}') && (${goalState})?.goal===3 && (${goalState})?.style===${q(style)} && document.querySelector('${goalRoot}').textContent.includes('Gemeinsames Testziel')`);
      if((await evaluate(client, goalState)).count!==0) throw new Error('Previous goal reset did not clear shared count.');
      await waitFor(client, type+' cannot correct below zero', `document.querySelector('${goalRoot} #reward-correction-btn')?.disabled===true`);
      await clickSelector(client, goalRoot+' #reward-add-btn');
      await clickSelector(client, goalRoot+' #reward-add-btn');
      await clickSelector(client, goalRoot+' #reward-correction-btn');
      await waitFor(client, type+' adds and corrects shared progress', `(${goalState})?.count===1`);
      await auditMenu(type, 'Minimieren');
      await openAuditWidget(type, search);
      await waitFor(client, type+' count goal style and title survive restore', `(${goalState})?.count===1 && (${goalState})?.goal===3 && (${goalState})?.style===${q(style)} && document.querySelector('${goalRoot}').textContent.includes('Gemeinsames Testziel')`);
      await clickSelector(client, goalRoot+' #reward-reset-btn');
      await waitFor(client, type+' reset asks for confirmation', `Boolean(document.querySelector('[role="alertdialog"][aria-label="Klassenziel zurücksetzen"]'))`);
      await clickButton(client, 'Nein', true);
      await waitFor(client, type+' cancelled reset preserves count', `!document.querySelector('[role="alertdialog"][aria-label="Klassenziel zurücksetzen"]') && (${goalState})?.count===1`);
      await clickSelector(client, goalRoot+' #reward-add-btn');
      await clickSelector(client, goalRoot+' #reward-add-btn');
      await waitFor(client, type+' announces the reached goal', `(${goalState})?.count===3 && document.querySelector('${goalRoot}').textContent.includes('Klassenziel erreicht!')`);
      await waitFor(client, type+' reached banner leaves visualization and controls unobscured', `(() => {const root=document.querySelector('${goalRoot}'),banner=root.querySelector('[data-class-goal-banner]').getBoundingClientRect(),visual=root.querySelector('[data-class-goal-visual]').getBoundingClientRect(),r=root.getBoundingClientRect();return visual.top>=banner.bottom-1 && visual.height>30 && Array.from(root.querySelectorAll('#reward-add-btn,#reward-correction-btn,#reward-reset-btn')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44 && t.height>=44 && t.left>=r.left && t.right<=r.right+1 && t.bottom<=r.bottom+1;});})()`);
      await sleep(500);
      await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-'+type+'.png'));
      if(type==='piggybank' && !await evaluate(client, `document.querySelector('${goalRoot} #reward-add-btn').textContent.includes('🪙')`)) throw new Error('Piggybank loses its chosen coin symbol.');
      await clickSelector(client, goalRoot+' #reward-reset-btn');
      await clickButton(client, 'Ja, leeren', true);
      await waitFor(client, type+' confirmed reset clears only count', `(${goalState})?.count===0 && (${goalState})?.goal===3 && (${goalState})?.style===${q(style)} && document.querySelector('${goalRoot}').textContent.includes('Gemeinsames Testziel')`);
      await auditMenu(type, 'Widget schließen');
    }
    // One class goal, three direct visualizations; display changes never reset progress.
    await openTeachingWidgetPicker();
    await clickButton(client, 'Kernwidgets');
    await setInputByLabel(client, 'Widget suchen', 'Ziel-Thermometer');
    await waitFor(client, 'goal variants are one integrated entry', `document.querySelectorAll('[data-testid^="cockpit-core-group-"]').length===1 && !document.querySelector('[data-testid="cockpit-core-group-klassenglas"] [data-widget-card-action="variants"]')`);
    await clickSelector(client, '[data-testid="cockpit-core-group-klassenglas"] [data-widget-card-action="primary"]');
    const integratedGoal = '[data-widget-type="klassenglas"] #class-reward-widget-root';
    const integratedGoalState = `(() => {const r=document.querySelector('${integratedGoal}');return r&&{count:Number(r.dataset.classGoalCount),goal:Number(r.dataset.classGoalGoal),style:r.dataset.classGoalStyle};})()`;
    await clickSelector(client, integratedGoal+' #reward-add-btn');
    await waitFor(client, 'integrated goal begins with shared progress', `(${integratedGoalState})?.count===1 && (${integratedGoalState})?.goal===3`);
    const checkGoalControls = async label => {
      await sleep(250);
      try {
      await waitFor(client, label+' goal controls are touch friendly and unobstructed', `(() => {
        const root=document.querySelector('${integratedGoal}'),r=root.getBoundingClientRect();
        const buttons=Array.from(root.querySelectorAll('[data-class-goal-mode],#reward-add-btn,#reward-correction-btn,#reward-reset-btn'));
        return buttons.length===6 && buttons.every(button=>{const b=button.getBoundingClientRect(),top=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return b.width>=44 && b.height>=44 && b.left>=r.left-1 && b.right<=r.right+1 && b.bottom<=r.bottom+1 && [[b.left+6,b.top+6],[b.right-6,b.top+6],[b.left+6,b.bottom-6],[b.right-6,b.bottom-6],[b.left+b.width/2,b.top+b.height/2]].every(([x,y])=>{const hit=document.elementFromPoint(x,y);return hit===button || button.contains(hit);});});
      })()`);
      } catch (error) {
        console.log('Goal geometry diagnostic:', await evaluate(client, `(() => {
          const root=document.querySelector('${integratedGoal}'); if(!root)return 'missing root';
          const rect=el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};};
          const controls=Array.from(root.querySelectorAll('[data-class-goal-mode],#reward-add-btn,#reward-correction-btn,#reward-reset-btn'));
          return JSON.stringify({viewport:[innerWidth,innerHeight],root:rect(root),frame:rect(root.closest('[data-widget-type]')),controls:controls.map(button=>{const b=button.getBoundingClientRect();return {name:button.textContent.trim()||button.id,rect:rect(button),hits:[[b.left+6,b.top+6],[b.right-6,b.top+6],[b.left+6,b.bottom-6],[b.right-6,b.bottom-6],[b.left+b.width/2,b.top+b.height/2]].map(([x,y])=>{const hit=document.elementFromPoint(x,y);return button.contains(hit)?'ok':hit?.tagName+' '+hit?.id+' '+String(hit?.className).slice(0,160);})};})});
        })()`));
        await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-class-goal-failure.png'));
        throw error;
      }
    };
    for (const style of ['jar','barometer','thermometer']) {
      await clickSelector(client, integratedGoal+' [data-class-goal-mode="'+style+'"]');
      await waitFor(client, 'direct '+style+' keeps the shared goal and progress', `(${integratedGoalState})?.style===${q(style)} && (${integratedGoalState})?.count===1 && (${integratedGoalState})?.goal===3 && document.querySelector('${integratedGoal}').textContent.includes('Gemeinsames Testziel')`);
      await checkGoalControls(style);
      await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-class-goal-'+style+'.png'));
    }
    await auditMenu('klassenglas','Minimieren');
    await openAuditWidget('klassenglas','Klassenziel');
    await waitFor(client, 'goal visualization and progress survive minimize', `(${integratedGoalState})?.style==='thermometer' && (${integratedGoalState})?.count===1`);
    await client.send('Emulation.setDeviceMetricsOverride', {width:820,height:900,deviceScaleFactor:1,mobile:false});
    await checkGoalControls('tablet');
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-class-goal-tablet.png'));
    await client.send('Emulation.setDeviceMetricsOverride', {width:1366,height:768,deviceScaleFactor:1,mobile:false});
    await sleep(250);
    await clickSelector(client, integratedGoal+' [data-class-goal-mode="barometer"]');
    await clickSelector(client, integratedGoal+' #reward-add-btn');
    await clickSelector(client, integratedGoal+' #reward-add-btn');
    await waitFor(client, 'integrated display reaches the same shared goal', `(${integratedGoalState})?.count===3 && Boolean(document.querySelector('${integratedGoal} [data-class-goal-banner]'))`);
    await checkGoalControls('reached goal');
    await clickSelector(client, integratedGoal+' #reward-reset-btn');
    await clickButton(client, 'Ja, leeren', true);
    await waitFor(client, 'integrated reset keeps target and display', `(${integratedGoalState})?.count===0 && (${integratedGoalState})?.goal===3 && (${integratedGoalState})?.style==='barometer'`);
    await auditMenu('klassenglas','Widget schließen');
    await openAuditWidget('klassenglas','Klassenziel');
    await waitFor(client, 'saved display survives closing and reopening', `(${integratedGoalState})?.count===0 && (${integratedGoalState})?.goal===3 && (${integratedGoalState})?.style==='barometer'`);
    await auditMenu('klassenglas','Widget schließen');
    console.log('✓ Scoreboard/class goals: real points, correction, tied winners, new round cancellation/confirmation, step restore; all four goal variants validate settings, reach/reset goal and restore progress.');
    await openAuditWidget('breathing', 'Atempause');
    const breath = '[data-widget-type="breathing"]';
    const breathState = `document.querySelector('${breath} [data-breathing-running]')`;
    if(await evaluate(client, `Boolean(document.querySelector('${breath} [aria-label="Ton ausschalten"]'))`)) await clickSelector(client, breath+' [aria-label="Ton ausschalten"]');
    await clickSelector(client, breath+' [aria-label="Atemdauer 30s"]');
    await clickSelector(client, breath+' [aria-label="Atemmuster 4-2-4 (Ruhe)"]');
    await waitFor(client, 'breathing controls and visual fit together', `(() => {const root=${breathState},r=root.getBoundingClientRect(),v=root.querySelector('[data-breathing-visual]').getBoundingClientRect(),c=root.querySelector('[data-breathing-controls]').getBoundingClientRect();return v.bottom<=c.top+1 && Array.from(root.querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
    await clickSelector(client, breath+' [id^="breathing-toggle-btn-"]');
    await waitFor(client, 'breathing reaches real hold phase after inhaling', `${breathState}?.dataset.breathingRunning==='true' && ${breathState}?.dataset.breathingPhase==='hold'`, 10000);
    await clickSelector(client, breath+' [id^="breathing-toggle-btn-"]');
    const pausedBreath = await evaluate(client, `${breathState}.dataset.breathingElapsed`);
    await sleep(1100);
    if(await evaluate(client, `${breathState}.dataset.breathingElapsed`)!==pausedBreath) throw new Error('Paused breathing clock keeps advancing.');
    await auditMenu('breathing', 'Minimieren');
    await openAuditWidget('breathing', 'Atempause');
    await waitFor(client, 'paused breathing time rhythm duration and mute survive restore', `${breathState}?.dataset.breathingElapsed===${q(pausedBreath)} && ${breathState}?.dataset.breathingRunning==='false' && document.querySelector('${breath} [aria-label="Atemmuster 4-2-4 (Ruhe)"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${breath} [aria-label="Atemdauer 30s"]')?.getAttribute('aria-pressed')==='true' && Boolean(document.querySelector('${breath} [aria-label="Ton einschalten"]'))`);
    await clickSelector(client, breath+' [id^="breathing-toggle-btn-"]');
    await waitFor(client, 'breathing continues from paused time', `Number(${breathState}?.dataset.breathingElapsed)>${Number(pausedBreath)}`);
    await clickSelector(client, breath+' [aria-label="Atempause zurücksetzen"]');
    await waitFor(client, 'breathing reset preserves chosen settings and clears clock', `${breathState}?.dataset.breathingRunning==='false' && ${breathState}?.dataset.breathingElapsed==='0' && document.querySelector('${breath} [aria-label="Atemmuster 4-2-4 (Ruhe)"]')?.getAttribute('aria-pressed')==='true'`);
    await clickSelector(client, breath+' [aria-label="Atemdauer Endlos"]');
    await clickSelector(client, breath+' [aria-label="Ton einschalten"]');
    await auditMenu('breathing', 'Minimieren');
    await openAuditWidget('breathing', 'Atempause');
    await waitFor(client, 'breathing endless duration and sound choice survive restore', `document.querySelector('${breath} [aria-label="Atemdauer Endlos"]')?.getAttribute('aria-pressed')==='true' && Boolean(document.querySelector('${breath} [aria-label="Ton ausschalten"]'))`);
    await sleep(400);
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-breathing.png'));
    await auditMenu('breathing', 'Widget schließen');
    // Observe genuine Chrome AudioContexts/GainNodes, without replacing audio with a mock.
    await evaluate(client, `window.__auditNativeAudioContext=window.AudioContext;window.__auditCalmContexts=[];window.AudioContext=class extends window.__auditNativeAudioContext {constructor(...args){super(...args);this.auditGains=[];window.__auditCalmContexts.push(this);}createGain(){const gain=super.createGain();this.auditGains.push(gain);return gain;}}`);
    try {
      await openAuditWidget('calmrain', 'Fokus-Klänge');
      const calm = '[data-widget-type="calmrain"]';
      const calmState = `document.querySelector('${calm} [data-calm-playing]')`;
      const masterLabel = await evaluate(client, `Array.from(document.querySelectorAll('${calm} input[type="range"]')).find(i=>['Gesamtlautstärke','Master-Lautstärke'].includes(i.getAttribute('aria-label'))).getAttribute('aria-label')`);
      await setInputByLabel(client, masterLabel, '35');
      // The compact mixer uses chips; the standard mixer exposes tracks and sliders together.
      const windChip = calm+' #calmrain-track-btn-wind, '+calm+' button[aria-label^="Wind "]';
      await waitFor(client, 'focus sound wind toggle available', `Boolean(document.querySelector(${q(windChip)}))`);
      if(await evaluate(client, `document.querySelector(${q(windChip)})?.getAttribute('aria-pressed')!=='true'`)) await clickSelector(client, windChip);
      await evaluate(client, `Array.from(document.querySelectorAll('${calm} button')).find(b=>b.textContent.trim()==='Regler')?.click()`);
      const windSlider = calm+' [aria-label="Lautstärke für Wind"], '+calm+' [aria-label="Lautstärke Wind"]';
      await waitFor(client, 'focus sound mixer exposes enabled wind volume', `Boolean(document.querySelector(${q(windSlider)}) && !document.querySelector(${q(windSlider)}).disabled)`);
      const windVolumeLabel = await evaluate(client, `document.querySelector(${q(windSlider)}).getAttribute('aria-label')`);
      await setInputByLabel(client, windVolumeLabel, '25');
      await clickSelector(client, calm+' [aria-label="Klangdauer 5m"]');
      await clickSelector(client, calm+' [id^="calmrain-toggle-btn-"]');
      await waitFor(client, 'focus sounds start a genuine Chrome audio context and timer', `${calmState}?.dataset.calmPlaying==='true' && Number(${calmState}?.dataset.calmRemaining)>290 && window.__auditCalmContexts.length===1 && window.__auditCalmContexts[0].state==='running' && Math.abs(window.__auditCalmContexts[0].auditGains[0].gain.value-0.35)<0.001`);
      await setInputByLabel(client, masterLabel, '0');
      await waitFor(client, 'focus sounds mute the actual master gain completely', `window.__auditCalmContexts[0].auditGains[0].gain.value===0`);
      await auditMenu('calmrain', 'Minimieren');
      await openAuditWidget('calmrain', 'Fokus-Klänge');
      await waitFor(client, 'focus sounds retain playing muted state and timer on restore', `${calmState}?.dataset.calmPlaying==='true' && Number(${calmState}?.dataset.calmRemaining)>280 && window.__auditCalmContexts.length===1 && window.__auditCalmContexts[0].auditGains[0].gain.value===0 && document.querySelector('${calm} [aria-label="Klangdauer 5m"]')?.getAttribute('aria-pressed')==='true'`);
      await waitFor(client, 'focus sound mixer selection and volume survive restore', `document.querySelector(${q(windSlider)})?.value==='25' && document.querySelector(${q(windSlider)})?.disabled===false`);
      await setInputByLabel(client, masterLabel, '35');
      await waitFor(client, 'focus sounds restore selected audible gain', `Math.abs(window.__auditCalmContexts[0].auditGains[0].gain.value-0.35)<0.001`);
      await clickSelector(client, calm+' [aria-label="Klangdauer Endlos"]');
      await waitFor(client, 'focus sounds switch a running timer to endless', `${calmState}?.dataset.calmRemaining==='endless'`);
      await clickSelector(client, calm+' [id^="calmrain-toggle-btn-"]');
      await waitFor(client, 'focus sounds stop and close audio resources', `${calmState}?.dataset.calmPlaying==='false' && window.__auditCalmContexts.every(c=>c.state==='closed')`);
      await waitFor(client, 'master slider has a 44px interaction surface', `Array.from(document.querySelectorAll('${calm} input[type="range"]')).filter(i=>['Gesamtlautstärke','Master-Lautstärke'].includes(i.getAttribute('aria-label'))).every(i=>i.getBoundingClientRect().height>=44)`);
      for (const track of ['Regen','Wind','Kaminfeuer','Waldvögel','Waldbach']) {
        const slider = calm+' input[aria-label='+q('Lautstärke für '+track)+'], '+calm+' input[aria-label='+q('Lautstärke '+track)+']';
        await waitFor(client, 'mixer exposes '+track, `Boolean(document.querySelector(${q(slider)}))`);
        await evaluate(client, `document.querySelector(${q(slider)}).scrollIntoView({block:'nearest'})`);
        await waitFor(client, 'mixer reaches '+track+' with primary controls always visible', `(() => {const root=${calmState},r=root.getBoundingClientRect(),m=root.querySelector('[data-calm-mixer]').getBoundingClientRect(),s=document.querySelector(${q(slider)}).getBoundingClientRect();return s.top>=m.top-1&&s.bottom<=m.bottom+1&&Array.from(root.querySelectorAll('[data-calm-primary] button,[data-calm-primary] input')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
      }
      await sleep(400);
      await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-calmrain.png'));
      await clickSelector(client, calm+' [id^="calmrain-toggle-btn-"]');
      await waitFor(client, 'focus sounds restart with a fresh audio context', `window.__auditCalmContexts.length===2 && window.__auditCalmContexts[1].state==='running'`);
      await auditMenu('calmrain', 'Widget schließen');
      await waitFor(client, 'closing focus sounds releases the active audio context', `window.__auditCalmContexts.every(c=>c.state==='closed')`);
    } finally {
      await evaluate(client, `window.AudioContext=window.__auditNativeAudioContext;delete window.__auditNativeAudioContext;delete window.__auditCalmContexts`);
    }
    console.log('✓ Breathing/focus sounds: real breath phase, pause/resume/reset and restore; genuine audio start, exact zero mute, timer switch, stop/restart and close cleanup.');
    await openAuditWidget('dice', 'Tafel-Würfel');
    const diceRoot = '[data-widget-type="dice"]';
    const diceState = `document.querySelector('${diceRoot} [data-classroom-dice]')`;
    const diceValues = `JSON.parse(${diceState}.dataset.diceValues)`;
    await clickSelector(client, diceRoot+' [aria-label="6 Würfel auswählen"]');
    await waitFor(client, 'six dice and all controls fit at native size', `(() => {const root=${diceState},r=root.getBoundingClientRect();return (${diceValues}).length===6&&root.scrollWidth<=root.clientWidth+1&&root.scrollHeight<=root.clientHeight+1&&Array.from(root.querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
    await clickButton(client, 'Rechenrunde', true);
    if(!await evaluate(client, `document.querySelector('${diceRoot} [aria-label="Einen Würfel hinzufügen"]').disabled`)) throw new Error('Dice count exceeds six.');
    for (const [mode,label] of [['sum','Summe'],['diff','Differenz'],['prod','Produkt']]) {
      await clickSelector(client, diceRoot+' [aria-label='+q('Rechenart '+label)+']');
      await clickSelector(client, diceRoot+' [aria-label="Würfelergebnis aufdecken"]');
      const expected = await evaluate(client, `(${diceValues}).reduce((a,v,i)=>${mode==='sum'?'a+v':mode==='prod'?'a*v':'i===0?v:a-v'},${mode==='prod'?1:0})`);
      await waitFor(client, 'dice calculate actual '+label, `Number(Array.from(document.querySelector('${diceRoot} [aria-label="Ergebnis wieder verdecken"]').querySelectorAll('span')).at(-1).textContent)===${expected}`);
      await waitFor(client, 'six dice '+label+' result and actions fit without inner scrolling', `(() => {const root=${diceState},r=root.getBoundingClientRect();return root.scrollWidth<=root.clientWidth+1&&root.scrollHeight<=root.clientHeight+1&&Array.from(root.querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
      await clickSelector(client, diceRoot+' [aria-label="Ergebnis wieder verdecken"]');
      await waitFor(client, 'dice cover '+label+' again', `Boolean(document.querySelector('${diceRoot} [aria-label="Würfelergebnis aufdecken"]'))`);
    }
    await clickSelector(client, diceRoot+' [aria-label="Würfel werfen"]');
    await waitFor(client, 'dice block count changes during the real roll', `${diceState}?.dataset.diceRolling==='true' && document.querySelector('${diceRoot} [aria-label="6 Würfel auswählen"]').disabled && document.querySelector('${diceRoot} [aria-label="Einen Würfel entfernen"]').disabled`);
    await waitFor(client, 'dice finish with six valid faces', `${diceState}?.dataset.diceRolling==='false' && (${diceValues}).length===6 && (${diceValues}).every(v=>Number.isInteger(v)&&v>=1&&v<=6)`);
    const rolledDice = await evaluate(client, `${diceState}.dataset.diceValues`);
    await clickSelector(client, diceRoot+' [aria-label="Würfelergebnis aufdecken"]');
    await auditMenu('dice', 'Minimieren');
    await openAuditWidget('dice', 'Tafel-Würfel');
    await waitFor(client, 'dice faces mode and revealed result survive restore', `${diceState}?.dataset.diceValues===${q(rolledDice)} && ${diceState}?.dataset.diceMode==='prod' && Boolean(document.querySelector('${diceRoot} [aria-label="Ergebnis wieder verdecken"]'))`);
    await sleep(400);
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-dice.png'));
    await clickSelector(client, diceRoot+' [aria-label="1 Würfel auswählen"]');
    await waitFor(client, 'single die prevents removal and hides arithmetic mode controls', `(${diceValues}).length===1 && document.querySelector('${diceRoot} [aria-label="Einen Würfel entfernen"]').disabled && !document.querySelector('${diceRoot} [aria-label="Rechenart Summe"]')`);
    await clickSelector(client, diceRoot+' [aria-label="Einen Würfel hinzufügen"]');
    await waitFor(client, 'dice add and remove preserve the other face', `(${diceValues}).length===2`);
    const firstFace = await evaluate(client, `(${diceValues})[0]`);
    await clickSelector(client, diceRoot+' [aria-label="Einen Würfel entfernen"]');
    if(await evaluate(client, `(${diceValues})[0]`)!==firstFace) throw new Error('Removing a die changes the remaining face.');
    await auditMenu('dice', 'Widget schließen');
    await evaluate(client, `window.__auditNativePianoContext=window.AudioContext;window.__auditPianoContexts=[];window.AudioContext=class extends window.__auditNativePianoContext {constructor(...a){super(...a);this.auditOscillators=[];window.__auditPianoContexts.push(this);}createOscillator(){const o=super.createOscillator();this.auditOscillators.push(o);return o;}}`);
    try {
      await openAuditWidget('piano', 'Klassen-Klavier');
      const piano = '[data-widget-type="piano"]';
      const pianoRegion = piano+' [aria-label="Klassen-Klavier"]';
      await waitFor(client, 'all eight piano keys have visible 44px targets', `(() => {const root=document.querySelector('${pianoRegion}'),r=root.getBoundingClientRect(),keys=Array.from(root.querySelectorAll('button[aria-label*="Taste "]'));return keys.length===8 && keys.every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
      const notes = [['Do','C4',261.63],['Re','D4',293.66],['Mi','E4',329.63],['Fa','F4',349.23],['Sol','G4',392],['La','A4',440],['Si','B4',493.88],['Do','C5',523.25]];
      for (let i=0;i<notes.length;i++) {
        const [name,note,hz]=notes[i];
        await clickSelector(client, piano+' button[aria-label='+q(name+', '+note+', Taste '+(i+1))+']');
        await waitFor(client, 'piano plays genuine '+note+' frequency', `window.__auditPianoContexts.length===1 && window.__auditPianoContexts[0].state==='running' && window.__auditPianoContexts[0].auditOscillators.length===${(i+1)*3} && Math.abs(window.__auditPianoContexts[0].auditOscillators[${i*3}].frequency.value-${hz})<0.01 && document.querySelector('${piano} [role="status"]').textContent.includes(${q(note)})`);
      }
      const pressPianoKey = async key => {
        await client.send('Input.dispatchKeyEvent',{type:'keyDown',key,code:'Digit'+key});
        await client.send('Input.dispatchKeyEvent',{type:'keyUp',key,code:'Digit'+key});
      };
      await evaluate(client, `document.querySelector('${pianoRegion}').focus()`);
      await pressPianoKey('3');
      await waitFor(client, 'piano number key plays the matching note', `window.__auditPianoContexts[0].auditOscillators.length===27 && Math.abs(window.__auditPianoContexts[0].auditOscillators[24].frequency.value-329.63)<0.01`);
      await clickSelector(client, piano+' button[aria-label$="Einstellungen öffnen"]');
      const pianoSetting = async text => evaluate(client, `Array.from(document.querySelectorAll('${piano} button')).find(b=>b.textContent.trim()===${q(text)}).click()`);
      await pianoSetting('C D E');
      await pianoSetting('Leise');
      await pianoSetting('Farbpunkte anzeigen');
      await pressPianoKey('2');
      if(await evaluate(client, `window.__auditPianoContexts[0].auditOscillators.length`)!==27) throw new Error('Piano keyboard plays while settings are open.');
      await pianoSetting('Fertig');
      await auditMenu('piano', 'Minimieren');
      await openAuditWidget('piano', 'Klassen-Klavier');
      await clickSelector(client, piano+' button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client, 'piano label volume and color settings survive restore', `['C D E','Leise','Farbpunkte ausblenden'].every(text=>Array.from(document.querySelectorAll('${piano} button')).some(b=>b.textContent.trim()===text && b.getAttribute('aria-pressed')===(text==='Farbpunkte ausblenden'?'false':'true')))`);
      await pianoSetting('Fertig');
      await evaluate(client, `document.querySelector('${pianoRegion}').focus()`);
      await pressPianoKey('4');
      await waitFor(client, 'piano reuses its audio context after restore', `window.__auditPianoContexts.length===1 && window.__auditPianoContexts[0].auditOscillators.length===30 && Math.abs(window.__auditPianoContexts[0].auditOscillators[27].frequency.value-349.23)<0.01`);
      await sleep(400);
      await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-piano.png'));
      await auditMenu('piano', 'Widget schließen');
      await waitFor(client, 'closing piano releases its genuine audio context', `window.__auditPianoContexts.every(c=>c.state==='closed')`);
    } finally {
      await evaluate(client, `window.AudioContext=window.__auditNativePianoContext;delete window.__auditNativePianoContext;delete window.__auditPianoContexts`);
    }
    console.log('✓ Dice/piano: six dice, real arithmetic and roll, count bounds and restore; eight genuine note frequencies, keyboard/settings guard, persisted options and audio cleanup.');



    // Five-widget math batch: independently calculate displayed tasks, then use the real UI.
    const auditWidgetMinimum = async type => {
      if(['trafficlight','breathing','weather','image','zahlenraum','anschauung','numberline','wortsatzwerkstatt','soundmachine','drawing','noisemeter','noisescales','aiquiz','phases','dailyquotes','tischcheck','faircall','watertracker','moodmeter','toothbrush','emotions','sounds','rhythm','soundmemory','guitartuner','tonetrainer','animalvoice','challenge','secretagent','weightscale','reflexgame','clockpuzzle','geometry','angledetective','estimationjar','shapepuzzle','divrobot','fractions','fractioncake','fractiongrid','moneycalc','mathcards','mathchain','multitrainer','kopfrechnen','vocabulary','spellingdetective','abcorder','wordbuilder','scrambler','compoundsplit','sentencebuilding','weekdays','constellation','planetarium'].includes(type)){
        // Earlier routines may leave a restored window at the lower board edge.
        // Use the real size preset and drag header before testing the visible grip.
        await auditMenu(type,'Größe');await clickButton(client,'Passend',true);
        await clickSelector(client,'[data-widget-type="'+type+'"] [aria-label="Größeneinstellung schließen"]');
        const start=await evaluate(client,`(() => {const r=document.querySelector('[data-widget-type=${q(type)}]').getBoundingClientRect();return {x:r.x+70,y:r.y+23};})()`);
        await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...start});
        await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...start,button:'left',clickCount:1});
        const end={x:Math.max(1,start.x-1000),y:Math.max(1,start.y-1000)};
        await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...end,button:'left',buttons:1});await sleep(200);
        await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...end,button:'left',clickCount:1});
        await waitFor(client,type+' real header drag settles before resize',`!document.querySelector('[data-widget-type=${q(type)}]').hasAttribute('data-widget-interacting')`);
      }
      const minimumSizes={trafficlight:[460,560],breathing:[360,500],weather:[460,480],image:[620,480],zahlenraum:[760,560],anschauung:[760,560],numberline:[760,560],wortsatzwerkstatt:[620,560],soundmachine:[760,560],drawing:[700,480],noisemeter:[460,460],noisescales:[460,420],aiquiz:[700,560],phases:[460,560],dailyquotes:[640,560],tischcheck:[640,560],faircall:[640,560],watertracker:[640,560],moodmeter:[640,560],toothbrush:[640,560],emotions:[640,560],sounds:[840,560],rhythm:[760,560],soundmemory:[760,560],guitartuner:[760,560],tonetrainer:[840,560],animalvoice:[760,560],challenge:[460,560],secretagent:[760,560],weightscale:[740,560],reflexgame:[640,560],clockpuzzle:[760,560],geometry:[760,560],angledetective:[740,560],estimationjar:[760,560],shapepuzzle:[640,560],divrobot:[760,560],fractions:[640,560],fractioncake:[640,560],fractiongrid:[640,560],moneycalc:[760,560],mathcards:[640,560],mathchain:[640,560],mathduel:[760,560],mathpyramid:[740,560],mathbalancer:[640,560],riddle:[700,560],colormixer:[760,560],shadowshapes:[840,560],clocksync:[740,560],kidweather:[760,560],constellation:[720,560],planetarium:[720,560],flagquiz:[700,560],geographyquiz:[700,560],wastebin:[820,560],bodyparts:[620,560],compass:[620,560],weekdays:[620,560],trafficquiz:[800,560],watercycle:[760,560],dictionary:[460,540],patternmaker:[580,520],alphabetsoup:[640,560],morsecode:[620,560],hangman:[640,560],sorting:[420,520],vocabulary:[640,560],spellingdetective:[640,560],wordbuilder:[620,560],scrambler:[620,560],compoundsplit:[620,560],wordchain:[500,520],wordgrid:[640,560],wordscramble:[600,560],secretcode:[440,420],storyemojis:[640,560],abcorder:[640,560],sentencebuilding:[620,560],wordexplorer:[520,540],rhymemachine:[500,540],punctuationzoo:[620,560]};
      const [minimumWidth,minimumHeight]=minimumSizes[type]||[460,560];
      await waitFor(client,type+' resize grip is reachable after opening', `(() => {const h=document.querySelector('[data-widget-type=${q(type)}] [data-widget-resize="se"]'),r=h.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('[data-widget-resize]')?.dataset.widgetResize==='se';})()`);
      const point=await evaluate(client, `(() => {const h=document.querySelector('[data-widget-type=${q(type)}] [data-widget-resize="se"]'),r=h.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
      await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
      const end={x:Math.max(1,point.x-500),y:Math.max(1,point.y-500)};
      await waitFor(client,type+' resize gesture started',`document.querySelector('[data-widget-type=${q(type)}]').hasAttribute('data-widget-interacting')`);
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:Math.round((point.x+end.x)/2),y:Math.round((point.y+end.y)/2),button:'left',buttons:1});
      await sleep(100);
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...end,button:'left',buttons:1});
      // Keep the exact minimum-size assertion and record geometry if it fails.
      try {
        await waitFor(client,type+' live drag reaches its configured minimum', `(() => {const r=document.querySelector('[data-widget-type=${q(type)}]').getBoundingClientRect();return Math.abs(r.width-${minimumWidth})<4&&Math.abs(r.height-${minimumHeight})<4;})()`);
      } catch(error) {
        console.log('Resize diagnostic '+type,await evaluate(client,`(() => {const rect=n=>{const r=n?.getBoundingClientRect();return r&&{x:r.x,y:r.y,w:r.width,h:r.height};};const frame=document.querySelector('[data-widget-type=${q(type)}]');return JSON.stringify({viewport:[innerWidth,innerHeight],frame:rect(frame),stage:rect(frame?.closest('#widget-board-stage')),grip:rect(frame?.querySelector('[data-widget-resize="se"]')),interacting:frame?.hasAttribute('data-widget-interacting')});})()`),{point,end,minimumWidth,minimumHeight});
        throw error;
      } finally {
        await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...end,button:'left',clickCount:1});
      }
      await waitFor(client,type+' really reaches its configured minimum', `(() => {const r=document.querySelector('[data-widget-type=${q(type)}]').getBoundingClientRect();return Math.abs(r.width-${minimumWidth})<4&&Math.abs(r.height-${minimumHeight})<4;})()`);
    };
    const pressAuditKey = async (key,code=key) => {
      // Native dialog cancellation uses Chrome's virtual key code as well as
      // the DOM key. Without it, React sees Escape but the browser does not
      // perform its default action or emit the native cancel event.
      const nativeKey = key === 'Escape' ? { windowsVirtualKeyCode: 27 } : {};
      await client.send('Input.dispatchKeyEvent',{type:'keyDown',key,code,...nativeKey});
      await client.send('Input.dispatchKeyEvent',{type:'keyUp',key,code,...nativeKey});
    };
    const clickMathText = async (scope,text) => {
      await evaluate(client, `(() => {const b=Array.from(document.querySelectorAll(${q(scope+' button')})).find(b=>b.textContent.trim()===${q(text)});if(!b)throw new Error('Math control missing: '+${q(text)});b.click();})()`);
    };
    const calculateMathQuestion = question => {
      const missing=question.match(/^\? × (\d+) = (\d+)$/);
      if(missing) return Number(missing[2])/Number(missing[1]);
      const divisor=question.match(/^(\d+) ÷ \? = (\d+)$/);
      if(divisor) return Number(divisor[1])/Number(divisor[2]);
      const tokens=question.split(' ');
      if(tokens.length<3||tokens.length%2!==1) throw new Error('Unexpected displayed math task: '+question);
      let result=Number(tokens[0]);
      for(let i=1;i<tokens.length;i+=2){const operand=Number(tokens[i+1]);switch(tokens[i]){case '+':result+=operand;break;case '-':result-=operand;break;case '×':result*=operand;break;case '÷':result/=operand;break;default:throw new Error('Unknown math operator');}}
      if(!Number.isInteger(result)||result<0)throw new Error('Invalid displayed math result: '+question);
      return result;
    };
    const mathDialog='dialog[open][aria-label="Kopfrechnen-Einstellungen"]';
    for(const [type,search,mode] of [
      ['kopfrechnen','Kopfrechentrainer','flash'],
      ['mathcards','Mathe-Karten','flash'],
      ['multitrainer','Multi-Trainer','tables'],
      ['mathchain','Rechenkette','chain'],
    ]) {
      await openAuditWidget(type,search);
      const frame='[data-widget-type="'+type+'"]', root=frame+' [data-mental-math-mode]';
      const state=`document.querySelector(${q(root)})`, task=`document.querySelector(${q(root+' [data-mental-math-question]')})`;
      // The fresh grade-three demo class defaults to multiplication; legacy aliases retain their own modes.
      const initialMode = type === 'kopfrechnen' ? 'tables' : mode;
      await waitFor(client,type+' opens its grade preset or migrated mode',`${state}?.dataset.mentalMathMode===${q(initialMode)}`);
      if (initialMode !== mode) {
        await clickMathText(root,'Blitzrechnen');
        await waitFor(client,'teacher can explicitly select flash arithmetic',`${state}?.dataset.mentalMathMode===${q(mode)}`);
      }
      await auditWidgetMinimum(type);
      await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client,type+' opens a native settings dialog',`Boolean(document.querySelector(${q(mathDialog)}))`);
      if(mode==='flash'){
        await clickMathText(mathDialog,type==='mathcards'?'ZR1000':'ZR20');
        // Exercise operation toggles without allowing an empty set.
        for(const op of ['+','-','×','÷']){
          const selected=await evaluate(client,`document.querySelector(${q(mathDialog+' [aria-label="Rechenart '+op+'"]')}).getAttribute('aria-pressed')==='true'`);
          if(selected !== (op==='+'))await clickSelector(client,mathDialog+' [aria-label="Rechenart '+op+'"]');
        }
      } else if(mode==='tables'){
        await clickMathText(mathDialog,'Kernaufgaben (2, 5, 10)');
        await clickMathText(mathDialog,'? × 4 = 24');
      } else {
        await clickMathText(mathDialog,'5');
        await clickMathText(mathDialog,'Anspruchsvoll');
        await clickMathText(mathDialog,'Zwischenschritte einblenden');
      }
      await waitFor(client,type+' settings do not overflow horizontally and have reachable 44px controls',`(() => {const d=document.querySelector(${q(mathDialog)}),r=d.getBoundingClientRect();return d.scrollWidth<=d.clientWidth+1&&r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight&&Array.from(d.querySelectorAll('button')).every(b=>b.getBoundingClientRect().height>=44);})()`);
      await pressAuditKey('Escape');
      await waitFor(client,type+' closes settings and returns focus',`!document.querySelector(${q(mathDialog)}) && document.activeElement?.matches(${q(frame+' button[aria-label$="Einstellungen öffnen"]')})`);
      const question=await evaluate(client,`${task}.dataset.mentalMathQuestion`), expected=calculateMathQuestion(question);
      if(!await evaluate(client,`${task}.textContent.replace(/\\s/g,'').includes(${q(question.replace(/\s/g,''))})`))throw new Error(type+' task instrumentation disagrees with the visible formula.');
      if(await evaluate(client,`Boolean(document.querySelector(${q(root+' [data-mental-math-answer]')}))`))throw new Error(type+' starts with its answer exposed.');
      await clickMathText(root,'Lösung aufdecken');
      await waitFor(client,type+' reveals independently calculated answer',`Number(document.querySelector(${q(root+' [data-mental-math-answer]')})?.textContent)===${expected}`);
      await clickMathText(root,'Lösung verbergen');
      await clickSelector(client,root+' [aria-label="Schüler-Modus"]');
      await waitFor(client,type+' presentation changes preserve the problem',`${task}.dataset.mentalMathQuestion===${q(question)} && ${state}.dataset.mentalMathPresentation==='student'`);
      const fits=`(() => {const el=${state},r=el.getBoundingClientRect();const f=${task}.getBoundingClientRect();return f.top>=el.firstElementChild.getBoundingClientRect().bottom-1&&f.bottom<=el.lastElementChild.getBoundingClientRect().top+1&&el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1&&Array.from(el.querySelectorAll('button,input')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1;});})()`;
      await waitFor(client,type+' student keypad and actions fit at the true minimum',fits);
      await setInputByLabel(client,'Ergebnis eingeben',String(expected+1));
      await clickMathText(root,'Prüfen');
      await waitFor(client,type+' wrong answer preserves task and hides solution',`${state}.dataset.mentalMathFeedback==='try_again' && ${task}.dataset.mentalMathQuestion===${q(question)} && !document.querySelector(${q(root+' [data-mental-math-answer]')})`);
      await waitFor(client,type+' retry feedback fits with the keypad',fits);
      await clickSelector(client,root+' [aria-label="Ergebnis löschen"]');
      for(const digit of String(expected))await clickMathText(root,digit);
      await clickMathText(root,'0');
      await clickSelector(client,root+' [aria-label="Letzte Ziffer löschen"]');
      await waitFor(client,type+' touchscreen keypad enters and deletes actual digits',`document.querySelector(${q(root+' input[aria-label="Ergebnis eingeben"]')}).value===${q(String(expected))}`);
      await evaluate(client,`document.querySelector(${q(root+' input')}).focus()`);
      await pressAuditKey('Enter');
      await waitFor(client,type+' keyboard checks the genuine result',`${state}.dataset.mentalMathFeedback==='correct' && Number(document.querySelector(${q(root+' [data-mental-math-answer]')})?.textContent)===${expected}`);
      await auditMenu(type,'Minimieren');
      await openAuditWidget(type,search);
      await waitFor(client,type+' task answer feedback and presentation survive restore',`${state}?.dataset.mentalMathFeedback==='correct' && ${state}.dataset.mentalMathPresentation==='student' && ${task}.dataset.mentalMathQuestion===${q(question)} && document.querySelector(${q(root+' input')}).value===${q(String(expected))}`);
      await waitFor(client,type+' correct feedback fits after restore',fits);
      await sleep(400);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'.png'));
      if(['mathcards','mathchain','multitrainer'].includes(type)){
        await setInputByLabel(client,'Ergebnis eingeben',String(expected+1));
        await waitFor(client,type+' editing a correct answer clears stale success',`${state}.dataset.mentalMathFeedback==='idle'&&!document.querySelector(${q(root+' [data-mental-math-answer]')})`);
        await auditMenu(type,'Widget schließen');await openAuditWidget(type,search);
        await waitFor(client,type+' close preserves exact task and unfinished answer',`${task}.dataset.mentalMathQuestion===${q(question)}&&document.querySelector(${q(root+' input')}).value===${q(String(expected+1))}`);
        await setInputByLabel(client,'Ergebnis eingeben',String(expected));await clickMathText(root,'Prüfen');
        await waitFor(client,type+' repaired answer is checked again',`${state}.dataset.mentalMathFeedback==='correct'`);
      }
      await clickMathText(root,'Weiter');
      await waitFor(client,type+' continue clears input feedback and answer',`${state}.dataset.mentalMathFeedback==='idle' && document.querySelector(${q(root+' input')}).value==='' && !document.querySelector(${q(root+' [data-mental-math-answer]')})`);
      // Every alias must also retain settings without changing the current task.
      const nextQuestion=await evaluate(client,`${task}.dataset.mentalMathQuestion`);
      await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
      const setting=mode==='flash'?(type==='mathcards'?'ZR1000':'ZR20'):mode==='tables'?'? × 4 = 24':'5';
      if(!await evaluate(client,`Array.from(document.querySelectorAll(${q(mathDialog+' button')})).some(b=>b.textContent.trim()===${q(setting)}&&b.getAttribute('aria-pressed')==='true')`))throw new Error(type+' loses its selected setting.');
      await clickSelector(client,mathDialog+' [aria-label="Kopfrechnen-Einstellungen schließen"]');
      await waitFor(client,type+' closing settings does not generate a new task',`!document.querySelector(${q(mathDialog)}) && ${task}.dataset.mentalMathQuestion===${q(nextQuestion)}`);
      if(mode==='tables') {
        for(const variant of ['24 ÷ 6 = ?','6 × 4 = ?']){
          await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
          await clickMathText(mathDialog,variant);
          await clickSelector(client,mathDialog+' [aria-label="Kopfrechnen-Einstellungen schließen"]');
          const answer=calculateMathQuestion(await evaluate(client,`${task}.dataset.mentalMathQuestion`));
          await setInputByLabel(client,'Ergebnis eingeben',String(answer));
          await clickMathText(root,'Prüfen');
          await waitFor(client,'table variant '+variant+' checks actual arithmetic',`${state}.dataset.mentalMathFeedback==='correct' && Number(document.querySelector(${q(root+' [data-mental-math-answer]')})?.textContent)===${answer}`);
        }
      }
      await auditMenu(type,'Widget schließen');
    }
    await openAuditWidget('sorting','Zahlensortierer');
    const sortingFrame='[data-widget-type="sorting"]',sortingRoot=sortingFrame+' [aria-label="Zahlensortierer"]';
    const sortingNumbers=`Array.from(document.querySelectorAll(${q(sortingRoot+' button[aria-label$=" wählen"]')})).map(b=>Number(b.textContent.trim().replace(',','.')))`;
    const sortingResult=`Array.from(document.querySelectorAll(${q(sortingRoot+' [aria-label="Bereits richtig sortierte Zahlen"] span')})).map(el=>el.textContent.trim())`;
    const sortingStatus=`document.querySelector(${q(sortingRoot+' [role="status"]')}).textContent`;
    await auditWidgetMinimum('sorting');
    await clickSelector(client,sortingFrame+' button[aria-label$="Einstellungen öffnen"]');
    await clickMathText(sortingRoot,'7 Zahlen');
    await clickMathText(sortingRoot,'Bestätigungston an');
    await clickMathText(sortingRoot,'Zahlenraum 1000');
    await clickMathText(sortingRoot,'Fertig');
    for(const [range,direction] of [['Zahlenraum 1000','asc'],['Dezimalzahlen 0–10','asc'],['Negative Zahlen −50 bis 50','desc']]){
      if(range!=='Zahlenraum 1000'){
        await clickSelector(client,sortingFrame+' button[aria-label$="Einstellungen öffnen"]');
        await clickMathText(sortingRoot,range);
        await clickMathText(sortingRoot,direction==='asc'?'Klein → groß':'Groß → klein');
        await clickMathText(sortingRoot,'Fertig');
      }
      await waitFor(client,'seven sorting numbers fit natively without inner scrolling',`(() => {const root=document.querySelector(${q(sortingRoot)}),r=root.getBoundingClientRect();return (${sortingNumbers}).length===7&&root.scrollWidth<=root.clientWidth+1&&root.scrollHeight<=root.clientHeight+1&&Array.from(root.querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
      const numbers=await evaluate(client,sortingNumbers),ordered=[...numbers].sort((a,b)=>direction==='asc'?a-b:b-a);
      if(new Set(numbers).size!==7)throw new Error('Sorting task contains duplicates.');
      const numberSelector=n=>sortingRoot+' [aria-label='+q(String(n).replace('.',',')+' wählen')+']';
      await clickSelector(client,numberSelector(ordered.at(-1)));
      await waitFor(client,'wrong sorting choice leaves every result slot empty',`(${sortingStatus}).includes(${q(direction==='asc'?'zu groß':'zu klein')}) && (${sortingResult}).every(text=>text==='·')`);
      await clickSelector(client,numberSelector(ordered[0]));
      await auditMenu('sorting','Minimieren');
      await openAuditWidget('sorting','Zahlensortierer');
      await waitFor(client,'sorting numbers and first correct step survive restore',`JSON.stringify(${sortingNumbers})===${q(JSON.stringify(numbers))} && (${sortingResult})[0]===${q(String(ordered[0]).replace('.',','))}`);
      for(const number of ordered.slice(1))await clickSelector(client,numberSelector(number));
      await waitFor(client,'sorting completes the genuine '+direction+' order',`(${sortingStatus}).includes('Geschafft!') && JSON.stringify(${sortingResult})===${q(JSON.stringify(ordered.map(n=>String(n).replace('.',','))))} && Array.from(document.querySelectorAll(${q(sortingRoot+' button[aria-label$=" wählen"]')})).every(b=>b.disabled)`);
      await sleep(400);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-sorting-'+direction+(range.includes('Dezimal')?'-decimal':'')+'.png'));
      await clickMathText(sortingRoot,'Neue Aufgabe');
      await waitFor(client,'new sorting task clears results and re-enables seven choices',`(${sortingResult}).every(text=>text==='·') && Array.from(document.querySelectorAll(${q(sortingRoot+' button[aria-label$=" wählen"]')})).every(b=>!b.disabled)`);
    }
    await clickSelector(client,sortingFrame+' button[aria-label$="Einstellungen öffnen"]');
    for(const label of ['7 Zahlen','Groß → klein','Negative Zahlen −50 bis 50'])if(!await evaluate(client,`Array.from(document.querySelectorAll(${q(sortingRoot+' button')})).some(b=>b.textContent.trim()===${q(label)}&&b.getAttribute('aria-pressed')==='true')`))throw new Error('Sorting loses setting '+label);
    if(!await evaluate(client,`Array.from(document.querySelectorAll(${q(sortingRoot+' button')})).some(b=>b.textContent.trim()==='Bestätigungston aus'&&b.getAttribute('aria-pressed')==='false')`))throw new Error('Sorting loses disabled audio setting.');
    await clickMathText(sortingRoot,'Fertig');
    await auditMenu('sorting','Widget schließen');
    console.log('✓ Five math widgets: independently calculated answers, wrong/correct input, real keypad and keyboard, native minimum layouts/settings, restore and continue; sorting seven integers/decimals/negative numbers in both directions.');

    // Five German widgets: edit real lists/tasks, then exercise their actual lesson workflows.
    const languageFits = root => `(() => {const el=document.querySelector(${q(root)}),r=el.getBoundingClientRect();return el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1&&Array.from(el.querySelectorAll('button,input,[role="button"],[data-abc-word]')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1&&(b.disabled||b.contains(document.elementFromPoint(t.x+t.width/2,t.y+t.height/2)));});})()`;
    const listDialog='dialog[open][aria-label="Lernwortliste verwalten"]';
    for(const [type,search,initialMode] of [['vocabulary','Lernwörter-Studio','cards'],['spellingdetective','Rechtschreib-Detektiv','spelling'],['abcorder','ABC-Sortierer','alphabet']]){
      await openAuditWidget(type,search);
      const frame='[data-widget-type="'+type+'"]',root=frame+' [data-learning-word-mode]',state=`document.querySelector(${q(root)})`;
      await waitFor(client,type+' opens the right learning mode',`${state}?.dataset.learningWordMode===${q(initialMode)}`);
      await auditWidgetMinimum(type);
      await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client,type+' opens the native list editor',`Boolean(document.querySelector(${q(listDialog)}))`);
      // Only seeded CI data is changed. Replace the sample words with a known teacher list.
      await evaluate(client,`(() => {const dialog=document.querySelector(${q(listDialog)});for(const b of Array.from(dialog.querySelectorAll('button[aria-label$=" löschen"]')))b.click();})()`);
      await waitFor(client,type+' deletes the sample word list',`document.querySelectorAll(${q(listDialog+' [data-managed-word]')}).length===0`);
      await clickMathText(listDialog,'Import (Liste / Komma)');
      const words=['Sommer','Apfel','Zebra','Biene','Hase','Katze','Wasser'];
      await setInputByLabel(client,'Lernwörter importieren',words.concat('Sommer').join('\n'));
      await clickMathText(listDialog,'Wörter importieren');
      await waitFor(client,type+' imports seven words and skips a duplicate',`document.querySelectorAll(${q(listDialog+' [data-managed-word]')}).length===7 && document.querySelector(${q(listDialog)}).textContent.includes('Dublette')`);
      await clickSelector(client,listDialog+' [aria-label="Wort Zebra bearbeiten"]');
      await setInputByLabel(client,'Lernwort bearbeiten','Ziege');
      await clickSelector(client,listDialog+' [aria-label="Wortänderung speichern"]');
      await waitFor(client,type+' edits the real word rather than adding another',`document.querySelectorAll(${q(listDialog+' [data-managed-word]')}).length===7 && Boolean(document.querySelector(${q(listDialog+' [data-managed-word="Ziege"]')})) && !document.querySelector(${q(listDialog+' [data-managed-word="Zebra"]')})`);
      await clickSelector(client,listDialog+' [aria-label="Wort Ziege löschen"]');
      await setInputByLabel(client,'Neues Lernwort','Blume');
      await clickMathText(listDialog,'Hinzufügen');
      await waitFor(client,type+' adds a single replacement word',`document.querySelectorAll(${q(listDialog+' [data-managed-word]')}).length===7 && Boolean(document.querySelector(${q(listDialog+' [data-managed-word="Blume"]')}))`);
      await pressAuditKey('Escape');
      await waitFor(client,type+' closes list editor with focus on its gear',`!document.querySelector(${q(listDialog)}) && document.activeElement?.matches(${q(frame+' .cockpit-widget-settings-trigger')})`);
      await clickSelector(client,root+' #mode-btn-cards');
      await waitFor(client,type+' shows the first actual teacher word',`document.querySelector(${q(root+' [data-learning-word-visible]')})?.textContent.trim()==='Sommer' && ${state}.dataset.learningWordCount==='7'`);
      await waitFor(client,type+' card controls fit at the dragged minimum',languageFits(root));
      await evaluate(client,`document.querySelector(${q(root+' [role="button"]')}).focus()`);
      await pressAuditKey(' ','Space');
      await waitFor(client,type+' Space covers the card exactly once',`${state}.dataset.learningWordCovered==='true' && !document.querySelector(${q(root+' [data-learning-word-visible]')})`);
      await pressAuditKey(' ','Space');
      await waitFor(client,type+' Space reveals the same card',`${state}.dataset.learningWordCovered==='false' && document.querySelector(${q(root+' [data-learning-word-visible]')})?.textContent.trim()==='Sommer'`);
      await evaluate(client,`${state}.focus()`);
      await pressAuditKey('ArrowRight');
      await waitFor(client,type+' keyboard advances exactly one word',`${state}.dataset.learningWordIndex==='1' && document.querySelector(${q(root+' [data-learning-word-visible]')})?.textContent.trim()==='Apfel'`);
      await clickSelector(client,root+' #cards-btn-prev');
      await clickSelector(client,root+' #cards-btn-prev');
      await waitFor(client,type+' previous wraps to the last teacher word',`${state}.dataset.learningWordIndex==='6' && document.querySelector(${q(root+' [data-learning-word-visible]')})?.textContent.trim()==='Blume'`);
      await clickSelector(client,root+' #cards-btn-next');
      await clickSelector(client,root+' #mode-btn-spelling');
      await clickMathText(root,'Doppel-Konsonant');
      await clickSelector(client,root+' [aria-label="Buchstabe 3: m"]');
      await clickSelector(client,root+' [aria-label="Buchstabe 4: m"]');
      await waitFor(client,type+' marks both actual double consonants',`document.querySelectorAll(${q(root+' [data-word-highlight="doppelkonsonant"]')}).length===2`);
      await waitFor(client,type+' spelling letters categories and marked range all fit',languageFits(root));
      await auditMenu(type,'Minimieren');
      await openAuditWidget(type,search);
      await waitFor(client,type+' spelling word list and highlights survive restore',`${state}?.dataset.learningWordMode==='spelling' && ${state}.dataset.learningWordCount==='7' && document.querySelectorAll(${q(root+' [data-word-highlight="doppelkonsonant"]')}).length===2`);
      await waitFor(client,type+' spelling controls fit after restore',languageFits(root));
      await sleep(400);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'-spelling.png'));
      await clickSelector(client,root+' #mode-btn-alphabet');
      await waitFor(client,type+' ABC list has multiple native pages',`!document.querySelector(${q(root+' [aria-label="Nächste ABC-Seite"]')}).disabled`);
      await clickSelector(client,root+' [aria-label="Wort Apfel nach oben verschieben"]');
      await waitFor(client,type+' ABC move changes the genuine word order',`document.querySelector(${q(root+' [data-abc-word]')})?.dataset.abcWord==='Apfel'`);
      await clickMathText(root,'Automatisch sortieren (de-AT)');
      const expectedWords=['Sommer','Apfel','Biene','Hase','Katze','Wasser','Blume'].sort((a,b)=>a.localeCompare(b,'de-AT'));
      const allWords=[];
      for(let page=0;page<10;page++){
        await waitFor(client,type+' ABC page '+page+' fits without a scroll pane',languageFits(root));
        allWords.push(...await evaluate(client,`Array.from(document.querySelectorAll(${q(root+' [data-abc-word]')})).map(el=>el.dataset.abcWord)`));
        if(await evaluate(client,`document.querySelector(${q(root+' [aria-label="Nächste ABC-Seite"]')}).disabled`))break;
        await clickSelector(client,root+' [aria-label="Nächste ABC-Seite"]');
      }
      if(JSON.stringify(allWords)!==JSON.stringify(expectedWords))throw new Error(type+' ABC pages lose or misorder teacher words: '+JSON.stringify(allWords));
      await waitFor(client,type+' last ABC word cannot move down',`document.querySelector(${q(root+' [aria-label="Wort Wasser nach unten verschieben"]')}).disabled`);
      await sleep(400);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'-abc.png'));
      await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client,type+' word editor retains the actual seven-word list',`document.querySelectorAll(${q(listDialog+' [data-managed-word]')}).length===7`);
      await clickSelector(client,listDialog+' [aria-label="Lernwortliste schließen"]');
      await auditMenu(type,'Widget schließen');
    }
    const workshopDialog='dialog[open][aria-label="Wörter und Sätze bearbeiten"]';
    for(const [type,search,label,mode,target,parts] of [
      ['wortsatzwerkstatt','wortsatzwerkstatt','Wort- & Satzwerkstatt','word','SOMMER',['SOM','MER']],
      ['wordbuilder','Wort-Baukasten','Wort-Baukasten','word','SOMMER',['SOM','MER']],
      ['scrambler','scrambler','Wort- & Satzwerkstatt','sentence','Wir lesen heute im Garten.',['Wir','lesen','heute','im','Garten.']],
      ['compoundsplit','Zusammengesetzte Wörter','Zusammengesetzte Wörter','compound','Schultasche',['Schul','tasche']],
      ['sentencebuilding','Satzbau','Satzbau','sentence','Wir lesen heute im Garten.',['Wir','lesen','heute','im','Garten.']],
    ]){
      await openAuditWidget(type,search,label);
      const frame='[data-widget-type="'+type+'"]',root=frame+' [data-language-workshop-mode]',state=`document.querySelector(${q(root)})`;
      if (type === 'wortsatzwerkstatt' && await evaluate(client, `Boolean(document.querySelector(${q(frame+' [data-reading-mode]')}))`)) {
        await clickMathText(frame, 'Alle Übungen');
      }
      const cards=`Array.from(document.querySelectorAll(${q(root+' button[id^="card-item-"]')})).map(b=>b.querySelector('span').textContent)`;
      await waitFor(client,type+' starts its migrated task mode',`${state}?.dataset.languageWorkshopMode===${q(mode)}`);
      await auditWidgetMinimum(type);
      await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client,type+' gear opens its native task editor',`Boolean(document.querySelector(${q(workshopDialog)}))`);
      if(mode==='word'){
        await setInputByLabel(client,'Zielwort',target);
        await setInputByLabel(client,'Wortbausteine','SON-MER');
        await clickMathText(workshopDialog,'Hinzufügen');
        await waitFor(client,'impossible word parts are rejected in the real editor',`document.querySelector(${q(workshopDialog+' [role="alert"]')})?.textContent.includes('genau das Zielwort')`);
        await setInputByLabel(client,'Wortbausteine',parts.join('|'));
      }else if(mode==='compound'){
        await setInputByLabel(client,'Zusammengesetztes Wort',target);
        await setInputByLabel(client,'Wortbestandteile','Schuh|tasche');
        await clickMathText(workshopDialog,'Hinzufügen');
        await waitFor(client,'impossible compound parts are rejected in the real editor',`document.querySelector(${q(workshopDialog+' [role="alert"]')})?.textContent.includes('zusammengesetzte Wort')`);
        await setInputByLabel(client,'Wortbestandteile',parts.join('|'));
      }else await setInputByLabel(client,'Vollständiger Satz',target);
      await clickMathText(workshopDialog,'Hinzufügen');
      await waitFor(client,type+' accepts the corrected teacher task',`!document.querySelector(${q(workshopDialog+' [role="alert"]')}) && Array.from(document.querySelectorAll(${q(workshopDialog+' input')})).every(input=>input.value==='')`);
      await pressAuditKey('Escape');
      await waitFor(client,type+' Escape closes editor and returns gear focus',`!document.querySelector(${q(workshopDialog)}) && document.activeElement?.matches(${q(frame+' .cockpit-widget-settings-trigger')})`);
      await clickSelector(client,root+' #btn-prev-task'); // Wrap from the first preset to the new teacher task.
      await waitFor(client,type+' actual cards contain the teacher task',`JSON.stringify((${cards}).slice().sort())===${q(JSON.stringify(parts.slice().sort()))}`);
      const orderCards=async desired=>{
        for(let destination=0;destination<desired.length;destination++){
          let values=await evaluate(client,cards),position=values.indexOf(desired[destination],destination);
          if(position<0)throw new Error('Teacher card missing: '+desired[destination]);
          if(position===destination)continue;
          await clickSelector(client,root+' #card-item-'+position);
          while(position>destination){await clickSelector(client,root+' #btn-move-left');position--;}
        }
      };
      await orderCards(parts.slice().reverse());
      await clickSelector(client,root+' #btn-check');
      await waitFor(client,type+' wrong real arrangement is not accepted',`Boolean(document.querySelector(${q(root+' #feedback-incorrect')}))`);
      await waitFor(client,type+' wrong arrangement and all controls fit at minimum',languageFits(root));
      await orderCards(parts);
      await clickSelector(client,root+' #btn-check');
      await waitFor(client,type+' manually ordered teacher task checks correctly',`Boolean(document.querySelector(${q(root+' #feedback-correct')})) && JSON.stringify(${cards})===${q(JSON.stringify(parts))}`);
      // Genuine local keyboard move must not be intercepted by another widget.
      await clickSelector(client,root+' #card-item-1');
      await evaluate(client,`${state}.focus()`);
      await pressAuditKey('ArrowLeft');
      await waitFor(client,type+' focused keyboard moves the selected card once',`(${cards})[0]===${q(parts[1])}`);
      await clickSelector(client,root+' #btn-show-solution');
      await waitFor(client,type+' visible solution restores the genuine teacher order',`JSON.stringify(${cards})===${q(JSON.stringify(parts))} && Boolean(document.querySelector(${q(root+' #feedback-correct')}))`);
      if(mode==='word')await clickSelector(client,root+' #btn-toggle-cover');
      if(mode==='compound')await clickSelector(client,root+' #btn-toggle-compound-split');
      await auditMenu(type,'Minimieren');
      await openAuditWidget(type,search,label);
      await waitFor(client,type+' task mode cards and success survive restore',`${state}?.dataset.languageWorkshopMode===${q(mode)} && JSON.stringify(${cards})===${q(JSON.stringify(parts))} && Boolean(document.querySelector(${q(root+' #feedback-correct')}))`);
      if(mode==='word'&&!await evaluate(client,`document.querySelector(${q(root+' #btn-toggle-cover')}).textContent.includes('Aufdecken')`))throw new Error('Word cover state is lost.');
      if(mode==='compound'&&!await evaluate(client,`document.querySelector(${q(root+' #btn-toggle-compound-split')}).textContent.includes('Zusammenfügen')`))throw new Error('Compound separation state is lost.');
      await waitFor(client,type+' solution and controls fit after restore',languageFits(root));
      await auditMenu(type,'Widget schließen');await openAuditWidget(type,search,label);await waitFor(client,type+' actual success survives complete close',`${state}?.dataset.languageWorkshopMode===${q(mode)} && JSON.stringify(${cards})===${q(JSON.stringify(parts))} && Boolean(document.querySelector(${q(root+' #feedback-correct')}))`);
      await sleep(400);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'.png'));
      await clickSelector(client,root+' #btn-next-task');
      await waitFor(client,type+' next task clears previous feedback',`!document.querySelector(${q(root+' #feedback-correct')}) && !document.querySelector(${q(root+' #feedback-incorrect')})`);
      await auditMenu(type,'Widget schließen');
    }
    console.log('✓ Five German widgets: native editors/gear/focus, seven teacher words with import/edit/delete, card Space and navigation, spelling ranges, complete ABC pages, real word/sentence/compound tasks, wrong/correct order, keyboard/solution and restore at exact minimum sizes.');

    // Five further German widgets: solve the visible game, rather than seeding lifecycle answers.
    const wordplayScreens = async type => { await waitFor(client,type+' all native lesson controls fit',languageFits('[data-widget-type="'+type+'"] [data-wordplay-root]')); await sleep(400);await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'.png')); };
    await openAuditWidget('wordchain','Wortketten-Spiel');
    await auditWidgetMinimum('wordchain');
    const chainRoot='[data-widget-type="wordchain"] [data-wordchain-count]';
    await evaluate(client,`document.querySelector(${q(chainRoot)}).dataset.wordplayRoot=''`);
    await setInputByLabel(client,'Nächstes Kettenwort','Maus');
    await clickMathText(chainRoot,'Senden');
    await waitFor(client,'wordchain rejects an incorrect first letter',`document.querySelector(${q(chainRoot+' [role="status"]')})?.textContent.includes("'R'") && document.querySelector(${q(chainRoot)}).dataset.wordchainCount==='4'`);
    await clickMathText(chainRoot,'💡 Tipp');
    await waitFor(client,'wordchain offers real R word hints',`Array.from(document.querySelectorAll(${q(chainRoot+' button')})).some(b=>b.textContent.trim().startsWith('Robbe')||b.textContent.trim().startsWith('Rakete')||b.textContent.trim().startsWith('Regen')||b.textContent.trim().startsWith('Ring')||b.textContent.trim().startsWith('Rad'))`);
    const appended=['Robbe','Ente','Eis','Sonne','Erde','Eimer','Rad','Dach','Hund','Dino','Opa','Ast','Tanne'];
    for(const word of appended){await setInputByLabel(client,'Nächstes Kettenwort',word);await clickMathText(chainRoot,'Senden');}
    await waitFor(client,'wordchain stores seventeen actual chain words',`document.querySelector(${q(chainRoot)}).dataset.wordchainCount==='17'`);
    await setInputByLabel(client,'Nächstes Kettenwort','Esel');await clickMathText(chainRoot,'Senden');
    await waitFor(client,'wordchain rejects a duplicate',`document.querySelector(${q(chainRoot+' [role="status"]')})?.textContent.includes('bereits verwendet') && document.querySelector(${q(chainRoot)}).dataset.wordchainCount==='17'`);
    await clickMathText(chainRoot,'Zurück ⬅️');
    await waitFor(client,'wordchain removes precisely its last word',`document.querySelector(${q(chainRoot)}).dataset.wordchainCount==='16' && document.querySelector(${q(chainRoot)}).dataset.wordchainLetter==='T'`);
    while(!await evaluate(client,`document.querySelector(${q(chainRoot+' [aria-label="Vorherige Kettenseite"]')}).disabled`))await clickSelector(client,chainRoot+' [aria-label="Vorherige Kettenseite"]');
    const chainWords=[];
    for(let page=0;page<10;page++){await waitFor(client,'wordchain page '+page+' remains readable',languageFits(chainRoot));chainWords.push(...await evaluate(client,`Array.from(document.querySelectorAll(${q(chainRoot+' [data-chain-word]')})).map(b=>b.dataset.chainWord)`));if(await evaluate(client,`document.querySelector(${q(chainRoot+' [aria-label="Nächste Kettenseite"]')}).disabled`))break;await clickSelector(client,chainRoot+' [aria-label="Nächste Kettenseite"]');}
    if(JSON.stringify(chainWords)!==JSON.stringify(['Esel','Löwe','Elefant','Tiger',...appended.slice(0,-1)]))throw Error('Wortketten pages lost real words');
    await setInputByLabel(client,'Nächstes Kettenwort','Tanne');
    await auditMenu('wordchain','Minimieren');await openAuditWidget('wordchain','Wortketten-Spiel');
    await waitFor(client,'wordchain restores chain and draft',`document.querySelector(${q(chainRoot)}).dataset.wordchainCount==='16' && document.querySelector(${q(chainRoot+' input')}).value==='Tanne'`);
    await evaluate(client,`document.querySelector(${q(chainRoot)}).dataset.wordplayRoot=''`);await wordplayScreens('wordchain');await auditMenu('wordchain','Widget schließen');

    await openAuditWidget('wordgrid','Buchstaben-Suchgitter');await auditWidgetMinimum('wordgrid');
    const gridRoot='[data-widget-type="wordgrid"] [data-wordgrid-difficulty]';
    for(const [difficulty,label,count,size] of [['easy','Leicht (5×5)',3,5],['medium','Mittel (6×6)',4,6],['hard','Schwer (9×9)',5,9]]){
      await clickMathText(gridRoot,label);
      await waitFor(client,'wordgrid '+difficulty+' has the expected genuine grid',`document.querySelectorAll(${q(gridRoot+' [data-grid-cell]')}).length===${size*size} && document.querySelector(${q(gridRoot)}).dataset.wordgridDifficulty===${q(difficulty)}`);
      await clickSelector(client,gridRoot+' [data-grid-cell="0-0"]');
      await evaluate(client,`Array.from(document.querySelectorAll(${q(gridRoot+' button')})).find(b=>b.textContent.startsWith('Wort prüfen')).click()`);
      await waitFor(client,'wordgrid rejects a single unrelated letter',`document.querySelector(${q(gridRoot)}).dataset.wordgridStars==='0' && document.querySelector(${q(gridRoot+' [role="status"]')}).textContent.includes('Kein passendes Wort')`);
      const targets=await evaluate(client,`Array.from(document.querySelectorAll(${q(gridRoot+' [data-grid-target]')})).map(b=>b.dataset.gridTarget)`);
      if(targets.length!==count)throw Error('Unexpected target count');
      for(const word of targets){
        const path=await evaluate(client,`(() => {const cells=Array.from(document.querySelectorAll(${q(gridRoot+' [data-grid-cell]')})),map=new Map(cells.map(b=>[b.dataset.gridCell,b.textContent.trim()]));for(let r=0;r<${size};r++)for(let c=0;c<${size};c++)for(const [dr,dc] of [[0,1],[1,0]]){const keys=Array.from({length:${word.length}},(_,i)=>(r+i*dr)+'-'+(c+i*dc));if(keys.map(k=>map.get(k)||'').join('')===${q(word)})return keys;}return null;})()`);
        if(!path)throw Error('Impossible requested word: '+word);
        for(const key of path)await clickSelector(client,gridRoot+' [data-grid-cell="'+key+'"]');
        await evaluate(client,`Array.from(document.querySelectorAll(${q(gridRoot+' button')})).find(b=>b.textContent.startsWith('Wort prüfen')).click()`);
        await waitFor(client,'wordgrid actually accepts '+word,`document.querySelector(${q(gridRoot+' [data-grid-target="'+word+'"]')}).dataset.gridFound==='true'`);
      }
      await waitFor(client,'wordgrid '+difficulty+' completes all requested words',`document.querySelector(${q(gridRoot)}).dataset.wordgridStars===${q(String(count))} && document.querySelector(${q(gridRoot+' [role="status"]')}).textContent.includes('alle Wörter')`);
      await waitFor(client,'wordgrid '+difficulty+' all letters and controls fit',languageFits(gridRoot));
    }
    const gridSnapshot=await evaluate(client,`Array.from(document.querySelectorAll(${q(gridRoot+' [data-grid-cell]')})).map(b=>b.textContent).join('')`);
    await auditMenu('wordgrid','Minimieren');await openAuditWidget('wordgrid','Buchstaben-Suchgitter');
    await waitFor(client,'wordgrid restores the exact solved hard grid and stars',`document.querySelector(${q(gridRoot)}).dataset.wordgridDifficulty==='hard' && document.querySelector(${q(gridRoot)}).dataset.wordgridStars==='5' && Array.from(document.querySelectorAll(${q(gridRoot+' [data-grid-cell]')})).map(b=>b.textContent).join('')===${q(gridSnapshot)}`);
    await evaluate(client,`document.querySelector(${q(gridRoot)}).dataset.wordplayRoot=''`);await wordplayScreens('wordgrid');await auditMenu('wordgrid','Widget schließen');

    await openAuditWidget('wordscramble','Wort-Salat');await auditWidgetMinimum('wordscramble');
    const saladRoot='[data-widget-type="wordscramble"] [data-wordscramble-difficulty]';
    await clickMathText(saladRoot,'Experte');
    await waitFor(client,'word salad expert loads its eleven-letter first task',`document.querySelector(${q(saladRoot)}).dataset.wordscrambleDifficulty==='expert' && document.querySelectorAll(${q(saladRoot+' [data-scramble-letter]')}).length===11`);
    const chooseSaladLetter=async char=>{await evaluate(client,`Array.from(document.querySelectorAll(${q(saladRoot+' [data-scramble-letter]')})).find(b=>!b.disabled&&b.textContent.trim()===${q(char)}).click()`);};
    await chooseSaladLetter('A');await chooseSaladLetter('H');
    await waitFor(client,'word salad does not accept a wrong prefix',`document.querySelector(${q(saladRoot)}).dataset.wordscrambleSolved==='false' && document.querySelector(${q(saladRoot)}).dataset.wordscrambleScore==='0'`);
    await clickMathText(saladRoot,'Tipp 💡');
    await waitFor(client,'word salad hint reuses a misplaced selected letter',`Array.from(document.querySelectorAll(${q(saladRoot+' [data-scramble-slot]')})).map(b=>b.textContent.trim()).join('')==='H'`);
    await clickMathText(saladRoot,'Tipp 💡');
    await waitFor(client,'word salad second hint adds the next real letter',`Array.from(document.querySelectorAll(${q(saladRoot+' [data-scramble-slot]')})).map(b=>b.textContent.trim()).join('')==='HA'`);
    for(const char of 'USAUFGABE')await chooseSaladLetter(char);
    await waitFor(client,'word salad scores the real solved expert word exactly once',`document.querySelector(${q(saladRoot)}).dataset.wordscrambleSolved==='true' && document.querySelector(${q(saladRoot)}).dataset.wordscrambleScore==='1'`);
    await auditMenu('wordscramble','Minimieren');await openAuditWidget('wordscramble','Wort-Salat');
    await waitFor(client,'word salad restores solution without scoring it twice',`document.querySelector(${q(saladRoot)}).dataset.wordscrambleSolved==='true' && document.querySelector(${q(saladRoot)}).dataset.wordscrambleScore==='1'`);
    await evaluate(client,`document.querySelector(${q(saladRoot)}).dataset.wordplayRoot=''`);await wordplayScreens('wordscramble');
    await clickMathText(saladRoot,'Nächstes Wort ➔');await waitFor(client,'word salad next task clears the previous answer',`document.querySelector(${q(saladRoot)}).dataset.wordscrambleIndex==='1' && document.querySelector(${q(saladRoot)}).dataset.wordscrambleSolved==='false'`);await auditMenu('wordscramble','Widget schließen');

    await openAuditWidget('secretcode','Geheimsprachen-Box');await auditWidgetMinimum('secretcode');
    const codeRoot='[data-widget-type="secretcode"] [data-secretcode-method]';
    await setInputByLabel(client,'Klartext','XYZ ABC!');await setInputByLabel(client,'Caesar-Verschiebung','10');
    await waitFor(client,'Caesar encryption wraps Z to A correctly',`document.querySelector(${q(codeRoot+' output')}).textContent.trim()==='HIJ KLM!'`);
    await clickMathText(codeRoot,'ROT13');
    await waitFor(client,'ROT13 displays the independently calculated code',`document.querySelector(${q(codeRoot+' output')}).textContent.trim()==='KLM NOP!'`);
    await setInputByLabel(client,'Klartext','KLM NOP!');await waitFor(client,'ROT13 decrypts the same message',`document.querySelector(${q(codeRoot+' output')}).textContent.trim()==='XYZ ABC!'`);
    await auditMenu('secretcode','Minimieren');await openAuditWidget('secretcode','Geheimsprachen-Box');
    await waitFor(client,'secret code restores method text and encoded result',`document.querySelector(${q(codeRoot)}).dataset.secretcodeMethod==='rot13' && document.querySelector(${q(codeRoot+' input')}).value==='KLM NOP!' && document.querySelector(${q(codeRoot+' output')}).textContent.trim()==='XYZ ABC!'`);
    await evaluate(client,`document.querySelector(${q(codeRoot)}).dataset.wordplayRoot=''`);await wordplayScreens('secretcode');await auditMenu('secretcode','Widget schließen');

    await openAuditWidget('storyemojis','Story-Emojis');await auditWidgetMinimum('storyemojis');
    const storyRoot='[data-widget-type="storyemojis"] [id^="storyemojis-widget-"]',storyDialog='dialog[open][aria-label="Story-Emojis Einstellungen"]';
    await clickSelector(client,'[data-widget-type="storyemojis"] .cockpit-widget-settings-trigger');
    await waitFor(client,'Story Emojis gear opens the native editor',`Boolean(document.querySelector(${q(storyDialog)}))`);
    await clickSelector(client,storyDialog+' #storyemojis-popover-count-6');
    await setInputByLabel(client,'Oder eigener Arbeitsauftrag:','Erzähle eine Geschichte über Freundschaft.');await clickMathText(storyDialog,'Setzen');
    await clickSelector(client,storyDialog+' #storyemojis-toggle-labels-btn');
    await pressAuditKey('Escape');
    await waitFor(client,'Story Emojis editor closes and returns gear focus',`!document.querySelector(${q(storyDialog)}) && document.activeElement?.matches('[data-widget-type="storyemojis"] .cockpit-widget-settings-trigger')`);
    await waitFor(client,'Story Emojis displays six impulses and the teacher prompt',`document.querySelectorAll(${q(storyRoot+' [data-story-emoji-id]')}).length===6 && document.querySelector(${q(storyRoot)}).textContent.includes('Erzähle eine Geschichte über Freundschaft.')`);
    const firstStoryId=await evaluate(client,`document.querySelector(${q(storyRoot+' #storyemojis-card-0')}).dataset.storyEmojiId`);
    await clickSelector(client,storyRoot+' #storyemojis-lock-toggle-0');await clickSelector(client,storyRoot+' #storyemojis-roll-new-button');
    await waitFor(client,'Story Emojis locked picture survives a new story',`document.querySelector(${q(storyRoot+' #storyemojis-card-0')}).dataset.storyEmojiId===${q(firstStoryId)} && document.querySelector(${q(storyRoot+' #storyemojis-card-0')}).dataset.storyLocked==='true'`);
    await clickSelector(client,storyRoot+' #storyemojis-move-right-0');
    await waitFor(client,'Story Emojis moves the real locked picture one position',`document.querySelector(${q(storyRoot+' #storyemojis-card-1')}).dataset.storyEmojiId===${q(firstStoryId)} && document.querySelector(${q(storyRoot+' #storyemojis-card-1')}).dataset.storyLocked==='true'`);
    const secondStoryId=await evaluate(client,`document.querySelector(${q(storyRoot+' #storyemojis-card-0')}).dataset.storyEmojiId`);
    await clickSelector(client,storyRoot+' #storyemojis-reroll-item-0');
    await waitFor(client,'Story Emojis replaces only the requested unlocked picture',`document.querySelector(${q(storyRoot+' #storyemojis-card-0')}).dataset.storyEmojiId!==${q(secondStoryId)} && document.querySelector(${q(storyRoot+' #storyemojis-card-1')}).dataset.storyEmojiId===${q(firstStoryId)}`);
    const storySnapshot=await evaluate(client,`Array.from(document.querySelectorAll(${q(storyRoot+' [data-story-emoji-id]')})).map(b=>[b.dataset.storyEmojiId,b.dataset.storyLocked])`);
    await auditMenu('storyemojis','Minimieren');await openAuditWidget('storyemojis','Story-Emojis');
    await waitFor(client,'Story Emojis restores exact picture order locks and teacher prompt',`JSON.stringify(Array.from(document.querySelectorAll(${q(storyRoot+' [data-story-emoji-id]')})).map(b=>[b.dataset.storyEmojiId,b.dataset.storyLocked]))===${q(JSON.stringify(storySnapshot))} && document.querySelector(${q(storyRoot)}).textContent.includes('Erzähle eine Geschichte über Freundschaft.')`);
    await evaluate(client,`document.querySelector(${q(storyRoot)}).dataset.wordplayRoot=''`);await wordplayScreens('storyemojis');await auditMenu('storyemojis','Widget schließen');
    // Next five German catalog entries: aliases above plus three distinct lesson tools.
    await openAuditWidget('wordexplorer','Wort-Analysator');await auditWidgetMinimum('wordexplorer');
    const explorerRoot='[data-widget-type="wordexplorer"] [data-wordplay-root]';
    for(const [word,count,capital] of [['Schule',2,'Ja (Groß)'],['feiern',2,'Nein (Klein)'],['Äpfel',2,'Ja (Groß)'],['',0,'Nein (Klein)']]){
      await setInputByLabel(client,'Wort untersuchen',word);
      await waitFor(client,'word explorer analyzes '+word,`document.querySelector(${q(explorerRoot)}).dataset.wordexplorerWord===${q(word)} && document.querySelector('[aria-label="Silbenzahl korrigieren"]').value===${q(String(count))} && document.querySelector(${q(explorerRoot)}).textContent.includes(${q(capital)})`);
    }
    const longWord='Donaudampfschifffahrtsgesellschaft';
    await setInputByLabel(client,'Wort untersuchen',longWord);
    await setInputByLabel(client,'Silbenzahl korrigieren','9');
    await waitFor(client,'word explorer shows uncertainty and corrected count',`document.querySelector(${q(explorerRoot)}).textContent.includes('Schätzung') && !document.querySelector(${q(explorerRoot)}).textContent.includes('Nomen?') && document.querySelector('[aria-label="Silbenzahl korrigieren"]').value==='9'`);
    await wordplayScreens('wordexplorer');
    await auditMenu('wordexplorer','Minimieren');await openAuditWidget('wordexplorer','Wort-Analysator');
    await waitFor(client,'word explorer restores exact casing and teacher correction',`document.querySelector('[aria-label="Wort untersuchen"]').value===${q(longWord)} && document.querySelector('[aria-label="Silbenzahl korrigieren"]').value==='9'`);
    await auditMenu('wordexplorer','Widget schließen');

    await openAuditWidget('rhymemachine','Reim-Maschine');await auditWidgetMinimum('rhymemachine');
    const rhymeRoot='[data-widget-type="rhymemachine"] [data-wordplay-root]';
    await waitFor(client,'rhyme round is ready',`document.querySelectorAll(${q(rhymeRoot+' [data-rhyme-choice]')}).length===4 && !Array.from(document.querySelectorAll(${q(rhymeRoot+' button')})).find(b=>b.textContent.includes('Drehen!')).disabled`);
    const controlledRandom = async (value,action) => {
      await evaluate(client,`window.klassioAuditRandom=Math.random;Math.random=()=>${value}`);
      try {await action();} finally {await evaluate(client,'Math.random=window.klassioAuditRandom;delete window.klassioAuditRandom');}
    };
    for(const [index,base,right,wrong] of [[0,'Maus','Haus','Katze'],[5,'Hand','Sand','Wolke'],[2,'Katze','Tatze','Mund']]){
      await controlledRandom((index+0.1)/20,async()=>{
        await clickMathText(rhymeRoot,'🎰 Drehen!');
        await waitFor(client,'real rhyme round '+base,`document.querySelector(${q(rhymeRoot)}).dataset.rhymeBase===${q(base)} && document.querySelectorAll(${q(rhymeRoot+' [data-rhyme-choice]')}).length===4 && !Array.from(document.querySelectorAll(${q(rhymeRoot+' button')})).find(b=>b.textContent.includes('Drehen!')).disabled`);
      });
      await clickSelector(client,rhymeRoot+' [data-rhyme-choice="'+wrong+'"]');
      await waitFor(client,'rhyme wrong answer remains correctable',`document.querySelector(${q(rhymeRoot+' [role="status"]')}).textContent.includes('Daneben')`);
      await clickSelector(client,rhymeRoot+' [data-rhyme-choice="'+right+'"]');
      await waitFor(client,'rhyme real answer accepted',`document.querySelector(${q(rhymeRoot+' [role="status"]')}).textContent.includes('Absolut richtig')`);
    }
    const rhymeSnapshot=await evaluate(client,`document.querySelector(${q(rhymeRoot)}).innerText`);
    await wordplayScreens('rhymemachine');await auditMenu('rhymemachine','Minimieren');await openAuditWidget('rhymemachine','Reim-Maschine');
    await sleep(1000);
    await waitFor(client,'rhyme restores exact round choices and solved feedback',`document.querySelector(${q(rhymeRoot)}).innerText===${q(rhymeSnapshot)}`);
    await auditMenu('rhymemachine','Widget schließen');

    await openAuditWidget('punctuationzoo','Satzzeichen-Zoo');await auditWidgetMinimum('punctuationzoo');
    const zooRoot='[data-widget-type="punctuationzoo"] [data-wordplay-root]';
    const zooSentences=['Wohin hüpft der kleine grüne Frosch','Das gestreifte Zebra knabbert an frischem Heu','Lauf schnell weg vor dem hungrigen Löwen'];
    for(const [index,mark] of [[0,'?'],[1,'.'],[2,'!']]){
      const current=await evaluate(client,`document.querySelector(${q(zooRoot)}).dataset.zooSentence`);
      if(current!==zooSentences[index])await controlledRandom((index+0.1)/10,async()=>{
        await clickMathText(zooRoot,'Nächstes Tier 🦒 →');
        await waitFor(client,'real zoo sentence '+index,`document.querySelector(${q(zooRoot)}).dataset.zooSentence===${q(zooSentences[index])}`);
      });
      const wrong=mark==='?'?'.':'?';
      await evaluate(client,`Array.from(document.querySelectorAll(${q(zooRoot+' [data-zoo-choice]')})).find(b=>b.querySelector('span').textContent===${q(wrong)}).click()`);
      await waitFor(client,'zoo keeps cage locked after wrong mark',`document.querySelector(${q(zooRoot)}).dataset.zooLocked==='true' && document.querySelector(${q(zooRoot)}).textContent.includes('Das passt leider nicht')`);
      await evaluate(client,`Array.from(document.querySelectorAll(${q(zooRoot+' [data-zoo-choice]')})).find(b=>b.querySelector('span').textContent===${q(mark)}).click()`);
      await waitFor(client,'zoo accepts '+mark+' once and shows explanation',`document.querySelector(${q(zooRoot)}).dataset.zooLocked==='false' && document.querySelector(${q(zooRoot)}).dataset.zooStreak==='1' && Array.from(document.querySelectorAll(${q(zooRoot+' [data-zoo-choice]')})).every(b=>b.disabled)`);
      await wordplayScreens('punctuationzoo');
    }
    const zooSnapshot=await evaluate(client,`document.querySelector(${q(zooRoot)}).innerText`);
    await auditMenu('punctuationzoo','Minimieren');await openAuditWidget('punctuationzoo','Satzzeichen-Zoo');
    await waitFor(client,'zoo restores solved sentence and explanation',`document.querySelector(${q(zooRoot)}).innerText===${q(zooSnapshot)} && document.querySelector(${q(zooRoot)}).dataset.zooLocked==='false'`);
    await auditMenu('punctuationzoo','Widget schließen');
    console.log('✓ Next five German widgets: actual ABC list and sentence task, corrected word analysis, unambiguous rhymes, all three punctuation types, native minima and saved restore.');
    console.log('✓ Five wordplay widgets: paged real chains/errors/hints/drafts, all grid words solved at every level including 9×9, expert anagram/hint repair/scoring, Caesar wrap and ROT13 roundtrip, six story images/lock/move/reroll/prompt/native gear, exact minimums and restore.');



    // Fourth five-widget language/play block: real actions and preserved rounds.
    await openAuditWidget('dictionary','Bildwörterbuch');await auditWidgetMinimum('dictionary');
    const dictRoot='[data-widget-type="dictionary"] [data-wordplay-root]';
    await clickMathText(dictRoot,'Weiter');
    const dictSnapshot=await evaluate(client,`document.querySelector(${q(dictRoot)}).innerText`);
    await wordplayScreens('dictionary');await auditMenu('dictionary','Minimieren');await openAuditWidget('dictionary','Bildwörterbuch');
    await waitFor(client,'dictionary restores current learning card',`document.querySelector(${q(dictRoot)}).innerText===${q(dictSnapshot)}`);
    await clickMathText(dictRoot,'Zuordnen');
    const dictAnswer=await evaluate(client,`document.querySelector(${q(dictRoot+' [aria-label$=" vorlesen"]')}).getAttribute('aria-label').replace(/ vorlesen$/,'')`);
    await evaluate(client,`Array.from(document.querySelectorAll(${q(dictRoot+' [aria-label^="Bild auswählen:"]')})).find(b=>b.getAttribute('aria-label')!==${q('Bild auswählen: '+dictAnswer)}).click()`);
    await waitFor(client,'dictionary wrong choice can be retried',`document.querySelector(${q(dictRoot+' [role="status"]')}).textContent.includes('noch einmal')`);
    await clickSelector(client,dictRoot+' [aria-label="Bild auswählen: '+dictAnswer+'"]');
    await waitFor(client,'dictionary accepts visible matching picture',`document.querySelector(${q(dictRoot+' [role="status"]')}).textContent.includes('Richtig')`);
    await wordplayScreens('dictionary');await auditMenu('dictionary','Widget schließen');

    await openAuditWidget('patternmaker','Sequenz-Muster-Macher');await auditWidgetMinimum('patternmaker');
    const patternRoot='[data-widget-type="patternmaker"] [data-wordplay-root]';
    await clickMathText(patternRoot,'Leicht');
    await waitFor(client,'pattern shows real alternating colors',`document.querySelector(${q(patternRoot)}).textContent.includes('🔴') && document.querySelector(${q(patternRoot)}).dataset.patternCorrect==='🔵'`);
    await clickSelector(client,patternRoot+' [data-pattern-choice="🔴"]');
    await waitFor(client,'pattern wrong answer is retryable',`document.querySelector(${q(patternRoot+' [role="status"]')}).textContent.includes('nochmal')`);
    await clickSelector(client,patternRoot+' [data-pattern-choice="🔵"]');
    await waitFor(client,'pattern scores once',`document.querySelector(${q(patternRoot)}).dataset.patternStreak==='1' && document.querySelector(${q(patternRoot)}).dataset.patternSolved==='true'`);
    await sleep(1300);await wordplayScreens('patternmaker');await auditMenu('patternmaker','Minimieren');await openAuditWidget('patternmaker','Sequenz-Muster-Macher');
    await waitFor(client,'pattern solved round survives restore',`document.querySelector(${q(patternRoot)}).dataset.patternStreak==='1' && document.querySelector(${q(patternRoot)}).dataset.patternSolved==='true'`);
    await clickMathText(patternRoot,'Nächstes Muster');await waitFor(client,'next pattern unlocks',`document.querySelector(${q(patternRoot)}).dataset.patternSolved==='false'`);await auditMenu('patternmaker','Widget schließen');

    await openAuditWidget('alphabetsoup','Buchstaben-Suppe');await auditWidgetMinimum('alphabetsoup');
    const soupRoot='[data-widget-type="alphabetsoup"] [data-wordplay-root]';
    await clickMathText(soupRoot,'💥 Extrem');
    await waitFor(client,'expert soup letters rendered',`document.querySelectorAll(${q(soupRoot+' [data-soup-letter]')}).length>=19`);
    const soupWord=await evaluate(client,`document.querySelector(${q(soupRoot)}).dataset.soupWord`);
    await evaluate(client,`Array.from(document.querySelectorAll(${q(soupRoot+' [data-soup-letter]')})).find(b=>b.dataset.soupLetter!==${q(soupWord[0])}).click()`);
    await waitFor(client,'soup wrong letter resets attempt',`document.querySelector(${q(soupRoot)}).dataset.soupInput==='' && document.querySelector(${q(soupRoot+' [role="status"]')}).textContent.includes('falsch')`);
    for(let i=0;i<soupWord.length;i++){
      await evaluate(client,`Array.from(document.querySelectorAll(${q(soupRoot+' [data-soup-letter]')})).find(b=>!b.disabled && b.dataset.soupLetter===${q(soupWord[i])}).click()`);
      await waitFor(client,'soup accepts letter '+i,`document.querySelector(${q(soupRoot)}).dataset.soupInput===${q(soupWord.slice(0,i+1))}`);
    }
    await sleep(1400);await wordplayScreens('alphabetsoup');await auditMenu('alphabetsoup','Minimieren');await openAuditWidget('alphabetsoup','Buchstaben-Suppe');
    await waitFor(client,'soup solved word survives restore',`document.querySelector(${q(soupRoot)}).dataset.soupInput===${q(soupWord)} && document.querySelector(${q(soupRoot)}).dataset.soupWord===${q(soupWord)}`);await auditMenu('alphabetsoup','Widget schließen');

    await openAuditWidget('morsecode','Morse-Code-Station');await auditWidgetMinimum('morsecode');
    const morseRoot='[data-widget-type="morsecode"] [data-wordplay-root]';
    await clickMathText(morseRoot,'📚 Anleitung');await wordplayScreens('morsecode');await clickMathText(morseRoot,'📚 Spiel');
    await setInputByLabel(client,'Morse-Wort entschlüsseln','NEIN');await clickMathText(morseRoot,'Raten 🔎');
    await waitFor(client,'morse wrong answer shown',`document.querySelector(${q(morseRoot+' [role="status"]')}).textContent.includes('Huch')`);
    await setInputByLabel(client,'Morse-Wort entschlüsseln','SOS');await pressAuditKey('Enter');
    await waitFor(client,'morse keyboard answer accepted',`document.querySelector(${q(morseRoot+' [role="status"]')}).textContent.includes('Perfekt entschlüsselt')`);
    await wordplayScreens('morsecode');await clickMathText(morseRoot,'🔊 Abspielen!');
    await waitFor(client,'morse playback starts',`document.querySelector(${q(morseRoot)}).dataset.morsePlaying==='true'`);
    await auditMenu('morsecode','Minimieren');await openAuditWidget('morsecode','Morse-Code-Station');
    await waitFor(client,'morse interrupted playback is stopped but input restored',`document.querySelector(${q(morseRoot)}).dataset.morsePlaying==='false' && document.querySelector('[aria-label="Morse-Wort entschlüsseln"]').value==='SOS'`);
    await auditMenu('morsecode','Widget schließen');

    await openAuditWidget('hangman','Blumen-Rätsel');await auditWidgetMinimum('hangman');
    const flowerRoot='[data-widget-type="hangman"] [data-wordplay-root]';
    await setInputByLabel(client,'Geheimes Wort für das Blumen-Rätsel','ÄPFEL');await clickMathText(flowerRoot,'Spiel Starten');
    await clickSelector(client,flowerRoot+' [aria-label="Buchstabe X wählen"]');await clickSelector(client,flowerRoot+' [aria-label="Buchstabe Ä wählen"]');
    await waitFor(client,'flower counts wrong attempt once',`document.querySelector(${q(flowerRoot+' [role="status"]')}).textContent.includes('1 von 6')`);
    await wordplayScreens('hangman');await auditMenu('hangman','Minimieren');await openAuditWidget('hangman','Blumen-Rätsel');
    await waitFor(client,'flower restores guesses and mistakes',`document.querySelector(${q(flowerRoot+' [aria-label="Buchstabe Ä – richtig"]')})?.disabled && document.querySelector(${q(flowerRoot+' [role="status"]')}).textContent.includes('1 von 6')`);
    for(const letter of ['P','F','E','L'])await clickSelector(client,flowerRoot+' [aria-label="Buchstabe '+letter+' wählen"]');
    await waitFor(client,'flower real word is won',`document.querySelector(${q(flowerRoot+' [role="status"]')}).textContent.includes('Richtig gelöst')`);await wordplayScreens('hangman');await auditMenu('hangman','Widget schließen');
    console.log('✓ Fourth five-widget block: dictionary matching/retry, pattern score/explicit next, expert soup spelling/grid, Morse guide/keyboard/playback cleanup, flower mistakes/umlaut/win; native minima and exact restore.');

    const discoveryFixture={"body":[["Welcher Körperteil verarbeitet Sinneseindrücke und steuert Denken und Erinnern?","Gehirn"],["Welches Organ versorgt den Körper beim Atmen mit Sauerstoff?","Lunge"],["Welcher Muskel pumpt das Blut durch deinen Körper?","Herz"],["Welches Organ verarbeitet Nährstoffe und übernimmt viele Aufgaben im Stoffwechsel?","Leber"],["Welches Organ sammelt Nahrung und vermischt sie mit Magensaft?","Magen"],["Wo werden viele Nährstoffe aus der Nahrung in den Körper aufgenommen?","Darm"],["Was stützt deinen Körper und schützt zum Beispiel Gehirn, Herz und Lunge?","Knochen"]],"traffic":[["Was ordnet das Verkehrszeichen „HALT“ an?","Anhalten und anschließend Vorrang geben"],["Was bedeutet das umgedrehte Dreieck „VORRANG GEBEN“?","Ich muss dem bevorrechtigten Verkehr Vorrang geben"],["Was zeigt die gelbe Raute „VORRANGSTRASSE“ an?","Beginn und Verlauf einer Vorrangstraße"],["Was bedeutet der rote Kreis mit weißem Querbalken?","Einfahrt verboten"],["Was gilt beim Verkehrszeichen „FAHRVERBOT FÜR FAHRRÄDER“?","Radfahren ist verboten, Schieben ist erlaubt"],["Was bedeutet das runde blaue Radweg-Zeichen?","Einspurige Fahrräder müssen diesen Radweg benützen"],["Was bedeutet das eckige blaue Radweg-Zeichen?","Der Radweg darf benutzt werden, muss aber nicht"],["Was zeigt das Hinweiszeichen „EINBAHNSTRASSE“ an?","Die zulässige Fahrtrichtung der Einbahnstraße"],["Du willst mit dem Fahrrad einen Schutzweg („Zebrastreifen“) benutzen. Was ist richtig?","Absteigen und das Fahrrad als Fußgänger schieben"],["Wie schnell darfst du dich einer ungeregelten Radfahrerüberfahrt grundsätzlich höchstens nähern?","10 km/h"],["Keine Ampel, kein Vorrangzeichen und keine besondere Regelung: Was gilt grundsätzlich?","Der von rechts kommende Verkehr hat Vorrang"],["Wer hat in Österreich im Kreisverkehr automatisch Vorrang?","Niemand automatisch – die Beschilderung entscheidet"],["Was musst du vor einer Fahrtrichtungsänderung mit dem Fahrrad tun?","Prüfen, ob es sicher ist, und die Änderung rechtzeitig deutlich anzeigen"],["Für wen besteht beim Radfahren in Österreich gesetzliche Helmpflicht?","Für Kinder unter 12 Jahren"],["Darfst du während des Radfahrens mit dem Handy telefonieren?","Nur mit einer zulässigen Freisprecheinrichtung"],["Warum ist der Bereich neben einem rechts abbiegenden Lkw besonders gefährlich?","Du kannst trotz Spiegeln für den Fahrer schwer oder gar nicht sichtbar sein"]],"water":[["Was passiert bei der Kondensation?","Wasserdampf wird zu winzigen Wassertröpfchen oder Eiskristallen"],["Woraus bestehen Wolken hauptsächlich?","Aus winzigen Wassertröpfchen und/oder Eiskristallen"],["Was kann Niederschlag sein?","Regen, Schnee, Graupel oder Hagel"],["Was bedeutet Versickerung oder Infiltration?","Wasser dringt in Boden und Gestein ein"],["Was ist Oberflächenabfluss?","Wasser fließt über die Landoberfläche zu Bächen, Flüssen und Seen"],["Kann Grundwasser wieder an die Oberfläche gelangen?","Ja, zum Beispiel über Quellen oder als Zufluss zu Flüssen und Meeren"],["Was ist Transpiration?","Pflanzen geben Wasser über ihre Blätter an die Atmosphäre ab"],["Hat der Wasserkreislauf einen einzigen festen Anfang und ein einziges Ende?","Nein, Wasser bewegt sich ständig zwischen verschiedenen Speichern und auf verschiedenen Wegen"],["Was treibt einen großen Teil der Verdunstung im Wasserkreislauf an?","Energie der Sonne"],["Was kann nach einem Niederschlag auf dem Land passieren?","Ein Teil fließt oberirdisch ab, ein Teil versickert und ein Teil wird gespeichert"]],"paths":[["Oberflächenweg",["Verdunstung","Kondensation","Niederschlag","Oberflächenabfluss","Gewässer"]],["Grundwasserweg",["Verdunstung","Kondensation","Niederschlag","Versickerung","Grundwasser","Gewässer"]]]};
    // Five discovery widgets: real answers, exact restore, settings and minimum-size controls.
    const discoveryRoot = type => '[data-widget-type="'+type+'"] [role="region"]';
    const discoveryScreen = async type => {
      try {
        await waitFor(client,type+' native controls and contents fit',languageFits(discoveryRoot(type)));
      } catch(error) {
        console.log('Discovery geometry diagnostic',type,await evaluate(client,`(() => {const root=document.querySelector(${q(discoveryRoot(type))});if(!root)return 'missing root';const rect=n=>{const r=n?.getBoundingClientRect();return r&&{x:r.x,y:r.y,w:r.width,h:r.height};};const r=root.getBoundingClientRect();return JSON.stringify({root:rect(root),frame:rect(root.closest('[data-widget-type]')),scroll:[root.scrollWidth,root.scrollHeight,root.clientWidth,root.clientHeight],controls:Array.from(root.querySelectorAll('button,input,[role="button"],[data-abc-word]')).map(b=>{const t=b.getBoundingClientRect(),hit=document.elementFromPoint(t.x+t.width/2,t.y+t.height/2);return {label:b.getAttribute('aria-label')||b.textContent.trim(),rect:rect(b),inside:t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1,hit:b.disabled||b.contains(hit),cover:hit?.getAttribute('aria-label')||hit?.className};}).filter(b=>b.rect.w<44||b.rect.h<44||!b.inside||!b.hit)});})()`));
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-discovery-failure-'+type+'.png'));
        throw error;
      }
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'.png'));
    };
    const restoreDiscovery = async (type,label) => {
      const root=discoveryRoot(type);
      const snapshot=await evaluate(client,`document.querySelector(${q(root)}).innerText`);
      await auditMenu(type,'Minimieren');await openAuditWidget(type,label);
      await waitFor(client,type+' exact task, answer and feedback survive restore',`document.querySelector(${q(root)}).innerText===${q(snapshot)}`);
      await discoveryScreen(type);
      await auditMenu(type,'Widget schließen');await openAuditWidget(type,label);
      await waitFor(client,type+' exact task survives full close and remount',`document.querySelector(${q(root)}).innerText===${q(snapshot)}`);
      await discoveryScreen(type);
    };
    const discoverySettings = async type => {
      await clickSelector(client,'[data-widget-type="'+type+'"] button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client,type+' native settings open',`document.querySelector(${q(discoveryRoot(type))}).textContent.includes('Einstellungen')`);
      await pressAuditKey('Escape');
      await waitFor(client,type+' Escape closes settings',`!document.querySelector(${q(discoveryRoot(type))}).textContent.includes('Einstellungen')`);
    };
    await openAuditWidget('bodyparts','Körper-Entdecker');await auditWidgetMinimum('bodyparts');
    const bodyRoot=discoveryRoot('bodyparts');
    for(const name of ['Gehirn','Lunge','Herz','Leber','Magen','Darm','Knochen']) {
      await evaluate(client,`Array.from(document.querySelectorAll(${q(bodyRoot+' button')})).find(b=>b.textContent.trim().endsWith(${q(name)})).click()`);
      await discoveryScreen('bodyparts');
    }
    await clickMathText(bodyRoot,'Zuordnen');
    await waitFor(client,'body quiz question appears',`Boolean(document.querySelector(${q(bodyRoot+' p.text-accent')}))`);
    const bodyQuestion=await evaluate(client,`document.querySelector(${q(bodyRoot+' p.text-accent')}).textContent`);
    const bodyExpected=discoveryFixture.body.find(([question])=>question===bodyQuestion)?.[1];
    if(!bodyExpected)throw Error('Unknown visible body question: '+bodyQuestion);
    await evaluate(client,`Array.from(document.querySelectorAll(${q(bodyRoot+' button')})).find(b=>!b.textContent.trim().endsWith(${q(bodyExpected)})&&b.className.includes('min-h-16')).click()`);
    await waitFor(client,'body allows wrong answer retry',`document.querySelector(${q(bodyRoot+' [role="status"]')}).textContent.includes('noch einmal')`);
    await evaluate(client,`Array.from(document.querySelectorAll(${q(bodyRoot+' button')})).find(b=>b.textContent.trim().endsWith(${q(bodyExpected)})).click()`);
    await waitFor(client,'body correct organ feedback',`document.querySelector(${q(bodyRoot+' [role="status"]')}).textContent.includes('Richtig')`);
    await restoreDiscovery('bodyparts','Körper-Entdecker');await discoverySettings('bodyparts');await clickMathText(bodyRoot,'Nächste Aufgabe');await auditMenu('bodyparts','Widget schließen');

    await openAuditWidget('compass','Geographie-Kompass');await auditWidgetMinimum('compass');
    const compassRoot=discoveryRoot('compass');
    await clickMathText(compassRoot,'Erkunden');await sleep(100);
    for(const label of ['N','NO','O','SO','S','SW','W','NW']) {
      await evaluate(client,`Array.from(document.querySelectorAll(${q(compassRoot+' [aria-label="Himmelsrichtung wählen"] button')})).find(b=>b.querySelector('span').textContent===${q(label)}).click()`);
      await discoveryScreen('compass');
    }

    await clickMathText(compassRoot,'Üben');
    const compassGradeSelector=compassRoot+' label select';
    await waitFor(client,'compass grade selector appears',`Boolean(document.querySelector(${q(compassGradeSelector)}))`);
    // Stufe 1 intentionally uses an arrow instead of a direction name.
    // Select it explicitly; solve the actual visible exercise below.
    await evaluate(client,`(() => {const select=document.querySelector(${q(compassGradeSelector)});
      const setter=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;
      setter.call(select,'1');select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(client,'compass grade one arrow task',`document.querySelector(${q(compassRoot+' [data-compass-explanation] h3')})?.textContent.includes('wie den Pfeil')`);
    const compassTarget=await evaluate(client,`document.querySelector(${q(compassRoot+' [data-compass-explanation] h3')}).textContent.trim().split(':').pop().trim()`);
    const directionArrows=['↑','↗','→','↘','↓','↙','←','↖'];
    const directionLabels=['N','NO','O','SO','S','SW','W','NW'];
    const expectedDirection=directionLabels[directionArrows.indexOf(compassTarget)];
    if(!expectedDirection)throw Error('Unknown visible compass direction: '+compassTarget);
    const wrongDirection=await evaluate(client,`Array.from(document.querySelectorAll(${q(compassRoot+' [aria-label="Himmelsrichtung wählen"] button')})).find(b=>b.textContent.trim()!==${q(expectedDirection)}).textContent.trim()`);
    await clickMathText(compassRoot,wrongDirection);await clickMathText(compassRoot,'Prüfen');
    await waitFor(client,'compass rejects wrong direction',`document.querySelector(${q(compassRoot+' [role="status"]')}).textContent.includes('Noch nicht')`);
    await clickMathText(compassRoot,expectedDirection);await clickMathText(compassRoot,'Prüfen');
    await waitFor(client,'compass accepts correct direction',`document.querySelector(${q(compassRoot+' [role="status"]')}).textContent.includes('Richtig')`);
    await restoreDiscovery('compass','Geographie-Kompass');await discoverySettings('compass');await clickMathText(compassRoot,'Nächste Aufgabe');await auditMenu('compass','Widget schließen');

    await openAuditWidget('weekdays','Wochentage-Trainer');await auditWidgetMinimum('weekdays');
    const calendarRoot=discoveryRoot('weekdays');
    const otherDay=await evaluate(client,`Array.from(document.querySelectorAll(${q(calendarRoot+' [aria-label="Wochentage auswählen"] button')})).find(b=>b.getAttribute('aria-pressed')==='false').querySelector('span').textContent`);
    await clickMathText(calendarRoot,otherDay);
    await waitFor(client,'calendar distinguishes a selected day from the real today',`document.querySelector(${q(calendarRoot+' .grid-cols-3')}).textContent.includes('Ausgewählt') && document.querySelector(${q(calendarRoot+' .grid-cols-3')}).textContent.includes('Davor')`);

    for(const [view,items] of [['Wochentage',['Montag','Dienstag','Mittwoch','Donnerstag','Freitag','Samstag','Sonntag']],['Monate',['Januar','Februar','März','April','Mai','Juni','Juli','August','September','Oktober','November','Dezember']]]) {
      await clickMathText(calendarRoot,view);await clickMathText(calendarRoot,'Üben');
      await sleep(100); // View/mode changes prepare a new round after the render.
      const prompt=await evaluate(client,`document.querySelector(${q(calendarRoot+' p.text-accent')}).textContent`);
      const match=prompt.match(/kommt (vor|nach) (.+)\?/);
      const expected=items[(items.indexOf(match[2])+(match[1]==='vor'?-1:1)+items.length)%items.length];
      await clickMathText(calendarRoot,items.find(item=>item!==expected));await clickMathText(calendarRoot,'Prüfen');
      await waitFor(client,'calendar retries wrong '+view,`document.querySelector(${q(calendarRoot+' [role="status"]')}).textContent.includes('Noch nicht')`);
      await clickMathText(calendarRoot,expected);await clickMathText(calendarRoot,'Prüfen');
      await waitFor(client,'calendar solves visible '+view,`document.querySelector(${q(calendarRoot+' [role="status"]')}).textContent.includes('Richtig')`);
      await restoreDiscovery('weekdays','Wochentage-Trainer');await clickMathText(calendarRoot,'Nächste Aufgabe');await discoveryScreen('weekdays');
    }
    await discoverySettings('weekdays');await auditMenu('weekdays','Widget schließen');

    await openAuditWidget('trafficquiz','Fahrrad-Führerschein');await auditWidgetMinimum('trafficquiz');
    const trafficRoot=discoveryRoot('trafficquiz');
    const answerVisibleTraffic = async wrong => {
      const question=await evaluate(client,`document.querySelector(${q(trafficRoot+' h3')}).textContent`);
      const expected=discoveryFixture.traffic.find(([text])=>text===question)?.[1];
      if(!expected)throw Error('Unknown visible traffic question: '+question);
      const option=wrong?await evaluate(client,`Array.from(document.querySelectorAll(${q(trafficRoot+' [aria-label="Antworten"] button')})).find(b=>b.textContent.trim()!==${q(expected)}).textContent.trim()`):expected;
      await clickMathText(trafficRoot,option);
      await waitFor(client,'traffic gives answer feedback',`document.querySelector(${q(trafficRoot+' [role="status"]')}).textContent.includes(${q(wrong?'Nicht ganz':'Richtig')})`);
      await discoveryScreen('trafficquiz');
    };
    await answerVisibleTraffic(true);await restoreDiscovery('trafficquiz','Fahrrad-Führerschein');await clickMathText(trafficRoot,'Nächste Frage');await answerVisibleTraffic(false);
    await discoverySettings('trafficquiz');await clickMathText(trafficRoot,'Übungsprüfung');
    for(let i=0;i<5;i++) {
      await answerVisibleTraffic(false);
      if(i===1)await restoreDiscovery('trafficquiz','Fahrrad-Führerschein');
      await clickMathText(trafficRoot,i===4?'Ergebnis':'Weiter');
    }
    await waitFor(client,'traffic real five question exam complete',`document.querySelector(${q(trafficRoot)}).textContent.includes('5 von 5 Antworten richtig')`);
    await restoreDiscovery('trafficquiz','Fahrrad-Führerschein');await auditMenu('trafficquiz','Widget schließen');

    await openAuditWidget('watercycle','Wasserkreislauf-Puzzle');await auditWidgetMinimum('watercycle');
    const waterRoot=discoveryRoot('watercycle');
    await discoveryScreen('watercycle');await clickMathText(waterRoot,'Puzzle');
    await clickMathText(waterRoot,'Prüfen');
    await waitFor(client,'water puzzle starts unsolved',`document.querySelector(${q(waterRoot+' [role="status"]')}).textContent.includes('Noch nicht')`);
    const waterTitle=await evaluate(client,`document.querySelector(${q(waterRoot+' p.text-accent')}).textContent`);
    const waterPath=discoveryFixture.paths.find(([title])=>title===waterTitle)?.[1];
    if(!waterPath)throw Error('Unknown visible water path: '+waterTitle);
    for(let target=0;target<waterPath.length;target++) {
      let current=await evaluate(client,`Array.from(document.querySelectorAll(${q(waterRoot+' button[aria-label$=" nach oben"]')})).findIndex(b=>b.getAttribute('aria-label')===${q(waterPath[target]+' nach oben')})`);
      while(current>target){await clickSelector(client,waterRoot+' button[aria-label='+q(waterPath[target]+' nach oben')+']');current--;}
    }
    await clickMathText(waterRoot,'Prüfen');
    await waitFor(client,'water solves displayed path using arrows',`document.querySelector(${q(waterRoot+' [role="status"]')}).textContent.includes('Richtig')`);
    await restoreDiscovery('watercycle','Wasserkreislauf-Puzzle');await discoverySettings('watercycle');await clickMathText(waterRoot,'Quiz');
    for(let i=0;i<5;i++) {
      const question=await evaluate(client,`document.querySelector(${q(waterRoot+' h3')}).textContent`);
      const expected=discoveryFixture.water.find(([text])=>text===question)?.[1];
      if(!expected)throw Error('Unknown visible water question: '+question);
      await clickMathText(waterRoot,expected);await discoveryScreen('watercycle');
      if(i===1)await restoreDiscovery('watercycle','Wasserkreislauf-Puzzle');
      await clickMathText(waterRoot,i===4?'Neues Quiz':'Weiter');
    }
    await auditMenu('watercycle','Widget schließen');
    console.log('✓ Discovery block: seven organs/retry, compass directions, weekday/month arithmetic, real traffic exam and water puzzle/quiz; exact state restore, gear/Escape, native minima and reachable controls.');
    // Nature and geography block: solve actual displayed tasks; no seeded lifecycle answers.
    const natureFixture={"sky":[{"name":"Cassiopeia","stars":[{"id":"caph","name":"Caph"},{"id":"schedar","name":"Schedar"},{"id":"gamma-cas","name":"Gamma Cassiopeiae"},{"id":"ruchbah","name":"Ruchbah"},{"id":"segin","name":"Segin"}],"edges":[{"a":"caph","b":"schedar"},{"a":"schedar","b":"gamma-cas"},{"a":"gamma-cas","b":"ruchbah"},{"a":"ruchbah","b":"segin"}]},{"name":"Orion","stars":[{"id":"betelgeuse","name":"Betelgeuse"},{"id":"bellatrix","name":"Bellatrix"},{"id":"alnitak","name":"Alnitak"},{"id":"alnilam","name":"Alnilam"},{"id":"mintaka","name":"Mintaka"},{"id":"saiph","name":"Saiph"},{"id":"rigel","name":"Rigel"}],"edges":[{"a":"betelgeuse","b":"bellatrix"},{"a":"betelgeuse","b":"alnitak"},{"a":"bellatrix","b":"mintaka"},{"a":"alnitak","b":"alnilam"},{"a":"alnilam","b":"mintaka"},{"a":"alnitak","b":"saiph"},{"a":"mintaka","b":"rigel"}]},{"name":"Großer Wagen","stars":[{"id":"dubhe","name":"Dubhe"},{"id":"merak","name":"Merak"},{"id":"phecda","name":"Phecda"},{"id":"megrez","name":"Megrez"},{"id":"alioth","name":"Alioth"},{"id":"mizar","name":"Mizar"},{"id":"alkaid","name":"Alkaid"}],"edges":[{"a":"alkaid","b":"mizar"},{"a":"mizar","b":"alioth"},{"a":"alioth","b":"megrez"},{"a":"megrez","b":"phecda"},{"a":"phecda","b":"merak"},{"a":"merak","b":"dubhe"},{"a":"dubhe","b":"megrez"}]},{"name":"Sommerdreieck","stars":[{"id":"vega","name":"Vega"},{"id":"deneb","name":"Deneb"},{"id":"altair","name":"Altair"}],"edges":[{"a":"vega","b":"deneb"},{"a":"deneb","b":"altair"},{"a":"altair","b":"vega"}]}],"planets":[["Welcher Planet ist der Sonne am nächsten?","Merkur"],["Welcher Planet ist am heißesten?","Venus"],["Welcher Planet ist der größte?","Jupiter"],["Welcher Planet heißt auch „Roter Planet“?","Mars"],["Welcher Planet ist besonders für sein auffälliges Ringsystem bekannt?","Saturn"],["Welcher Planet dreht sich beinahe „auf der Seite“?","Uranus"],["Welcher der acht Planeten ist am weitesten von der Sonne entfernt?","Neptun"],["Wie viele Planeten hat unser Sonnensystem?","8"]],"flags":[["dz","Algerien"],["ao","Angola"],["bj","Benin"],["bw","Botsuana"],["bf","Burkina Faso"],["bi","Burundi"],["cv","Cabo Verde"],["cm","Kamerun"],["cf","Zentralafrikanische Republik"],["td","Tschad"],["km","Komoren"],["cd","Demokratische Republik Kongo"],["cg","Republik Kongo"],["ci","Elfenbeinküste"],["dj","Dschibuti"],["eg","Ägypten"],["gq","Äquatorialguinea"],["er","Eritrea"],["sz","Eswatini"],["et","Äthiopien"],["ga","Gabun"],["gm","Gambia"],["gh","Ghana"],["gn","Guinea"],["gw","Guinea-Bissau"],["ke","Kenia"],["ls","Lesotho"],["lr","Liberia"],["ly","Libyen"],["mg","Madagaskar"],["mw","Malawi"],["ml","Mali"],["mr","Mauretanien"],["mu","Mauritius"],["ma","Marokko"],["mz","Mosambik"],["na","Namibia"],["ne","Niger"],["ng","Nigeria"],["rw","Ruanda"],["st","São Tomé und Príncipe"],["sn","Senegal"],["sc","Seychellen"],["sl","Sierra Leone"],["so","Somalia"],["za","Südafrika"],["ss","Südsudan"],["sd","Sudan"],["tz","Tansania"],["tg","Togo"],["tn","Tunesien"],["ug","Uganda"],["zm","Sambia"],["zw","Simbabwe"],["af","Afghanistan"],["am","Armenien"],["az","Aserbaidschan"],["bh","Bahrain"],["bd","Bangladesch"],["bt","Bhutan"],["bn","Brunei"],["kh","Kambodscha"],["cn","China"],["cy","Zypern"],["ge","Georgien"],["in","Indien"],["id","Indonesien"],["ir","Iran"],["iq","Irak"],["il","Israel"],["jp","Japan"],["jo","Jordanien"],["kz","Kasachstan"],["kw","Kuwait"],["kg","Kirgisistan"],["la","Laos"],["lb","Libanon"],["my","Malaysia"],["mv","Malediven"],["mn","Mongolei"],["mm","Myanmar"],["np","Nepal"],["kp","Nordkorea"],["om","Oman"],["pk","Pakistan"],["ps","Palästina"],["ph","Philippinen"],["qa","Katar"],["sa","Saudi-Arabien"],["sg","Singapur"],["kr","Südkorea"],["lk","Sri Lanka"],["sy","Syrien"],["tj","Tadschikistan"],["th","Thailand"],["tl","Timor-Leste"],["tr","Türkei"],["tm","Turkmenistan"],["ae","Vereinigte Arabische Emirate"],["uz","Usbekistan"],["vn","Vietnam"],["ye","Jemen"],["al","Albanien"],["ad","Andorra"],["at","Österreich"],["by","Belarus"],["be","Belgien"],["ba","Bosnien und Herzegowina"],["bg","Bulgarien"],["hr","Kroatien"],["cz","Tschechien"],["dk","Dänemark"],["ee","Estland"],["fi","Finnland"],["fr","Frankreich"],["de","Deutschland"],["gr","Griechenland"],["va","Vatikanstadt"],["hu","Ungarn"],["is","Island"],["ie","Irland"],["it","Italien"],["lv","Lettland"],["li","Liechtenstein"],["lt","Litauen"],["lu","Luxemburg"],["mt","Malta"],["md","Moldau"],["mc","Monaco"],["me","Montenegro"],["nl","Niederlande"],["mk","Nordmazedonien"],["no","Norwegen"],["pl","Polen"],["pt","Portugal"],["ro","Rumänien"],["ru","Russland"],["sm","San Marino"],["rs","Serbien"],["sk","Slowakei"],["si","Slowenien"],["es","Spanien"],["se","Schweden"],["ch","Schweiz"],["ua","Ukraine"],["gb","Vereinigtes Königreich"],["ag","Antigua und Barbuda"],["bs","Bahamas"],["bb","Barbados"],["bz","Belize"],["ca","Kanada"],["cr","Costa Rica"],["cu","Kuba"],["dm","Dominica"],["do","Dominikanische Republik"],["sv","El Salvador"],["gd","Grenada"],["gt","Guatemala"],["ht","Haiti"],["hn","Honduras"],["jm","Jamaika"],["mx","Mexiko"],["ni","Nicaragua"],["pa","Panama"],["kn","St. Kitts und Nevis"],["lc","St. Lucia"],["vc","St. Vincent und die Grenadinen"],["tt","Trinidad und Tobago"],["us","USA"],["ar","Argentinien"],["bo","Bolivien"],["br","Brasilien"],["cl","Chile"],["co","Kolumbien"],["ec","Ecuador"],["gy","Guyana"],["py","Paraguay"],["pe","Peru"],["sr","Suriname"],["uy","Uruguay"],["ve","Venezuela"],["au","Australien"],["fj","Fidschi"],["ki","Kiribati"],["mh","Marshallinseln"],["fm","Mikronesien"],["nr","Nauru"],["nz","Neuseeland"],["pw","Palau"],["pg","Papua-Neuguinea"],["ws","Samoa"],["sb","Salomonen"],["to","Tonga"],["tv","Tuvalu"],["vu","Vanuatu"]]};
    const natureClick = async (root,text) => {
      const selector=await evaluate(client,`(() => {const buttons=Array.from(document.querySelectorAll(${q(root+' button')}));const i=buttons.findIndex(b=>b.textContent.trim()===${q(text)});if(i<0)throw Error('Missing nature control '+${q(text)});buttons[i].dataset.natureAction='current';return ${q(root)}+' [data-nature-action="current"]';})()`);
      await clickSelector(client,selector);
      await evaluate(client,`document.querySelector(${q(selector)})?.removeAttribute('data-nature-action')`);
      await sleep(100);
    };
    const natureRestore=async(type,label)=>{
      const root=discoveryRoot(type),snapshot=await evaluate(client,`({text:document.querySelector(${q(root)}).innerText,inputs:Array.from(document.querySelectorAll(${q(root+' input')})).map(i=>i.value)})`);
      for(const action of ['Minimieren','Widget schließen']) {
        await auditMenu(type,action);await openAuditWidget(type,label);
        await waitFor(client,type+' preserves task feedback and inputs after '+action,`JSON.stringify(({text:document.querySelector(${q(root)}).innerText,inputs:Array.from(document.querySelectorAll(${q(root+' input')})).map(i=>i.value)}))===${q(JSON.stringify(snapshot))}`);
        await discoveryScreen(type);
      }
    };
    await openAuditWidget('constellation','Sternbilder-Zeichner');await auditWidgetMinimum('constellation');
    const skyRoot=discoveryRoot('constellation');
    for(const pattern of natureFixture.sky) {
      await waitFor(client,'displayed sky pattern '+pattern.name,`document.querySelector(${q(skyRoot+' h3')}).textContent===${q(pattern.name)}`);
      await discoveryScreen('constellation');
      await waitFor(client,'star names have readable text contrast',`(() => {const luminance=color=>{const rgb=color.match(/[\\d.]+/g).slice(0,3).map(Number).map(v=>{v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;});return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722;};const labels=Array.from(document.querySelectorAll(${q(skyRoot+' [data-star-name]')}));return labels.length>0&&labels.every(el=>{const style=getComputedStyle(el),a=luminance(style.color),b=luminance(style.backgroundColor);return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)>=4.5;});})()`);
      await clickSelector(client,skyRoot+' button[aria-label='+q(pattern.stars[0].name)+']');
      await waitFor(client,'sky discovery selects real star',`document.querySelector(${q(skyRoot+' [role="status"]')}).textContent.includes(${q(pattern.stars[0].name)})`);
      await natureClick(skyRoot,'Verbinden');
      const starName=id=>pattern.stars.find(s=>s.id===id).name;
      const first=pattern.edges[0],wrong=pattern.stars.find(s=>s.id!==first.a&&s.id!==first.b);
      await clickSelector(client,skyRoot+' button[aria-label='+q(wrong.name)+']');
      await waitFor(client,'sky rejects unmarked star',`document.querySelector(${q(skyRoot+' [role="status"]')}).textContent.includes('Noch nicht')`);
      for(let i=0;i<pattern.edges.length;i++) {
        const edge=pattern.edges[i];
        await clickSelector(client,skyRoot+' button[aria-label='+q(starName(edge.a))+']');
        if(i===1)await natureRestore('constellation','Sternbilder-Zeichner');
        await clickSelector(client,skyRoot+' button[aria-label='+q(starName(edge.b))+']');
      }
      await waitFor(client,'sky actual complete pattern '+pattern.name,`document.querySelector(${q(skyRoot+' [role="status"]')}).textContent.includes('vollständig verbunden') && document.querySelectorAll(${q(skyRoot+' svg line')}).length===${pattern.edges.length}`);
      await natureRestore('constellation','Sternbilder-Zeichner');
      await natureClick(skyRoot,'Entdecken');await clickSelector(client,skyRoot+' [aria-label="Nächstes Himmelsmuster"]');
    }
    await discoverySettings('constellation');await auditMenu('constellation','Widget schließen');

    await openAuditWidget('planetarium','Planetensystem');await auditWidgetMinimum('planetarium');
    const planetRoot=discoveryRoot('planetarium');
    for(const name of ['Sonne','Merkur','Venus','Erde','Mars','Jupiter','Saturn','Uranus','Neptun']) {
      const label=await evaluate(client,`Array.from(document.querySelectorAll(${q(planetRoot+' button')})).find(b=>b.textContent.trim().endsWith(${q(name)}))?.textContent.trim()`);
      await natureClick(planetRoot,label);await discoveryScreen('planetarium');
      await waitFor(client,'planet selection '+name,`document.querySelector(${q(planetRoot+' h3')}).textContent===${q(name)}`);
    }
    await natureRestore('planetarium','Planetensystem');await natureClick(planetRoot,'Umläufe');
    await setInputByLabel(client,'Alter auf der Erde','18');
    await waitFor(client,'planet orbit ages retain real Earth input',`document.querySelector(${q(planetRoot+' input')}).value==='18' && document.querySelector(${q(planetRoot)}).textContent.includes('18,0')`);
    await natureRestore('planetarium','Planetensystem');await natureClick(planetRoot,'Quiz');
    const answerPlanet=async(wrong=false)=>{
      const text=await evaluate(client,`document.querySelector(${q(planetRoot+' .text-base.font-black.leading-snug')}).textContent`);
      const expected=natureFixture.planets.find(([question])=>question===text)?.[1];if(!expected)throw Error('Unknown planet quiz '+text);
      const answer=wrong?await evaluate(client,`Array.from(document.querySelectorAll(${q(planetRoot+' button')})).find(b=>b.textContent.trim()!==${q(expected)}&&b.className.includes('min-h-12')).textContent.trim()`):expected;
      await natureClick(planetRoot,answer);await discoveryScreen('planetarium');
      await waitFor(client,'planet quiz response',`document.querySelector(${q(planetRoot)}).textContent.includes(${q(wrong?'Richtig ist:':'Richtig.')})`);
    };
    for(let i=0;i<5;i++){await answerPlanet(i===0);if(i===1)await natureRestore('planetarium','Planetensystem');if(i<4)await natureClick(planetRoot,'Nächste Frage');}
    await waitFor(client,'planet five-question quiz completes with actual four correct answers',`document.querySelector(${q(planetRoot)}).textContent.includes('4 richtig') && document.querySelector(${q(planetRoot)}).textContent.includes('Quiz neu starten')`);
    await natureRestore('planetarium','Planetensystem');await discoverySettings('planetarium');await natureClick(planetRoot,'Quiz neu starten');await auditMenu('planetarium','Widget schließen');

    await openAuditWidget('geographyquiz','Bundesländer-Forscher');await auditWidgetMinimum('geographyquiz');
    const geoRoot=discoveryRoot('geographyquiz');
    const geoPairs=[['Burgenland','Eisenstadt'],['Kärnten','Klagenfurt'],['Niederösterreich','Sankt Pölten'],['Oberösterreich','Linz'],['Salzburg','Salzburg'],['Steiermark','Graz'],['Tirol','Innsbruck'],['Vorarlberg','Bregenz'],['Wien','Wien']];
    await waitFor(client,'all nine state buttons exist together',`document.querySelectorAll(${q(geoRoot+' [aria-label="Alle neun Bundesländer"] button')}).length===9`);
    await natureClick(geoRoot,'Üben');
    for(const [name,capital] of geoPairs) {
      await natureClick(geoRoot,name);await setInputByLabel(client,'Landeshauptstadt','Feldkirch');await natureClick(geoRoot,'Prüfen');
      await waitFor(client,'state wrong answer '+name,`document.querySelector(${q(geoRoot+' [role="status"]')}).textContent.includes('Noch nicht')`);
      await setInputByLabel(client,'Landeshauptstadt',capital);await natureClick(geoRoot,'Prüfen');
      await waitFor(client,'state genuine correct answer '+name,`document.querySelector(${q(geoRoot+' [role="status"]')}).textContent.startsWith('Richtig!')`);
      await discoveryScreen('geographyquiz');
    }
    await natureRestore('geographyquiz','Bundesländer-Forscher');await natureClick(geoRoot,'Nächstes Bundesland');
    await setInputByLabel(client,'Landeshauptstadt','Eigener Entwurf');await natureRestore('geographyquiz','Bundesländer-Forscher');
    await natureClick(geoRoot,'Lösung zeigen');await waitFor(client,'state solution reveals correct city',`document.querySelector(${q(geoRoot+' [role="status"]')}).textContent==='Lösung: Eisenstadt'`);
    await natureClick(geoRoot,'Entdecken');await discoveryScreen('geographyquiz');await auditMenu('geographyquiz','Widget schließen');

    await openAuditWidget('flagquiz','Flaggenquiz');await auditWidgetMinimum('flagquiz');
    const flagRoot=discoveryRoot('flagquiz');
    for(let i=0;i<3;i++) {
      await waitFor(client,'flag image succeeds or explicit retry shown',`(() => {const img=document.querySelector(${q(flagRoot+' img')});return Boolean(img?.complete&&img.naturalWidth>0)||document.querySelector(${q(flagRoot)}).textContent.includes('Flagge konnte nicht geladen werden.');})()`);
      const code=await evaluate(client,`document.querySelector(${q(flagRoot+' img')})?.src.split('/').pop().replace('.svg','')`);
      if(!code)throw Error('Flag image missing; cannot solve the visible flag');
      const expected=natureFixture.flags.find(([c])=>c===code)?.[1];if(!expected)throw Error('Unknown pictured flag '+code);
      const answer=i===0?await evaluate(client,`Array.from(document.querySelectorAll(${q(flagRoot+' [aria-label="Länder auswählen"] button')})).find(b=>b.textContent.trim()!==${q(expected)}).textContent.trim()`):expected;
      await natureClick(flagRoot,answer);await discoveryScreen('flagquiz');
      await natureRestore('flagquiz','Flaggenquiz');await natureClick(flagRoot,'Nächste Flagge');
    }
    await client.send('Network.enable');
    await client.send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
    try {
      await natureClick(flagRoot,'Andere Flagge');
      await waitFor(client,'different local flag loads while the browser is offline',`(() => {const img=document.querySelector(${q(flagRoot+' img')});return Boolean(img?.complete&&img.naturalWidth>0);})()`);
    } finally {
      await client.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
    }
    await clickSelector(client,'[data-widget-type="flagquiz"] button[aria-label$="Einstellungen öffnen"]');
    // The settings overlay covers the quiz; only its active controls must be hit-testable.
    const flagSettingsRoot=flagRoot+' > .absolute';
    await waitFor(client,'flag settings usable together',languageFits(flagSettingsRoot));
    const europeSetting=await evaluate(client,`(() => {const button=Array.from(document.querySelectorAll(${q(flagSettingsRoot+' button')})).find(b=>b.textContent.trim().startsWith('Europa'));if(!button)throw Error('Missing Europe filter');button.dataset.natureAction='europe';return ${q(flagSettingsRoot)}+' [data-nature-action="europe"]';})()`);
    await clickSelector(client,europeSetting);
    await waitFor(client,'flag filter updates before Escape',`document.querySelector(${q(flagRoot)}).textContent.includes('Europa')&&document.querySelector(${q(flagRoot)}).textContent.includes('Noch keine Antwort')`);
    // Several native filter edits must not detach the global Escape handler.
    const africaSetting=await evaluate(client,`(() => {const button=Array.from(document.querySelectorAll(${q(flagSettingsRoot+' button')})).find(b=>b.textContent.trim().startsWith('Afrika'));button.dataset.natureAction='africa';return ${q(flagSettingsRoot)}+' [data-nature-action="africa"]';})()`);
    await clickSelector(client,africaSetting);
    await waitFor(client,'flag Africa filter is selected',`document.querySelector(${q(africaSetting)})?.getAttribute('aria-pressed')==='true'`);
    await clickSelector(client,europeSetting);
    await waitFor(client,'flag Europe filter is restored',`document.querySelector(${q(europeSetting)})?.getAttribute('aria-pressed')==='true'`);
    await evaluate(client,`(() => {window.__flagEscapeEvents=[];window.__flagEscapeObserver=e=>window.__flagEscapeEvents.push({key:e.key,trusted:e.isTrusted,phase:e.eventPhase,target:e.target?.getAttribute?.('aria-label')||e.target?.tagName});window.addEventListener('keydown',window.__flagEscapeObserver,true);document.querySelector(${q(europeSetting)})?.focus();})()`);
    await pressAuditKey('Escape');
    try {
      await waitFor(client,'flag settings close before reopening',`!document.querySelector(${q(flagSettingsRoot)})&&Boolean(document.querySelector('[data-widget-type="flagquiz"] button[aria-label$="Einstellungen öffnen"]'))`);
    } catch (error) {
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-flag-escape-failure.png'));
      const diagnostics=await evaluate(client,`({events:window.__flagEscapeEvents,overlay:!!document.querySelector(${q(flagSettingsRoot)}),buttons:Array.from(document.querySelectorAll('[data-widget-type="flagquiz"] button')).map(b=>({text:b.textContent.trim(),label:b.getAttribute('aria-label'),expanded:b.getAttribute('aria-expanded')})),focus:document.activeElement?.outerHTML,regions:Array.from(document.querySelectorAll(${q(flagRoot)})).map(r=>({label:r.getAttribute('aria-label'),text:r.textContent.slice(0,350)}))})`);
      throw new Error(String(error)+' · '+JSON.stringify(diagnostics));
    } finally {
      await evaluate(client,'window.removeEventListener("keydown",window.__flagEscapeObserver,true);delete window.__flagEscapeObserver;');
    }
    await waitFor(client,'flag filter actually applies and starts a new round',`document.querySelector(${q(flagRoot)}).textContent.includes('Europa')&&document.querySelector(${q(flagRoot)}).textContent.includes('Noch keine Antwort')`);
    await discoverySettings('flagquiz');await auditMenu('flagquiz','Widget schließen');

    await openAuditWidget('wastebin','Müll-Trenner');await auditWidgetMinimum('wastebin');
    const wasteRoot=discoveryRoot('wastebin');
    const wastePairs=[['Apfelrest','Biomüll'],['Bananenschale','Biomüll'],['Welke Blumen','Biomüll'],['Zeitung','Altpapier'],['Karton','Altpapier'],['Schulheft ohne Plastikhülle','Altpapier'],['Joghurtbecher','Verpackung'],['Getränkedose','Verpackung'],['Getränkekarton','Verpackung'],['Batterie','Sammelstelle'],['LED-Lampe','Sammelstelle'],['Kaputter Taschenrechner','Sammelstelle'],['Benutztes Pflaster','Restmüll'],['Kaugummi','Restmüll'],['Kaputtes Plastiklineal','Restmüll']];
    const seenWaste=[];
    for(let i=0;i<15;i++) {
      const name=await evaluate(client,`document.querySelector(${q(wasteRoot+' .text-xl.font-black')}).textContent`);
      const expected=wastePairs.find(([n])=>n===name)?.[1];if(!expected)throw Error('Unknown displayed waste '+name);seenWaste.push(name);
      const answer=i===0?(expected==='Restmüll'?'Biomüll':'Restmüll'):expected;
      const bin=await evaluate(client,`Array.from(document.querySelectorAll(${q(wasteRoot+' button')})).find(b=>b.querySelector('span.block.mt-1')?.textContent===${q(answer)}).textContent.trim()`);
      await natureClick(wasteRoot,bin);await discoveryScreen('wastebin');
      await waitFor(client,'waste explanation and rule stay inside their panel',`(() => {const panel=document.querySelector(${q(wasteRoot+' [data-wastebin-question]')}),explanation=document.querySelector(${q(wasteRoot+' [data-wastebin-explanation]')});if(!panel||!explanation)return false;const p=panel.getBoundingClientRect(),e=explanation.getBoundingClientRect();return e.top>=p.top&&e.bottom<=p.bottom&&e.left>=p.left&&e.right<=p.right&&explanation.scrollHeight<=explanation.clientHeight+1;})()`);
      await waitFor(client,'rest waste label stays white after answering',`getComputedStyle(document.querySelector(${q(wasteRoot+' [data-wastebin-choice="rest"] span.block.mt-1')})).color==='rgb(255, 255, 255)'`);
      await waitFor(client,'waste explanation reflects actual answer',`document.querySelector(${q(wasteRoot)}).textContent.includes(${q(i===0?'Noch nicht.':'Richtig zugeordnet.')})`);
      if(i===0||i===14)await natureRestore('wastebin','Müll-Trenner');
      await natureClick(wasteRoot,'Nächster Gegenstand');
    }
    if(new Set(seenWaste).size!==15)throw Error('Waste cycle repeated before all fifteen examples');
    await waitFor(client,'waste score counts each actual answer once',`document.querySelector(${q(wasteRoot)}).textContent.includes('14/15 richtig')`);
    await auditMenu('wastebin','Widget schließen');
    console.log('✓ Nature block: every sky pattern connected; all nine solar bodies and real planet quiz; nine Austrian states with wrong/correct capitals; pictured flags/filter; all fifteen waste examples; physical clicks, native minima and full close/remount.');
    console.log('✓ Widget block: groups stay in widget, real wheel winner restored, all star children reachable without inner scrolling.');
    console.log('✓ Widget block: 12 widgets checked; stopwatch pause and traffic light mode survive restore.');
    console.log('✓ Audit regression: calculator keys/result/restore, compass layout at 100/125/150%, QR alias/readability/title/mode restore');
    // Content audit: real child-facing tasks, physical choices and persisted lesson progress.
    // Tafelbild: genuine browser file upload, rendered geometry and complete restoration.
    await openAuditWidget('image','Tafelbild');await auditWidgetMinimum('image');
    const imageRoot='[data-widget-type="image"] [data-practice-root="image"]';
    const imageDialog=label=>'dialog[open][aria-label='+q(label)+']';
    const imagePhysicalClick=async expression=>{
      const point=await evaluate(client,`(()=>{const b=${expression};if(!b)throw new Error('Missing image control');const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
      await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
      await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});
    };
    const imageClick=async(label,root=imageRoot)=>imagePhysicalClick(`document.querySelector(${q(root+' [aria-label='+q(label)+']')})`);
    const imageTextClick=async(text,root=imageRoot)=>imagePhysicalClick(`Array.from(document.querySelectorAll(${q(root+' button')})).find(b=>b.textContent.trim()===${q(text)})`);
    const imageUpload=async path=>{
      const doc=await client.send('DOM.getDocument');
      const {nodeId}=await client.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:imageRoot+' input[type="file"]'});
      await client.send('DOM.setFileInputFiles',{nodeId,files:[path]});
    };
    const imagePath=SCREENSHOT_PATH.replace(/\.png$/,'-fixture-image-landscape.png');
    const portraitPath=SCREENSHOT_PATH.replace(/\.png$/,'-fixture-image-portrait.png');
    for(const [path,width,height] of [[imagePath,1200,400],[portraitPath,400,1200]]){
      const data=await evaluate(client,`(()=>{const c=document.createElement('canvas');c.width=${width};c.height=${height};const ctx=c.getContext('2d');ctx.fillStyle='#128b82';ctx.fillRect(0,0,c.width,c.height);ctx.fillStyle='#ff7f00';ctx.fillRect(0,0,100,100);return c.toDataURL('image/png').split(',')[1];})()`);
      await fs.writeFile(path,Buffer.from(data,'base64'));
    }
    const invalidImagePath=SCREENSHOT_PATH.replace(/\.png$/,'-invalid-image.txt');
    const corruptImagePath=SCREENSHOT_PATH.replace(/\.png$/,'-corrupt-image.png');
    await fs.writeFile(invalidImagePath,'Not an image');await fs.writeFile(corruptImagePath,'Damaged PNG');
    const imageFits=`(()=>{const el=document.querySelector(${q(imageRoot)}),r=el.getBoundingClientRect();return el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1&&Array.from(el.querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left-1&&t.right<=r.right+1&&t.bottom<=r.bottom+1&&(b.disabled||b.contains(document.elementFromPoint(t.x+t.width/2,t.y+t.height/2)));});})()`;
    await waitFor(client,'empty image upload controls fit at actual minimum',imageFits);
    await imageTextClick('Web-URL');
    await setInputByLabel(client,'HTTPS-Bildadresse','http://example.org/unsafe-image.png');
    await imageTextClick('Übernehmen',imageDialog('Tafelbild-Webadresse'));
    await waitFor(client,'invalid image URL is explained inside its visible modal',`document.querySelector(${q(imageDialog('Tafelbild-Webadresse')+' [role="alert"]')})?.textContent.includes('HTTPS-Bildadresse')&&!document.querySelector(${q(imageRoot+' img')})`);
    await pressAuditKey('Escape');await waitFor(client,'image address Escape returns focus',`!document.querySelector('dialog[open]')&&document.activeElement.tagName==='BUTTON'&&document.activeElement.textContent.includes('Web-URL')`);
    await imageUpload(imagePath);
    await waitFor(client,'real file selection decodes the landscape PNG',`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200&&document.querySelector(${q(imageRoot+' img')})?.naturalHeight===400`);
    for(const degrees of [90,180,270,0]){
      await imageClick('Bild 90° drehen');
      await waitFor(client,'rotated '+degrees+' degree image fits without clipping',`(()=>{const root=document.querySelector(${q(imageRoot)}),stage=root.querySelector('[data-image-stage]').getBoundingClientRect(),img=root.querySelector('img').getBoundingClientRect();return root.dataset.imageRotation==='${degrees}'&&img.width>0&&img.left>=stage.left-1&&img.right<=stage.right+1&&img.top>=stage.top-1&&img.bottom<=stage.bottom+1;})()`);
    }
    await imageClick('Bild vergrößern');await imageClick('Bild vergrößern');
    await waitFor(client,'image zoom is 150 percent',`document.querySelector(${q(imageRoot)}).dataset.imageScale==='1.5'`);
    const stagePoint=await evaluate(client,`(()=>{const r=document.querySelector(${q(imageRoot+' [data-image-stage]')}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...stagePoint,button:'left',clickCount:1});
    await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:stagePoint.x+30,y:stagePoint.y+20,buttons:1,button:'left'});await sleep(150);
    await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:stagePoint.x+30,y:stagePoint.y+20,button:'left'});
    await waitFor(client,'real image pointer drag translates in screen coordinates',`document.querySelector(${q(imageRoot+' img')}).style.transform.includes('translate(30px, 20px)')`);
    await imageTextClick('Beschriften');await setInputByLabel(client,'Bildbeschreibung','Unser Tafelbild: 47 = 40 + 7');
    await imageTextClick('Speichern',imageDialog('Tafelbild beschriften'));
    await imageTextClick('Beschriften');await setInputByLabel(client,'Bildbeschreibung','Dieser Entwurf wird verworfen');await pressAuditKey('Escape');
    await waitFor(client,'caption Escape restores its real opener and preserves saved caption',`!document.querySelector('dialog[open]')&&document.activeElement.textContent.trim()==='Beschriften'&&document.querySelector(${q(imageRoot+' img')}).alt==='Unser Tafelbild: 47 = 40 + 7'`);
    await imageClick('Bild 90° drehen');
    await auditMenu('image','Minimieren');await openAuditWidget('image','Tafelbild');
    await waitFor(client,'image zoom rotation caption and pan survive minimizing',`(()=>{const r=document.querySelector(${q(imageRoot)}),img=r.querySelector('img');return r.dataset.imageScale==='1.5'&&r.dataset.imageRotation==='90'&&img.alt==='Unser Tafelbild: 47 = 40 + 7'&&img.style.transform.includes('translate(30px, 20px)');})()`);
    await auditMenu('image','Widget schließen');await openAuditWidget('image','Tafelbild');
    await waitFor(client,'image and its actual transformations survive complete reopening',`(()=>{const r=document.querySelector(${q(imageRoot)}),img=r.querySelector('img');return img?.naturalWidth===1200&&r.dataset.imageScale==='1.5'&&r.dataset.imageRotation==='90'&&img.alt==='Unser Tafelbild: 47 = 40 + 7'&&img.style.transform.includes('translate(30px, 20px)');})()`);
    await imagePhysicalClick(`document.querySelector('[data-widget-type="image"] button[aria-label$="Einstellungen öffnen"]')`);
    await waitFor(client,'image settings use the native modal',`Boolean(document.querySelector(${q(imageDialog('Tafelbild einstellen'))}))`);
    await pressAuditKey('Escape');await waitFor(client,'image Escape restores gear focus',`!document.querySelector('dialog[open]')&&document.activeElement.matches('[data-widget-type="image"] button[aria-label$="Einstellungen öffnen"]')`);
    await imageClick('Tafelbild-Vollbild öffnen');await waitFor(client,'image lightbox uses native top layer',`Boolean(document.querySelector(${q(imageDialog('Tafelbild-Vollbild'))}))`);
    await imageClick('Bildzoom zurücksetzen',imageDialog('Tafelbild-Vollbild'));
    await waitFor(client,'full screen rotated image is fitted to its own stage',`(()=>{const d=document.querySelector(${q(imageDialog('Tafelbild-Vollbild'))}),s=d.querySelector('[data-image-stage]').getBoundingClientRect(),i=d.querySelector('img').getBoundingClientRect();return i.left>=s.left-1&&i.right<=s.right+1&&i.top>=s.top-1&&i.bottom<=s.bottom+1;})()`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-image-lightbox.png'));
    await pressAuditKey('Escape');await waitFor(client,'lightbox Escape restores its opener',`!document.querySelector('dialog[open]')&&document.activeElement.getAttribute('aria-label')==='Tafelbild-Vollbild öffnen'`);
    await imageUpload(invalidImagePath);await waitFor(client,'unsupported file leaves previous image intact',`document.querySelector(${q(imageRoot+' [role="alert"]')})?.textContent.includes('Nicht unterstütztes Format')&&document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200`);
    await imageUpload(corruptImagePath);await waitFor(client,'corrupted PNG reports processing failure without replacing the image',`document.querySelector(${q(imageRoot+' [role="alert"]')})?.textContent.includes('nicht verarbeitet')&&document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200`);
    await evaluate(client,`window.__imageReader=FileReader;window.FileReader=class extends window.__imageReader{readAsDataURL(file){const handler=this.onload;this.onload=e=>{window.__imagePending=()=>handler?.call(this,e);};super.readAsDataURL(file);}}`);
    try{
      await imageUpload(portraitPath);await waitFor(client,'slow file decoding is actually pending',`Boolean(window.__imagePending)`);
      await evaluate(client,'window.FileReader=window.__imageReader');await imageUpload(imagePath);
      await waitFor(client,'newer upload commits while older read is pending',`document.querySelector(${q(imageRoot)}).dataset.imageRotation==='0'&&document.querySelector(${q(imageRoot+' img')})?.alt.includes('fixture-image-landscape')`);
      await evaluate(client,'window.__imagePending();delete window.__imagePending');await sleep(300);
      if(await evaluate(client,`document.querySelector(${q(imageRoot+' img')}).naturalWidth`)!==1200)throw new Error('Late image decoding overwrites the newer source.');
    }finally{await evaluate(client,'window.FileReader=window.__imageReader;delete window.__imageReader;delete window.__imagePending');}
    await waitFor(client,'all loaded image controls have reachable 44 pixel targets',imageFits);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-image.png'));
    await imageClick('Bild entfernen');await auditMenu('image','Widget schließen');await openAuditWidget('image','Tafelbild');
    await waitFor(client,'removed image remains empty after complete reopening',`!document.querySelector(${q(imageRoot+' img')})&&document.querySelector(${q(imageRoot)}).textContent.includes('Noch kein Bild')`);
    // Add actual material files through the library UI, not through an injected app snapshot.
    await clickSidebar(client,'Materialbibliothek');
    await waitFor(client,'material library page has finished loading',`document.body.textContent.includes('Meine Materialbibliothek')&&Array.from(document.querySelectorAll('button')).some(b=>b.textContent.includes('Material hinzufügen')&&b.getClientRects().length)`);
    for(const [path,title] of [[imagePath,'Materialbild 1/2 und 1/4'],[corruptImagePath,'Beschädigtes Testbild']]){
      await clickButton(client,'Material hinzufügen');await waitFor(client,'material upload choice',`Array.from(document.querySelectorAll('button')).some(b=>b.textContent.includes('Datei hochladen'))`);await clickButton(client,'Datei hochladen');
      await waitFor(client,'material real file input is ready',`Boolean(document.querySelector('#file-upload'))`);
      const doc=await client.send('DOM.getDocument'),{nodeId}=await client.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'#file-upload'});
      await client.send('DOM.setFileInputFiles',{nodeId,files:[path]});
      await waitFor(client,'material file was actually read',`document.body.textContent.includes(${q(path.split('/').pop())})`);
      await setInputByLabel(client,'Titel *',title);await clickButton(client,'Speichern',true);
      await waitFor(client,'material file saved through real library form',`!document.querySelector('#file-upload')&&document.body.textContent.includes(${q(title)})`);
    }
    await clickSidebar(client,'Lehrercockpit');await waitFor(client,'cockpit page restored before image-source audit',`Boolean(document.querySelector('.klassio-widget-dock button[aria-label="Weitere Widgets hinzufügen"]')?.getClientRects().length)`);await openAuditWidget('image','Tafelbild');await auditWidgetMinimum('image');
    const imageSourceGear=()=>imagePhysicalClick(`document.querySelector('[data-widget-type="image"] button[aria-label$="Einstellungen öffnen"]')`);
    const imageSourceDialog=async label=>{await imageSourceGear();await imageTextClick(label,imageDialog('Tafelbild einstellen'));};
    await imagePhysicalClick(`Array.from(document.querySelectorAll(${q(imageRoot+' button')})).find(b=>b.textContent.includes('Materialbibliothek'))`);
    await imageTextClick('Materialbild 1/2 und 1/4',imageDialog('Tafelbild-Material auswählen'));
    await waitFor(client,'actual material PNG decoded and caption committed',`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200&&document.querySelector(${q(imageRoot+' img')})?.alt==='Materialbild 1/2 und 1/4'&&!document.querySelector('dialog[open]')`);
    await imageSourceDialog('Materialbibliothek');await imageTextClick('Beschädigtes Testbild',imageDialog('Tafelbild-Material auswählen'));
    await waitFor(client,'damaged material cannot replace working image',`document.querySelector(${q(imageDialog('Tafelbild-Material auswählen')+' [role="alert"]')})?.textContent.includes('bisherige Bild bleibt')&&document.querySelector(${q(imageRoot+' img')})?.alt==='Materialbild 1/2 und 1/4'`);
    await pressAuditKey('Escape');await waitFor(client,'nested material dialog returns focus to surviving gear',`!document.querySelector('dialog[open]')&&document.activeElement.matches('[data-widget-type="image"] button[aria-label$="Einstellungen öffnen"]')`);
    let acceptImageRemote=false;
    const imageConfirmations=[];
    client.on('Page.javascriptDialogOpening',event=>{if(event.type==='confirm'&&event.message.startsWith('Ein externes Bild lädt Daten')){imageConfirmations.push(acceptImageRemote);void client.send('Page.handleJavaScriptDialog',{accept:acceptImageRemote}).catch(()=>{});}});
    const imageNetworkRequests=[],pendingImages=[];
    const imageBodies={landscape:await fs.readFile(imagePath),portrait:await fs.readFile(portraitPath)};
    const fulfillImage=(requestId,body,status=200)=>client.send('Fetch.fulfillRequest',{requestId,responseCode:status,responseHeaders:[{name:'Content-Type',value:'image/png'},{name:'Cache-Control',value:'public, max-age=3600'}],body:body.toString('base64')});
    client.on('Fetch.requestPaused',event=>{
      if(!event.request.url.startsWith('https://klassio-image-fixture.invalid/'))return;
      imageNetworkRequests.push(event.request.url);
      if(event.request.url.includes('/slow'))pendingImages.push(event.requestId);
      else void fulfillImage(event.requestId,event.request.url.includes('/broken')?Buffer.from('Damaged PNG'):imageBodies.landscape).catch(()=>{});
    });
    await client.send('Fetch.enable',{patterns:[{urlPattern:'https://klassio-image-fixture.invalid/*',requestStage:'Request'}]});
    const waitForImageRequest=async()=>{for(let i=0;i<60;i++){if(pendingImages.length)return;await sleep(50);}console.error('Image source diagnostics',{requests:imageNetworkRequests,confirmations:imageConfirmations,ui:await evaluate(client,`(()=>{const d=document.querySelector(${q(imageDialog('Tafelbild-Webadresse'))});return {input:d?.querySelector('input')?.value,text:d?.innerText,focus:document.activeElement?.outerHTML};})()`)});throw Error('Actual delayed image request never arrived');};
    try{
      const applyImageAddress=async url=>{await setInputByLabel(client,'HTTPS-Bildadresse',url);await imageTextClick('Übernehmen',imageDialog('Tafelbild-Webadresse'));};
      await imageSourceDialog('Web-URL');await applyImageAddress('https://klassio-image-fixture.invalid/declined.png');
      await waitFor(client,'declined remote address keeps current image and editable dialog',`Boolean(document.querySelector(${q(imageDialog('Tafelbild-Webadresse'))}))&&document.querySelector(${q(imageRoot+' img')}).alt==='Materialbild 1/2 und 1/4'`);
      if(imageNetworkRequests.length)throw Error('Declined external image was still requested');
      acceptImageRemote=true;await applyImageAddress('https://klassio-image-fixture.invalid/broken.png');
      await waitFor(client,'unreadable HTTPS image leaves material intact',`document.querySelector(${q(imageDialog('Tafelbild-Webadresse')+' [role="alert"]')})?.textContent.includes('bisherige Bild bleibt')&&document.querySelector(${q(imageRoot+' img')}).alt==='Materialbild 1/2 und 1/4'`);
      await applyImageAddress('https://klassio-image-fixture.invalid/slow-cancel.png');await waitForImageRequest();await waitFor(client,'actual slow image request paused',`Boolean(document.querySelector(${q(imageDialog('Tafelbild-Webadresse')+' [role="status"]')}))`);
      await waitFor(client,'slow image is held by actual browser',`document.querySelector(${q(imageDialog('Tafelbild-Webadresse')+' [role="status"]')})?.textContent.includes('geprüft')`);
      await pressAuditKey('Escape');
      for(const id of pendingImages.splice(0))await fulfillImage(id,imageBodies.portrait).catch(()=>{});
      await sleep(250);if(await evaluate(client,`document.querySelector(${q(imageRoot+' img')}).alt`)!=='Materialbild 1/2 und 1/4')throw Error('Cancelled address replaced previous image');
      await imageSourceDialog('Web-URL');await applyImageAddress('https://klassio-image-fixture.invalid/slow-old.png');await waitForImageRequest();await waitFor(client,'source inspection is visibly pending',`Boolean(document.querySelector(${q(imageDialog('Tafelbild-Webadresse')+' [role="status"]')}))`);
      await applyImageAddress('https://klassio-image-fixture.invalid/landscape.png');
      await waitFor(client,'new valid HTTPS source replaces only after decoding with its own caption',`!document.querySelector('dialog[open]')&&document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200&&document.querySelector(${q(imageRoot+' img')})?.alt==='Web-Bild'`);
      for(const id of pendingImages.splice(0))await fulfillImage(id,imageBodies.portrait).catch(()=>{});
      await sleep(250);if(await evaluate(client,`document.querySelector(${q(imageRoot+' img')}).naturalWidth`)!==1200)throw Error('Old remote source replaced newer image');
      await imageClick('Bild 90° drehen');await imageClick('Bild vergrößern');
      for(const action of ['Minimieren','Widget schließen']){await auditMenu('image',action);await openAuditWidget('image','Tafelbild');await waitFor(client,'actual HTTPS image transforms survive '+action,`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200&&document.querySelector(${q(imageRoot)}).dataset.imageRotation==='90'&&document.querySelector(${q(imageRoot)}).dataset.imageScale==='1.25'&&document.querySelector(${q(imageRoot+' img')}).alt==='Web-Bild'`);}
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-image-sources.png'));
      await imageClick('Bild entfernen');
      console.log('✓ Image sources: real library PNG selection, damaged material preservation, caption Escape/focus, nested dialog fallback, declined URL makes no request, broken/slow/cancelled HTTPS preservation, latest source wins and web transforms survive full reopening.');
    }finally{await client.send('Fetch.disable');}
    // Real native input on both image stages; no injected widget settings.
    await imageUpload(imagePath);
    await waitFor(client,'local image ready for contact tests',`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200`);
    const panMouse=(type,p,typeName='mouse',button='left',buttons=1)=>client.send('Input.dispatchMouseEvent',{type,...p,pointerType:typeName,button,buttons,clickCount:1});
    const panPosition=(root,x,y)=>`document.querySelector(${q(root+' img')}).style.transform.includes(${q('translate('+x+'px, '+y+'px)')})`;
    const verifyPanContacts=async(root,label)=>{
      await imageClick('Bildzoom zurücksetzen',root);await imageClick('Bild vergrößern',root);await imageClick('Bild vergrößern',root);
      await waitFor(client,label+' zoom ready for direct manipulation',`document.querySelector(${q(imageRoot)}).dataset.imageScale==='1.5'&&getComputedStyle(document.querySelector(${q(root+' [data-image-stage]')})).touchAction==='none'`);
      const point=await evaluate(client,`(() => {const r=document.querySelector(${q(root+' [data-image-stage]')}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      await panMouse('mousePressed',point,'pen');await panMouse('mouseMoved',{x:point.x+20,y:point.y+10},'pen');await panMouse('mouseReleased',{x:point.x+20,y:point.y+10},'pen','left',0);
      await waitFor(client,label+' native pen pan uses screen coordinates',panPosition(root,20,10));
      const finger={...point,id:41};
      await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[finger]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...finger,x:finger.x+10,y:finger.y+15}]});await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await waitFor(client,label+' finger pan works after pen release',panPosition(root,30,25));
      await evaluate(client,`(() => {const s=document.querySelector(${q(root+' [data-image-stage]')});window.__panContacts=[];for(const type of ['pointerdown','pointerup'])s.addEventListener(type,e=>window.__panContacts.push({type,id:e.pointerId,trusted:e.isTrusted}),{capture:true});})()`);
      const first={...point,id:51},second={x:point.x+60,y:point.y+50,id:52};
      await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[first]});
      await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+15,y:first.y+10}]});
      await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{...first,x:first.x+15,y:first.y+10},second]});
      await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+15,y:first.y+10},{...second,x:second.x+30,y:second.y+20}]});
      await waitFor(client,label+' moving a second finger cannot move the image',panPosition(root,45,35));
      // The Chromium backend's partial end lists the contact to release.
      await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[{...second,x:second.x+30,y:second.y+20}]});
      await waitFor(client,label+' second contact really releases first',`(() => {const a=window.__panContacts,d=a.filter(e=>e.type==='pointerdown'),u=a.filter(e=>e.type==='pointerup');return d.length===2&&d[0].id!==d[1].id&&u.length===1&&u[0].id===d[1].id&&a.every(e=>e.trusted);})()`);
      await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+20,y:first.y+15}]});await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await waitFor(client,label+' first finger retains ownership after secondary release',panPosition(root,50,40));
      await evaluate(client,`document.querySelector(${q(root+' [data-image-stage]')}).addEventListener('gotpointercapture',e=>window.__panCapture=e.pointerId,{once:true});delete window.__panCapture`);
      await panMouse('mousePressed',point);await panMouse('mouseMoved',{x:point.x+10,y:point.y+5});
      await waitFor(client,label+' real pointer capture acquired',`Number.isInteger(window.__panCapture)`);
      await evaluate(client,`document.querySelector(${q(root+' [data-image-stage]')}).releasePointerCapture(window.__panCapture)`);
      await panMouse('mouseMoved',{x:point.x+30,y:point.y+20});await panMouse('mouseReleased',{x:point.x+30,y:point.y+20},'mouse','left',0);
      await waitFor(client,label+' capture loss saves last position and rejects later movement',panPosition(root,60,45));
      const cancelled={...point,id:61};
      await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[cancelled]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...cancelled,x:cancelled.x+10,y:cancelled.y+10}]});await client.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
      await waitFor(client,label+' cancelled contact keeps its last genuine position',panPosition(root,70,55));
      await panMouse('mousePressed',point);await panMouse('mouseReleased',{x:point.x+5,y:point.y+5},'mouse','left',0);
      await waitFor(client,label+' immediate release commits its final coordinates',panPosition(root,75,60));
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-image-pan-'+label+'.png'));
    };
    await verifyPanContacts(imageRoot,'window');
    // Right-button motion must not become a pan; dismiss its native menu before continuing.
    const noPanPoint=await evaluate(client,`(() => {const r=document.querySelector(${q(imageRoot+' [data-image-stage]')}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await panMouse('mousePressed',noPanPoint,'mouse','right',2);await panMouse('mouseMoved',{x:noPanPoint.x+20,y:noPanPoint.y+20},'mouse','right',2);await panMouse('mouseReleased',{x:noPanPoint.x+20,y:noPanPoint.y+20},'mouse','right',0);await pressAuditKey('Escape');
    await waitFor(client,'right mouse button does not shift the image',panPosition(imageRoot,75,60));
    for(const action of ['Minimieren','Widget schließen']){await auditMenu('image',action);await openAuditWidget('image','Tafelbild');await waitFor(client,'native panned image restores exact coordinates after '+action,panPosition(imageRoot,75,60));}
    await imageClick('Tafelbild-Vollbild öffnen');const panLightbox=imageDialog('Tafelbild-Vollbild');
    await verifyPanContacts(panLightbox,'lightbox');
    const heldPoint=await evaluate(client,`(() => {const r=document.querySelector(${q(panLightbox+' [data-image-stage]')}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,id:71};})()`);
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[heldPoint]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...heldPoint,x:heldPoint.x+10,y:heldPoint.y+5}]});
    await waitFor(client,'lightbox held gesture reaches last visible position',panPosition(panLightbox,85,65));await pressAuditKey('Escape');await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await waitFor(client,'closing lightbox commits held gesture to window',`!document.querySelector('dialog[open]')&&(${panPosition(imageRoot,85,65)})`);
    await auditMenu('image','Widget schließen');await openAuditWidget('image','Tafelbild');await waitFor(client,'held lightbox position survives complete widget reopening',panPosition(imageRoot,85,65));
    const replacedPoint=await evaluate(client,`(() => {const r=document.querySelector(${q(imageRoot+' [data-image-stage]')}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,id:81};})()`);
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[replacedPoint]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...replacedPoint,x:replacedPoint.x+5,y:replacedPoint.y+5}]});
    await imageClick('Bild vergrößern');await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await waitFor(client,'zoom during held contact preserves latest pan and ends old ownership',`document.querySelector(${q(imageRoot)}).dataset.imageScale==='1.75'&&(${panPosition(imageRoot,90,70)})`);
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[replacedPoint]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...replacedPoint,x:replacedPoint.x+5,y:replacedPoint.y+5}]});
    await imageClick('Bild 90° drehen');await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await waitFor(client,'rotation during held contact preserves latest pan and ignores late release',`document.querySelector(${q(imageRoot)}).dataset.imageRotation==='90'&&(${panPosition(imageRoot,95,75)})`);
    await auditMenu('image','Widget schließen');await openAuditWidget('image','Tafelbild');await waitFor(client,'held-contact transformations survive complete reopen',`document.querySelector(${q(imageRoot)}).dataset.imageScale==='1.75'&&document.querySelector(${q(imageRoot)}).dataset.imageRotation==='90'&&(${panPosition(imageRoot,95,75)})`);
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[replacedPoint]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...replacedPoint,x:replacedPoint.x+5,y:replacedPoint.y+5}]});
    await imageUpload(portraitPath);await waitFor(client,'new local source invalidates old active pan',`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===400&&document.querySelector(${q(imageRoot)}).dataset.imageScale==='1'&&(${panPosition(imageRoot,0,0)})`);await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await auditMenu('image','Widget schließen');await openAuditWidget('image','Tafelbild');await waitFor(client,'late contact release cannot overwrite replacement image position',`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===400&&(${panPosition(imageRoot,0,0)})`);
    await imageClick('Bild entfernen');
    console.log('✓ Image contact boundaries: native pen/finger/multiple contacts, secondary release IDs, capture loss, cancellation, final release coordinates, right button, both stages, held lightbox close and replacement source; exact pan restoration without saved-state injection.');
    // Finish the isolation boundary: a reopened empty image window must not
    // cover the toolbar of the later board-sized drawing test.
    await auditMenu('image','Widget schließen');
    console.log('✓ Tafelbild: actual PNG upload and invalid/corrupt preservation, all rotations fitted, physical pan, zoom/caption/minimize/complete restore, native dialogs and focus, lightbox sizing, latest upload wins and durable removal.');

    const practiceFixture={"colors":[{"name":"Grün","recipe":["yellow","blue"],"hint":"Gelb und Blau ergeben im vereinfachten Malfarbenmodell Grün."},{"name":"Orange","recipe":["red","yellow"],"hint":"Rot und Gelb ergeben Orange."},{"name":"Violett","recipe":["red","blue"],"hint":"Rot und Blau ergeben Violett."},{"name":"Rosa","recipe":["red","white"],"hint":"Weiß hellt Rot zu Rosa auf."},{"name":"Hellgrün","recipe":["yellow","blue","white"],"hint":"Mische zuerst Grün aus Gelb und Blau. Weiß hellt es auf."}],"paintLabels":{"red":"Rot","yellow":"Gelb","blue":"Blau","white":"Weiß"},"clocks":[{"text":"Stelle drei Uhr ein.","hour":3,"minute":0},{"text":"Stelle halb fünf ein.","hour":4,"minute":30},{"text":"Stelle Viertel vor zwölf ein.","hour":11,"minute":45},{"text":"Stelle Viertel nach neun ein.","hour":9,"minute":15},{"text":"Stelle zehn nach zehn ein.","hour":10,"minute":10}],"weather":[{"id":"sun","label":"Sonne","emoji":"☀️","text":"Es ist sonnig und warm: 25 °C. Wähle aus diesen Dingen etwas für Kopf und Oberkörper.","required":["kappe","tshirt"],"optional":[],"explanation":"Leichte Kleidung und eine Kappe passen. Schatten und Sonnenschutz sind zusätzlich wichtig."},{"id":"rain","label":"Regen","emoji":"🌧️","text":"Es regnet bei 10 °C. Wähle aus diesen Dingen Schutz für Oberkörper und Füße.","required":["jacke","stiefel"],"optional":["schirm","tshirt"],"explanation":"Eine Regenjacke und geeignete Stiefel halten dich trocken. Ein Schirm ist bei Regen ohne Gewitter zusätzlich möglich."},{"id":"cloud","label":"Wolken","emoji":"☁️","text":"Es ist bewölkt und kühl: 12 °C. Wähle zwei Schichten für den Oberkörper.","required":["jacke","tshirt"],"optional":[],"explanation":"T-Shirt und Jacke sind zwei Schichten. Wolken allein sagen nicht, wie kalt es ist: Achte auch auf Temperatur und Wind."},{"id":"snow","label":"Schnee","emoji":"❄️","text":"Es schneit bei 0 °C. Wähle aus diesen Dingen etwas für Kopf, Hände, Oberkörper und Füße.","required":["winterjacke","stiefel","handschuhe","haube"],"optional":["tshirt"],"explanation":"Winterjacke, Mütze, Handschuhe und geeignete Stiefel wärmen. Darunter gehören passende weitere Kleidungsschichten."},{"id":"tempest","label":"Gewitter","emoji":"🌩️","text":"Du hörst Donner. Was ist jetzt wichtig?","required":["shelter"],"optional":[],"explanation":"Geh mit einer erwachsenen Person sofort in ein festes Gebäude. Ein Regenschirm, ein Baum oder eine offene Hütte schützen nicht vor Blitzschlag."}],"items":[{"id":"kappe","label":"Sonnenkappe","emoji":"🧢"},{"id":"tshirt","label":"T-Shirt","emoji":"👕"},{"id":"jacke","label":"Regenjacke","emoji":"🧥"},{"id":"winterjacke","label":"Winterjacke","emoji":"🧥"},{"id":"stiefel","label":"Stiefel","emoji":"🥾"},{"id":"handschuhe","label":"Handschuhe","emoji":"🧤"},{"id":"schirm","label":"Regenschirm","emoji":"☂️"},{"id":"haube","label":"Wollmütze","emoji":"🧶"}],"puzzles":[{"name":"Sehr leicht: Herz ❤️","size":2,"rows":4,"presets":[[0,1],[1,1],[1,1],[0,1]]},{"name":"Leicht: Tannenbaum 🌲","size":2,"rows":5,"presets":[[0,4],[0,4],[1,4],[1,4],[0,6]]},{"name":"Leicht: Schmetterling 🦋","size":2,"rows":4,"presets":[[1,0],[1,3],[0,3],[1,0]]},{"name":"Mittel: Bunte Krone 👑","size":3,"rows":6,"presets":[[0,2,0],[3,3,0],[0,3,4],[0,2,4],[5,0,0],[5,0,2]]},{"name":"Knifflig: Rakete 🚀","size":3,"rows":6,"presets":[[0,0,1],[0,1,2],[0,2,2],[0,2,6],[3,3,6],[1,0,0]]},{"name":"Sehr knifflig: Bunte Spinne 🕷️","size":4,"rows":8,"presets":[[6,5,0,0],[0,6,5,0],[6,0,0,5],[5,6,4,0],[0,4,6,5],[1,0,6,0],[0,1,0,6],[6,1,0,0]]},{"name":"Fortgeschritten: Turm 🏰","size":4,"rows":6,"presets":[[0,2,0,6],[0,2,1,6],[0,3,2,2],[0,3,2,6],[4,4,2,6],[4,4,4,4]]},{"name":"Fortgeschritten: Maske 🎭","size":5,"rows":7,"presets":[[5,0,5,0,0],[5,5,5,2,0],[0,5,6,2,2],[0,5,5,6,2],[0,0,5,5,5],[0,0,0,5,5],[0,0,0,0,5]]},{"name":"Profi: Mandala 🌺","size":5,"rows":8,"presets":[[3,0,0,0,3],[0,3,0,3,0],[0,0,5,0,0],[0,5,1,5,0],[3,0,1,0,3],[0,3,4,3,0],[0,4,4,4,0],[4,0,4,0,4]]},{"name":"Meister: Phönix 🦅","size":6,"rows":8,"presets":[[0,0,0,0,1,1],[0,0,0,1,1,3],[0,0,1,1,3,3],[1,1,1,3,3,0],[1,1,3,3,0,0],[0,1,3,0,0,0],[0,0,3,4,0,0],[0,0,0,4,4,0]]},{"name":"Meister: Pixel-Alien 👾","size":6,"rows":9,"presets":[[0,0,2,2,0,0],[0,2,2,2,2,0],[2,2,6,2,2,2],[2,2,2,2,2,2],[2,0,2,2,0,2],[0,2,2,2,2,0],[0,0,2,2,0,0],[0,2,0,0,2,0],[2,0,0,0,0,2]]},{"name":"Großmeister: Diamant 💎","size":6,"rows":10,"presets":[[0,0,0,0,0,2],[0,0,0,0,2,2],[0,0,0,2,2,5],[0,0,2,2,5,5],[0,2,2,5,5,2],[2,2,5,5,2,0],[2,5,5,2,0,0],[5,5,2,0,0,0],[5,2,0,0,0,0],[2,0,0,0,0,0]]},{"name":"Ultra-Knifflig: Labyrinth 🕸️","size":7,"rows":10,"presets":[[6,6,6,6,6,6,6],[6,0,0,0,0,0,0],[6,0,6,6,6,6,6],[6,0,6,0,0,0,6],[6,0,6,0,6,0,6],[6,0,6,0,6,0,6],[6,0,0,0,6,0,6],[6,6,6,6,6,0,6],[0,0,0,0,0,0,6],[6,6,6,6,6,6,6]]},{"name":"Extrem: Yin Yang ☯️","size":6,"rows":10,"presets":[[0,0,6,6,6,6],[0,6,6,6,6,6],[6,6,6,0,0,6],[6,6,6,0,0,6],[6,6,6,6,6,6],[0,0,0,0,0,0],[0,0,0,6,6,0],[0,0,0,6,6,0],[0,0,0,0,0,0],[0,0,0,0,0,0]]},{"name":"Große Herausforderung: Mega-Mosaik 🌌","size":8,"rows":11,"presets":[[1,2,3,4,5,6,1,2],[2,3,4,5,6,1,2,3],[3,4,5,6,1,2,3,4],[4,5,0,0,0,0,4,5],[5,6,0,3,3,0,5,6],[6,1,0,3,3,0,6,1],[1,2,0,0,0,0,1,2],[2,3,4,5,6,1,2,3],[3,4,5,6,1,2,3,4],[4,5,6,1,2,3,4,5],[5,6,1,2,3,4,5,6]]}],"riddles":[{"category":"Scherzfragen","q":"Was hat einen Hals, aber keinen Kopf?","a":"Eine Flasche","hint":"Du kannst Wasser hineingießen.","emoji":"🧴"},{"category":"Tiere","q":"Wer trägt sein Haus auf dem Rücken und kriecht langsam?","a":"Eine Schnecke","hint":"Das Haus ist ein spiraliges Gehäuse.","emoji":"🐌"},{"category":"Tiere","q":"Ich habe lange Ohren, weiches Fell und hüpfe. Wer bin ich?","a":"Ein Hase","hint":"Mein Name beginnt mit H.","emoji":"🐰"},{"category":"Tiere","q":"Ich bin ein kleines Nagetier mit langem Schwanz. Wer bin ich?","a":"Eine Maus","hint":"Mein Name beginnt mit M.","emoji":"🐭"},{"category":"Schule","q":"Ich habe Blätter, aber bin kein Baum. In mir stehen Geschichten. Was bin ich?","a":"Ein Buch","hint":"Du kannst darin lesen.","emoji":"📚"},{"category":"Schule","q":"Ich mache Bleistiftspuren weg und werde dabei kleiner. Was bin ich?","a":"Ein Radiergummi","hint":"Du reibst mich über das Papier.","emoji":"✏️"},{"category":"Schule","q":"In meinem Bauch wohnen deine Stifte. Was bin ich?","a":"Ein Federmäppchen","hint":"Du findest mich in der Schultasche.","emoji":"🎒"},{"category":"Natur","q":"Ich falle als Tropfen aus Wolken und mache den Boden nass. Was bin ich?","a":"Regen","hint":"Pflanzen brauchen das Wasser.","emoji":"🌧️"},{"category":"Natur","q":"Ich bin ein Stern und wärme die Erde. Wer bin ich?","a":"Die Sonne","hint":"Du siehst mich am Tag am Himmel.","emoji":"☀️"},{"category":"Natur","q":"Ich falle im Winter als kleine Eiskristalle aus Wolken. Was bin ich?","a":"Schnee","hint":"Aus mir kannst du einen Schneemann bauen.","emoji":"❄️"},{"category":"Scherzfragen","q":"Welcher Kopf kann nicht denken und wächst im Garten?","a":"Ein Kohlkopf","hint":"Du kannst ihn essen.","emoji":"🥬"},{"category":"Scherzfragen","q":"Was wird nasser, je mehr du dich damit abtrocknest?","a":"Ein Handtuch","hint":"Du benutzt es nach dem Waschen.","emoji":"🧼"}]};
    const practiceRoot=type=>'[data-widget-type="'+type+'"] [data-practice-root]';
    const practiceFits=root=>`(() => {const el=document.querySelector(${q(root)});if(!el)return false;const r=el.getBoundingClientRect();return el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1&&Array.from(el.querySelectorAll('button,input,select')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1&&(b.disabled||b.contains(document.elementFromPoint(t.x+t.width/2,t.y+t.height/2)));});})()`;
    const practiceScreen=async type=>{try{await waitFor(client,type+' native learning controls fit',practiceFits(practiceRoot(type)));}catch(error){console.error('Learning control geometry',await evaluate(client,`(() => {const el=document.querySelector(${q(practiceRoot(type))}),r=el.getBoundingClientRect();return {root:{width:r.width,height:r.height,scrollWidth:el.scrollWidth,clientWidth:el.clientWidth,scrollHeight:el.scrollHeight,clientHeight:el.clientHeight},controls:Array.from(el.querySelectorAll('button,input,select')).map(b=>{const t=b.getBoundingClientRect(),hit=document.elementFromPoint(t.x+t.width/2,t.y+t.height/2);return {label:b.getAttribute('aria-label')||b.innerText,width:t.width,height:t.height,inside:t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1,hit:b.disabled||b.contains(hit),cover:hit?.tagName};})};})()`));throw error;}await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'.png'));};
    const practiceRestore=async(type,label,search=label)=>{
      const root=practiceRoot(type),snapshot=await evaluate(client,`({text:document.querySelector(${q(root)}).innerText,inputs:Array.from(document.querySelectorAll(${q(root+' input')})).map(i=>i.value),pressed:Array.from(document.querySelectorAll(${q(root+' [aria-pressed]')})).map(b=>b.getAttribute('aria-pressed')),colors:Array.from(document.querySelectorAll(${q(root+' [data-color]')})).map(c=>c.dataset.color)})`);
      for(const action of ['Minimieren','Widget schließen']){await auditMenu(type,action);await openAuditWidget(type,search,label);await waitFor(client,type+' exact lesson content survives '+action,`JSON.stringify(({text:document.querySelector(${q(root)}).innerText,inputs:Array.from(document.querySelectorAll(${q(root+' input')})).map(i=>i.value),pressed:Array.from(document.querySelectorAll(${q(root+' [aria-pressed]')})).map(b=>b.getAttribute('aria-pressed')),colors:Array.from(document.querySelectorAll(${q(root+' [data-color]')})).map(c=>c.dataset.color)}))===${q(JSON.stringify(snapshot))}`);await practiceScreen(type);}
    };
    const practiceSelect=async(root,label,value)=>{await evaluate(client,`(() => {const el=document.querySelector(${q(root+' select[aria-label="'+label+'"]')});el.value=${q(String(value))};el.dispatchEvent(new Event('change',{bubbles:true}));})()`);await waitFor(client,'practice selection '+label,`document.querySelector(${q(root+' select[aria-label="'+label+'"]')}).value===${q(String(value))}`);};

    // Actual weather entry: controlled provider responses, no real location or invented live data.
    await evaluate(client,`(() => {
      window.__weather={fetch:window.fetch,geo:navigator.geolocation.getCurrentPosition,code:0,temperature:12.4,fail:false,bad:false,locationCalls:0};
      const f=window.__weather,reply=data=>Promise.resolve(new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}}));
      navigator.geolocation.getCurrentPosition=(success,error)=>{f.locationCalls++;f.geoSuccess=success;f.geoError=error;};
      window.fetch=(url,options)=>{
        const u=String(url);if(!u.includes('open-meteo.com'))return f.fetch(url,options);
        if(f.fail)return Promise.reject(new TypeError('Fixture unavailable'));
        if(u.includes('/v1/search')){
          const name=new URL(u).searchParams.get('name');
          if(name==='Langsam')return new Promise(resolve=>f.slow=()=>resolve(new Response(JSON.stringify({results:[{name:'Langsam',latitude:48,longitude:16}]}),{status:200})));
          return reply({results:name==='Unbekannt'?[]:[{name,latitude:name==='Rankweil'?47.27:47.24,longitude:9.6}]});
        }
        return reply({current:{temperature_2m:f.bad?null:f.temperature,weather_code:f.code}});
      };
    })()`);
    try {
      await openAuditWidget('weather','Aktueller Wetterbericht');await auditWidgetMinimum('weather');const weatherRoot=practiceRoot('weather'),weatherState=`document.querySelector(${q(weatherRoot)})`;
      await waitFor(client,'initial weather place and actual fetch timestamp',`${weatherState}.dataset.weatherStatus==='loaded'&&${weatherState}.dataset.weatherPlace==='Wien'&&Boolean(${weatherState}.querySelector('time'))`);
      if(await evaluate(client,'window.__weather.locationCalls')!==0)throw Error('Automatic weather location request');
      const weatherCases=[[0,'Sonnig'],[1,'Überwiegend klar'],[2,'Teilweise bewölkt'],[3,'Bedeckt'],[45,'Nebel'],[48,'Nebel'],[51,'Nieselregen'],[53,'Nieselregen'],[55,'Nieselregen'],[56,'Gefrierender Nieselregen'],[57,'Gefrierender Nieselregen'],[61,'Regen'],[63,'Regen'],[65,'Regen'],[66,'Gefrierender Regen'],[67,'Gefrierender Regen'],[71,'Schnee'],[73,'Schnee'],[75,'Schnee'],[77,'Schnee'],[80,'Regen'],[81,'Regen'],[82,'Regen'],[85,'Schnee'],[86,'Schnee'],[95,'Gewitter'],[96,'Gewitter'],[97,'Gewitter'],[99,'Gewitter']];
      for(const [code,label] of weatherCases){await evaluate(client,`window.__weather.code=${code}`);await natureClick(weatherRoot,'Erneut laden');await waitFor(client,'actual weather code '+code+' is '+label,`${weatherState}.dataset.weatherStatus==='loaded'&&${weatherState}.querySelector('[data-weather-condition]').textContent===${q(label)}`);}
      await evaluate(client,'window.__weather.code=0;window.__weather.temperature=-3.7');await setInputByLabel(client,'Wetterort','Feldkirch');await clickSelector(client,weatherRoot+' [aria-label="Wetter suchen"]');
      await waitFor(client,'weather search commits location and negative temperature',`${weatherState}.dataset.weatherPlace==='Feldkirch'&&${weatherState}.querySelector('[data-weather-temperature]').textContent==='-4 °C'`);await practiceScreen('weather');
      await setInputByLabel(client,'Wetterort','Unbekannt');await clickSelector(client,weatherRoot+' [aria-label="Wetter suchen"]');await waitFor(client,'unknown weather place preserves actual prior data',`${weatherState}.dataset.weatherStatus==='error'&&${weatherState}.dataset.weatherPlace==='Feldkirch'&&${weatherState}.textContent.includes('Ort nicht gefunden')&&${weatherState}.textContent.includes('Letzter gespeicherter Stand')`);
      await setInputByLabel(client,'Wetterort','Langsam');await clickSelector(client,weatherRoot+' [aria-label="Wetter suchen"]');await waitFor(client,'slow weather search actually pending','typeof window.__weather.slow===\'function\'');
      await setInputByLabel(client,'Wetterort','Rankweil');await clickSelector(client,weatherRoot+' [aria-label="Wetter suchen"]');await waitFor(client,'newer weather search wins',`${weatherState}.dataset.weatherStatus==='loaded'&&${weatherState}.dataset.weatherPlace==='Rankweil'`);await evaluate(client,'window.__weather.slow()');await sleep(250);
      if(await evaluate(client,`${weatherState}.dataset.weatherPlace`)!=='Rankweil')throw Error('Late weather overwrote newer search');
      await evaluate(client,'window.__weather.bad=true');await natureClick(weatherRoot,'Erneut laden');await waitFor(client,'malformed weather preserves real measurement',`${weatherState}.dataset.weatherStatus==='error'&&${weatherState}.textContent.includes('ungültige Daten')&&${weatherState}.querySelector('[data-weather-temperature]').textContent==='-4 °C'`);
      await evaluate(client,'window.__weather.bad=false;window.__weather.fail=true');await client.send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});await natureClick(weatherRoot,'Erneut laden');await waitFor(client,'offline weather is explicitly stale',`${weatherState}.dataset.weatherStatus==='offline'&&${weatherState}.textContent.includes('Letzter gespeicherter Stand')`);
      await setInputByLabel(client,'Wetterort','Entwurf bleibt');
      for(const action of ['Minimieren','Widget schließen']){await auditMenu('weather',action);await openAuditWidget('weather','Aktueller Wetterbericht');await waitFor(client,'weather real place temperature and draft survive '+action,`${weatherState}.dataset.weatherStatus==='offline'&&${weatherState}.dataset.weatherPlace==='Rankweil'&&${weatherState}.querySelector('input').value==='Entwurf bleibt'&&${weatherState}.querySelector('[data-weather-temperature]').textContent==='-4 °C'`);await practiceScreen('weather');}
      await client.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});await evaluate(client,'window.__weather.fail=false');await natureClick(weatherRoot,'Erneut laden');await waitFor(client,'weather recovers online',`${weatherState}.dataset.weatherStatus==='loaded'`);
      await natureClick(weatherRoot,'Mein Standort');await waitFor(client,'location request requires explicit action','window.__weather.locationCalls===1');await evaluate(client,'window.__weather.geoError({code:1})');await waitFor(client,'denied location preserves deliberately selected place',`${weatherState}.dataset.weatherStatus==='error'&&${weatherState}.dataset.weatherPlace==='Rankweil'&&${weatherState}.textContent.includes('Standortzugriff nicht möglich')`);
      await natureClick(weatherRoot,'Mein Standort');await setInputByLabel(client,'Wetterort','Feldkirch');await clickSelector(client,weatherRoot+' [aria-label="Wetter suchen"]');await waitFor(client,'weather search supersedes pending location',`${weatherState}.dataset.weatherPlace==='Feldkirch'&&${weatherState}.dataset.weatherStatus==='loaded'`);await evaluate(client,'window.__weather.geoSuccess({coords:{latitude:48,longitude:16}})');await sleep(250);
      if(await evaluate(client,`${weatherState}.dataset.weatherPlace`)!=='Feldkirch')throw Error('Late geolocation overwrote typed location');
      await practiceScreen('weather');await auditMenu('weather','Widget schließen');
      console.log('✓ Independent weather entry: all WMO codes, real search, negative temperatures, missing/malformed/offline data, latest request wins, explicit/denied/late location, native targets and complete restore.');
    } finally {
      await client.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});await evaluate(client,'window.fetch=window.__weather.fetch;navigator.geolocation.getCurrentPosition=window.__weather.geo;delete window.__weather');
    }

    await openAuditWidget('colormixer','Kunst Farbmischung');await auditWidgetMinimum('colormixer');
    const paintRoot=practiceRoot('colormixer');
    for(let i=0;i<practiceFixture.colors.length;i++){
      await waitFor(client,'displayed paint target',`document.querySelector(${q(paintRoot+' h3')}).textContent.includes(${q(practiceFixture.colors[i].name)})`);
      if(i===0){await natureClick(paintRoot,'Rot');await natureClick(paintRoot,'Mischen & prüfen');await waitFor(client,'wrong paint feedback',`document.querySelector(${q(paintRoot+' [role="status"]')}).textContent.startsWith('Noch nicht.')`);await natureClick(paintRoot,'Leeren');}
      for(const p of practiceFixture.colors[i].recipe)await natureClick(paintRoot,practiceFixture.paintLabels[p]);
      await natureClick(paintRoot,'Mischen & prüfen');await waitFor(client,'actual matching paint answer',`document.querySelector(${q(paintRoot+' [role="status"]')}).textContent.startsWith('Richtig!')`);
      await practiceScreen('colormixer');
      await natureClick(paintRoot,'Mischen & prüfen');await waitFor(client,'paint cannot farm the same solved task',`document.querySelector(${q(paintRoot)}).textContent.includes(${q((i+1)+' gelöst')})`);
      if(i===0){await natureClick(paintRoot,'Tipp zeigen');await practiceRestore('colormixer','Kunst Farbmischung');}
      await natureClick(paintRoot,'Nächste Aufgabe');
    }
    await auditMenu('colormixer','Widget schließen');

    await openAuditWidget('clocksync','Uhrzeit-Macher');await auditWidgetMinimum('clocksync');
    const clockPracticeRoot=practiceRoot('clocksync');
    for(let i=0;i<practiceFixture.clocks.length;i++){
      const task=practiceFixture.clocks[i];
      await clickSelector(client,clockPracticeRoot+' [aria-label="'+task.hour+' Uhr einstellen"]');
      await clickSelector(client,clockPracticeRoot+' [aria-label="'+task.minute+' Minuten einstellen"]');
      await waitFor(client,'real clock solution '+i,`document.querySelector(${q(clockPracticeRoot+' [role="status"]')}).textContent.includes('Richtig eingestellt!')`);
      const angle=(task.hour%12)*30+task.minute*0.5;
      await waitFor(client,'hour hand moves between numbers',`document.querySelector(${q(clockPracticeRoot+' [data-clock-hand="hour"]')}).getAttribute('transform')===${q('rotate('+angle+' 50 50)')}`);
      if(i===1){await natureClick(clockPracticeRoot,'Digitalhilfe zeigen');await practiceRestore('clocksync','Uhrzeit-Macher');}
      await practiceScreen('clocksync');await natureClick(clockPracticeRoot,'Nächste Uhr');
    }
    await clickSelector(client,clockPracticeRoot+' [aria-label="11 Uhr einstellen"]');await clickSelector(client,clockPracticeRoot+' [aria-label="55 Minuten einstellen"]');await natureClick(clockPracticeRoot,'Minute +5');await natureClick(clockPracticeRoot,'Digitalhilfe zeigen');
    await waitFor(client,'clock minute carry reaches twelve',`document.querySelector(${q(clockPracticeRoot)}).textContent.includes('Eingestellt: 12:00')`);
    await natureClick(clockPracticeRoot,'Minute −5');await waitFor(client,'clock reverse carry restores eleven fifty-five',`document.querySelector(${q(clockPracticeRoot)}).textContent.includes('Eingestellt: 11:55')`);
    await auditMenu('clocksync','Widget schließen');

    await openAuditWidget('kidweather','Wetterfrosch Station');await auditWidgetMinimum('kidweather');
    const clothingRoot=practiceRoot('kidweather');
    const clothingButton=id=>practiceFixture.items.find(x=>x.id===id);
    for(let i=0;i<practiceFixture.weather.length;i++){
      const task=practiceFixture.weather[i];
      if(task.id==='tempest'){
        await natureClick(clothingRoot,'☂️ Den Schirm aufspannen');await natureClick(clothingRoot,'Auswahl prüfen');await waitFor(client,'umbrella never marked safe in thunderstorm',`document.querySelector(${q(clothingRoot+' [role="status"]')}).textContent.includes('schützen nicht vor Blitzschlag')&&!document.querySelector(${q(clothingRoot+' [role="status"]')}).textContent.startsWith('Passend!')`);
        await natureClick(clothingRoot,'🏠 In ein festes Gebäude gehen');
      }else{await natureClick(clothingRoot,'Auswahl prüfen');await waitFor(client,'missing weather clothing explains the error',`document.querySelector(${q(clothingRoot+' [role="status"]')}).textContent.includes('Es fehlt:')`);for(const id of task.required){const item=clothingButton(id);await natureClick(clothingRoot,item.emoji+' '+item.label);}}
      await natureClick(clothingRoot,'Auswahl prüfen');await waitFor(client,'weather choice is factually correct '+task.id,`document.querySelector(${q(clothingRoot+' [role="status"]')}).textContent.startsWith('Passend!')`);
      await practiceScreen('kidweather');if(i===1||i===4)await practiceRestore('kidweather','Wetterfrosch Station');
      await natureClick(clothingRoot,'Nächstes Wetter');
    }
    await auditMenu('kidweather','Widget schließen');

    await openAuditWidget('shadowshapes','Symmetrie-Spiel');await auditWidgetMinimum('shadowshapes');
    const mirrorRoot=practiceRoot('shadowshapes');
    for(let puzzleIndex=0;puzzleIndex<practiceFixture.puzzles.length;puzzleIndex++){
      const puzzle=practiceFixture.puzzles[puzzleIndex];await practiceSelect(mirrorRoot,'Symmetrie-Motiv',puzzleIndex);
      const modes=puzzleIndex===0?['classic','swap','rotate']:['classic'];
      for(const mode of modes){await practiceSelect(mirrorRoot,'Symmetrie-Modus',mode);
        await natureClick(mirrorRoot,'Motiv prüfen');await waitFor(client,'incorrect symmetry is detected',`document.querySelector(${q(mirrorRoot+' [role="status"]')}).textContent.startsWith('Noch nicht.')`);
        const swap=[0,2,1,4,3,6,5];
        for(let page=0;page<Math.ceil(puzzle.rows/3);page++){
          const observed=await evaluate(client,`Array.from(document.querySelectorAll(${q(mirrorRoot+' [data-symmetry-left]')})).map(c=>({key:c.dataset.symmetryLeft,value:Number(c.dataset.color)}))`);
          if(observed.some(c=>{const [r,col]=c.key.split('-').map(Number);return c.value!==puzzle.presets[r][col];}))throw Error('Displayed symmetry template disagrees with fixture');
          for(let r=page*3;r<Math.min(page*3+3,puzzle.rows);r++)for(let c=0;c<puzzle.size;c++){
            const value=mode==='rotate'?puzzle.presets[puzzle.rows-1-r][puzzle.size-1-c]:puzzle.presets[r][puzzle.size-1-c],expected=mode==='swap'?swap[value]:value;
            if(!expected)continue;
            await natureClick(mirrorRoot,['Radierer','Rot','Blau','Gold','Grün','Pink','Schwarz'][expected]);
            await clickSelector(client,mirrorRoot+' [data-symmetry-cell="'+r+'-'+c+'"]');
          }
          await practiceScreen('shadowshapes');if(page===0&&puzzleIndex===0)await practiceRestore('shadowshapes','Symmetrie-Spiel');
          if(page<Math.ceil(puzzle.rows/3)-1)await natureClick(mirrorRoot,'Nächste Zeilen');
        }
        await natureClick(mirrorRoot,'Motiv prüfen');await waitFor(client,'complete symmetry solution '+puzzleIndex+' '+mode,`document.querySelector(${q(mirrorRoot+' [role="status"]')}).textContent.startsWith('Richtig!')`);
      }
    }
    await practiceRestore('shadowshapes','Symmetrie-Spiel');await auditMenu('shadowshapes','Widget schließen');

    await openAuditWidget('riddle','Scherz- & Logikrätsel');await auditWidgetMinimum('riddle');
    const riddlePracticeRoot=practiceRoot('riddle');
    for(const [category,label] of [['Tiere','🐾 Tiere'],['Schule','🎒 Schule'],['Natur','🌲 Natur'],['Scherzfragen','😜 Witze']]){
      await natureClick(riddlePracticeRoot,label);
      const questions=practiceFixture.riddles.filter(r=>r.category===category);
      for(let i=0;i<questions.length;i++){
        const question=await evaluate(client,`document.querySelector(${q(riddlePracticeRoot+' h3')}).textContent`),fixture=questions.find(r=>question.includes(r.q));if(!fixture)throw Error('Unexpected local riddle '+question);
        await natureClick(riddlePracticeRoot,'Tipp anzeigen 🔎');await practiceScreen('riddle');
        await natureClick(riddlePracticeRoot,'Lösung zeigen 💡');await waitFor(client,'riddle solution is correct',`document.querySelector(${q(riddlePracticeRoot)}).textContent.includes(${q(fixture.a)})`);
        await practiceScreen('riddle');
        await clickSelector(client,riddlePracticeRoot+' button[title="Neues Rätsel erfinden"]');
        await waitFor(client,'new category riddle changes immediately',`document.querySelector(${q(riddlePracticeRoot+' h3')}).textContent!==${q(question)}`);
      }
    }
    await setInputByLabel(client,'Eigenes Rätsel-Thema','Mein eigenes Thema');await natureClick(riddlePracticeRoot,'Tipp anzeigen 🔎');await practiceRestore('riddle','Scherz- & Logikrätsel');await auditMenu('riddle','Widget schließen');
    console.log('✓ Content block: five paint recipes, minute carry and actual clock hands, weather temperature/clothing and storm shelter, all fifteen symmetry motifs and three transformations, every local riddle category, native controls and exact restore.');

    // Mathematics content audit: solve actual visible clues, not persisted solutions.
    const mathEqAnswer=async root=>{const text=await evaluate(client,`document.querySelector(${q(root+' [data-math-equation]')}).textContent`);const m=text.match(/(\d+)\s*([+−×÷])\s*(\d+)/);if(!m)throw Error('Unrecognized duel equation '+text);const a=Number(m[1]),b=Number(m[3]);return m[2]==='+'?a+b:m[2]==='−'?a-b:m[2]==='×'?a*b:a/b;};
    await openAuditWidget('mathduel','Mathe-Duell');await auditWidgetMinimum('mathduel');
    const duelRoot=practiceRoot('mathduel');
    // Reproduce the original 4:3 -> 4:4 dead-end, then finish with the actual winner.
    for(const player of [0,0,0,0,1,1,1,1,1]){
      const answer=await mathEqAnswer(duelRoot),target=duelRoot+' [data-team="'+player+'"][data-math-choice="'+answer+'"]';
      if(player===0&&await evaluate(client,`document.querySelector(${q(duelRoot+' [data-team-score="0"]')}).textContent.includes(': 0 Punkte')`)){
        const wrong=await evaluate(client,`Array.from(document.querySelectorAll(${q(duelRoot+' [data-team="0"][data-math-choice]')})).map(b=>Number(b.dataset.mathChoice)).find(n=>n!==${answer})`);
        await clickSelector(client,duelRoot+' [data-team="0"][data-math-choice="'+wrong+'"]');await waitFor(client,'duel wrong answer gives actual feedback',`document.querySelector(${q(duelRoot+' [role="status"]')}).textContent.includes('noch nicht')`);
      }
      await clickSelector(client,target);await practiceScreen('mathduel');
      const winner=await evaluate(client,`document.querySelector(${q(duelRoot+' [role="status"]')}).textContent.includes('gewinnt')`);
      if(winner)break;
      await practiceRestore('mathduel','Mathe-Duell');await natureClick(duelRoot,'Nächste Duellaufgabe');
    }
    await waitFor(client,'4:3 duel continues through 4:4 to Team 2 winning',`document.querySelector(${q(duelRoot+' [role="status"]')}).textContent.includes('Team 2 gewinnt')`);await practiceRestore('mathduel','Mathe-Duell');
    for(const level of ['easy','medium','hard'])for(const op of ['+','−','×','÷']){
      await practiceSelect(duelRoot,'Duell-Schwierigkeit',level);await practiceSelect(duelRoot,'Duell-Rechenart',op);const answer=await mathEqAnswer(duelRoot);
      if(!Number.isInteger(answer)||answer<0)throw Error('Invalid duel answer');await clickSelector(client,duelRoot+' [data-team="0"][data-math-choice="'+answer+'"]');await waitFor(client,'duel actual operation '+level+' '+op,`document.querySelector(${q(duelRoot+' [data-team-score="0"]')}).textContent.includes(': 1 Punkte')`);await practiceScreen('mathduel');
    }
    await auditMenu('mathduel','Widget schließen');

    await openAuditWidget('mathpyramid','Mathe-Pyramide');await auditWidgetMinimum('mathpyramid');const pyramidRoot=practiceRoot('mathpyramid');
    for(const level of ['Einfach','Mittel','Schwer'])for(const range of [10,20,100,1000]){
      await natureClick(pyramidRoot,level);await natureClick(pyramidRoot,'ZR '+range);
      await natureClick(pyramidRoot,'Pyramide prüfen');await waitFor(client,'pyramid missing stones are explained',`document.querySelector(${q(pyramidRoot+' [role="status"]')}).textContent.includes('Es fehlen noch')`);
      await natureClick(pyramidRoot,'Denk-Tipp');await practiceScreen('mathpyramid');
      const observed=await evaluate(client,`Array.from(document.querySelectorAll(${q(pyramidRoot+' [data-pyramid-index]')})).map(el=>({index:Number(el.dataset.pyramidIndex),given:el.dataset.given==='true',value:el.value,label:el.getAttribute('aria-label')}))`);
      const solution=observed.map(v=>v.given?Number(v.value):null),relations=[[0,1,2],[1,3,4],[2,4,5]];
      for(let pass=0;pass<6;pass++)for(const [top,left,right]of relations){if(solution[top]===null&&solution[left]!==null&&solution[right]!==null)solution[top]=solution[left]+solution[right];if(solution[left]===null&&solution[top]!==null&&solution[right]!==null)solution[left]=solution[top]-solution[right];if(solution[right]===null&&solution[top]!==null&&solution[left]!==null)solution[right]=solution[top]-solution[left];}
      if(solution.some(n=>n===null||!Number.isInteger(n)||n<0||n>range))throw Error('Pyramid clues are not uniquely solvable in the selected range');
      const editable=observed.filter(v=>!v.given);for(const v of editable)await setInputByLabel(client,v.label,String(solution[v.index]+1));
      await natureClick(pyramidRoot,'Pyramide prüfen');await waitFor(client,'pyramid incorrect arithmetic is detected',`document.querySelector(${q(pyramidRoot+' [role="status"]')}).textContent.includes('noch nicht')`);
      for(const v of editable)await setInputByLabel(client,v.label,String(solution[v.index]));
      await natureClick(pyramidRoot,'Pyramide prüfen');await waitFor(client,'pyramid solved from independent visible clues',`document.querySelector(${q(pyramidRoot+' [role="status"]')}).textContent.includes('Alles richtig')`);await practiceScreen('mathpyramid');
      if(range===10)await practiceRestore('mathpyramid','Mathe-Pyramide');
    }
    await practiceRestore('mathpyramid','Mathe-Pyramide');await auditMenu('mathpyramid','Widget schließen');

    await openAuditWidget('mathbalancer','Gewichte-Waage');await auditWidgetMinimum('mathbalancer');const balanceRoot=practiceRoot('mathbalancer');
    for(let i=0;i<8;i++){
      const weights=await evaluate(client,`({left:Number(document.querySelector(${q(balanceRoot+' [data-balance-equation]')}).dataset.left),known:Number(document.querySelector(${q(balanceRoot+' [data-balance-equation]')}).dataset.known)})`),answer=weights.left-weights.known;
      const choices=await evaluate(client,`Array.from(document.querySelectorAll(${q(balanceRoot+' [data-math-choice]')})).map(b=>Number(b.dataset.mathChoice))`);if(!choices.includes(answer)||new Set(choices).size!==8)throw Error('Scale correct answer is missing or choices repeat');
      await clickSelector(client,balanceRoot+' [data-math-choice="'+choices.find(n=>n!==answer)+'"]');await waitFor(client,'wrong scale selection explains imbalance',`/Zu schwer|Noch zu leicht/.test(document.querySelector(${q(balanceRoot+' [role="status"]')}).textContent)`);
      await natureClick(balanceRoot,'Tipp anzeigen');await practiceScreen('mathbalancer');if(i===0)await practiceRestore('mathbalancer','Gewichte-Waage');
      await clickSelector(client,balanceRoot+' [data-math-choice="'+answer+'"]');await waitFor(client,'scale solved by independently calculated difference',`document.querySelector(${q(balanceRoot+' [role="status"]')}).textContent.includes('Perfekt ausgewogen')`);await practiceScreen('mathbalancer');
      if(i===0)await practiceRestore('mathbalancer','Gewichte-Waage');await natureClick(balanceRoot,'Nächste Waage');
    }
    await auditMenu('mathbalancer','Widget schließen');
    console.log('✓ Math block: active mathcards/mathchain studio restore and editable feedback, duel 4:3 -> 4:4 -> true winner and all levels/operations, all pyramid clue patterns/ranges, eight actual balance equations and exact persisted choices.');

    // The catalog's legacy fraction entries use the active shared visualizer.
    for(const [type,search] of [['fractions','Bruch-Visualisierer · Vergleich'],['fractioncake','Bruch-Kuchen'],['fractiongrid','Bruch-Raster']]){
      await openAuditWidget(type,search);await auditWidgetMinimum(type);const root=practiceRoot(type);
      const before=await evaluate(client,`document.querySelector(${q(root)}).dataset.fractionPrimary`);
      const increase=await evaluate(client,`Array.from(document.querySelectorAll(${q(root+' button')})).find(b=>b.getAttribute('aria-label')?.endsWith('Zähler erhöhen'))?.getAttribute('aria-label')`);
      if(!increase)throw Error('Missing fraction numerator control');
      await clickSelector(client,root+' [aria-label="'+increase+'"]');
      const changed=await evaluate(client,`document.querySelector(${q(root)}).dataset.fractionPrimary`);
      if(before===changed)throw Error('Fraction control did not change the actual fraction');
      await practiceRestore(type,search);
      await waitFor(client,type+' preserves edited canonical fraction',`document.querySelector(${q(root)}).dataset.fractionPrimary===${q(changed)}`);
      await auditMenu(type,'Widget schließen');await openAuditWidget(type,search);
      await waitFor(client,type+' close restores the actual fraction',`document.querySelector(${q(root)}).dataset.fractionPrimary===${q(changed)}`);
      await practiceScreen(type);await auditMenu(type,'Widget schließen');
    }
    await openAuditWidget('moneycalc','Taschengeld-Zähler');await auditWidgetMinimum('moneycalc');const moneyRoot=practiceRoot('moneycalc');
    await clickSelector(client,moneyRoot+' [aria-label="20 c hinzufügen"]');await clickSelector(client,moneyRoot+' [aria-label="10 c hinzufügen"]');
    await waitFor(client,'money counts actual coins exactly',`Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTotal)===.3`);
    await practiceRestore('moneycalc','Taschengeld-Zähler');
    await waitFor(client,'money count survives reopening',`Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTotal)===.3`);
    await natureClick(moneyRoot,'Passend zahlen');
    for(const level of ['Einfach','Mittel','Schwer']){
    await natureClick(moneyRoot,level);
    await clickSelector(client,moneyRoot+' [aria-label="1 c hinzufügen"]');await natureClick(moneyRoot,'Betrag prüfen');
    await waitFor(client,'underpayment is explained '+level,`document.querySelector(${q(moneyRoot)}).textContent.includes('Es fehlen noch')`);
    await practiceRestore('moneycalc','Taschengeld-Zähler');
    await clickSelector(client,moneyRoot+' [aria-label="1 c entfernen"]');
    // All levels have a target at most 100 euros; 100 euros plus one cent is too much.
    await clickSelector(client,moneyRoot+' [aria-label="100 € hinzufügen"]');await clickSelector(client,moneyRoot+' [aria-label="1 c hinzufügen"]');await natureClick(moneyRoot,'Betrag prüfen');
    await waitFor(client,'overpayment is explained '+level,`document.querySelector(${q(moneyRoot)}).textContent.includes('zu viel aufgelegt')`);
    await practiceRestore('moneycalc','Taschengeld-Zähler');
    await clickSelector(client,moneyRoot+' [aria-label="100 € entfernen"]');await clickSelector(client,moneyRoot+' [aria-label="1 c entfernen"]');
    await waitFor(client,'removing wrong money returns to zero '+level,`Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTotal)===0`);
    const cents=Math.round(100*await evaluate(client,`Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTarget)`));
    let remaining=cents;
    for(const [value,label]of [[10000,'100 €'],[5000,'50 €'],[2000,'20 €'],[1000,'10 €'],[500,'5 €'],[200,'2 €'],[100,'1 €'],[50,'50 c'],[20,'20 c'],[10,'10 c'],[5,'5 c'],[2,'2 c'],[1,'1 c']]){
      while(remaining>=value){await clickSelector(client,moneyRoot+' [aria-label="'+label+' hinzufügen"]');remaining-=value;}
    }
    await natureClick(moneyRoot,'Betrag prüfen');
    await waitFor(client,'independently composed money reaches the target',`document.querySelector(${q(moneyRoot)}).textContent.includes('Genau richtig')`);
    await practiceRestore('moneycalc','Taschengeld-Zähler');
    await waitFor(client,'money preserves exact target amount and success',`Math.round(100*Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTarget))===${cents}&&Math.round(100*Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTotal))===${cents}&&document.querySelector(${q(moneyRoot)}).textContent.includes('Genau richtig')`);
    }
    await practiceScreen('moneycalc');await auditMenu('moneycalc','Widget schließen');

    // Geometry/estimation block: inspect rendered shapes, rays and individual jar items.
    await openAuditWidget('geometry','Geometrie-Muster');await auditWidgetMinimum('geometry');const geometryRoot=practiceRoot('geometry');
    await waitFor(client,'third-grade geometry opens in shape comparison mode',`document.querySelector(${q(geometryRoot)}).dataset.geometryMode==='compare'`);
    await natureClick(geometryRoot,'Muster bauen');
    await waitFor(client,'teacher selects the pattern workspace',`document.querySelector(${q(geometryRoot)}).dataset.geometryMode==='pattern'`);
    await natureClick(geometryRoot,'Alles löschen');
    for(const [shape,color] of [['Kreis','Rot'],['Quadrat','Gelb'],['Rechteck','Grün'],['Dreieck','Blau']]){
      await natureClick(geometryRoot,shape);await clickSelector(client,geometryRoot+' [aria-label="'+color+'"]');
      await setInputByLabel(client,'Formgröße','76');await setInputByLabel(client,'Drehwinkel','330');await natureClick(geometryRoot,'Form mittig setzen');
    }
    await waitFor(client,'four distinct geometric placements',`document.querySelector(${q(geometryRoot)}).dataset.geometryCount==='4'`);
    await natureClick(geometryRoot,'Letzte zurück');await waitFor(client,'geometry undo removes only the last shape',`document.querySelector(${q(geometryRoot)}).dataset.geometryCount==='3'`);
    await practiceRestore('geometry','Geometrie-Muster');
    await natureClick(geometryRoot,'2D ↔ 3D');
    for(const [shape,solid,properties] of [['Kreis','Kugel','eine gekrümmte Oberfläche'],['Quadrat','Würfel','12 Kanten'],['Rechteck','Quader','12 Kanten'],['Dreieck','Dreiecksprisma','9 Kanten']]){
      await natureClick(geometryRoot,shape);await practiceScreen('geometry');
      await waitFor(client,'geometry properties match '+shape,`document.querySelector(${q(geometryRoot)}).textContent.includes(${q(solid)})&&document.querySelector(${q(geometryRoot)}).textContent.includes(${q(properties)})`);
    }
    const prismBefore=await evaluate(client,`document.querySelector(${q(geometryRoot+' svg[aria-label="Dreiecksprisma"]')}).innerHTML`);
    await setInputByLabel(client,'3D-Körper drehen','-35');
    await waitFor(client,'triangular prism really rotates without changing topology',`document.querySelector(${q(geometryRoot+' svg[aria-label="Dreiecksprisma"]')}).innerHTML!==${q(prismBefore)}&&document.querySelectorAll(${q(geometryRoot+' svg[aria-label="Dreiecksprisma"] line')}).length===9`);
    await practiceRestore('geometry','Geometrie-Muster');await auditMenu('geometry','Widget schließen');

    await openAuditWidget('shapepuzzle','Formen-Entdecker');await auditWidgetMinimum('shapepuzzle');const shapeRoot=practiceRoot('shapepuzzle');
    for(const [sides,vertices,edges,faces] of [[3,4,6,4],[4,8,12,6],[5,10,15,7],[6,12,18,8]]){
      await waitFor(client,'next actual polygon',`document.querySelector(${q(shapeRoot)}).dataset.shapeSides===${q(String(sides))}`);
      await clickSelector(client,shapeRoot+' [aria-label="Ecke 1"]');await clickSelector(client,shapeRoot+' [aria-label="Seite 1"]');
      if(sides===3)await practiceRestore('shapepuzzle','Formen-Entdecker');
      await clickSelector(client,shapeRoot+' [aria-label="'+(sides===3?4:3)+' Ecken antworten"]');
      await waitFor(client,'wrong corner count remains editable',`document.querySelector(${q(shapeRoot+' [role="status"]')}).textContent.includes('stimmt noch nicht')`);
      await clickSelector(client,shapeRoot+' [aria-label="'+sides+' Ecken antworten"]');
      await waitFor(client,'correct polygon count',`document.querySelector(${q(shapeRoot+' [role="status"]')}).textContent.includes('Richtig!')`);await practiceScreen('shapepuzzle');
      if(sides===3)await practiceRestore('shapepuzzle','Formen-Entdecker');
      await natureClick(shapeRoot,'3D Körper');
      await waitFor(client,'actual solid edges and vertices match Euler topology',`document.querySelectorAll(${q(shapeRoot+' [data-solid-edge]')}).length===${edges}&&document.querySelectorAll(${q(shapeRoot+' [data-solid-vertex]')}).length===${vertices}&&document.querySelector(${q(shapeRoot)}).textContent.includes(${q(faces+' Flächen')})`);
      await setInputByLabel(client,'Körper drehen','-45');await practiceScreen('shapepuzzle');if(sides===3)await practiceRestore('shapepuzzle','Formen-Entdecker');await natureClick(shapeRoot,'Nächste Form');
    }
    await auditMenu('shapepuzzle','Widget schließen');

    await openAuditWidget('angledetective','Winkel-Detektiv');await auditWidgetMinimum('angledetective');const angleRoot=practiceRoot('angledetective');
    for(const level of ['Grundwinkel','Gemischt','10°-Schritte']){
      await natureClick(angleRoot,level);
      const target=await evaluate(client,`(() => {const ray=document.querySelector(${q(angleRoot+' svg line[stroke="#3b82f6"]')});return Math.round(Math.atan2(50-Number(ray.getAttribute('y2')),50-Number(ray.getAttribute('x2')))*180/Math.PI);})()`);
      const wrong=target<=90?180:0;
      await setInputByLabel(client,'Geschätzten Winkel einstellen',String(wrong));await natureClick(angleRoot,'Schätzung prüfen');await practiceScreen('angledetective');
      await waitFor(client,'wrong angular estimate shows independently measured deviation',`document.querySelector(${q(angleRoot)}).textContent.includes(${q(Math.abs(wrong-target)+'°')})`);
      await practiceRestore('angledetective','Winkel-Detektiv');
      await setInputByLabel(client,'Geschätzten Winkel einstellen',String(target));
      await waitFor(client,'editing angular estimate clears stale solution',`document.querySelector(${q(angleRoot)}).textContent.includes('Schätzung geändert.')&&!document.querySelector(${q(angleRoot)}).textContent.includes('Ziel:')`);
      await natureClick(angleRoot,'Schätzung prüfen');
      await waitFor(client,'exact independently measured angle succeeds',`document.querySelector(${q(angleRoot)}).textContent.includes(${q('Sehr genau: '+target+'°')})`);
      await practiceRestore('angledetective','Winkel-Detektiv');await natureClick(angleRoot,'Nächster Winkel');
    }
    await auditMenu('angledetective','Widget schließen');

    await openAuditWidget('estimationjar','Schätz-Glas');await auditWidgetMinimum('estimationjar');const jarRoot=practiceRoot('estimationjar');
    for(const [level,min,max,step] of [['10–25',10,25,1],['25–60',25,60,5],['60–120',60,120,5]]){
      await natureClick(jarRoot,level);
      for(const content of ['beads','marbles','stars','cookies','gummybears','coins']){
        await practiceSelect(jarRoot,'Glas-Inhalt',content);
        const count=await evaluate(client,`document.querySelectorAll(${q(jarRoot+' [data-jar-item]')}).length`);
        if(count<min||count>max)throw Error('Jar quantity outside selected range');
        await waitFor(client,'estimate starts independently of hidden amount',`Number(document.querySelector(${q(jarRoot+' input')}).value)===${Math.round((min+max)/2/step)*step}`);
        const wrong=count===min?max:min;await setInputByLabel(client,'Menge schätzen',String(wrong));await natureClick(jarRoot,'Schätzung prüfen');
        await waitFor(client,'jar independently counted amount is revealed',`document.querySelector(${q(jarRoot)}).textContent.includes(${q('Es sind '+count)})||document.querySelector(${q(jarRoot)}).textContent.includes(${q('Sehr gut geschätzt: '+count)})`);
        await practiceScreen('estimationjar');
        if(content==='beads')await practiceRestore('estimationjar','Schätz-Glas');
        await setInputByLabel(client,'Menge schätzen',String(count));await natureClick(jarRoot,'Schätzung prüfen');
        await waitFor(client,'each exact quantity is selectable including nonmultiples of five',`document.querySelector(${q(jarRoot)}).textContent.includes(${q('Exakt getroffen: '+count)})`);
      }
      await practiceRestore('estimationjar','Schätz-Glas');await natureClick(jarRoot,'Neues Glas');
    }
    await auditMenu('estimationjar','Widget schließen');

    await openAuditWidget('divrobot','Teilbarkeits-Roboter');await auditWidgetMinimum('divrobot');const robotRoot=practiceRoot('divrobot');
    for(const level of ['Leicht','Mittel','Schwer'])for(const rule of [2,3,4,5,6,8,9,10]){
      await natureClick(robotRoot,level);await clickSelector(client,robotRoot+' [aria-label="Teilbarkeit durch '+rule+'"]');
      await natureClick(robotRoot,'Neu füllen');
      const numbers=await evaluate(client,`Array.from(document.querySelectorAll(${q(robotRoot+' [data-div-number]')})).map(b=>Number(b.dataset.divNumber))`),fitting=numbers.filter(n=>n%rule===0),wrong=numbers.find(n=>n%rule!==0);
      if(new Set(numbers).size!==6||fitting.length!==3)throw Error('Robot round lacks balanced unique choices');
      await clickSelector(client,robotRoot+' [data-div-number="'+wrong+'"]');await practiceScreen('divrobot');
      await waitFor(client,'nondivisible choice consumed once',`document.querySelector(${q(robotRoot+' [data-div-number="'+wrong+'"]')}).disabled&&document.querySelector(${q(robotRoot)}).textContent.includes('mit Rest')`);
      if(rule===2)await practiceRestore('divrobot','Teilbarkeits-Roboter');
      for(const n of fitting)await clickSelector(client,robotRoot+' [data-div-number="'+n+'"]');
      await waitFor(client,'all three actual divisible numbers finish the round',`document.querySelector(${q(robotRoot)}).textContent.includes('Alle passenden Zahlen gefunden!')&&Number(document.querySelector(${q(robotRoot)}).dataset.divScore)>=30`);
      await practiceScreen('divrobot');if(rule===2)await practiceRestore('divrobot','Teilbarkeits-Roboter');
    }
    await auditMenu('divrobot','Widget schließen');

    // Interaction/clock block: real feedback, physical geometry and exact completed-state restoration.
    await openAuditWidget('challenge','Klassen-Challenge');await auditWidgetMinimum('challenge');const challengeRoot=practiceRoot('challenge');
    for(let i=1;i<=6;i++){
      await waitFor(client,'six distinct class missions '+i,`document.querySelector(${q(challengeRoot)}).textContent.includes(${q('Mission '+i)})`);
      await natureClick(challengeRoot,'Klasse geschafft! 💪');
      await waitFor(client,'mission completion locks the award',`Array.from(document.querySelectorAll(${q(challengeRoot+' button')})).some(b=>b.disabled&&b.textContent.includes('Erledigt!'))`);
      if(i===1)await practiceRestore('challenge','Klassen-Challenge');
      await natureClick(challengeRoot,'🎲 Neu');
    }
    await practiceScreen('challenge');await auditMenu('challenge','Widget schließen');

    await openAuditWidget('secretagent','Klassen-Kryptograph');await auditWidgetMinimum('secretagent');const agentRoot=practiceRoot('secretagent');
    await setInputByLabel(client,'Geheimtext','Zebra ÄÖ!');await setInputByLabel(client,'Cäsar-Schlüssel','3');
    await waitFor(client,'Caesar wraps Z and preserves punctuation/umlauts',`document.querySelector(${q(agentRoot+' [aria-label="Verschlüsselter Text"]')}).textContent==='Cheud ÄÖ!'`);
    await natureClick(agentRoot,'Anleitung ❓');await practiceScreen('secretagent');await practiceRestore('secretagent','Klassen-Kryptograph');
    await natureClick(agentRoot,'Neuer Tresor');
    for(let guess=1;guess<=10;guess++){
      await setInputByLabel(client,'Tresorzahl',String(guess));await natureClick(agentRoot,'Drehen & Testen');
      if(await evaluate(client,`document.querySelector(${q(agentRoot)}).textContent.includes('Schloss geknackt')`))break;
      await waitFor(client,'wrong safe guess guides upwards',`document.querySelector(${q(agentRoot)}).textContent.includes('Höher drehen')`);
    }
    await waitFor(client,'safe solved through public hints',`document.querySelector(${q(agentRoot)}).textContent.includes('Schloss geknackt')`);
    await practiceRestore('secretagent','Klassen-Kryptograph');await auditMenu('secretagent','Widget schließen');

    await openAuditWidget('weightscale','Waagen-Schätzer');await auditWidgetMinimum('weightscale');const scaleRoot=practiceRoot('weightscale');
    await waitFor(client,'heavier left pan hangs lower',`Number(document.querySelector(${q(scaleRoot+' svg g')}).getAttribute('transform').split('(')[1].split(' ')[0])<0`);
    await natureClick(scaleRoot,'Rätsel 🕵️');
    for(const [label,weight] of [['🍏 Apfel',150],['📚 Buch',400],['🏆 Pokal',750],['💎 Diamant',50],['🎒 Schulranzen',1200],['🐱 Kätzchen',2000]]){
      await natureClick(scaleRoot,label);await natureClick(scaleRoot,'+500g');
      if(weight<500){await waitFor(client,'heavier right pan hangs lower',`Number(document.querySelector(${q(scaleRoot+' svg g')}).getAttribute('transform').split('(')[1].split(' ')[0])>0`);await natureClick(scaleRoot,'−500g');}
      else await natureClick(scaleRoot,'Leeren 🗑️');
      let remaining=weight;for(const amount of [500,100,50,10])while(remaining>=amount){await natureClick(scaleRoot,'+'+amount+'g');remaining-=amount;}
      await waitFor(client,'mystery is really balanced '+label,`document.querySelector(${q(scaleRoot)}).dataset.rightWeight===${q(String(weight))}&&document.querySelector(${q(scaleRoot)}).textContent.includes('Perfekt ausbalanciert')&&document.querySelector(${q(scaleRoot+' svg g')}).getAttribute('transform')==='rotate(0 50 25)'`);
      if(weight===150)await practiceRestore('weightscale','Waagen-Schätzer');await practiceScreen('weightscale');
    }
    await auditMenu('weightscale','Widget schließen');

    await openAuditWidget('reflexgame','Blitz-Reaktions-Trainer');await auditWidgetMinimum('reflexgame');const reflexRoot=practiceRoot('reflexgame');
    await natureClick(reflexRoot,'Start Duell ⏱️');await clickSelector(client,reflexRoot+' [aria-label="Team Links drücken"]');
    await waitFor(client,'early real tap cancels the round',`document.querySelector(${q(reflexRoot)}).textContent.includes('Links: Fehlstart!')`);
    await sleep(5200);await waitFor(client,'cancelled timer cannot resurrect the signal',`!document.querySelector(${q(reflexRoot)}).textContent.includes('JETZT DRÜCKEN')`);
    await practiceRestore('reflexgame','Blitz-Reaktions-Trainer');await natureClick(reflexRoot,'Start Duell ⏱️');
    await waitFor(client,'real reaction timer signals',`document.querySelector(${q(reflexRoot)}).textContent.includes('JETZT DRÜCKEN')`);
    await evaluate(client,`document.querySelector(${q(reflexRoot)}).focus()`);await pressAuditKey('l','KeyL');
    await waitFor(client,'advertised keyboard actually wins the duel',`document.querySelector(${q(reflexRoot)}).textContent.includes('Team RECHTS gewinnt!')`);
    await clickSelector(client,reflexRoot+' [aria-label="Team Links drücken"]');await waitFor(client,'later tap cannot replace the winner',`document.querySelector(${q(reflexRoot)}).textContent.includes('Team RECHTS gewinnt!')`);
    await practiceRestore('reflexgame','Blitz-Reaktions-Trainer');await natureClick(reflexRoot,'Nochmal');
    await auditMenu('reflexgame','Widget schließen');await openAuditWidget('reflexgame','Blitz-Reaktions-Trainer');
    await waitFor(client,'closing a running round explicitly interrupts it',`document.querySelector(${q(reflexRoot)}).textContent.includes('Runde unterbrochen')`);
    await sleep(5200);await waitFor(client,'closed timer cannot return on remount',`!document.querySelector(${q(reflexRoot)}).textContent.includes('JETZT DRÜCKEN')`);
    await practiceScreen('reflexgame');await auditMenu('reflexgame','Widget schließen');

    await openAuditWidget('clockpuzzle','Uhren-Lern-Trainer');await auditWidgetMinimum('clockpuzzle');const clockPuzzleRoot=practiceRoot('clockpuzzle');
    const readPuzzleClock=()=>evaluate(client,`(() => {const svg=document.querySelector(${q(clockPuzzleRoot+' svg')});const degrees=color=>Number(svg.querySelector('line[stroke="'+color+'"]').getAttribute('transform').split('(')[1].split(' ')[0]);const m=Math.round(degrees('#ea580c')/6);const h=Math.round((degrees('#1e293b')-m*0.5)/30)||12;return {h,m,text:String(h).padStart(2,'0')+':'+String(m).padStart(2,'0')};})()`);
    for(const level of ['Volle Stunden','Halbe Stunden','Viertelstunden']){
      await natureClick(clockPuzzleRoot,level);await sleep(100);
      const target=await readPuzzleClock();const choices=await evaluate(client,`Array.from(document.querySelectorAll(${q(clockPuzzleRoot+' button')})).map(b=>b.textContent.trim()).filter(s=>/^\\d\\d:\\d\\d Uhr$/.test(s))`);
      if(choices.length!==4||new Set(choices).size!==4||!choices.includes(target.text+' Uhr'))throw new Error('Clock choices do not match its independently decoded hands');
      await natureClick(clockPuzzleRoot,choices.find(c=>c!==target.text+' Uhr'));await waitFor(client,'wrong clock reading explains the hands',`(document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('passt noch nicht')||document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('Die Minuten stimmen.'))`);
      await natureClick(clockPuzzleRoot,target.text+' Uhr');await waitFor(client,'independent clock reading correct',`document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('Richtig –')`);
      await practiceRestore('clockpuzzle','Uhren-Lern-Trainer');
      await natureClick(clockPuzzleRoot,'Uhr einstellen');await sleep(100);
      const goal=await evaluate(client,`document.querySelector(${q(clockPuzzleRoot)}).textContent.match(/Ziel: (\\d\\d):(\\d\\d)/).slice(1).map(Number)`);
      for(let h=12;h!==(goal[0]||12);h=h%12+1)await clickSelector(client,clockPuzzleRoot+' [aria-label="Stundenzeiger vor"]');
      const step=level==='Volle Stunden'?60:level==='Halbe Stunden'?30:15;for(let m=0;m<goal[1];m+=step)await clickSelector(client,clockPuzzleRoot+' [aria-label="Minutenzeiger vor"]');
      const setClock=await readPuzzleClock();if(setClock.h!==goal[0]||setClock.m!==goal[1])throw new Error('Clock controls and real hands disagree');
      await natureClick(clockPuzzleRoot,'Uhr prüfen');await waitFor(client,'clock setting solved',`document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('Richtig eingestellt.')`);
      await practiceRestore('clockpuzzle','Uhren-Lern-Trainer');await clickSelector(client,clockPuzzleRoot+' [aria-label="Stundenzeiger vor"]');
      await waitFor(client,'editing clears stale success',`!document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('Richtig eingestellt.')`);await natureClick(clockPuzzleRoot,'Uhr ablesen');
    }
    await practiceScreen('clockpuzzle');
    // One regular clock-learning entry; every tool retains its own existing snapshot.
    const clockStudioRoot='[data-widget-type="clockpuzzle"] [data-clock-learning-studio]';
    const clockStudioFits=async()=>{
      const result=await evaluate(client,`(() => {const root=document.querySelector(${q(clockStudioRoot)}),outer=root.getBoundingClientRect(),dialog=root.querySelector('[role="dialog"]')||root.querySelector('[data-clock-learning-panel="words"] [class*="absolute inset-0"]'),scope=dialog||root;return Array.from(scope.querySelectorAll('button')).filter(b=>b.getClientRects().length).map(b=>{const r=b.getBoundingClientRect(),points=[[r.left+8,r.top+8],[r.right-8,r.top+8],[r.left+8,r.bottom-8],[r.right-8,r.bottom-8],[r.left+r.width/2,r.top+r.height/2]],hits=points.map(([x,y])=>document.elementFromPoint(x,y));return {label:b.getAttribute('aria-label')||b.textContent.trim(),width:r.width,height:r.height,bottom:r.bottom,rootBottom:outer.bottom,cover:hits.map(h=>h?.getAttribute('aria-label')||h?.tagName),ok:r.width>=43&&r.height>=43&&r.top>=outer.top&&r.bottom<=outer.bottom+1&&(b.disabled||hits.every(hit=>hit===b||b.contains(hit)))};}).filter(r=>!r.ok);})()`);
      if(result.length)throw Error('Clock-learning controls clipped, overlapped or too small: '+JSON.stringify(result));
    };
    const clockStudioChoose=async tool=>{
      await clockStudioFits();
      await clickSelector(client,clockStudioRoot+' [data-clock-learning-mode="'+tool+'"]');
      await waitFor(client,'clock learning shows '+tool,`document.querySelector(${q(clockStudioRoot)}).dataset.clockLearningTool===${q(tool)}`);
      await clockStudioFits();
    };
    const clockSavedAnswer=await readPuzzleClock();await natureClick(clockPuzzleRoot,clockSavedAnswer.text+' Uhr');
    await waitFor(client,'trainer has a checked answer before tool switching',`document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('Richtig –')`);
    const clockTrainerSnapshot=await evaluate(client,`document.querySelector(${q(clockPuzzleRoot)}).innerText`);
    const clockTrainerHands=await readPuzzleClock();
    await clockStudioChoose('spoken');
    await clickSelector(client,clockPuzzleRoot+' [aria-label="3 Uhr einstellen"]');
    await clickSelector(client,clockPuzzleRoot+' [aria-label="0 Minuten einstellen"]');
    await natureClick(clockPuzzleRoot,'Nächste Uhr');
    await clickSelector(client,clockPuzzleRoot+' [aria-label="4 Uhr einstellen"]');
    await clickSelector(client,clockPuzzleRoot+' [aria-label="30 Minuten einstellen"]');
    await natureClick(clockPuzzleRoot,'Digitalhilfe zeigen');
    await waitFor(client,'spoken half five really uses 4:30 and correct hands',`(() => {const r=document.querySelector(${q(clockPuzzleRoot)});return r.textContent.includes('Richtig eingestellt!')&&r.textContent.includes('Ziel: 04:30')&&r.querySelector('[data-clock-hand="hour"]').getAttribute('transform')==='rotate(135 50 50)'&&r.querySelector('[data-clock-hand="minute"]').getAttribute('transform')==='rotate(180 50 50)';})()`);
    await clockStudioFits();
    const clockSpokenSnapshot=await evaluate(client,`document.querySelector(${q(clockPuzzleRoot)}).innerText`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-clock-learning-spoken.png'));
    await clockStudioChoose('words');await clickSelector(client,'[data-widget-type="clockpuzzle"] button[aria-label$="Einstellungen öffnen"]');
    await natureClick(clockStudioRoot,'💡 Üben');
    await setInputByLabel(client,'Stunde','23');await setInputByLabel(client,'Minute','55');
    await clockStudioFits();
    await waitFor(client,'combined word settings stay opaque',`(() => {const p=document.querySelector(${q(clockStudioRoot+' [data-clock-learning-panel="words"] [class*="absolute inset-0"]')});return p&&getComputedStyle(p).backgroundColor==='rgb(255, 255, 255)';})()`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-clock-learning-settings.png'));
    await natureClick(clockStudioRoot,'Fertig');
    await waitFor(client,'combined word clock shows midnight boundary correctly',`document.querySelector(${q(clockStudioRoot)}).textContent.includes('23:55')&&document.querySelector(${q(clockStudioRoot)}).textContent.includes('Fünf vor 12')`);
    await clockStudioFits();await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-clock-learning-words.png'));
    for(const action of ['Minimieren','Widget schließen']){
      await auditMenu('clockpuzzle',action);await openAuditWidget('clockpuzzle','Uhren-Lern-Trainer');
      await waitFor(client,'selected word exercise survives '+action,`document.querySelector(${q(clockStudioRoot)}).dataset.clockLearningTool==='words'&&document.querySelector(${q(clockStudioRoot)}).textContent.includes('23:55')`);
      await clockStudioChoose('trainer');
      await waitFor(client,'trainer answer survives '+action,`document.querySelector(${q(clockPuzzleRoot)}).innerText===${q(clockTrainerSnapshot)}`);
      if(JSON.stringify(await readPuzzleClock())!==JSON.stringify(clockTrainerHands))throw Error('Clock-learning switch changes saved trainer hands');
      await clockStudioChoose('spoken');await waitFor(client,'spoken answer survives '+action,`document.querySelector(${q(clockPuzzleRoot)}).innerText===${q(clockSpokenSnapshot)}`);
      await clockStudioChoose('words');
    }
    await reloadAndUnlock(client);
    await client.send('Emulation.setDeviceMetricsOverride',{width:1366,height:768,deviceScaleFactor:1,mobile:false});
    await clickSidebar(client,'Lehrercockpit');
    // Archive tools intentionally do not appear on the regular teaching board after reload.
    // Reopen the existing tool through the archive, then verify its exact saved exercises.
    await openAuditWidget('clockpuzzle','Uhren-Lern-Trainer');
    await waitFor(client,'restored clock-learning frame has settled inside the viewport',`(() => {const el=document.querySelector('[data-widget-type="clockpuzzle"]');if(!el)return false;const r=el.getBoundingClientRect();return innerWidth===1366&&innerHeight===768&&r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1;})()`);
    await waitFor(client,'clock-learning selected exercise and time survive encrypted reload',`document.querySelector(${q(clockStudioRoot)}).dataset.clockLearningTool==='words'&&document.querySelector(${q(clockStudioRoot)}).textContent.includes('23:55')`);
    await clockStudioChoose('spoken');await waitFor(client,'clock-learning spoken task survives encrypted reload',`document.querySelector(${q(clockPuzzleRoot)}).innerText===${q(clockSpokenSnapshot)}`);
    await clockStudioChoose('trainer');await waitFor(client,'clock-learning trainer task survives encrypted reload',`document.querySelector(${q(clockPuzzleRoot)}).innerText===${q(clockTrainerSnapshot)}`);
    await clickSelector(client,'[data-widget-type="clockpuzzle"] button[aria-label$="Einstellungen öffnen"]');await clockStudioFits();
    await natureClick(clockStudioRoot,'Fertig');await clockStudioFits();
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-clock-learning-trainer.png'));
    const clockSidebarWasOpen=await evaluate(client,`Boolean(document.querySelector('[data-cockpit-student-toggle][aria-expanded="true"]'))`);
    if(clockSidebarWasOpen)await clickSelector(client,'[data-cockpit-student-toggle]');
    await client.send('Emulation.setDeviceMetricsOverride',{width:820,height:900,deviceScaleFactor:1,mobile:false});await sleep(250);
    await waitFor(client,'clock-learning window fits tablet viewport',`(() => {const r=document.querySelector('[data-widget-type="clockpuzzle"]').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1;})()`);
    for(const tool of ['trainer','spoken','words'])await clockStudioChoose(tool);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-clock-learning-tablet.png'));
    await clockStudioChoose('trainer');
    await client.send('Emulation.setDeviceMetricsOverride',{width:1366,height:768,deviceScaleFactor:1,mobile:false});await sleep(250);
    if(clockSidebarWasOpen)await clickSelector(client,'[aria-label="Schülerliste einblenden"]');

    await auditMenu('clockpuzzle','Widget schließen');
    console.log('✓ Clock learning: three real tools, independent solved states and word-time settings, native hit targets, opaque settings, minimize/close/reopen and encrypted reload.');
    console.log('✓ Interaction/clock: six missions, Caesar wrap and ten-code safe, six balanced mysteries with physical beam direction/removal, reaction false start/keyboard/result, all clock levels and both modes; native controls and exact close/remount.');

    // Wellbeing: actual votes, measured quantities and full tooth-surface timer.
    await openAuditWidget('moodmeter','Stimmungsmesser');await auditWidgetMinimum('moodmeter');const moodRoot=practiceRoot('moodmeter');
    await waitFor(client,'mood starts with no fabricated votes',`document.querySelector(${q(moodRoot)}).textContent.includes('0 abgegebene Stimmen')`);
    for(const label of ['Fröhlich','Zufrieden','Müde','Unsicher','Wütend'])await clickSelector(client,moodRoot+' [aria-label="Stimme: '+label+'"]');
    await natureClick(moodRoot,'Letzte Stimme zurücknehmen');await practiceRestore('moodmeter','Stimmungsmesser');
    await waitFor(client,'four real votes survive remount',`document.querySelector(${q(moodRoot)}).textContent.includes('4 abgegebene Stimmen')`);
    await natureClick(moodRoot,'Leeren');await natureClick(moodRoot,'Abbrechen');await natureClick(moodRoot,'Leeren');await natureClick(moodRoot,'Ja, leeren');await practiceScreen('moodmeter');await auditMenu('moodmeter','Widget schließen');
    await openAuditWidget('watertracker','Wasserbedarf-Tracker');await auditWidgetMinimum('watertracker');const hydrationRoot=practiceRoot('watertracker');
    await practiceSelect(hydrationRoot,'Glasgröße','250');await natureClick(hydrationRoot,'+ 1 Glas');await natureClick(hydrationRoot,'+ 1 Glas');await natureClick(hydrationRoot,'+ 1 Glas');
    await waitFor(client,'three 250ml glasses equal 0.75 litres',`document.querySelector(${q(hydrationRoot)}).textContent.includes('0,75 Liter')`);await practiceRestore('watertracker','Wasserbedarf-Tracker');
    await natureClick(hydrationRoot,'− 1 Glas');await waitFor(client,'one glass correction equals 0.5 litres',`document.querySelector(${q(hydrationRoot)}).textContent.includes('0,50 Liter')`);await practiceScreen('watertracker');await natureClick(hydrationRoot,'Leeren');await natureClick(hydrationRoot,'Ja, leeren');await auditMenu('watertracker','Widget schließen');
    await openAuditWidget('emotions','Gefühls-Barometer');await auditWidgetMinimum('emotions');const emotionsRoot=practiceRoot('emotions');
    await waitFor(client,'no feeling is preselected',`document.querySelector(${q(emotionsRoot)}).textContent.includes('Noch kein Gefühl ausgewählt')`);
    for(const label of ['Wütend','Voller Energie','Zufrieden','Nachdenklich','Müde']){await clickSelector(client,emotionsRoot+' [aria-label="Gefühl: '+label+'"]');await waitFor(client,'feeling selection '+label,`Array.from(document.querySelectorAll(${q(emotionsRoot+' button')})).some(b=>b.textContent.includes(${q(label)})&&b.getAttribute('aria-pressed')==='true')`);}
    await practiceRestore('emotions','Gefühls-Barometer');await practiceScreen('emotions');await natureClick(emotionsRoot,'Auswahl löschen');await auditMenu('emotions','Widget schließen');
    await openAuditWidget('toothbrush','Zahnputz-Station');await auditWidgetMinimum('toothbrush');const brushRoot=practiceRoot('toothbrush');
    await natureClick(brushRoot,'Zähneputzen starten');await waitFor(client,'brushing clock advances',`Number(document.querySelector(${q(brushRoot)}).dataset.brushElapsed)>0`);await natureClick(brushRoot,'Pause');await practiceRestore('toothbrush','Zahnputz-Station');
    await waitFor(client,'restored brushing waits for explicit continue',`document.querySelector(${q(brushRoot)}).dataset.brushRunning==='false'&&Number(document.querySelector(${q(brushRoot)}).dataset.brushElapsed)>0`);
    await natureClick(brushRoot,'Zurücksetzen');
    // Advance the monotonic clock, rather than mutating component state or its answer.
    await evaluate(client,`window.__wellbeingNow=performance.now.bind(performance);window.__wellbeingOffset=0;performance.now=()=>window.__wellbeingNow()+window.__wellbeingOffset`);
    await natureClick(brushRoot,'Zähneputzen starten');
    for(const [offset,label] of [[40000,'Außenseiten'],[80000,'Innenseiten']]){await evaluate(client,'window.__wellbeingOffset='+offset);await waitFor(client,'brushing surface '+label,`document.querySelector(${q(brushRoot+' [aria-current="step"]')}).textContent.includes(${q(label)})`);}
    await evaluate(client,'window.__wellbeingOffset=120000');await waitFor(client,'all 120 seconds are tooth brushing with correct finish',`document.querySelector(${q(brushRoot)}).textContent.includes('Zahnpasta ausspucken, nicht mit Wasser nachspülen')&&document.querySelector(${q(brushRoot)}).dataset.brushElapsed==='120'`);
    await evaluate(client,'performance.now=window.__wellbeingNow');await practiceRestore('toothbrush','Zahnputz-Station');await practiceScreen('toothbrush');await auditMenu('toothbrush','Widget schließen');
    await openAuditWidget('breathing','Atempause');await auditWidgetMinimum('breathing');if(await evaluate(client,`Boolean(document.querySelector('${breath} [aria-label="Ton ausschalten"]'))`))await clickSelector(client,breath+' [aria-label="Ton ausschalten"]');if(await evaluate(client,`Boolean(document.querySelector('${breath} [aria-label="Atempause zurücksetzen"]'))`))await clickSelector(client,breath+' [aria-label="Atempause zurücksetzen"]');await clickSelector(client,breath+' [aria-label="Atemmuster 4-4 (Sanft)"]');await clickSelector(client,breath+' [id^="breathing-toggle-btn-"]');await waitFor(client,'breathing time advances before complete close',`Number(${breathState}.dataset.breathingElapsed)>0`);await clickSelector(client,breath+' [id^="breathing-toggle-btn-"]');const savedBreathing=await evaluate(client,`${breathState}.dataset.breathingElapsed`);await practiceRestore('breathing','Atempause');await waitFor(client,'breathing complete close restores clock paused',`${breathState}.dataset.breathingElapsed===${q(savedBreathing)}&&${breathState}.dataset.breathingRunning==='false'`);await auditMenu('breathing','Widget schließen');
    console.log('✓ Wellbeing: empty genuine votes/undo/reset, exact hydration units, voluntary feelings, 120s tooth surfaces and completion, explicit paused close/remount.');

    // Classroom routines: use actual controls, persisted drafts and fair round semantics.
    const routineRoot = type => '[data-widget-type="'+type+'"] [data-practice-root]';
    const routineGear = async type => clickSelector(client,'[data-widget-type="'+type+'"] button[aria-label$="Einstellungen öffnen"]');
    await openAuditWidget('dailyquotes','Morgen-Mottos');await auditWidgetMinimum('dailyquotes');const mottoRoot=routineRoot('dailyquotes');
    const firstMotto=await evaluate(client,`document.querySelector(${q(mottoRoot)}).innerText`);
    await natureClick(mottoRoot,'Nächstes Motto');await waitFor(client,'next motto is genuinely different',`document.querySelector(${q(mottoRoot)}).innerText!==${q(firstMotto)}`);
    await practiceRestore('dailyquotes','Morgen-Mottos');await routineGear('dailyquotes');await natureClick(mottoRoot,'Eigenes Motto');
    await setInputByLabel(client,'Kurzer Titel','🌱 Unser Versuch');await setInputByLabel(client,'Motto-Satz','Wir probieren einen kleinen Schritt und helfen einander.');
    await natureClick(mottoRoot,'Fertig');await auditMenu('dailyquotes','Widget schließen');await openAuditWidget('dailyquotes','Morgen-Mottos');await routineGear('dailyquotes');await natureClick(mottoRoot,'Eigenes Motto');
    await waitFor(client,'unapplied custom motto draft survives full close',`document.querySelector(${q(mottoRoot+' textarea')}).value==='Wir probieren einen kleinen Schritt und helfen einander.'`);
    await natureClick(mottoRoot,'Eigenes Motto anzeigen');await natureClick(mottoRoot,'Fertig');await practiceRestore('dailyquotes','Morgen-Mottos');await practiceScreen('dailyquotes');await auditMenu('dailyquotes','Widget schließen');

    await openAuditWidget('phases','Unterrichtsphasen');await auditWidgetMinimum('phases');const phaseRoot=routineRoot('phases');
    await natureClick(phaseRoot,'Nächste Phase');await waitFor(client,'actual phase advances to Erarbeitung',`document.querySelector(${q(phaseRoot)}).getAttribute('aria-label').includes('Erarbeitung')`);await practiceRestore('phases','Unterrichtsphasen');
    await routineGear('phases');await clickSelector(client,phaseRoot+' button[aria-label="Phase 2 bearbeiten"]');await setInputByLabel(client,'Phasenname bearbeiten','Gemeinsam entdecken');await pressAuditKey('Enter');
    await clickSelector(client,phaseRoot+' [aria-label="Phasen-Einstellungen schließen"]');await waitFor(client,'edited phase is actually active',`document.querySelector(${q(phaseRoot)}).textContent.includes('Gemeinsam entdecken')`);await practiceRestore('phases','Unterrichtsphasen');
    await routineGear('phases');await natureClick(phaseRoot,'Phase');await setInputByLabel(client,'Neue Phase','Stationenlernen');await natureClick(phaseRoot,'Hinzufügen');await clickSelector(client,phaseRoot+' [aria-label="Phasen-Einstellungen schließen"]');
    await waitFor(client,'new phase is selected at end',`document.querySelector(${q(phaseRoot)}).getAttribute('aria-label').includes('Stationenlernen')`);
    await routineGear('phases');await clickSelector(client,phaseRoot+' [aria-label="Phase 4 löschen"]');await clickSelector(client,phaseRoot+' [aria-label="Phasen-Einstellungen schließen"]');await waitFor(client,'deleting active last phase selects Sicherung',`document.querySelector(${q(phaseRoot)}).getAttribute('aria-label').includes('Sicherung')`);await practiceScreen('phases');await auditMenu('phases','Widget schließen');

    await openAuditWidget('tischcheck','Tisch-Check');await auditWidgetMinimum('tischcheck');const tableRoot=routineRoot('tischcheck');
    if(await evaluate(client,`document.querySelector(${q(tableRoot)}).textContent.includes('Material wählen')`))await natureClick(tableRoot,'Material wählen');
    await natureClick(tableRoot,'🥪 Jause / Pause');await natureClick(tableRoot,'Anzeigen');
    await clickSelector(client,tableRoot+' button[aria-label="Material Jause / Frühstück"]');await practiceRestore('tischcheck','Tisch-Check');
    await natureClick(tableRoot,'Material wählen');await natureClick(tableRoot,'Eigene');await setInputByLabel(client,'Eigener Gegenstand','Forscherheft');
    await practiceRestore('tischcheck','Tisch-Check');await natureClick(tableRoot,'Hinzufügen');await natureClick(tableRoot,'Anzeigen');
    await clickSelector(client,tableRoot+' button[aria-label="Material Forscherheft"]');await practiceRestore('tischcheck','Tisch-Check');
    await natureClick(tableRoot,'Material wählen');await natureClick(tableRoot,'Eigene');await clickSelector(client,tableRoot+' [aria-label="Forscherheft löschen"]');await natureClick(tableRoot,'Abbrechen');
    await waitFor(client,'cancelled removal preserves saved material and its ready hook',`document.querySelector(${q(tableRoot+' button[aria-label="Material Forscherheft"]')}).getAttribute('aria-pressed')==='true'`);
    await clickSelector(client,tableRoot+' [aria-label="Haken zurücksetzen"]');await waitFor(client,'reset hooks preserves every selected material',`document.querySelectorAll(${q(tableRoot+' button[aria-label^="Material "]')}).length===3&&Array.from(document.querySelectorAll(${q(tableRoot+' button[aria-pressed]')})).every(b=>b.getAttribute('aria-pressed')==='false')`);await practiceScreen('tischcheck');await auditMenu('tischcheck','Widget schließen');

    await openAuditWidget('faircall','Fair-Call');await auditWidgetMinimum('faircall');const fairRoot=routineRoot('faircall');
    await clickSelector(client,fairRoot+' [aria-label="Neue Runde"]');await evaluate(client,'document.body.tabIndex=-1;document.body.focus()');await pressAuditKey(' ','Space');await sleep(800);
    await waitFor(client,'Space elsewhere cannot call a child',`document.querySelector(${q(fairRoot)}).dataset.fairCalled==='0'`);
    await clickSelector(client,fairRoot+' [aria-label="Nächstes Kind aufrufen"]');await waitFor(client,'one genuine fair draw commits',`document.querySelector(${q(fairRoot)}).dataset.fairCalled==='1'`);await practiceRestore('faircall','Fair-Call');
    await clickSelector(client,fairRoot+' [aria-label="Letzte Auswahl zurück"]');await waitFor(client,'fair undo returns child to pool',`document.querySelector(${q(fairRoot)}).dataset.fairCalled==='0'`);
    await clickSelector(client,fairRoot+' [aria-label="Nächstes Kind aufrufen"]');await auditMenu('faircall','Widget schließen');await sleep(800);await openAuditWidget('faircall','Fair-Call');await waitFor(client,'closing animation cannot commit a stale fair draw',`document.querySelector(${q(fairRoot)}).dataset.fairCalled==='0'`);
    await clickSelector(client,fairRoot+' [aria-label="Nächstes Kind aufrufen"]');await waitFor(client,'fresh draw after cancellation works',`document.querySelector(${q(fairRoot)}).dataset.fairCalled==='1'`);
    await clickSelector(client,fairRoot+' [aria-label="Runden-Übersicht"]');
    while(await evaluate(client,`Array.from(document.querySelectorAll(${q(fairRoot+' [role="dialog"] button')})).some(b=>b.textContent.trim()==='Pausieren')`))await natureClick(fairRoot+' [role="dialog"]','Pausieren');
    await clickSelector(client,fairRoot+' [aria-label="Runden-Übersicht schließen"]');await waitFor(client,'paused classmates do not produce false completion',`!document.querySelector(${q(fairRoot)}).textContent.includes('Alle waren einmal dran!')&&document.querySelector(${q(fairRoot+' [aria-label="Nächstes Kind aufrufen"]')}).disabled`);
    await clickSelector(client,fairRoot+' [aria-label="Neue Runde"]');await practiceScreen('faircall');await auditMenu('faircall','Widget schließen');

    await openTeachingWidgetPicker();
    await clickButton(client, 'Kernwidgets');
    await setInputByLabel(client, 'Widget suchen', 'Glücksrad');
    await waitFor(client, 'random variants are one integrated entry', `document.querySelectorAll('[data-testid^="cockpit-core-group-"]').length===1 && !document.querySelector('[data-testid="cockpit-core-group-groups"] [data-widget-card-action="variants"]')`);
    await clickSelector(client, '[data-testid="cockpit-core-group-groups"] [data-widget-card-action="primary"]');
    const selectionRoot = '[data-widget-type="randomname"]';
    const selectionPanel = mode => `${selectionRoot} [data-random-selection-panel="${mode}"]`;
    const selectRandomMode = async mode => {
      await waitFor(client, 'selection animation finishes before switching', `document.querySelector('${selectionRoot} [data-random-selection-studio]')?.getAttribute('aria-busy')==='false'`);
      await clickSelector(client, `${selectionRoot} [data-random-selection-mode="${mode}"]`);
      await waitFor(client, 'selection mode selected: '+mode, `document.querySelector('${selectionRoot} [data-random-selection-mode="${mode}"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${selectionPanel(mode)}')?.getClientRects().length>0`);
    };
    const assertSelectionControls = async (mode, label) => {
      await sleep(250);
      await waitFor(client, label+' controls are reachable above the dock', `(() => {
        const buttons=Array.from(document.querySelectorAll('${selectionPanel(mode)} button')).filter(button=>button.getClientRects().length);
        return buttons.length>=3 && buttons.every(button=>{const r=button.getBoundingClientRect(),top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return r.left>=0 && r.right<=innerWidth+1 && r.top>=0 && r.bottom<=innerHeight+1 && (top===button || button.contains(top));});
      })()`);
    };
    await selectRandomMode('names');
    await natureClick(selectionPanel('names'), 'Kind auswählen');
    await waitFor(client, 'studio name selection commits', `document.querySelector('${selectionPanel('names')} [data-practice-root]').dataset.randomDrawn==='1'`);
    const studioName = await evaluate(client, `document.querySelector('${selectionPanel('names')} [data-practice-root]').dataset.randomCurrent`);
    await selectRandomMode('wheel');
    await clickSelector(client, `${selectionRoot} button[aria-label$="Einstellungen öffnen"]`);
    await waitFor(client, 'shared gear opens active wheel settings', `Boolean(document.querySelector('${selectionPanel('wheel')} [role="dialog"]'))`);
    await natureClick(selectionPanel('wheel'), 'Fertig');
    await clickSelector(client, `${selectionPanel('wheel')} [aria-label="Glücksrad drehen"]`);
    await waitFor(client, 'mode switches lock during a wheel spin', `Array.from(document.querySelectorAll('${selectionRoot} [data-random-selection-mode]')).every(button=>button.disabled)`);
    await waitFor(client, 'studio wheel finishes genuine draw', `Boolean(document.querySelector('${selectionPanel('wheel')} [title="Klicken für nochmal drehen"]'))`, 30000);
    const studioWinner = await evaluate(client, `document.querySelector('${selectionPanel('wheel')} [title="Klicken für nochmal drehen"]').textContent`);
    await selectRandomMode('fair');
    await clickSelector(client, `${selectionPanel('fair')} [aria-label="Nächstes Kind aufrufen"]`);
    await waitFor(client, 'studio fair round commits once', `document.querySelector('${selectionPanel('fair')} [data-practice-root]').dataset.fairCalled==='1'`);
    await assertSelectionControls('fair', 'Fair round');
    const studioFair = await evaluate(client, `document.querySelector('${selectionPanel('fair')} [data-practice-root]').dataset.fairCurrent`);
    await clickSelector(client, `${selectionRoot} button[aria-label$="Einstellungen öffnen"]`);
    await waitFor(client, 'fair gear shows opaque active settings', `getComputedStyle(document.querySelector('[aria-label="Faire-Runde-Einstellungen"]')).backgroundColor==='rgb(255, 255, 255)'`);
    await clickSelector(client, '[aria-label="Faire-Runde-Einstellungen schließen"]');
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-random-studio-fair.png'));
    await selectRandomMode('wheel');
    await waitFor(client, 'wheel result survives mode changes', `document.querySelector('${selectionPanel('wheel')} [title="Klicken für nochmal drehen"]').textContent===${q(studioWinner)}`);
    await selectRandomMode('names');
    await waitFor(client, 'name history survives mode changes', `document.querySelector('${selectionPanel('names')} [data-practice-root]').dataset.randomCurrent===${q(studioName)}`);
    await selectRandomMode('fair');
    await auditMenu('randomname', 'Minimieren');
    await openAuditWidget('randomname', 'Zufallsauswahl');
    await waitFor(client, 'selected mode and fair round survive minimize', `document.querySelector('${selectionRoot} [data-random-selection-mode="fair"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${selectionPanel('fair')} [data-practice-root]').dataset.fairCurrent===${q(studioFair)}`);
    await selectRandomMode('names');
    await assertSelectionControls('names', 'Name draw');
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-random-studio-names.png'));
    const selectionSidebarWasOpen = await evaluate(client, `Boolean(document.querySelector('[data-cockpit-student-toggle][aria-expanded="true"]'))`);
    if (selectionSidebarWasOpen) await clickSelector(client, '[data-cockpit-student-toggle]');
    await client.send('Emulation.setDeviceMetricsOverride', {width:820,height:900,deviceScaleFactor:1,mobile:false});
    await sleep(250);
    await waitFor(client, 'random mode controls fit tablet', `Array.from(document.querySelectorAll('${selectionRoot} [data-random-selection-mode]')).every(button=>{const r=button.getBoundingClientRect(),top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return r.height>=44 && r.width>=44 && (top===button || button.contains(top));})`);
    await assertSelectionControls('names', 'Tablet name draw');
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-random-studio-tablet.png'));
    await client.send('Emulation.setDeviceMetricsOverride', {width:1366,height:768,deviceScaleFactor:1,mobile:false});
    await sleep(250);

    if (selectionSidebarWasOpen) await clickSelector(client, '[aria-label="Schülerliste einblenden"]');
    await auditMenu('randomname', 'Widget schließen');
    await openAuditWidget('randomname','Zufallsauswahl');const randomRoot=routineRoot('randomname');
    await natureClick(randomRoot,'Kind auswählen');await waitFor(client,'actual random selection commits once',`document.querySelector(${q(randomRoot)}).dataset.randomDrawn==='1'`);
    await clickSelector(client,randomRoot+' [aria-label="Letzte Ziehung zurücknehmen"]');await waitFor(client,'random undo returns to zero',`document.querySelector(${q(randomRoot)}).dataset.randomDrawn==='0'`);
    await clickSelector(client,randomRoot+' [aria-label="Kinder für diese Unterrichtsphase auswählen"]');await waitFor(client,'random selector is a real accessible modal',`Boolean(document.querySelector('[role="dialog"][aria-label="Kinder für die Zufallsauswahl auswählen"]'))`);await pressAuditKey('Escape');
    await auditMenu('randomname','Widget schließen');await openAuditWidget('randomname','Zufallsauswahl');await waitFor(client,'explicit session-only random history clears on closing',`document.querySelector(${q(randomRoot)}).dataset.randomDrawn==='0'`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-randomname.png'));await auditMenu('randomname','Widget schließen');
    console.log('✓ Classroom routines: motto rotation/custom draft, actual phase transitions/edit/add/delete, material draft/ready/cancel/reset, Fair-Call undo/unmount/keyboard/pauses, session-only random draw/undo/selector.');

    // Music block: observe actual Web Audio oscillators rather than reading hidden answer state.
    await evaluate(client,`(() => {window.__musicOscillators=[];window.__musicContexts=[];const Native=window.AudioContext;window.AudioContext=new Proxy(Native,{construct(Target,args){const ctx=new Target(...args);window.__musicContexts.push(ctx);const create=ctx.createOscillator.bind(ctx);ctx.createOscillator=()=>{const osc=create(),start=osc.start.bind(osc),set=osc.frequency.setValueAtTime.bind(osc.frequency);let planned=null;osc.frequency.setValueAtTime=(value,...args)=>{planned=value;return set(value,...args);};osc.start=(...args)=>{window.__musicOscillators.push({freq:planned??osc.frequency.value,time:performance.now()});return start(...args);};return osc;};return ctx;}});})()`);
    const musicFrequencies=()=>evaluate(client,'window.__musicOscillators.map(n=>n.freq)');
    const musicClear=()=>evaluate(client,'window.__musicOscillators=[]');
    const musicClosed=async()=>{await sleep(1500);await waitFor(client,'music releases every audio context after closing',`window.__musicContexts.every(ctx=>ctx.state==='closed')`);};

    // Three independent catalogue entries share the same maths component.
    const numbersTypeSigned=async(root,label,value)=>{const selector=root+' [aria-label="'+label+'"]';await evaluate(client,`document.querySelector(${q(selector)}).scrollIntoView({block:'center',inline:'center'})`);await waitFor(client,label+' is unobstructed before native click',`(() => {const input=document.querySelector(${q(selector)});const r=input.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===input;})()`);const point=await evaluate(client,`(() => {const r=document.querySelector(${q(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});await waitFor(client,label+' receives keyboard focus',`document.activeElement===document.querySelector(${q(selector)})`);await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65,commands:['selectAll']});await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65});await waitFor(client,label+' selects the previous value before replacement',`(() => {const i=document.querySelector(${q(selector)});return i.selectionStart===0&&i.selectionEnd===i.value.length;})()`);for(let i=0;i<value.length;i++){await client.send('Input.insertText',{text:value[i]});await waitFor(client,label+' retains typed signed prefix '+value.slice(0,i+1),`document.querySelector(${q(selector)}).value===${q(value.slice(0,i+1))}`);}};
    const numbersGear=async type=>{await clickSelector(client,'[data-widget-type="'+type+'"] .cockpit-widget-settings-trigger');await waitFor(client,type+' native maths configuration opens',`Boolean(document.querySelector('dialog[open][aria-label="Zahlenraum einstellen"]'))`);};
    const numbersChoose=async(type,mode,range)=>{await numbersGear(type);await clickSelector(client,'dialog[open] #zahlenraum-mode-'+mode+'-btn');await clickSelector(client,'dialog[open] #zahlenraum-range-'+range+'-btn');await pressAuditKey('Escape');await waitFor(client,type+' maths dialog restores gear focus',`!document.querySelector('dialog[open]')&&document.activeElement?.matches(${q('[data-widget-type="'+type+'"] .cockpit-widget-settings-trigger')})`);};
    for(const [type,search,label,initialMode] of [['zahlenraum','zahlenraum','Zahlenraum-Studio','quantity'],['anschauung','anschauung','Zahlenraum-Studio','quantity'],['numberline','Zahlenstrahl','Zahlenstrahl','numberline']]){
      await openAuditWidget(type,search,label);await auditWidgetMinimum(type);const root=practiceRoot(type);
      await waitFor(client,type+' starts its own migrated mode',`document.querySelector(${q(root)}).dataset.zahlenraumMode===${q(initialMode)}`);
      if(type!=='numberline'){
        await numbersChoose(type,'quantity','100');await setInputByLabel(client,'Menge eingeben','47');
        await clickSelector(client,root+' #zahlenraum-toggle-split-btn');await setInputByLabel(client,'Ersten Teil der Zerlegung einstellen','40');
        await waitFor(client,type+' hundred grid has 47 actual dots and 40 + 7 split',`document.querySelectorAll(${q(root+' [data-grid-filled="true"]')}).length===47&&document.querySelectorAll(${q(root+' [data-grid-color="primary"]')}).length===40&&document.querySelectorAll(${q(root+' [data-grid-color="secondary"]')}).length===7&&document.querySelector(${q(root+' #zahlenraum-split-panel')}).textContent.includes('47 = 40 + 7')`);await practiceScreen(type);await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'-hundred.png'));
        await numbersChoose(type,'quantity','10');await waitFor(client,type+' smaller range has no negative split',`document.querySelector(${q(root+' #zahlenraum-split-panel')}).textContent.includes('10 = 10 + 0')`);
        await setInputByLabel(client,'Menge eingeben','7');await setInputByLabel(client,'Ersten Teil der Zerlegung einstellen','4');
        if(await evaluate(client,`document.querySelector(${q(root+' #zahlenraum-toggle-style-btn')}).getAttribute('aria-pressed')!=='true'`))await clickSelector(client,root+' #zahlenraum-toggle-style-btn');
        await waitFor(client,type+' seven in the grass has four bottom and three top dots',`document.querySelectorAll(${q(root+' [data-grid-filled="true"]')}).length===7&&document.querySelectorAll(${q(root+' [data-grid-color="primary"]')}).length===4&&document.querySelectorAll(${q(root+' [data-grid-color="secondary"]')}).length===3&&document.querySelector(${q(root+' #dot-1')}).getBoundingClientRect().top>document.querySelector(${q(root+' #dot-2')}).getBoundingClientRect().top`);
        await practiceRestore(type,label,search);await practiceScreen(type);
      }
      await numbersChoose(type,'numberline','100');await setInputByLabel(client,'Hauptmarker eingeben','23');
      await natureClick(root,'+10');await setInputByLabel(client,'Eigene Sprungweite','4');await clickSelector(client,root+' [aria-label="Eigenen Rechensprung hinzufügen"]');await natureClick(root,'-5');
      await waitFor(client,type+' visible genuine jumps calculate 23 to 33 to 37 to 32',`JSON.stringify(Array.from(document.querySelectorAll(${q(root+' g[id^="jump-arc-"] text')})).map(t=>t.textContent))===${q(JSON.stringify(['+10','+4','-5']))}`);
      for(const value of [10,40,60,80,90]){
        const point=await evaluate(client,`(() => {const svg=document.querySelector(${q(root+' svg[viewBox="0 0 1000 200"]')}),p=svg.createSVGPoint();p.x=40+${value}/100*920;p.y=75;const a=p.matrixTransform(svg.getScreenCTM());return {x:a.x,y:a.y};})()`);
        await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});
      }
      await waitFor(client,type+' SVG clicks select exact six visible markers at native window size',`JSON.stringify(Array.from(document.querySelectorAll(${q(root+' [data-number-marker]')})).map(m=>Number(m.dataset.numberMarker)))===${q(JSON.stringify([23,10,40,60,80,90]))}`);
      await clickSelector(client,root+' [aria-label="Marker 1 verdecken"]');await waitFor(client,type+' hide changes the actual main pin to question mark',`document.querySelector(${q(root+' #marker-pin-m1 text')}).textContent==='?'`);await practiceScreen(type);await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'-six-markers.png'));await practiceRestore(type,label,search);
      await clickSelector(client,root+' [aria-label="Marker 1 aufdecken"]');await clickSelector(client,root+' [aria-label="Alle Rechensprünge löschen"]');
      for(let n=6;n>1;n--)await clickSelector(client,root+' [aria-label="Marker '+n+' entfernen"]');
      await numbersChoose(type,'numberline','custom');await setInputByLabel(client,'Zahlenstrahl von','200');await setInputByLabel(client,'Zahlenstrahl bis','300');await natureClick(root,'Bereich anwenden');await setInputByLabel(client,'Hauptmarker eingeben','245');await natureClick(root,'+10');
      await waitFor(client,type+' custom range really renders 200 to 300 with marker 245',`document.querySelector(${q(root+' #tick-200 text')}).textContent==='200'&&document.querySelector(${q(root+' #tick-300 text')}).textContent==='300'&&document.querySelector(${q(root+' #marker-pin-m1 text')}).textContent==='245'`);await practiceRestore(type,label,search);
      await numbersTypeSigned(root,'Zahlenstrahl von','-50');await setInputByLabel(client,'Zahlenstrahl bis','0');await natureClick(root,'Bereich anwenden');await numbersTypeSigned(root,'Hauptmarker eingeben','-25');
      await waitFor(client,type+' negative custom line accepts zero as upper bound',`document.querySelector(${q(root+' #tick-0 text')}).textContent==='0'&&document.querySelector(${q(root+' #marker-pin-m1 text')}).textContent==='-25'&&document.querySelectorAll(${q(root+' g[id^="jump-arc-"]')}).length===0`);await numbersTypeSigned(root,'Eigene Sprungweite','-5');await clickSelector(client,root+' [aria-label="Eigenen Rechensprung hinzufügen"]');await waitFor(client,type+' typed negative custom jump produces the actual minus five arc',`document.querySelector(${q(root+' g[id^="jump-arc-"] text')}).textContent==='-5'`);await practiceScreen(type);await practiceRestore(type,label,search);await auditMenu(type,'Widget schließen');
    }

    // The separately selectable ambient legacy entry changes an already running synthesis graph.
    await openAuditWidget('soundmachine','Klang-Maschine');await auditWidgetMinimum('soundmachine');const ambientRoot=practiceRoot('soundmachine');
    for(const label of ['Regen','Wind','Kaminfeuer','Waldvögel','Waldbach']){
      const active=await evaluate(client,`document.querySelector(${q(ambientRoot+' [aria-label="'+label+' deaktivieren"]')})!==null`);
      if(active)await clickSelector(client,ambientRoot+' [aria-label="'+label+' deaktivieren"]');
    }
    await musicClear();await natureClick(ambientRoot,'Klänge starten');const ambientContexts=await evaluate(client,'window.__musicContexts.length');await musicClear();
    await evaluate(client,'window.__ambientRandom=Math.random;Math.random=()=>0');
    try{
      await clickSelector(client,ambientRoot+' [aria-label="Kaminfeuer aktivieren"]');
      await waitFor(client,'newly enabled live fire generates actual crackle oscillators without restart',`window.__musicOscillators.some(o=>o.freq>=2000)&&window.__musicContexts.length===${ambientContexts}`);await clickSelector(client,ambientRoot+' [aria-label="Kaminfeuer deaktivieren"]');await musicClear();await sleep(900);
      if((await musicFrequencies()).length)throw Error('Disabled live fire still schedules crackles');
      await clickSelector(client,ambientRoot+' [aria-label="Waldvögel aktivieren"]');await waitFor(client,'newly enabled birds actually chirp on existing graph',`window.__musicOscillators.some(o=>o.freq>=1700)&&window.__musicContexts.length===${ambientContexts}`);
      await setInputByLabel(client,'Master-Lautstärke','35');await setInputByLabel(client,'Lautstärke Waldvögel','45');await clickSelector(client,ambientRoot+' [aria-label="Klangdauer 5m"]');await waitFor(client,'ambient mixer exposes both complete rows without clipping',`(() => {const m=document.querySelector(${q(ambientRoot+' [data-calm-mixer]')});return m.scrollHeight<=m.clientHeight+1&&m.scrollWidth<=m.clientWidth+1;})()`);await practiceScreen('soundmachine');
      await auditMenu('soundmachine','Minimieren');await openAuditWidget('soundmachine','Klang-Maschine');await waitFor(client,'ambient minimize keeps its actual running graph and selected volumes',`document.querySelector(${q(ambientRoot)}).dataset.calmPlaying==='true'&&window.__musicContexts.length===${ambientContexts}&&document.querySelector(${q(ambientRoot+' [aria-label="Master-Lautstärke"]')}).value==='35'&&document.querySelector(${q(ambientRoot+' [aria-label="Lautstärke Waldvögel"]')}).value==='45'`);
      await evaluate(client,'window.__ambientNow=performance.now.bind(performance);performance.now=()=>window.__ambientNow()+300001');await waitFor(client,'ambient deadline expires and really closes its audio context',`document.querySelector(${q(ambientRoot)}).dataset.calmPlaying==='false'&&window.__musicContexts.every(c=>c.state==='closed')`);await evaluate(client,'performance.now=window.__ambientNow');
      await auditMenu('soundmachine','Widget schließen');await openAuditWidget('soundmachine','Klang-Maschine');await waitFor(client,'ambient complete reopening preserves configuration and stays stopped',`document.querySelector(${q(ambientRoot)}).dataset.calmPlaying==='false'&&document.querySelector(${q(ambientRoot+' [aria-label="Klangdauer 5m"]')}).getAttribute('aria-pressed')==='true'&&document.querySelector(${q(ambientRoot+' [aria-label="Lautstärke Waldvögel"]')}).value==='45'`);await practiceScreen('soundmachine');await natureClick(ambientRoot,'Klänge starten');await auditMenu('soundmachine','Widget schließen');await musicClosed();
    }finally{await evaluate(client,'Math.random=window.__ambientRandom;if(window.__ambientNow)performance.now=window.__ambientNow');}
    console.log('✓ Numberspace/legacy block: canonical word workshop with complete close, three actual maths entries, 47=40+7 and clamped smaller ranges, grass orientation, 23+10+4−5, six physically selected SVG markers, hidden labels, custom positive/negative intervals including upper zero, live fire/bird synthesis and timer close on the ambient entry.');


    // Classroom tools: real UI, synthetic audio input, and exact lesson restoration.
    await openAuditWidget('noisescales','Lautstärke-Skala');await auditWidgetMinimum('noisescales');const noiseScaleRoot=practiceRoot('noisescales');
    for(const [i,label,id] of [[0,'Stille','stille'],[1,'Flüstern','fluestern'],[2,'Partnerlautstärke','partner'],[3,'Gespräch','gespraech'],[4,'Präsentation','praesentation']]){
      await clickSelector(client,noiseScaleRoot+' [aria-label="Stufe '+i+': '+label+'"]');
      await waitFor(client,'actual chosen voice level '+id,`document.querySelector(${q(noiseScaleRoot)}).dataset.noiseStage===${q(id)}`);await practiceScreen('noisescales');
    }
    await practiceRestore('noisescales','Lautstärke-Skala');await auditMenu('noisescales','Widget schließen');
    await openAuditWidget('drawing','Zeichenfeld');const drawingRoot=practiceRoot('drawing');await practiceScreen('drawing');await auditMenu('drawing','In Fenstermodus wechseln');await auditWidgetMinimum('drawing');
    await clickSelector(client,drawingRoot+' [aria-label="Farbe Rot"]');
    // Immediately close, before the former 350ms debounce could flush.
    await auditMenu('drawing','Widget schließen');await openAuditWidget('drawing','Zeichenfeld');
    await waitFor(client,'drawing colour commits before close',`document.querySelector(${q(drawingRoot)}).dataset.drawingColor==='#dc2626'`);
    const drawStroke=async()=>{const r=await evaluate(client,`(() => {const r=document.querySelector(${q(drawingRoot+' canvas')}).getBoundingClientRect();return {x:r.x+70,y:r.y+70};})()`);await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...r,button:'left',clickCount:1});await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:r.x+120,y:r.y+60,buttons:1,button:'left'});await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:r.x+120,y:r.y+60,button:'left',clickCount:1});};
    await drawStroke();await waitFor(client,'real pointer stroke stored',`document.querySelector(${q(drawingRoot)}).textContent.includes('1 Strich')`);
    const drawingPixelsExpression=`(() => {const c=document.querySelector(${q(drawingRoot+' canvas')}),data=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let red=0;for(let i=0;i<data.length;i+=4)if(data[i]>100&&data[i]>data[i+1]*1.5&&data[i]>data[i+2]*1.5)red++;return red;})()`;
    await waitFor(client,'real canvas paints the selected red stroke',`(${drawingPixelsExpression})>=50`);
    await practiceRestore('drawing','Zeichenfeld');await waitFor(client,'reopened canvas paints its actual saved red stroke',`(${drawingPixelsExpression})>=50`);
    await clickSelector(client,drawingRoot+' [aria-label="Rückgängig"]');await practiceRestore('drawing','Zeichenfeld');await clickSelector(client,drawingRoot+' [aria-label="Wiederholen"]');
    await waitFor(client,'restored redo history returns stroke',`document.querySelector(${q(drawingRoot)}).textContent.includes('1 Strich')`);
    await clickSelector(client,drawingRoot+' [aria-label="Alles leeren"]');await natureClick(drawingRoot,'Leeren!');await practiceRestore('drawing','Zeichenfeld');
    // Native CDP contacts exercise ownership; no synthetic DOM pointer events or saved-state injection.
    const drawingPoint=await evaluate(client,`(() => {const r=document.querySelector(${q(drawingRoot+' canvas')}).getBoundingClientRect();return {x:r.x+90,y:r.y+90};})()`);
    const drawingCountExpression=`document.querySelector(${q(drawingRoot)}).querySelector('canvas').parentElement.parentElement.textContent`;
    const assertDrawingCount=async(count,label)=>waitFor(client,label,`${drawingCountExpression}.includes(${q(String(count)+' Strich')})`);
    const drawingMouse=async(type,x,y,pointerType='mouse',button='left',buttons=1)=>client.send('Input.dispatchMouseEvent',{type,x,y,pointerType,button,buttons,clickCount:1});
    await drawingMouse('mousePressed',drawingPoint.x,drawingPoint.y,'pen');
    await drawingMouse('mouseMoved',drawingPoint.x+100,drawingPoint.y,'pen');
    await drawingMouse('mouseReleased',drawingPoint.x+100,drawingPoint.y,'pen','left',0);
    await assertDrawingCount(1,'native pen stroke commits once');
    const finger={x:drawingPoint.x,y:drawingPoint.y+40,id:11};
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[finger]});
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...finger,x:finger.x+100}]});
    await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await assertDrawingCount(2,'finger drawing works immediately after pen release');
    await evaluate(client,`(() => {const canvas=document.querySelector(${q(drawingRoot+' canvas')});window.__drawingContacts=[];for(const type of ['pointerdown','pointerup','pointercancel'])canvas.addEventListener(type,e=>window.__drawingContacts.push({type,id:e.pointerId,trusted:e.isTrusted}),{capture:true});})()`);
    const first={x:drawingPoint.x,y:drawingPoint.y+80,id:21},second={x:drawingPoint.x+180,y:drawingPoint.y+120,id:22};
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[first]});
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+30}]});
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{...first,x:first.x+30},second]});
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+60},{...second,x:second.x+30}]});
    await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[{...second,x:second.x+30}]});
    await waitFor(client,'native secondary release actually belongs to the second contact',`(() => {const a=window.__drawingContacts,down=a.filter(e=>e.type==='pointerdown'),up=a.filter(e=>e.type==='pointerup');return down.length===2&&down[0].id!==down[1].id&&up.length===1&&up[0].id===down[1].id&&a.every(e=>e.trusted);})()`);
    await assertDrawingCount(2,'second finger release cannot finish the first finger stroke');
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+100}]});
    await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await assertDrawingCount(3,'first contact survives a second finger and commits once');
    await practiceRestore('drawing','Zeichenfeld');
    await drawingMouse('mousePressed',drawingPoint.x,drawingPoint.y,'mouse','right',2);
    await drawingMouse('mouseReleased',drawingPoint.x+30,drawingPoint.y,'mouse','right',0);
    await assertDrawingCount(3,'right mouse button cannot create a drawing stroke');
    await pressAuditKey('Escape');
    // Force genuine capture loss while the physical contact remains down.
    await evaluate(client,`document.querySelector(${q(drawingRoot+' canvas')}).addEventListener('gotpointercapture',e=>window.__drawingCapture=e.pointerId,{once:true})`);
    await drawingMouse('mousePressed',drawingPoint.x,drawingPoint.y);
    await drawingMouse('mouseMoved',drawingPoint.x+60,drawingPoint.y);
    await waitFor(client,'native capture has been acquired',`Number.isInteger(window.__drawingCapture)`);
    await evaluate(client,`document.querySelector(${q(drawingRoot+' canvas')}).releasePointerCapture(window.__drawingCapture)`);
    await drawingMouse('mouseMoved',drawingPoint.x+80,drawingPoint.y);
    await assertDrawingCount(4,'capture loss preserves the partial stroke and ends ownership');
    await drawingMouse('mouseReleased',drawingPoint.x+80,drawingPoint.y,'mouse','left',0);
    await assertDrawingCount(4,'release after capture loss does not duplicate the stroke');
    const cancelled={x:drawingPoint.x,y:drawingPoint.y+160,id:31};
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[cancelled]});
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...cancelled,x:cancelled.x+60}]});
    await client.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
    await assertDrawingCount(5,'touch cancellation preserves the partial stroke once');
    await drawStroke();await assertDrawingCount(6,'drawing remains usable after touch cancellation');
    await practiceRestore('drawing','Zeichenfeld');
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-drawing-pointers.png'));
    await clickSelector(client,drawingRoot+' [aria-label="Alles leeren"]');await natureClick(drawingRoot,'Leeren!');await practiceRestore('drawing','Zeichenfeld');await auditMenu('drawing','Widget schließen');

    // Keep real AudioContexts/MediaStream tracks; feed deterministic analyser samples.
    await evaluate(client,`(() => {window.__toolsAudio={Base:window.AudioContext,getUserMedia:navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices),mode:'active',requests:0,stopped:0,closed:0};const f=window.__toolsAudio;window.AudioContext=function(...args){const ctx=new f.Base(...args),create=ctx.createAnalyser.bind(ctx),resume=ctx.resume.bind(ctx),close=ctx.close.bind(ctx);let waitResume=f.mode==='resume',proto=Object.getPrototypeOf(ctx),state;while(proto&&!state){state=Object.getOwnPropertyDescriptor(proto,'state')?.get;proto=Object.getPrototypeOf(proto);}Object.defineProperty(ctx,'state',{get:()=>waitResume?'suspended':state.call(ctx)});ctx.resume=()=>waitResume?new Promise(resolve=>f.resumeResolve=()=>{waitResume=false;resolve();}):resume();ctx.createAnalyser=()=>{const a=create();a.getByteFrequencyData=data=>data.fill(25);return a;};ctx.close=()=>{f.closed++;return close();};return ctx;};navigator.mediaDevices.getUserMedia=async()=>{f.requests++;if(f.mode==='denied')throw new DOMException('blocked','NotAllowedError');if(f.mode==='pending')await new Promise(resolve=>f.resolve=resolve);const c=new f.Base(),d=c.createMediaStreamDestination();f.producers=(f.producers||[]).concat(c);for(const t of d.stream.getTracks()){const stop=t.stop.bind(t);t.stop=()=>{if(t.readyState!=='ended')f.stopped++;stop();};}return d.stream;};})()`);
    await openAuditWidget('noisemeter','Lautstärkemesser');await auditWidgetMinimum('noisemeter');const meterRoot=practiceRoot('noisemeter');
    await natureClick(meterRoot,'Messung starten');await waitFor(client,'meter actually active',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='active'`);
    await routineGear('noisemeter');await natureClick(meterRoot,'Niedrig');await natureClick(meterRoot,'Fertig');await sleep(600);const lowVolume=await evaluate(client,`Number(document.querySelector(${q(meterRoot)}).dataset.noiseVolume)`);
    await routineGear('noisemeter');await natureClick(meterRoot,'Hoch');await natureClick(meterRoot,'Fertig');await sleep(600);const highVolume=await evaluate(client,`Number(document.querySelector(${q(meterRoot)}).dataset.noiseVolume)`);
    if(highVolume<=lowVolume||await evaluate(client,'window.__toolsAudio.requests')!==1)throw Error('Sensitivity change did not affect the running meter without another microphone request');
    await natureClick(meterRoot,'Stoppen');await waitFor(client,'meter stop releases real track',`window.__toolsAudio.stopped===1&&window.__toolsAudio.closed===1`);
    await practiceRestore('noisemeter','Lautstärkemesser');await evaluate(client,"window.__toolsAudio.mode='denied'");await natureClick(meterRoot,'Messung starten');await waitFor(client,'denied microphone has understandable state',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='denied'`);await practiceScreen('noisemeter');
    await auditMenu('noisemeter','Widget schließen');await openAuditWidget('noisemeter','Lautstärkemesser');await evaluate(client,"window.__toolsAudio.mode='pending'");await natureClick(meterRoot,'Messung starten');await natureClick(meterRoot,'Abbrechen');await evaluate(client,'window.__toolsAudio.resolve()');await waitFor(client,'cancelled permission releases late track and stays idle',`window.__toolsAudio.stopped===2&&document.querySelector(${q(meterRoot)}).dataset.noisePermission==='idle'`);
    await evaluate(client,"window.__toolsAudio.mode='resume'");await natureClick(meterRoot,'Messung starten');await waitFor(client,'audio start awaits its own resume',`typeof window.__toolsAudio.resumeResolve==='function'`);await natureClick(meterRoot,'Abbrechen');
    await evaluate(client,"window.__toolsAudio.mode='active'");await natureClick(meterRoot,'Messung starten');await waitFor(client,'new measurement starts while old resume is pending',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='active'`);await evaluate(client,'window.__toolsAudio.resumeResolve()');await sleep(250);
    await waitFor(client,'late old resume cannot remove current measurement',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='active'&&window.__toolsAudio.stopped===3`);await auditMenu('noisemeter','Widget schließen');await waitFor(client,'close still releases new stream after old resume',`window.__toolsAudio.stopped===4`);
    // The canonical entry owns all three views and stops microphone use on exit.
    await openAuditWidget('trafficlight','Lautstärke & Arbeitsampel','Status-Ampel');
    await auditWidgetMinimum('trafficlight');
    const lampToolsRoot='[data-widget-type="trafficlight"] [data-traffic-tools]';
    const integratedMeter=lampToolsRoot+' [data-practice-root="noisemeter"]';
    const trafficControlsFit=async()=>{
      const result=await evaluate(client,`(() => {const root=document.querySelector(${q(lampToolsRoot)}),outer=root.getBoundingClientRect();return Array.from(root.querySelectorAll('button')).filter(b=>b.getClientRects().length).map(b=>{const r=b.getBoundingClientRect(),points=[[r.left+6,r.top+6],[r.right-6,r.top+6],[r.left+6,r.bottom-6],[r.right-6,r.bottom-6],[r.left+r.width/2,r.top+r.height/2]];return {label:b.getAttribute('aria-label')||b.textContent.trim(),ok:r.width>=43&&r.height>=43&&r.top>=outer.top&&r.bottom<=outer.bottom+1&&points.every(([x,y])=>{const hit=document.elementFromPoint(x,y);return hit===b||b.contains(hit);})};}).filter(r=>!r.ok);})()`);
      if(result.length)throw Error('Traffic tools controls clipped, overlapped or too small: '+JSON.stringify(result));
    };
    const trafficView=async label=>{
      await trafficControlsFit();
      const point=await evaluate(client,`(() => {const b=Array.from(document.querySelectorAll(${q(lampToolsRoot+' nav button')})).find(b=>b.textContent.trim()===${q(label)}),r=b.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
      await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
      await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});await sleep(100);
      await trafficControlsFit();
    };
    await trafficView('Lautstärke');
    await clickSelector(client,lampToolsRoot+' [aria-label="Stufe 2: Partnerlautstärke"]');
    await trafficView('Arbeitsampel');
    await trafficView('Lautstärke');
    await waitFor(client,'voice rule survives view switches',`document.querySelector(${q(lampToolsRoot+' [data-practice-root="noisescales"]')}).dataset.noiseStage==='partner'`);
    await trafficView('Live-Pegel');
    await waitFor(client,'integrated meter stays idle on entry',`document.querySelector(${q(integratedMeter)}).dataset.noisePermission==='idle'&&window.__toolsAudio.requests===5`);
    await routineGear('trafficlight');await natureClick(lampToolsRoot,'Hoch');await natureClick(lampToolsRoot,'Fertig');
    await natureClick(integratedMeter,'Messung starten');
    await waitFor(client,'integrated meter starts explicitly with persisted sensitivity',`document.querySelector(${q(integratedMeter)}).dataset.noisePermission==='active'&&document.querySelector(${q(integratedMeter)}).dataset.noiseSensitivity==='high'`);
    await trafficView('Arbeitsampel');await waitFor(client,'leaving live view stops its track',`window.__toolsAudio.stopped===5`);
    await trafficView('Live-Pegel');await waitFor(client,'returning never restarts microphone',`document.querySelector(${q(integratedMeter)}).dataset.noisePermission==='idle'&&window.__toolsAudio.requests===6`);
    await natureClick(integratedMeter,'Messung starten');await auditMenu('trafficlight','Minimieren');
    await waitFor(client,'minimize stops integrated microphone',`window.__toolsAudio.stopped===6`);
    await openAuditWidget('trafficlight','Lautstärke & Arbeitsampel','Status-Ampel');
    await waitFor(client,'restored live view stays idle',`document.querySelector(${q(lampToolsRoot)}).dataset.trafficView==='pegel'&&document.querySelector(${q(integratedMeter)}).dataset.noisePermission==='idle'`);
    await evaluate(client,"window.__toolsAudio.mode='pending'");await natureClick(integratedMeter,'Messung starten');await trafficView('Lautstärke');await evaluate(client,'window.__toolsAudio.resolve()');
    await waitFor(client,'view exit releases late microphone permission',`window.__toolsAudio.stopped===7&&!document.querySelector(${q(integratedMeter)})`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-traffic-tools-scale.png'));
    await auditMenu('trafficlight','Widget schließen');await openAuditWidget('trafficlight','Lautstärke & Arbeitsampel','Status-Ampel');
    await waitFor(client,'complete reopening restores selected view and rule',`document.querySelector(${q(lampToolsRoot)}).dataset.trafficView==='vorgabe'&&document.querySelector(${q(lampToolsRoot+' [data-practice-root="noisescales"]')}).dataset.noiseStage==='partner'`);
    await trafficView('Live-Pegel');await routineGear('trafficlight');
    await waitFor(client,'sensitivity survives complete reopening',`document.querySelector(${q(integratedMeter)}).dataset.noiseSensitivity==='high'`);
    await waitFor(client,'noise settings remain opaque with readable explanation',`(() => {const panel=document.querySelector(${q(lampToolsRoot+' [aria-label="Lautstärke-Einstellungen"]')}),text=panel.querySelector('p'),ctx=document.createElement('canvas').getContext('2d');const pixel=color=>{ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return Array.from(ctx.getImageData(0,0,1,1).data);};const lum=p=>p.slice(0,3).map(v=>{v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;}).reduce((sum,v,i)=>sum+v*[0.2126,0.7152,0.0722][i],0);const bg=pixel(getComputedStyle(panel).backgroundColor),a=lum(bg),b=lum(pixel(getComputedStyle(text).color));return bg[3]===255&&(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)>=4.5;})()`);
    await trafficControlsFit();await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-traffic-tools-settings.png'));await natureClick(lampToolsRoot,'Fertig');
    await trafficView('Arbeitsampel');await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-traffic-tools-lamp.png'));await auditMenu('trafficlight','Widget schließen');
    console.log('✓ Canonical traffic tools: persisted views and voice rule, header sensitivity, explicit microphone start, track cleanup on view exit/minimize and late permission, complete close/reopen.');
    const legacyMeterBefore=await evaluate(client,'({requests:window.__toolsAudio.requests,stopped:window.__toolsAudio.stopped})');
    await evaluate(client,"window.__toolsAudio.mode='active'");
    await openAuditWidget('noisemeter','Lautstärkemesser');
    await natureClick(meterRoot,'Messung starten');
    await waitFor(client,'legacy meter starts explicitly before minimizing',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='active'`);
    await auditMenu('noisemeter','Minimieren');
    await waitFor(client,'legacy minimized meter releases microphone track',`window.__toolsAudio.stopped===${legacyMeterBefore.stopped+1}`);
    await openAuditWidget('noisemeter','Lautstärkemesser');
    await waitFor(client,'legacy meter restore never restarts microphone',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='idle'&&window.__toolsAudio.requests===${legacyMeterBefore.requests+1}`);
    await evaluate(client,"window.__toolsAudio.mode='pending'");await natureClick(meterRoot,'Messung starten');
    await auditMenu('noisemeter','Minimieren');await evaluate(client,'window.__toolsAudio.resolve()');
    await waitFor(client,'legacy minimizing also releases late permission',`window.__toolsAudio.stopped===${legacyMeterBefore.stopped+2}`);
    await openAuditWidget('noisemeter','Lautstärkemesser');
    await waitFor(client,'legacy restored pending meter stays idle',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='idle'`);
    await auditMenu('noisemeter','Widget schließen');
    console.log('✓ Legacy saved noise meter releases active and pending microphone access when minimized and stays idle on restore.');
    await evaluate(client,`(() => {const f=window.__toolsAudio;navigator.mediaDevices.getUserMedia=f.getUserMedia;window.AudioContext=f.Base;for(const c of f.producers)c.close();delete window.__toolsAudio;})()`);

    // Verify both actual catalog entries; a shared renderer is not entry coverage.
    for(const [quizType,quizSearch] of [['riddle','Scherz- & Logikrätsel'],['aiquiz','KI Lern-Quiz']]) {
    await openAuditWidget(quizType,quizSearch);await auditWidgetMinimum(quizType);if(quizType==='riddle')await natureClick('[data-widget-type="riddle"]','Quiz');const quizRoot='[data-widget-type="'+quizType+'"] [data-practice-root="aiquiz"]';
    await clickSelector(client,quizRoot+' [aria-label="Antwort B: Giraffe"]');await waitFor(client,'quiz wrong answer discloses actual elephant solution',`document.querySelector(${q(quizRoot)}).textContent.includes('Die richtige Antwort ist: Elefant.')`);
    await auditMenu(quizType,'Widget schließen');await openAuditWidget(quizType,quizSearch);await waitFor(client,'quiz answer survives close',`document.querySelector(${q(quizRoot)}).textContent.includes('Die richtige Antwort ist: Elefant.')`);
    await natureClick(quizRoot,'Noch einmal lösen');await clickSelector(client,quizRoot+' [aria-label="Antwort A: Elefant"]');await waitFor(client,'quiz correct answer',`document.querySelector(${q(quizRoot)}).textContent.includes('Richtig gelöst!')`);
    await natureClick(quizRoot,'Thema & Niveau');await setInputByLabel(client,'Eigenes Quiz-Thema','Lebensraum Wald');await natureClick(quizRoot,'Schwer');
    await auditMenu(quizType,'Widget schließen');await openAuditWidget(quizType,quizSearch);await waitFor(client,'quiz topic draft survives close',`document.querySelector(${q(quizRoot+' input')}).value==='Lebensraum Wald'`);
    await waitFor(client,'quiz controls fit with combined navigation',practiceFits(quizRoot));
    // Exercise the real request UI with a controlled server response, without a paid AI call.
    await evaluate(client,`(() => {window.__toolsFetch=window.fetch;window.fetch=(url,options)=>String(url)==='/api/ai'?new Promise(resolve=>window.__quizResolve=()=>resolve(new Response(JSON.stringify({text:JSON.stringify({t:'Wald',q:'Welcher Baum trägt Eicheln?',o:['Buche','Eiche','Fichte','Ahorn'],a:1})}),{status:200,headers:{'Content-Type':'application/json'}}))):window.__toolsFetch(url,options);})()`);
    await natureClick(quizRoot,'Neue KI-Frage');await natureClick(quizRoot,'Abbrechen');await evaluate(client,'window.__quizResolve()');await natureClick(quizRoot,'Zur Frage');await waitFor(client,'cancelled AI result cannot overwrite question or answer',`document.querySelector(${q(quizRoot)}).textContent.includes('Richtig gelöst!')&&document.querySelector(${q(quizRoot)}).textContent.includes('landlebende')`);
    await natureClick(quizRoot,'Neue KI-Frage');await evaluate(client,'window.__quizResolve()');await waitFor(client,'validated AI question appears via real request',`document.querySelector(${q(quizRoot)}).textContent.includes('Welcher Baum trägt Eicheln?')`);await clickSelector(client,quizRoot+' [aria-label="Antwort B: Eiche"]');await waitFor(client,'new answer position correctly graded',`document.querySelector(${q(quizRoot)}).textContent.includes('Richtig gelöst!')`);
    await evaluate(client,`window.fetch=(url,options)=>String(url)==='/api/ai'?Promise.resolve(new Response(JSON.stringify({text:'invalid'}),{status:200})):window.__toolsFetch(url,options)`);await natureClick(quizRoot,'Neue KI-Frage');await waitFor(client,'invalid AI output retains prior solved question',`document.querySelector(${q(quizRoot)}).textContent.includes('bisherige Frage und Antwort bleiben')&&document.querySelector(${q(quizRoot)}).textContent.includes('Eicheln')&&document.querySelector(${q(quizRoot)}).textContent.includes('Richtig gelöst!')`);
    await waitFor(client,'quiz answer and error controls fit',practiceFits(quizRoot));await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+quizType+'-quiz.png'));
    const longQuiz={t:'Lange Inhalte',q:('Welche Aussage passt zu einem Baum im Lebensraum Wald? Begründe deine Wahl mit den sichtbaren Merkmalen. ').repeat(6).slice(0,500),o:['Die Eiche','Die Buche','Die Fichte','Der Ahorn'].map(v=>(v+' hat Merkmale, die wir im Wald gemeinsam genau betrachten und besprechen. ').repeat(3).slice(0,170).trim()),a:0};
    await evaluate(client,`window.fetch=(url,options)=>String(url)==='/api/ai'?Promise.resolve(new Response(JSON.stringify({text:JSON.stringify(${JSON.stringify(longQuiz)})}),{status:200})):window.__toolsFetch(url,options)`);await natureClick(quizRoot,'Neue KI-Frage');await waitFor(client,'long validated quiz actually loaded',`document.querySelector(${q(quizRoot)}).textContent.includes('Lange Inhalte')`);await waitFor(client,'long quiz keeps every answer reachable',practiceFits(quizRoot));
    await clickSelector(client,quizRoot+' [aria-label="Quizfrage vollständig lesen"]');await waitFor(client,'full quiz question reader contains every character',`document.querySelector('dialog[open] [data-widget-full-text]')?.textContent===${q(longQuiz.q)}`);await pressAuditKey('Escape','Escape');await waitFor(client,'quiz reader restores question focus',`!document.querySelector('dialog[open]')&&document.activeElement?.getAttribute('aria-label')==='Quizfrage vollständig lesen'`);
    await clickSelector(client,quizRoot+' [aria-label="Antwort A vollständig lesen"]');await waitFor(client,'long quiz answer is fully readable',`document.querySelector('dialog[open] [data-widget-full-text]')?.textContent===${q(longQuiz.o[0])}`);await pressAuditKey('Escape','Escape');await clickSelector(client,quizRoot+' button[aria-label='+JSON.stringify('Antwort A: '+longQuiz.o[0])+']');await waitFor(client,'long answer remains selectable after reading',`document.querySelector(${q(quizRoot)}).textContent.includes('Richtig gelöst!')`);await waitFor(client,'solved long quiz still fits',practiceFits(quizRoot));await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+quizType+'-quiz-long.png'));
    await evaluate(client,'window.fetch=window.__toolsFetch;delete window.__toolsFetch;delete window.__quizResolve');await auditMenu(quizType,'Widget schließen');

    console.log('✓ Independent quiz entry '+quizType+': wrong/correct answer, complete close, draft, cancel, invalid response, long reader and native hit targets.');
    }

    await openAuditWidget('pet','Klassenmaskottchen');const mascotRoot='[data-widget-type="pet"] [data-practice-root="pet"]';
    await clickSelector(client,mascotRoot+' .class-mascot-character');await waitFor(client,'mascot reacts to real tap',`document.querySelector(${q(mascotRoot)}).dataset.mascotReaction==='true'`);await sleep(850);
    await waitFor(client,'mascot temporary tap expires',`document.querySelector(${q(mascotRoot)}).dataset.mascotReaction==='false'`);
    const mascotPosition=()=>evaluate(client,`(() => {const e=document.querySelector('[data-widget-type="pet"]');return {left:e.style.left,top:e.style.top};})()`);
    await evaluate(client,`document.querySelector(${q(mascotRoot+' .class-mascot-character')}).focus()`);const beforeMascot=await mascotPosition();await pressAuditKey('ArrowRight','ArrowRight');await waitFor(client,'mascot advertised arrow movement works',`document.querySelector('[data-widget-type="pet"]').style.left!==${q(beforeMascot.left)}`);const afterMascot=await mascotPosition();
    await clickSelector(client,'[aria-label="Klassenmaskottchen ausblenden"]');await waitFor(client,'mascot dock actually hides the character',`!document.querySelector(${q(mascotRoot)})?.getClientRects().length`);await clickSelector(client,'[aria-label="Klassenmaskottchen einblenden"]');await waitFor(client,'mascot position survives close without temporary reaction',`document.querySelector('[data-widget-type="pet"]').style.left===${q(afterMascot.left)}&&document.querySelector(${q(mascotRoot)}).dataset.mascotReaction==='false'`);await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-pet.png'));await clickSelector(client,'[aria-label="Klassenmaskottchen ausblenden"]');
    console.log('✓ Classroom tools: five voice stages, real red canvas stroke/undo/redo/clear/reopen, sensitivity changes on running audio graph, denied/cancelled/closed microphone cleanup, persisted quiz answers and drafts, cancelled/invalid AI isolation, mascot tap/keyboard/position restoration. Audio input and AI output are deterministic fixtures; real hardware remains separate.');

    await openAuditWidget('soundmemory','Klang-Memory');await auditWidgetMinimum('soundmemory');const memoryRoot=practiceRoot('soundmemory');
    for(const count of [4,6,8,12,16]){
      await natureClick(memoryRoot,count+' Karten');await natureClick(memoryRoot,'Mischen 🔁');const heard=new Map();
      for(let i=1;i<=count;i++){
        await musicClear();await clickSelector(client,memoryRoot+' [aria-label="Klangkarte '+i+'"]');
        const pitches=await musicFrequencies();if(!pitches.length)throw new Error('Memory card produced no actual oscillator');heard.set(i,Math.min(...pitches));
        if(await evaluate(client,`document.querySelector(${q(memoryRoot)}).textContent.includes('Tonhöhen sind verschieden')`)){
          if(count===4&&i===2)await practiceRestore('soundmemory','Klang-Memory');await natureClick(memoryRoot,'Weiter');
        }
      }
      const pairs=new Map();for(const [card,freq] of heard){if(!pairs.has(freq))pairs.set(freq,[]);pairs.get(freq).push(card);}
      if(pairs.size!==count/2||[...pairs.values()].some(pair=>pair.length!==2))throw new Error('Actual heard memory pitches do not form exact pairs');
      for(const pair of pairs.values())for(const i of pair)if(!await evaluate(client,`document.querySelector(${q(memoryRoot+' [aria-label="Klangkarte '+i+'"]')}).disabled`))await clickSelector(client,memoryRoot+' [aria-label="Klangkarte '+i+'"]');
      await waitFor(client,'all actual memory pairs solved '+count,`document.querySelector(${q(memoryRoot)}).textContent.includes('Alle Klangpaare gefunden!')&&document.querySelectorAll(${q(memoryRoot+' [data-memory-card]:disabled')}).length===${count}`);
      await practiceScreen('soundmemory');if(count===16)await practiceRestore('soundmemory','Klang-Memory');
    }
    for(const value of ['xylophone','piano','flute','guitar','retro']){await practiceSelect(memoryRoot,'Memory-Klangfarbe',value);await natureClick(memoryRoot,'Mischen 🔁');await musicClear();await clickSelector(client,memoryRoot+' [aria-label="Klangkarte 1"]');if(!(await musicFrequencies()).length)throw new Error('Memory timbre did not play '+value);}
    await practiceRestore('soundmemory','Klang-Memory');await auditMenu('soundmemory','Widget schließen');await musicClosed();

    await openAuditWidget('rhythm','Rhythmus-Klopfer');await auditWidgetMinimum('rhythm');const rhythmRoot=practiceRoot('rhythm');
    await natureClick(rhythmRoot,'Walzer');await natureClick(rhythmRoot,'2 Takte');await waitFor(client,'two three-quarter bars contain six quarter beats',`document.querySelectorAll(${q(rhythmRoot+' [data-rhythm-step]')}).length===6`);
    await natureClick(rhythmRoot,'Grundmuster');await waitFor(client,'two four-quarter bars contain eight quarter beats',`document.querySelectorAll(${q(rhythmRoot+' [data-rhythm-step]')}).length===8`);await practiceScreen('rhythm');
    await natureClick(rhythmRoot,'1 Takt');await setInputByLabel(client,'Rhythmustempo','55');
    const rhythmStartAndTap=async twice=>evaluate(client,`new Promise(resolve=>{const root=document.querySelector(${q(rhythmRoot)});Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='Rhythmus starten').click();const tap=()=>{if(Array.from(root.querySelectorAll('button')).some(b=>b.textContent==='Rhythmus stoppen')){const button=Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='Mitklopfen');button.click();${twice?'button.click();':''}resolve(true);}else requestAnimationFrame(tap);};requestAnimationFrame(tap);})`);
    await rhythmStartAndTap(true);await waitFor(client,'one beat cannot farm multiple rhythm hits',`document.querySelector(${q(rhythmRoot)}).textContent.includes('Dieser Schlag zählt schon')&&document.querySelector(${q(rhythmRoot)}).textContent.includes('1 Treffer in Folge')`);
    await natureClick(rhythmRoot,'Rhythmus stoppen');await practiceRestore('rhythm','Rhythmus-Klopfer');
    await natureClick(rhythmRoot,'Grundmuster');for(let i=0;i<3;i++)await clickSelector(client,rhythmRoot+' [data-rhythm-step="0"]');
    await rhythmStartAndTap(false);await waitFor(client,'a genuine pause rejects a tap',`document.querySelector(${q(rhythmRoot)}).textContent.includes('Das war eine Pause')`);await natureClick(rhythmRoot,'Rhythmus stoppen');await practiceScreen('rhythm');await auditMenu('rhythm','Widget schließen');await musicClosed();

    await openAuditWidget('tonetrainer','Tonleiter-Entdecker');await auditWidgetMinimum('tonetrainer');const toneRoot=practiceRoot('tonetrainer');
    const toneLabels=['C','D','E','F','G','A','H','C₂'],toneFreqs=[261.63,293.66,329.63,349.23,392,440,493.88,523.25];
    for(const value of ['xylophon','glockenspiel','klavier']){await practiceSelect(toneRoot,'Tontrainer-Klangfarbe',value);for(let i=0;i<8;i++){await musicClear();await clickSelector(client,toneRoot+' [aria-label="Ton '+toneLabels[i]+' spielen, Taste '+(i+1)+'"]');const pitches=await musicFrequencies();if(!pitches.some(f=>Math.abs(f-toneFreqs[i])<0.1))throw new Error('Displayed tone and audible fundamental disagree '+value+' '+toneLabels[i]);}}
    await practiceSelect(toneRoot,'Tontrainer-Klangfarbe','xylophon');await musicClear();await natureClick(toneRoot,'Tonleiter anhören');await waitFor(client,'actual octave scale completes',`document.querySelector(${q(toneRoot)}).textContent.includes('bilden zusammen eine Oktave')`);const scale=await musicFrequencies();if(scale.length!==8||scale.some((f,i)=>Math.abs(f-toneFreqs[i])>=0.1))throw new Error('Audible octave scale has incorrect frequencies');
    await natureClick(toneRoot,'Nachspielen');for(const length of [3,4,6]){
      await natureClick(toneRoot,length+' Töne');await musicClear();await natureClick(toneRoot,'Neue Folge');await waitFor(client,'actual auditory sequence finishes',`document.querySelector(${q(toneRoot)}).textContent.includes('Jetzt du:')`);const sequence=(await musicFrequencies()).map(f=>toneFreqs.findIndex(n=>Math.abs(n-f)<0.1));if(sequence.length!==length||sequence.includes(-1))throw new Error('Invalid auditory sequence');
      await clickSelector(client,toneRoot+' [aria-label="Ton '+toneLabels[(sequence[0]+1)%8]+' spielen, Taste '+((sequence[0]+1)%8+1)+'"]');await waitFor(client,'wrong auditory answer resets progress',`document.querySelector(${q(toneRoot)}).textContent.includes('Das war ein anderer Ton')`);
      for(const index of sequence)await clickSelector(client,toneRoot+' [aria-label="Ton '+toneLabels[index]+' spielen, Taste '+(index+1)+'"]');await waitFor(client,'actual auditory sequence correctly replayed',`document.querySelector(${q(toneRoot)}).textContent.includes('Richtig nachgespielt.')`);await sleep(350);if(length===6)await practiceRestore('tonetrainer','Tonleiter-Entdecker');
    }
    await natureClick(toneRoot,'Lied lernen');for(const label of ['🦆 Alle meine Entchen','🔔 Bruder Jakob','🌲 Kuckuck']){
      await natureClick(toneRoot,label);for(let i=0;i<20;i++){const target=await evaluate(client,`document.querySelector(${q(toneRoot)}).textContent.match(/Ziel: (C₂|[CDEFGAH])/)[1]`);const index=toneLabels.indexOf(target);await clickSelector(client,toneRoot+' [aria-label="Ton '+target+' spielen, Taste '+(index+1)+'"]');if(await evaluate(client,`document.querySelector(${q(toneRoot)}).textContent.includes('Ausschnitt von')`))break;}
      await waitFor(client,'guided melody excerpt finishes '+label,`document.querySelector(${q(toneRoot)}).textContent.includes('Ausschnitt von')`);await sleep(350);await practiceRestore('tonetrainer','Tonleiter-Entdecker');
    }
    await natureClick(toneRoot,'Freispiel');await musicClear();
    await evaluate(client,`(() => {window.__toneKeyEvents=[];window.__toneKeyObserver=e=>window.__toneKeyEvents.push({key:e.key,trusted:e.isTrusted,repeat:e.repeat,modifiers:!!(e.altKey||e.ctrlKey||e.metaKey),within:!!document.querySelector(${q(toneRoot)})?.contains(e.target)});window.addEventListener('keydown',window.__toneKeyObserver,true);document.querySelector(${q(toneRoot)}).focus();})()`);
    await waitFor(client,'tone keyboard has focus in ready freeplay',`document.activeElement===document.querySelector(${q(toneRoot)})&&document.querySelector(${q(toneRoot+' [role="tab"][aria-selected="true"]')}).textContent.trim()==='Freispiel'&&!document.querySelector(${q(toneRoot+' [aria-label="Ton C₂ spielen, Taste 8"]')}).disabled`);
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'8',code:'Digit8',windowsVirtualKeyCode:56,modifiers:0,autoRepeat:false});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'8',code:'Digit8',windowsVirtualKeyCode:56,modifiers:0});
    try {
      await waitFor(client,'native advertised tone key reaches its own scope',`window.__toneKeyEvents.some(e=>e.trusted&&e.key==='8'&&e.within&&!e.repeat&&!e.modifiers)`);
      await waitFor(client,'scoped advertised tone keyboard works',`window.__musicOscillators.some(n=>Math.abs(n.freq-523.25)<0.1)`);
    } catch(error) {
      throw new Error(String(error)+' · '+JSON.stringify(await evaluate(client,`({events:window.__toneKeyEvents,frequencies:window.__musicOscillators.map(n=>n.freq),focus:document.activeElement?.getAttribute('aria-label'),freeplay:document.querySelector(${q(toneRoot+' [role="tab"][aria-selected="true"]')})?.textContent})`)));
    }
    await practiceScreen('tonetrainer');await auditMenu('tonetrainer','Widget schließen');await musicClear();
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'1',code:'Digit1',windowsVirtualKeyCode:49,modifiers:0,autoRepeat:false});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'1',code:'Digit1',windowsVirtualKeyCode:49,modifiers:0});
    await waitFor(client,'closed tone trainer receives no scoped native keyboard event',`window.__toneKeyEvents.some(e=>e.trusted&&e.key==='1'&&!e.within&&!e.modifiers)`);
    if((await musicFrequencies()).length)throw new Error('Closed tone trainer still handles global keyboard');
    await evaluate(client,'window.removeEventListener("keydown",window.__toneKeyObserver,true);delete window.__toneKeyObserver;');await musicClosed();


    await openAuditWidget('animalvoice','Roboter-Sounds');await auditWidgetMinimum('animalvoice');const robotMusicRoot=practiceRoot('animalvoice');
    await setInputByLabel(client,'Roboter-Tonhöhe','150');await setInputByLabel(client,'Roboter-Resonanz','15');
    for(const label of ['Computer 👾','Laser 🛸','Gelenk ⚙️','Booster 🚀','Warnung 🚨','Robo-Form 🤖']){await natureClick(robotMusicRoot,label);await musicClear();await clickSelector(client,robotMusicRoot+' [aria-label="Roboter-Sound abspielen"]');if(!(await musicFrequencies()).length)throw new Error('Robot program produced no oscillator');await sleep(700);await practiceScreen('animalvoice');}
    await setInputByLabel(client,'Roboter-Tonhöhe','1800');await setInputByLabel(client,'Roboter-Resonanz','1');await practiceRestore('animalvoice','Roboter-Sounds');await auditMenu('animalvoice','Widget schließen');await musicClosed();

    await openAuditWidget('guitartuner','Gitarren-Stimmgerät');await auditWidgetMinimum('guitartuner');const guitarRoot=practiceRoot('guitartuner');
    for(const [label,freq] of [['6. Saite: Tiefes E',82.41],['5. Saite: A',110],['4. Saite: D',146.83],['3. Saite: G',196],['2. Saite: H',246.94],['1. Saite: Hohes E',329.63]]){await musicClear();await clickSelector(client,guitarRoot+' [aria-label="'+label+'"]');if(!(await musicFrequencies()).some(f=>Math.abs(f-freq)<0.1))throw new Error('Guitar string reference is incorrect '+label);await natureClick(guitarRoot,'Referenzton stoppen');}
    await natureClick(guitarRoot,'Automatische Saite: an');await practiceRestore('guitartuner','Gitarren-Stimmgerät');
    // A real Web Audio signal feeds the real analyser; hardware permission itself remains a separate check.
    await evaluate(client,`(() => {window.__musicOriginalGetMedia=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);navigator.mediaDevices.getUserMedia=async()=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),gain=ctx.createGain(),dest=ctx.createMediaStreamDestination();osc.frequency.value=329.63;gain.gain.value=0.25;osc.connect(gain).connect(dest);osc.start();window.__musicInput={ctx,osc,gain,stream:dest.stream};return dest.stream;};})()`);
    await natureClick(guitarRoot,'Automatische Saite: aus');await natureClick(guitarRoot,'Mikrofon starten');await waitFor(client,'actual analyser recognizes synthetic E4',`document.querySelector(${q(guitarRoot)}).textContent.includes('Gut gestimmt.')&&document.querySelector(${q(guitarRoot)}).textContent.includes('329.')`);
    await evaluate(client,'window.__musicInput.osc.frequency.value=329.63*Math.pow(2,-30/1200)');await waitFor(client,'actual analyser detects flat E4',`document.querySelector(${q(guitarRoot)}).textContent.includes('Zu tief')`);
    await evaluate(client,'window.__musicInput.osc.frequency.value=329.63*Math.pow(2,30/1200)');await waitFor(client,'actual analyser detects sharp E4',`document.querySelector(${q(guitarRoot)}).textContent.includes('Zu hoch')`);
    await evaluate(client,'window.__musicInput.gain.gain.value=0');await waitFor(client,'silence cannot pretend perfect tuning',`document.querySelector(${q(guitarRoot)}).textContent.includes('Kein stabiler Ton erkannt')&&!document.querySelector(${q(guitarRoot)}).textContent.includes('Gut gestimmt.')`);await natureClick(guitarRoot,'Mikrofon stoppen');await waitFor(client,'microphone stop releases its tracks',`window.__musicInput.stream.getTracks().every(t=>t.readyState==='ended')`);await evaluate(client,'window.__musicInput.ctx.close()');
    await evaluate(client,`navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('Denied','NotAllowedError')}`);await natureClick(guitarRoot,'Mikrofon starten');await waitFor(client,'denied microphone keeps reference tones available',`document.querySelector(${q(guitarRoot)}).textContent.includes('Berechtigung wurde verweigert')`);await natureClick(guitarRoot,'Referenzton abspielen');await natureClick(guitarRoot,'Referenzton stoppen');await evaluate(client,'navigator.mediaDevices.getUserMedia=window.__musicOriginalGetMedia');await practiceScreen('guitartuner');await auditMenu('guitartuner','Widget schließen');await musicClosed();

    await openAuditWidget('sounds','Musik & Klänge');await auditWidgetMinimum('sounds');
    for(const mode of ['rhythm','tonetrainer']){await evaluate(client,`(() => {const select=document.querySelector('[data-widget-type="sounds"] [aria-label="Musik & Klänge: Bereich auswählen"]');select.value=${q(mode)};select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await waitFor(client,'music studio mounts selected '+mode,`document.querySelector('[data-widget-type="sounds"] [aria-label="Musik & Klänge: Bereich auswählen"]')?.value===${q(mode)} && Boolean(document.querySelector(${q(practiceRoot('sounds'))}))`);
      await practiceScreen('sounds');}
    await auditMenu('sounds','Widget schließen');await musicClosed();
    console.log('✓ Music block: all memory sizes solved by real oscillator pitches; real rhythm/rest/duplicate rules; eight pitches/three timbres, octave, three hearing lengths and three melody excerpts; six robot programs and six guitar strings, real analyser flat/sharp/silence plus denied mic; native frames, full close/restoration and no leaked contexts.');

    // Class behavior uses the pupil scale: 1 is positive and must be above 5.
    await clickSelector(client, '[aria-label="Cockpit-Einstellungen"]');
    const publicBehaviorOption='[aria-label="Verhalten der Kinder öffentlich in der Schülerliste anzeigen"]';
    await waitFor(client, 'public behavior option is visible', `Boolean(document.querySelector(${q(publicBehaviorOption)}))`);
    if(!await evaluate(client, `document.querySelector(${q(publicBehaviorOption)}).checked`))await clickSelector(client,publicBehaviorOption);
    await clickSelector(client, '[aria-label="Cockpit-Einstellungen"]');
    const behaviorButton='[aria-label="Öffentliche Schülerliste und Pluspunkte"] button[aria-label^="Verhalten von"]';
    await waitFor(client,'public behavior controls available',`Boolean(document.querySelector(${q(behaviorButton)}))`);
    const behaviorChild=await evaluate(client,`document.querySelector(${q(behaviorButton)}).getAttribute('aria-label').match(/^Verhalten von (.+):/)[1]`);
    await waitFor(client,'synthetic behavior starts at neutral',`document.querySelector(${q(behaviorButton)}).getAttribute('aria-label').includes(': OK;')`);
    for(const stageLabel of ['Achtung','Stopp','Super','Gut','OK','Achtung']){
      await clickSelector(client,behaviorButton);
      await waitFor(client,'actual behavior stage '+stageLabel,`document.querySelector(${q(behaviorButton)}).getAttribute('aria-label').includes(${q(': '+stageLabel+';')})`);
    }
    await openPage(client, 'Klasse');
    await waitFor(client, 'class overview visible', `Boolean(document.querySelector('[data-class-hub] h1'))`);
    for (const width of [360, 820, 1360]) {
      await client.send('Emulation.setDeviceMetricsOverride', {width, height:1000, deviceScaleFactor:1, mobile:false});
      await sleep(350);
      const layout = await evaluate(client, `(() => {const hub=document.querySelector('[data-class-hub]');const cards=Array.from(hub.querySelectorAll('section button'));return {overflow:document.documentElement.scrollWidth>innerWidth+3,cardCount:cards.length,smallTarget:cards.some(card=>card.getBoundingClientRect().height<44),heading:hub.querySelector('h1').textContent.trim()};})()`);
      if(layout.overflow || layout.smallTarget || layout.cardCount < 6 || !layout.heading) throw new Error('Class overview layout failed at '+width+': '+JSON.stringify(layout));
    }
    await clickButton(client,'Klassendossier');
    await waitFor(client,'class dossier opens',`Boolean(document.querySelector('[data-class-dossier]'))`);
    await clickSelector(client,'[data-class-period="today"]');
    // Existing neutral daily record plus real changes 4,5,1,2,3,4: 22/7 = 3.1, not 2.9.
    await waitFor(client,'class dossier preserves actual stage numbering',`Array.from(document.querySelectorAll('[data-class-student-table] tbody tr')).some(row=>row.firstElementChild.textContent.startsWith(${q(behaviorChild)}) && row.children[5].textContent.trim()==='3,1 / 5')`);
    await waitFor(client,'positive class share still counts the first two stages',`document.querySelector('[aria-label="Klassendossier Kennzahlen"]').textContent.includes('18 Einträge · 11 % positiv')`);
    for(const width of [360,820,1360]){
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await evaluate(client,`document.querySelector('[data-class-chart="behavior"]').scrollIntoView({block:'center'})`);
      await waitFor(client,'class behavior labels or honest sparse state at '+width,`(() => {
        const root=document.querySelector('[data-class-chart="behavior"]');
        if (!root) return false;
        const sparse=root.querySelector('[data-class-sparse-chart="behavior"]');
        if (sparse) return root.textContent.includes('1 = sehr positiv') && /Nur \\d+ erfasste Zeitabschnitte|Noch keine Verhaltenseinträge/.test(sparse.textContent);
        const ticks=Array.from(root.querySelectorAll('.recharts-cartesian-axis-tick-value'));
        const good=ticks.find(t=>t.textContent.trim()==='1'),poor=ticks.find(t=>t.textContent.trim()==='5');
        return Boolean(good&&poor&&good.getBoundingClientRect().top<poor.getBoundingClientRect().top&&root.textContent.includes('1 = sehr positiv'));
      })()`);
      await saveScreenshot(client,SCREENSHOT_PATH.replace('.png','-class-behavior-'+width+'.png'));
    }
    await clickButton(client,'Zur Klassenübersicht',true);
    await waitFor(client,'class overview returns after behavior check',`Boolean(document.querySelector('[data-class-hub] h1'))`);
    await saveScreenshot(client);
    await evaluate(client, `document.querySelector('[data-class-hub] header button').click()`);
    await waitFor(client, 'class attendance shortcut opens attendance', `Array.from(document.querySelectorAll('button[aria-current="page"]')).some(button=>button.textContent.includes('Anwesenheit'))`);
    console.log('✓ Class overview: responsive layout, usable card targets and attendance shortcut at 360/820/1360px.');
    await openPage(client, 'Heute');
    await waitFor(client, 'daily overview visible', `Boolean(document.querySelector('[data-dashboard-overview] h1'))`);
    for (const width of [360, 820, 1360]) {
      await client.send('Emulation.setDeviceMetricsOverride', {width, height:1000, deviceScaleFactor:1, mobile:false});
      await sleep(350);
      const layout = await evaluate(client, `(() => {const hub=document.querySelector('[data-dashboard-overview]');const header=hub.querySelector('header');return {overflow:document.documentElement.scrollWidth>innerWidth+3,heading:hub.querySelector('h1').textContent.trim(),hasDayLabel:/Heute|Morgen|Vorschau/.test(header.textContent),smallTarget:Array.from(header.querySelectorAll('button')).filter(button=>button.getBoundingClientRect().width>0 && getComputedStyle(button).display!=='none').some(button=>button.getBoundingClientRect().height<44)};})()`);
      if(layout.overflow || layout.smallTarget || !layout.heading || !layout.hasDayLabel) throw new Error('Daily overview layout failed at '+width+': '+JSON.stringify(layout));
      await saveScreenshot(client);
    }
    console.log('✓ Daily overview: responsive layout, clear day label and usable header targets at 360/820/1360px.');
    for (const [page, selector, key] of [
      ['Leistungen', '[data-performance-hub]', 'performance'],
      ['Notenmappe', '[data-gradebook]', 'gradebook'],
    ]) {
      await client.send('Emulation.setDeviceMetricsOverride', {width:1360,height:1000,deviceScaleFactor:1,mobile:false});
      await openPage(client, page);
      await waitFor(client, page+' visible', `Boolean(document.querySelector('${selector} h1'))`);
      for (const width of [390,820,1360]) {
        await client.send('Emulation.setDeviceMetricsOverride', {width,height:1000,deviceScaleFactor:1,mobile:false});
        await sleep(350);
        if(key === 'gradebook' && width === 390) {
          await evaluate(client, `Array.from(document.querySelectorAll('[data-gradebook-header] button')).find(b=>b.textContent.trim()==='Mehr').click()`);
          await sleep(200);
          const available = await evaluate(client, `(() => {
            const menu=document.querySelector('#gradebook-tools-menu[role="dialog"][aria-modal="true"]');
            return Boolean(menu && ['Notenrechner','Gewichtung','Auswertungen','Leistungsfeedback'].every(label=>
              Array.from(menu.querySelectorAll('button')).some(b=>b.textContent.trim().endsWith(label)&&b.getBoundingClientRect().width>0)));
          })()`);
          if(!available) throw new Error('Gradebook mobile tools missing.');
          await client.send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape'});
          await client.send('Input.dispatchKeyEvent', {type:'keyUp', key:'Escape', code:'Escape'});
          await waitFor(client, 'gradebook tool menu fully closes before layout measurement', `!document.querySelector('#gradebook-tools-menu')`);
        }
        const layout = await evaluate(client, `(() => {const node=document.querySelector('${selector}');return {overflow:document.documentElement.scrollWidth>innerWidth+3,heading:node.querySelector('h1')?.textContent.trim(),smallTargets:Array.from(node.querySelectorAll('${key === 'gradebook' ? '[data-gradebook-header] button, [data-gradebook-actions] button' : 'section button'}')).filter(b=>b.getBoundingClientRect().width>0&&b.getBoundingClientRect().height<43).map(b=>b.textContent.trim())};})()`);
        if(layout.overflow || !layout.heading || layout.smallTargets.length) throw new Error(page+' layout at '+width+': '+JSON.stringify(layout));
        if (key === 'gradebook' && width === 390) {
          const pinnedWidth = await evaluate(client, `(() => {const cells=document.querySelector('.gradebook-table thead tr')?.children;return cells ? cells[0].getBoundingClientRect().width+cells[1].getBoundingClientRect().width : 0;})()`);
          if (!pinnedWidth || pinnedWidth > 180) throw new Error('Mobile gradebook pinned columns obscure editable scores: '+pinnedWidth);
        }
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-'+key+'-'+width+'.png'));
      }
      if(key === 'gradebook') {
        const openGradebookTool = async label => {
          await clickSelector(client, '[data-gradebook-header] button[aria-controls="gradebook-tools-menu"]');
          await waitFor(client, 'gradebook tool available: '+label, `Array.from(document.querySelectorAll('#gradebook-tools-menu button')).some(b=>b.textContent.trim().endsWith(${q(label)})&&b.getBoundingClientRect().width>0)`);
          await evaluate(client, `Array.from(document.querySelectorAll('#gradebook-tools-menu button')).find(b=>b.textContent.trim().endsWith(${q(label)})).click()`);
          await waitFor(client, 'gradebook tool finishes closing: '+label, `!document.querySelector('#gradebook-tools-menu')`);
        };
        const clickGradebookOption = async selector => {
          if (!await evaluate(client, `document.querySelector(${q(selector)})?.closest('details')?.open`)) {
            const summaryLabel = await evaluate(client, `document.querySelector(${q(selector)})?.closest('details')?.querySelector('summary')?.getAttribute('aria-label')`);
            if (!summaryLabel) throw new Error('Gradebook option summary missing: '+selector);
            await clickSelector(client, 'summary[aria-label='+q(summaryLabel)+']');
          }
          await clickSelector(client, selector);
        };
        await client.send('Emulation.setDeviceMetricsOverride', {width:1360,height:1000,deviceScaleFactor:1,mobile:false});
        await openGradebookTool('Notenübersicht');
        await waitFor(client, 'embedded grade overview', `Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Zur Notenmappe')`);
        await clickButton(client,'Zur Notenmappe');
        await waitFor(client, 'back to gradebook subject', `Boolean(document.querySelector('#gradebook-active-subject'))`);
        await openGradebookTool('Erweiterte Ansicht');
        await evaluate(client, `(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await openGradebookTool('Gewichtung');
        await waitFor(client, 'weight preview appears without touching stored grades', `Boolean(document.querySelector('[data-weight-distribution-preview] [role="img"]'))`);
        const mathWeightDraft = await evaluate(client, `(() => {
          const inputs=Array.from(document.querySelectorAll('input[data-weight-subject="Mathematik"][data-weight-key]'));
          const target=inputs.find(input => Number(input.value) > 5);
          const sum=inputs.reduce((total,input) => total+Number(input.value||0),0);
          return target ? {label:target.getAttribute('aria-label'),previous:Number(target.value),sum} : null;
        })()`);
        if (!mathWeightDraft || mathWeightDraft.sum !== 100) throw new Error('Weighting fixture must start at exactly 100%: '+JSON.stringify(mathWeightDraft));
        await setInputByLabel(client, mathWeightDraft.label, String(mathWeightDraft.previous - 5));
        await waitFor(client, 'editing a weight creates an unsaved draft', `document.querySelector('[data-weight-unsaved-drafts]')?.textContent.includes('Mathematik') && Array.from(document.querySelectorAll('button')).some(button=>button.getAttribute('aria-label')?.includes('Fehlende 5 Prozentpunkte zu'))`);
        await clickButton(client, 'Speichern', true);
        await waitFor(client, 'invalid 95 percent draft stays open with inline guidance', `document.querySelector('[data-weight-save-issue]')?.textContent.includes('95 % statt 100 %') && document.querySelector('#weight-subject')?.value==='Mathematik'`);
        await evaluate(client, `(() => {
          const button=Array.from(document.querySelectorAll('button')).find(button=>button.getAttribute('aria-label') === 'Fehlende 5 Prozentpunkte zu ' + ${q(mathWeightDraft.label.split(' in Mathematik gewichten')[0])} + ' in Mathematik hinzufügen');
          if (!button) throw Error('Missing explicit 5% remainder control for originally edited category.');
          button.click();
        })()`);
        await waitFor(client, 'rest action restores exactly 100 percent without modifying other categories', `(() => {
          const selected=Array.from(document.querySelectorAll('input[data-weight-subject="Mathematik"][data-weight-key]')).find(input=>input.getAttribute('aria-label')===${q(mathWeightDraft.label)});
          const sum=Array.from(document.querySelectorAll('input[data-weight-subject="Mathematik"][data-weight-key]')).reduce((total,input)=>total+Number(input.value||0),0);
          return selected?.value===${q(String(mathWeightDraft.previous))} && sum===100 && !document.querySelector('[data-weight-save-issue]');
        })()`);
        console.log('✓ Weight editor: visual distribution, unsaved draft, inline 95% error and chosen +5% remainder restore 100%.');
        await clickButton(client, 'Punkte');
        await waitFor(client, 'point percentage option available', `Boolean(Array.from(document.querySelectorAll('label')).find(l=>l.textContent.includes('Prozentwerte bei Punkten anzeigen'))?.querySelector('input[type=checkbox]'))`);
        await clickButton(client, 'Speichern', true);
        for(const [typ,points,max] of [['sa','18','24'],['lzk','7','20']]) {
          const inputLabel=await evaluate(client,`document.querySelector('input[data-col="${typ}-0"]').getAttribute('aria-label')`);
          await numbersTypeSigned('[data-gradebook]',inputLabel,points);
          await pressAuditKey('Enter');
          const headerSelector=typ==='sa'?'button[aria-label*=\"Schularbeiten 1\"]':'button[aria-label*=\"Lernzielkontrollen 1\"]';
          await clickSelector(client, headerSelector+'[aria-label*="Spaltenoptionen"]');
          await waitFor(client, 'assessment column options dialog', `Boolean(document.querySelector('#assessment-item-modal-content'))`);
          await setInputByLabel(client, 'Maximal erreichbare Punkte', max);
          // This test deliberately changes a shared denominator with existing
          // points. Handle the native confirm via CDP, not window.confirm mocking.
          client.approveExpectedGradebookMaxPoints = true;
          try {
            await clickSelector(client, '#btn-save-assessment-modal');
          } finally {
            client.approveExpectedGradebookMaxPoints = false;
          }
        }
        if (client.approvedGradebookMaxPointsCount === 0) {
          throw new Error('Expected gradebook warning was never shown before changing saved point denominators.');
        }
        const percentageFor=typ=>`document.querySelector('input[data-col="${typ}-0"]')?.closest('td')?.querySelector('[data-points-percent]')?.textContent.trim()`;
        await waitFor(client, 'SA and LZK calculate against their own maximum', percentageFor('sa')+` === '75 %' && `+percentageFor('lzk')+` === '35 %'`);
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-points-percent.png'));
        await openGradebookTool('Gewichtung');
        await evaluate(client, `Array.from(document.querySelectorAll('label')).find(l=>l.textContent.includes('Prozentwerte bei Punkten anzeigen')).querySelector('input').click()`);
        await clickButton(client, 'Speichern', true);
        await waitFor(client, 'percentage labels can be hidden', `!document.querySelector('[data-points-percent]')`);
        if(await evaluate(client, `document.querySelector('input[data-col="sa-0"]').value`) !== '18') throw new Error('Display setting changed stored points.');
        await reloadAndUnlock(client);
        await openPage(client,'Notenmappe');
        await waitFor(client, 'gradebook after reload', `Boolean(document.querySelector('#gradebook-active-subject'))`);
        await evaluate(client, `(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client, 'hidden percentage preference persisted', `document.querySelector('input[data-col="sa-0"]')?.value === '18' && !document.querySelector('[data-points-percent]')`);
        await openGradebookTool('Gewichtung');
        await evaluate(client, `Array.from(document.querySelectorAll('label')).find(l=>l.textContent.includes('Prozentwerte bei Punkten anzeigen')).querySelector('input').click()`);
        await clickButton(client, 'Speichern', true);
        await waitFor(client, 'percentages return without reentering points', percentageFor('sa')+` === '75 %' && `+percentageFor('lzk')+` === '35 %'`);
        console.log('✓ Points: SA/LZK percentages, different maxima, hide/show and encrypted reload preserve points.');
        await clickButton(client, 'Mitarbeit', true);
        await waitFor(client, 'participation journal overview', `Boolean(document.querySelector('[aria-label="Zeitraum der Mitarbeit"]')) && Boolean(document.querySelector('input[data-quick-entry="mitarbeit"]'))`);
        const firstParticipation = await evaluate(client, `(() => {const input=document.querySelector('input[data-quick-entry="mitarbeit"]');return {label:input.getAttribute('aria-label'),value:Number(input.value||0)};})()`);
        await evaluate(client, `document.querySelector('button[aria-label$=" erhöhen"]').click()`);
        await waitFor(client, 'gradebook plus updates journal and total', `Number(document.querySelector('input[data-quick-entry="mitarbeit"]').value) === ${firstParticipation.value+1}`);
        await evaluate(client, `(() => {const s=document.querySelector('[aria-label="Zeitraum der Mitarbeit"]');s.value='week';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client, 'direct gradebook plus appears in weekly chart', `document.querySelector('[data-participation-period-total]')?.textContent === '1 Fachpunkte'`);
        await evaluate(client, `document.querySelector('button[aria-label$=" verringern"]').click()`);
        await waitFor(client, 'gradebook minus corrects journal and total', `Number(document.querySelector('input[data-quick-entry="mitarbeit"]').value) === ${firstParticipation.value} && document.querySelector('[data-participation-period-total]')?.textContent === '0 Fachpunkte'`);
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-participation-period.png'));
        await reloadAndUnlock(client);
        await openPage(client,'Notenmappe');
        await waitFor(client, 'gradebook restored for participation', `Boolean(document.querySelector('#gradebook-active-subject'))`);
        await evaluate(client, `(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await clickButton(client, 'Mitarbeit', true);
        await waitFor(client, 'participation counter survives encrypted reload', `Number(document.querySelector('input[data-quick-entry="mitarbeit"]')?.value || 0) === ${firstParticipation.value} && Boolean(document.querySelector('[data-participation-period-total]'))`);
        // Temporary text edits must not mutate the saved counter or its journal.
        const participationField='[data-gradebook] input[aria-label='+q(firstParticipation.label)+']';
        const participationValue=`Number(document.querySelector(${q(participationField)}).value||0)`;
        const participationTotal=`Number(document.querySelector('[data-participation-period-total]').textContent.split(' ')[0])`;
        const selectParticipationPeriod=async period=>{await evaluate(client,`(() => {const s=document.querySelector('[aria-label="Zeitraum der Mitarbeit"]');s.value=${q(period)};s.dispatchEvent(new Event('change',{bubbles:true}));})()`);await waitFor(client,'participation period '+period,`document.querySelector('[aria-label="Zeitraum der Mitarbeit"]').value===${q(period)}`);};
        const leaveParticipationField=async()=>{await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});await waitFor(client,'native Tab really leaves participation editor',`document.activeElement!==document.querySelector(${q(participationField)})`);};
        const baselinePeriods={};
        for(const period of ['all','week','month','semester']){await selectParticipationPeriod(period);baselinePeriods[period]=await evaluate(client,participationTotal);}
        await selectParticipationPeriod('all');
        await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'12');
        await waitFor(client,'typed whole participation draft leaves saved chart untouched',`${participationValue}===12&&${participationTotal}===${baselinePeriods.all}`);
        await pressAuditKey('Enter');
        await waitFor(client,'Enter commits only final participation total and advances one row',`${participationValue}===12&&${participationTotal}===${baselinePeriods.all+12-firstParticipation.value}&&document.activeElement?.dataset.studentIndex==='1'`);
        await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'3');await pressAuditKey('Escape');
        await waitFor(client,'Escape discards participation draft without changing original awards',`${participationValue}===12&&${participationTotal}===${baselinePeriods.all+12-firstParticipation.value}`);
        // Clear using the actual keyboard; an empty field is a draft, never an implicit reset.
        await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'12');
        await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65,commands:['selectAll']});await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65});
        await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
        await waitFor(client,'empty participation draft keeps saved chart and grade',`document.querySelector(${q(participationField)}).value===''&&${participationTotal}===${baselinePeriods.all+12-firstParticipation.value}`);
        await leaveParticipationField();await waitFor(client,'empty blur restores saved participation total',`${participationValue}===12`);
        for(const invalid of ['-1','1.5','12abc','9007199254740992']){
          await numbersTypeSigned('[data-gradebook]',firstParticipation.label,invalid);await pressAuditKey('Enter');
          await waitFor(client,'invalid participation edit rejected '+invalid,`document.querySelector(${q(participationField)}).getAttribute('aria-invalid')==='true'&&document.activeElement===document.querySelector(${q(participationField)})&&${participationTotal}===${baselinePeriods.all+12-firstParticipation.value}`);
          await pressAuditKey('Escape');await waitFor(client,'invalid participation draft discarded',`${participationValue}===12&&!document.querySelector(${q(participationField)}).hasAttribute('aria-invalid')`);
        }
        await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'15');
        await waitFor(client,'multi-digit replacement remains a draft until blur',`${participationTotal}===${baselinePeriods.all+12-firstParticipation.value}`);
        await leaveParticipationField();await waitFor(client,'blur commits final participation difference',`${participationValue}===15&&${participationTotal}===${baselinePeriods.all+15-firstParticipation.value}`);
        for(const period of ['week','month','semester','all']){await selectParticipationPeriod(period);await waitFor(client,'final participation edit appears in '+period,`${participationTotal}===${baselinePeriods[period]+15-firstParticipation.value}`);}
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-participation-draft.png'));
        // A context change with an input still focused must not move its draft to another subject.
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Deutsch';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client,'German counter available before subject isolation check',`document.querySelector('#gradebook-active-subject').value==='Deutsch'&&Boolean(document.querySelector(${q(participationField)}))`);
        const germanBefore=await evaluate(client,participationValue);
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client,'math counter restored before focused draft',`${participationValue}===15`);await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'19');
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Deutsch';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client,'subject switch discards old input instead of changing German',`document.querySelector('#gradebook-active-subject').value==='Deutsch'&&${participationValue}===${germanBefore}`);
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client,'uncommitted subject draft did not alter saved math points',`${participationValue}===15`);
        await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'0');await pressAuditKey('Enter');
        await waitFor(client,'explicit zero deliberately resets participation counter',`${participationValue}===0`);
        await reloadAndUnlock(client);await openPage(client,'Notenmappe');
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);await clickButton(client,'Mitarbeit',true);
        await waitFor(client,'committed zero survives encrypted reload',`${participationValue}===0`);
        console.log('✓ Participation drafts: native typing, Enter/blur commits, row navigation, empty/Escape cancellation, invalid/unsafe input rejection, all four periods, focused subject isolation and explicit zero survive encrypted reload.');
        console.log('✓ Direct gradebook participation plus/minus updates weekly chart and survives encrypted reload.');
        for (const typ of ['lzk', 'wp', 'sa']) {
          if (typ === 'wp') {
            await clickButton(client, 'LZK', true);
            await waitFor(client, 'LZK filter hides other assessment categories', `(() => {const fields=Array.from(document.querySelectorAll('[data-gradebook] input[data-col]')).filter(i=>i.getBoundingClientRect().width>0&&/^(sa|lzk|wp|aufgaben)-/.test(i.dataset.col));return fields.length>0&&fields.every(i=>i.dataset.col.startsWith('lzk-'));})()`);
          }
          if (typ === 'sa') await clickButton(client,'Mitarbeit',true);
          await clickButton(client,'Bewertung hinzufügen',true);
          await waitFor(client,'whole-class assessment menu from current view',`Boolean(document.querySelector('#gradebook-add-assessment-menu'))`);
          const creationLabel = typ === 'lzk' ? 'Lernzielkontrolle für die Klasse anlegen' : (typ === 'sa' ? 'Schularbeit' : 'Wochenplan')+' für die Klasse anlegen';
          await clickSelector(client,'#gradebook-add-assessment-menu button[aria-label='+q(creationLabel)+']');
          await waitFor(client,'new '+typ+' metadata dialog',`Boolean(document.querySelector('#assessment-item-modal-content'))`);
          await waitFor(client,'assessment selection transition closes before metadata entry',`!document.querySelector('#gradebook-add-assessment-menu')`);
          const title='Schnelleingabe '+typ;
          await setInputByLabel(client,'Bezeichnung / Titel',title);
          if (typ === 'lzk') await setInputByLabel(client,'Teilbereich in Mathematik','Längen');
          await setInputByLabel(client,'Maximal erreichbare Punkte','20');
          await clickSelector(client,'#btn-save-assessment-modal');
          await waitFor(client,'assessment dialogs close before native entry',`!document.querySelector('#assessment-item-modal-content')&&!document.querySelector('#gradebook-add-assessment-menu')`);
          await waitFor(client,'new '+typ+' column focuses first pupil',`document.activeElement?.dataset.col?.startsWith(${q(typ+'-')})&&Boolean(document.querySelector('[data-column-entry-status]'))`);
          const col=await evaluate(client,`document.activeElement.dataset.col`);
          await waitFor(client,'focused entry explicitly explains the hidden categories',`document.querySelector('[data-column-entry-status]').textContent.includes('Einzeleingabe')&&document.querySelector('[aria-label="Bewertungen filtern"] button[aria-pressed="true"]')===null`);
          await clickButton(client,'Zur Gesamtübersicht',true);
          await waitFor(client,'overview restores both LZK and weekly plan slots',`!document.querySelector('[data-column-entry-status]')&&Boolean(document.querySelector('[aria-label="Bewertungen filtern"] button[aria-pressed="true"]'))`);
          const beforeFullscreen = await evaluate(client,`JSON.stringify(Array.from(document.querySelectorAll('[data-gradebook] input[data-col]')).map(input=>[input.getAttribute('aria-label'),input.value]))`);
          await clickSelector(client,'button[aria-label="Notenmappe im Vollbild öffnen"]');
          await waitFor(client,'fullscreen workspace covers the viewport',`(() => {const r=document.querySelector('[data-gradebook-fullscreen="true"]')?.getBoundingClientRect();return r&&Math.abs(r.left)<2&&Math.abs(r.top)<2&&Math.abs(r.width-innerWidth)<2&&Math.abs(r.height-innerHeight)<2;})()`);
          await clickSelector(client,'button[aria-label="Vollbild beenden"]');
          await waitFor(client,'exiting fullscreen preserves assessment input values',`document.querySelector('[data-gradebook-fullscreen="false"]')&&JSON.stringify(Array.from(document.querySelectorAll('[data-gradebook] input[data-col]')).map(input=>[input.getAttribute('aria-label'),input.value]))===${q(beforeFullscreen)}`);
          await clickSelector(client,'button[aria-label='+q('Bewertungen für '+title+' eintragen')+']');
          const focusedColumns = await evaluate(client, `(() => {const table=document.querySelector('.gradebook-table');const visibleCells=row=>Array.from(row?.children||[]).filter(cell=>cell.getBoundingClientRect().width>0).length;return {header:visibleCells(table?.tHead?.rows[0]),body:visibleCells(table?.tBodies[0]?.rows[0]),footer:visibleCells(table?.tFoot?.rows[0])};})()`);
          if(focusedColumns.header!==focusedColumns.body||focusedColumns.header!==focusedColumns.footer)throw new Error('Focused assessment columns do not align: '+JSON.stringify(focusedColumns));

          const labels=await evaluate(client,`Array.from(document.querySelectorAll('input[data-col='+JSON.stringify(${q(col)})+']')).map(i=>i.getAttribute('aria-label'))`);
          if(labels.length<2)throw new Error('Quick entry requires two fixture pupils.');
          const field=i=>'input[aria-label='+q(labels[i])+']';
          const columnCoverageSelector = 'button[aria-label='+q('Bewertungen für '+title+' eintragen')+']';
          const coverageReadExpression = `(() => {
            const text = document.querySelector(${q(columnCoverageSelector)})?.closest('th')?.querySelector('[data-gradebook-column-coverage]')?.textContent?.trim() || '';
            const parts = text.split(' ')[0].split('/');
            return parts.length === 2 ? {entered:Number(parts[0]),expected:Number(parts[1])} : null;
          })()`;
          const readColumnCoverage = () => evaluate(client, coverageReadExpression);
          const coverageMatches = (entered, expected) => `(() => {const c=${coverageReadExpression};return !!c && c.entered === ${entered} && c.expected === ${expected};})()`;
          const beforeColumnCoverage = await readColumnCoverage();
          if (!beforeColumnCoverage || beforeColumnCoverage.expected < 2) throw new Error('Missing or invalid column coverage before entry: '+JSON.stringify(beforeColumnCoverage));
          const initiallyMissing = value => value == null || ['', 'e', 'f', 'x', '-'].includes(String(value).trim().toLowerCase());
          const firstWasMissing = initiallyMissing(await evaluate(client, `document.querySelector(${q(field(0))})?.value`));
          const secondWasMissing = initiallyMissing(await evaluate(client, `document.querySelector(${q(field(1))})?.value`));
          await numbersTypeSigned('[data-gradebook]',labels[0],'12');await pressAuditKey('Enter');
          const afterFirstEntry = beforeColumnCoverage.entered + (firstWasMissing ? 1 : 0);
          await waitFor(client,'quick '+typ+' first score updates correct column coverage', coverageMatches(afterFirstEntry, beforeColumnCoverage.expected));
          await waitFor(client,'native Enter commits '+typ+' without debounce and moves one row',`document.activeElement===document.querySelector(${q(field(1))})&&document.querySelector(${q(field(0))}).closest('td').querySelector('[data-points-percent]')?.textContent.trim()==='60 %'`);
          await numbersTypeSigned('[data-gradebook]',labels[1],'0');await pressAuditKey('Enter');
          const afterSecondEntry = afterFirstEntry + (secondWasMissing ? 1 : 0);
          await waitFor(client,'quick '+typ+' zero points updates correct column coverage', coverageMatches(afterSecondEntry, beforeColumnCoverage.expected));
          await waitFor(client,'quick '+typ+' progress counts recorded zero',`document.querySelector('[data-column-entry-status]').textContent.includes('2/')&&document.querySelector(${q(field(1))}).closest('td').querySelector('[data-points-percent]')?.textContent.trim()==='0 %'`);
          await numbersTypeSigned('[data-gradebook]',labels[0],'21');await pressAuditKey('Enter');
          await waitFor(client,'invalid '+typ+' keeps focus and saved value',`document.activeElement===document.querySelector(${q(field(0))})&&document.activeElement.getAttribute('aria-invalid')==='true'&&document.querySelector(${q(field(0))}).closest('td').querySelector('[data-points-percent]')?.textContent.trim()==='60 %'`);
          await pressAuditKey('Escape');await waitFor(client,'Escape restores '+typ+' saved value',`document.querySelector(${q(field(0))}).value==='12'`);
          await reloadAndUnlock(client);await openPage(client,'Notenmappe');
          await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
          await clickSelector(client,'button[aria-label='+q('Bewertungen für '+title+' eintragen')+']');
          await waitFor(client,'quick '+typ+' values and metadata survive encrypted reload',`document.querySelector(${q(field(0))}).value==='12'&&document.querySelector(${q(field(1))}).value==='0'&&document.querySelector('[data-column-entry-status]').textContent.includes(${q(title)})`);
          if (typ === 'lzk') {
            const idx = Number(col.split('-')[1]);
            const participation = field(0) + ' ~ details input[type="checkbox"]';
            // The alphabetically second demo pupil has SPF and is excluded by
            // the preserved default. Explicitly include this real zero-point
            // participant before expecting a class mean of zero.
            const zeroAverageChoice = await evaluate(client,`document.querySelector(${q(field(1))}).closest('tr').querySelector('input[aria-label$="im Klassenschnitt mitzählen"]').getAttribute('aria-label')`);
            const zeroChoice = 'input[aria-label='+q(zeroAverageChoice)+']';
            if (!await evaluate(client,`document.querySelector(${q(zeroChoice)}).checked`)) await clickGradebookOption(zeroChoice);
            await waitFor(client,'SPF zero-point child can be included without changing own score',`document.querySelector(${q(zeroChoice)}).checked&&document.querySelector(${q(field(1))}).value==='0'`);
            await waitFor(client,'new LZK area survives encrypted reload',`document.querySelector('[data-gradebook]').textContent.includes('Längen')`);
            await clickGradebookOption(participation);
            await waitFor(client,'non-participation disables exempt input and keeps the other real zero',`document.querySelector(${q(field(0))}).disabled&&document.querySelector(${q(field(0))}).value===''&&document.querySelector(${q(field(1))}).value==='0'`);
            await waitFor(client,'LZK exemption reduces the expected and recorded score count', coverageMatches(afterSecondEntry - 1, beforeColumnCoverage.expected - 1));
            await waitFor(client,'non-participation is distinct from open assessments',`document.querySelector('[data-column-entry-status]').textContent.includes('1 nehmen nicht teil')`);
            await waitFor(client,'class mean retains the included SPF zero-point result',`document.querySelector('[data-lzk-class-average="'+${idx}+'"]')?.textContent.trim()==='0.0P'`);
            await reloadAndUnlock(client); await openPage(client,'Notenmappe');
            await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
            await clickSelector(client,'button[aria-label='+q('Bewertungen für '+title+' eintragen')+']');
            await waitFor(client,'LZK exemption survives encrypted reload',`document.querySelector(${q(field(0))})?.disabled`);
            // The excluded field is disabled, and the next child already has a
            // valid zero. Quick entry resumes at the first missing result.
            const firstBlank = `Array.from(document.querySelectorAll('[data-gradebook-column-entry] input[data-col]:not(:disabled)')).find(input => input.dataset.col === ${q(col)} && input.getClientRects().length > 0 && input.value.trim() === '')`;
            await waitFor(client,'quick entry starts at the first unfilled participating child',`(() => { const target = ${firstBlank}; return !!target && document.activeElement === target; })()`);
            await waitFor(client,'SPF class-average choice survives encrypted reload',`document.querySelector(${q(zeroChoice)}).checked&&document.querySelector(${q(field(1))}).value==='0'`);
            await clickGradebookOption(participation);
            await waitFor(client,'restoring participation restores full column coverage', coverageMatches(afterSecondEntry, beforeColumnCoverage.expected));
            await waitFor(client,'restoring participation recovers saved score',`!document.querySelector(${q(field(0))}).disabled&&document.querySelector(${q(field(0))}).value==='12'`);
            const averageChoice = await evaluate(client,`document.querySelector(${q(field(0))}).closest('tr').querySelector('input[aria-label$="im Klassenschnitt mitzählen"]').getAttribute('aria-label')`);
            await clickGradebookOption('input[aria-label='+q(averageChoice)+']');
            await waitFor(client,'per-child exclusion affects only class mean',`document.querySelector('[data-lzk-class-average="'+${idx}+'"]')?.textContent.trim()==='0.0P'&&document.querySelector(${q(field(0))}).value==='12'`);
            await reloadAndUnlock(client); await openPage(client,'Notenmappe');
            await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
            await waitFor(client,'per-child class-average setting is restored',`document.querySelector('input[aria-label='+${q(q(averageChoice))}+']')?.checked===false`);
            await clickGradebookOption('input[aria-label='+q(averageChoice)+']');
            const name = labels[0].split(' für ')[1];
            await openPupil(client,name.split(' '));
            const dossierArea = async label => {
              await waitFor(client,'dossier area controls ready for '+label,`Boolean(document.querySelector('[aria-label="Schülerdossier-Hauptbereiche"]'))`);
              await evaluate(client,`(() => {const button=Array.from(document.querySelectorAll('[aria-label="Schülerdossier-Hauptbereiche"] button')).find(b=>b.querySelector('span')?.textContent.trim()===${q(label)});if(!button)throw Error('Missing dossier area '+${q(label)});button.click();})()`);
              await waitFor(client,'dossier area selected: '+label,`document.querySelector('[aria-label="Schülerdossier-Hauptbereiche"] [aria-selected="true"] span')?.textContent.trim()===${q(label)}`);
            };
            await dossierArea('Leistungen');
            await waitFor(client,'dossier groups LZK by subject and area with own result',`Array.from(document.querySelectorAll('[data-lzk-area-results]')).some(section=>section.textContent.includes('Mathematik · Längen')&&section.textContent.includes('12/20 P')&&section.textContent.includes(${q(title)}))`);
            await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-lzk-area-dossier.png'));
            await dossierArea('Mehr');
            await waitFor(client,'dossier portfolio entry ready',`Boolean(document.querySelector('[aria-label="Weitere Dossierbereiche"]'))`);
            await evaluate(client,`(() => {const button=Array.from(document.querySelectorAll('[aria-label="Weitere Dossierbereiche"] button')).find(b=>b.querySelector('span.block')?.textContent.trim()==='Portfolio');if(!button)throw Error('Missing dossier portfolio entry');button.click();})()`);
            await waitFor(client,'portfolio uses the same LZK area and own result',`document.body.textContent.includes('E-Portfolio & Timeline')&&Array.from(document.querySelectorAll('[data-lzk-area-results]')).some(section=>section.textContent.includes('Mathematik · Längen')&&section.textContent.includes('12/20 P')&&section.textContent.includes(${q(title)}))`);
            await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-lzk-area-portfolio.png'));
            await openPage(client,'Notenmappe');
            await waitFor(client,'gradebook is mounted after returning from portfolio',`Boolean(document.querySelector('#gradebook-active-subject'))&&Boolean(document.querySelector('[data-gradebook]'))`);
            await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
            await waitFor(client,'restored LZK column is ready after changing subject',`Boolean(document.querySelector('button[aria-label='+${q(q('Bewertungen für '+title+' eintragen'))}+']'))`);
            await clickSelector(client,'button[aria-label='+q('Bewertungen für '+title+' eintragen')+']');
          }
          await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-quick-'+typ+'.png'));
          await clickButton(client,'Alle Bewertungen anzeigen',true);
          await waitFor(client,'quick '+typ+' leaves original assessment values intact',`document.querySelector('input[data-col="sa-0"]').value==='18'&&document.querySelector('input[data-col="lzk-0"]').value==='7'&&!document.querySelector('[data-column-entry-status]')`);
        }
        console.log('✓ Quick LZK/WP/SA: native immediate Enter, next visible pupil, invalid input, Escape, recorded zero, metadata and encrypted restoration.');
        // Manual entry follows the subject scale, including a recorded zero.
        client.on('Page.javascriptDialogOpening', event => {
          if (event.type === 'confirm' && (event.message.startsWith('Hinweis: Im Fach') || event.message === 'Mitarbeitbewertung löschen?'))
            void client.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        });
        await openGradebookTool('Gewichtung');
        await clickButton(client, 'Manuelle Bewertung', true);
        await clickButton(client, 'Speichern', true);
        await clickButton(client, 'Mitarbeit', true);
        const manualLabel=await evaluate(client, `document.querySelector('input[aria-label^="Manuelle Mitarbeit für"]')?.getAttribute('aria-label')`);
        if(!manualLabel)throw new Error('Manual points field missing.');
        const manualField='input[aria-label='+q(manualLabel)+']';
        const manualRow=`document.querySelector(${q(manualField)}).closest('tr')`;
        await numbersTypeSigned('[data-gradebook]',manualLabel,'10');
        await waitFor(client,'manual points show units and configured maximum',`${manualRow}.querySelector('td:last-child').textContent.trim()==='10 Pkt'&&${manualRow}.textContent.includes('/ 20 Pkt')`);
        await numbersTypeSigned('[data-gradebook]',manualLabel,'0');
        await waitFor(client,'manual zero remains visible and removable',`${manualRow}.querySelector('td:last-child').textContent.trim()==='0 Pkt'&&Boolean(${manualRow}.querySelector('button[aria-label$=" löschen"]'))`);
        await reloadAndUnlock(client);await openPage(client,'Notenmappe');
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);await clickButton(client,'Mitarbeit',true);
        await waitFor(client,'manual zero survives encrypted reload',`document.querySelector(${q(manualField)}).value==='0'&&${manualRow}.querySelector('td:last-child').textContent.trim()==='0 Pkt'`);
        await openGradebookTool('Gewichtung');
        const previousRejectedModes = client.protectedModeAlertCount;
        client.approveExpectedProtectedModeAlert = true;
        try {
          await clickButton(client,'Prozent');
        } finally {
          client.approveExpectedProtectedModeAlert = false;
        }
        if (client.protectedModeAlertCount !== previousRejectedModes + 1) {
          throw new Error('Changing point mode with saved assessments did not show the expected protection warning.');
        }
        await clickButton(client,'Speichern',true);await clickButton(client,'Mitarbeit',true);
        await waitFor(client,'protected assessment mode remains points and the saved zero survives',
          `document.querySelector(${q(manualField)}).value==='0'&&${manualRow}.querySelector('td:last-child').textContent.trim()==='0 Pkt'`);
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-manual-participation.png'));
        await clickSelector(client,`button[aria-label=${q(manualLabel+' löschen')}]`);
        await waitFor(client,'manual deletion preserves missing-value distinction',`document.querySelector(${q(manualField)}).value===''&&${manualRow}.querySelector('td:last-child').textContent.trim()==='–'`);
        await openGradebookTool('Gewichtung');await clickButton(client,'Punkte');await clickButton(client,'Fixe Punkte',true);await clickButton(client,'Speichern',true);
        console.log('✓ Manual points preserve zero across encrypted reload, unsafe mode changes are rejected, and deletion is explicit.');


      }
      console.log('✓ '+page+': responsive controls and mobile tool access at 390/820/1360px.');
    }


  } catch (error) {
    await saveScreenshot(client).catch(() => {});
    throw error;
  } finally { client.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
));
            for (let fiber = dock?.[fiberKey]; fiber; fiber = fiber.return) {
              if (typeof fiber.memoizedProps?.onOpenWidget !== 'function') continue;
              fiber.memoizedProps.onOpenWidget(${q(type)});
              return;
            }
            throw Error('Widget audit could not access the dock command');
          })()`);
        }
      }
      try {
        await waitFor(client, 'widget audit opens ' + type, frame);
      } catch(error) {
        console.log('Widget reopen diagnostic',type,await evaluate(client,`JSON.stringify(Array.from(document.querySelectorAll('[data-widget-type]'),el=>({type:el.dataset.widgetType,minimized:el.dataset.widgetMinimized,visible:Boolean(el.getClientRects().length)})))`));
        throw error;
      }
    };
    const auditMenu = async (type, action) => {
      await evaluate(client, `Array.from(document.querySelectorAll('[data-widget-type=${q(type)}]')).find(el=>el.getClientRects().length).querySelector('button[aria-label="Widget-Menü öffnen"]').click()`);
      await clickButton(client, action, true);
    };
    const readLongWidgetText = async (type, text, title) => {
      const trigger = `[data-widget-type="${type}"] [data-widget-text-reader="true"]`;
      await waitFor(client, 'long '+title+' has explicit reading action', `Boolean(document.querySelector('${trigger}'))`);
      await clickSelector(client, trigger);
      await waitFor(client, 'complete '+title+' opens in modal', `document.querySelector('dialog[open] [data-widget-full-text]')?.textContent === ${q(text)}`);
      // Smartphone quick mode intentionally leaves the cockpit below 768px.
      // Exercise a 390px reader within a supported tablet viewport instead.
      for (const [width, readerWidth] of [[820, 390], [820, null], [1366, null]]) {
        await client.send('Emulation.setDeviceMetricsOverride', {width,height:768,deviceScaleFactor:1,mobile:false});
        await evaluate(client, `document.querySelector('dialog[open]').style.width = ${q(readerWidth ? readerWidth+'px' : '')}`);
        await sleep(150);
        const fits = await evaluate(client, `(() => {
          const dialog=document.querySelector('dialog[open]'),body=dialog.querySelector('[data-widget-full-text]'),close=dialog.querySelector('button');
          const r=dialog.getBoundingClientRect(),b=close.getBoundingClientRect();body.scrollTop=body.scrollHeight;
          const range=document.createRange();range.setStart(body.firstChild,body.firstChild.length-12);range.setEnd(body.firstChild,body.firstChild.length);
          const end=range.getBoundingClientRect(),content=body.getBoundingClientRect();
          return (${readerWidth ? 'Math.abs(r.width-390)<1' : 'true'}) && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight && b.height>=44 && b.bottom<=r.bottom && body.scrollWidth<=body.clientWidth+1 && end.top>=content.top && end.bottom<=content.bottom+1;
        })()`);
        if (!fits) throw new Error(title+' full text or closing action is clipped at '+width+'px.');
      }
      await client.send('Input.dispatchKeyEvent', {type:'keyDown',key:'Escape',code:'Escape'});
      await client.send('Input.dispatchKeyEvent', {type:'keyUp',key:'Escape',code:'Escape'});
      await waitFor(client, 'reading closes and returns keyboard focus', `!document.querySelector('dialog[open]') && document.activeElement?.matches('${trigger}')`);
      await sleep(250);
    };
    const auditDutyOverview = async (count, suffix) => {
      await waitFor(client,'every duty visible together without pages or scrolling',`(() => {
        const body=document.querySelector('#dienste-content-scrollable'),r=body?.getBoundingClientRect(),cards=Array.from(document.querySelectorAll('[data-dienst-overview]'));
        return cards.length===${count} && !document.querySelector('[aria-label="Klassendienste-Seiten"]') && body.scrollHeight<=body.clientHeight+1 && body.scrollWidth<=body.clientWidth+1 && cards.every(card=>{
          const c=card.getBoundingClientRect();return c.height>=44 && c.left>=r.left && c.right<=r.right+1 && c.top>=r.top && c.bottom<=r.bottom+1 && Array.from(card.querySelectorAll('[data-dienst-overview-title],[data-dienst-overview-student]')).every(text=>{const t=text.getBoundingClientRect();return t.left>=c.left && t.right<=c.right+1 && t.bottom<=c.bottom && parseFloat(getComputedStyle(text).fontSize)>=14;});
        });
      })()`);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-overview'+suffix+'.png'));
    };
    await openAuditWidget('dienste','Klassendienste');
    if (await evaluate(client,"Boolean(document.querySelector('#dienste-empty-state'))")) await clickButton(client,'Dienste einrichten',true);
    await auditDutyOverview(8,'');
    const overviewDuties=await evaluate(client,"Array.from(document.querySelectorAll('[data-dienst-overview]')).map(e=>e.dataset.dienstOverview)");
    await clickSelector(client,'[data-dienst-overview]');
    await waitFor(client,'empty overview card opens assignment',"Boolean(document.querySelector('dialog[open][aria-label=\"Kinder zuordnen\"]'))");
    await clickButton(client,'Schließen ✕',true);
    await waitFor(client,'closing returns to overview card',"document.activeElement.matches('[data-dienst-overview]')");
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    if (await evaluate(client,"Boolean(document.querySelector('#dienste-empty-state'))")) await clickButton(client,'Dienste einrichten',true);
    const firstDienst = await evaluate(client,"document.querySelector('#dienste-content-scrollable [id^=dienst-item-]').id");
    await clickSelector(client,'#'+firstDienst+' button[title="Kinder zuordnen"]');
    const drawer='#'+firstDienst.replace('dienst-item-','dienst-assign-drawer-');
    await waitFor(client,'duty assignment roster available',"document.querySelectorAll("+q(drawer+' button[aria-pressed]')+").length >= 2");
    const assignmentDialog='dialog[open][aria-label="Kinder zuordnen"]';
    const assignmentTrigger='#'+firstDienst+' button[title="Kinder zuordnen"]';
    const auditDutyAssignment=async suffix => {
      await waitFor(client,'assignment opens outside the duty card',"Boolean(document.querySelector("+q(assignmentDialog)+")) && !document.querySelector("+q('#'+firstDienst)+").contains(document.querySelector("+q(assignmentDialog)+"))");
      for(const [width,dialogWidth] of [[820,390],[820,null],[1366,null]]){
        await client.send('Emulation.setDeviceMetricsOverride',{width,height:768,deviceScaleFactor:1,mobile:false});
        await evaluate(client,"document.querySelector("+q(assignmentDialog)+").style.width = "+q(dialogWidth ? dialogWidth+'px' : ''));
        await sleep(150);
        const fits=await evaluate(client,"(() => {const d=document.querySelector("+q(assignmentDialog)+"),r=d.getBoundingClientRect(),body=d.querySelector('[data-dienst-assignment-list]'),header=d.querySelector('header'),close=header.querySelector('button').getBoundingClientRect(),search=header.querySelector('input').getBoundingClientRect(),buttons=Array.from(body.querySelectorAll('[data-dienst-assign-student]'));buttons.at(-1).scrollIntoView({block:'end'});const last=buttons.at(-1).getBoundingClientRect(),b=body.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && close.height>=44 && close.top>=r.top && close.bottom<=r.bottom && search.height>=44 && search.bottom<=b.top+1 && body.scrollWidth<=body.clientWidth+1 && last.top>=b.top && last.bottom<=b.bottom+1 && buttons.every(button=>{const t=button.getBoundingClientRect(),name=button.querySelector('span').getBoundingClientRect();return t.height>=44 && name.width>=100 && t.left>=r.left && t.right<=r.right;});})()");
        if(!fits) throw new Error('Duty assignment clips names, search or touch controls at '+width+'px.');
        if(dialogWidth) await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-assignment-narrow'+suffix+'.png'));
      }
      await evaluate(client,"document.querySelector("+q(assignmentDialog+' [data-dienst-assignment-list]')+").scrollTop=0");
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-assignment'+suffix+'.png'));
    };
    await auditDutyAssignment('');
    while(await evaluate(client,"Boolean(document.querySelector("+q(drawer+' button[aria-pressed="true"]')+"))")) await clickSelector(client,drawer+' button[aria-pressed="true"]');
    const searchCandidate=await evaluate(client,"(() => {const button=Array.from(document.querySelectorAll("+q(drawer+' [data-dienst-assign-student]')+")).find(b=>!b.textContent.includes('fehlt'));return {id:button.dataset.dienstAssignStudent,name:button.querySelector('span').textContent};})()");
    await setInputByLabel(client,'Dienstkinder suchen','  '+searchCandidate.name.toUpperCase()+'  ');
    await waitFor(client,'search finds child regardless of case and surrounding spaces',"document.querySelectorAll("+q(drawer+' [data-dienst-assign-student]')+").length===1 && document.querySelector("+q(drawer+' [data-dienst-assign-student]')+").dataset.dienstAssignStudent === "+q(searchCandidate.id));
    await clickSelector(client,drawer+' [data-dienst-assign-student='+q(searchCandidate.id)+']');
    await waitFor(client,'filtered child selection is visibly retained',"document.querySelector("+q(drawer+' [data-dienst-assign-student]')+").getAttribute('aria-pressed')==='true'");
    await setInputByLabel(client,'Dienstkinder suchen','KeinTestkindMitDiesemNamen');
    await waitFor(client,'empty search gives explicit feedback',"document.querySelector("+q(drawer+' [role="status"]')+")?.textContent === 'Keine Kinder gefunden.' && document.querySelector("+q(drawer+' header')+").textContent.includes('1 Kind zugeteilt')");
    await setInputByLabel(client,'Dienstkinder suchen','');
    await waitFor(client,'clearing search keeps selected child',"document.querySelectorAll("+q(drawer+' [data-dienst-assign-student]')+").length>=12 && document.querySelector("+q(drawer+' [data-dienst-assign-student='+q(searchCandidate.id)+']')+").getAttribute('aria-pressed')==='true'");
    await clickSelector(client,drawer+' [data-dienst-assign-student='+q(searchCandidate.id)+']');
    await setInputByLabel(client,'Dienstkinder suchen',searchCandidate.name);
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    await waitFor(client,'closing assignment returns keyboard focus',"!document.querySelector("+q(assignmentDialog.replace('[open]',''))+") && document.activeElement.matches("+q(assignmentTrigger)+")");
    await clickSelector(client,assignmentTrigger);
    await waitFor(client,'reopening assignment resets search and keeps empty selection',"document.querySelector("+q(drawer+' input')+").value==='' && document.querySelectorAll("+q(drawer+' [data-dienst-assign-student]')+").length>=12 && !document.querySelector("+q(drawer+' [aria-pressed="true"]')+")");
    const absentDienstStudents=await evaluate(client,"Array.from(document.querySelectorAll("+q(drawer+' button[data-dienst-assign-student]')+")).filter(b=>b.textContent.includes('fehlt')).map(b=>b.dataset.dienstAssignStudent)");
    const dienstRosterCount=await evaluate(client,"document.querySelectorAll("+q(drawer+' button[data-dienst-assign-student]')+").length");
    if(!absentDienstStudents.length) throw new Error('Substitution fixture needs the excused absence created through Attendance.');
    const selectedChildren=await evaluate(client,"Array.from(document.querySelectorAll("+q(drawer+' button[aria-pressed]')+")).sort((a,b)=>Number(b.textContent.includes('fehlt'))-Number(a.textContent.includes('fehlt'))).slice(0,2).map(b=>b.getAttribute('aria-label'))");
    for (const label of selectedChildren) await clickSelector(client,drawer+' button[aria-label='+q(label)+']');
    await clickButton(client,'Schließen ✕',true);
    const assignedState="JSON.stringify(Array.from(document.querySelectorAll("+q('#'+firstDienst+' [data-dienst-student]')+")).map(e=>[e.dataset.dienstStudent,e.dataset.dienstSubstitute||null]))";
    await waitFor(client,'two children assigned to duty',assignedState+".length > 2 && document.querySelectorAll("+q('#'+firstDienst+' [data-dienst-student]')+").length === 2");
    const dutyState=await evaluate(client,assignedState);
    await auditMenu('dienste','Minimieren');
    await openAuditWidget('dienste','Klassendienste');
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    await waitFor(client,'duty assignments survive restore',assignedState+" === "+q(dutyState));
    const longDienstTitle='Synthetischer Dienst '+('a'.repeat(59));
    await clickSelector(client,'#'+firstDienst+' button[title="Dienst umbenennen"]');
    await setInputByLabel(client,'Diensttitel bearbeiten',longDienstTitle);
    await clickSelector(client,'#'+firstDienst+' button[title="Speichern"]');
    await waitFor(client,'long duty title saved',"document.querySelector("+q('#'+firstDienst+' [data-widget-text-preview]')+").textContent === "+q(longDienstTitle));
    // Restoring the widget animates its scale; measure the settled touch targets.
    await waitFor(client,'duty title reading action and controls fit after restore',"(() => {const root=document.querySelector("+q('#'+firstDienst)+"),r=root.getBoundingClientRect(),reader=root.querySelector('[data-widget-text-preview]').closest('button');return reader.getBoundingClientRect().width>=100 && Array.from(root.querySelectorAll('button[title=\"Kinder zuordnen\"],button[title=\"Dienst umbenennen\"],button[title=\"Dienst löschen\"]')).every(b=>{const t=b.getBoundingClientRect();return t.height>=44 && t.left>=r.left && t.right<=r.right+1;});})()");
    const dutyFits="(() => {const root=document.querySelector('#widget-dienste-container'),body=document.querySelector('#dienste-content-scrollable'),b=body.getBoundingClientRect(),r=root.getBoundingClientRect(),pages=root.querySelector('[aria-label=\"Klassendienste-Seiten\"]'),p=pages?.getBoundingClientRect(),controls=Array.from(body.querySelectorAll('button'));return body.scrollHeight<=body.clientHeight+1 && body.scrollWidth<=body.clientWidth+1 && controls.every(control=>{const c=control.getBoundingClientRect();return c.height>=44 && c.left>=b.left && c.right<=b.right+1 && c.top>=b.top && c.bottom<=b.bottom+1;}) && (!pages || (!body.contains(pages) && p.top>=b.bottom-1 && p.bottom<=r.bottom+1 && Array.from(pages.querySelectorAll('button')).every(button=>button.getBoundingClientRect().height>=44)));})()";
    const assertDutyFits=async () => {
      try { await waitFor(client,'duty content and page controls fit without scrolling',dutyFits); }
      catch(error){ console.log('Duty layout failure',await evaluate(client,"(() => {const body=document.querySelector('#dienste-content-scrollable'),root=document.querySelector('#widget-dienste-container');return {body:body.getBoundingClientRect().toJSON(),scrollHeight:body.scrollHeight,clientHeight:body.clientHeight,root:root.getBoundingClientRect().toJSON(),buttons:Array.from(body.querySelectorAll('button')).map(b=>({title:b.title,label:b.getAttribute('aria-label'),r:b.getBoundingClientRect().toJSON()}))};})()"));throw error; }
    };
    const resizeDuty=async (width,height) => {
      await waitFor(client,'duty resize interaction settled',"!document.querySelector('[data-widget-type=\"dienste\"]').hasAttribute('data-widget-interacting')");
      await sleep(300);
      const box=await evaluate(client,"(() => {const root=document.querySelector('[data-widget-type=\"dienste\"]'),r=root.getBoundingClientRect(),handle=root.querySelector('[data-widget-resize=\"se\"]'),h=handle.getBoundingClientRect(),x=h.x+h.width/2,y=h.y+h.height/2;return {x,y,width:r.width,height:r.height,hit:document.elementFromPoint(x,y)?.closest('[data-widget-resize]')?.dataset.widgetResize};})()");
      if(box.hit!=='se') throw new Error('Duty resize handle is covered.');
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:box.x,y:box.y});
      await client.send('Input.dispatchMouseEvent',{type:'mousePressed',x:box.x,y:box.y,button:'left',clickCount:1});
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:box.x+width-box.width,y:box.y+height-box.height,button:'left',buttons:1});
      await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:box.x+width-box.width,y:box.y+height-box.height,button:'left',clickCount:1});
      await sleep(350);
      await waitFor(client,'requested duty widget dimensions reached',"(() => {const r=document.querySelector('[data-widget-type=\"dienste\"]').getBoundingClientRect();return Math.abs(r.width-"+width+")<3 && Math.abs(r.height-"+height+")<3;})()");
      await assertDutyFits();
      if(await evaluate(client,assignedState)!==dutyState) throw new Error('Resizing duties changes the original assignments.');
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-layout-'+width+'x'+height+'.png'));
    };
    for(const [width,height] of [[640,560],[760,560],[880,560],[640,560]]) await resizeDuty(width,height);
    await readLongWidgetText('dienste',longDienstTitle,'Diensttitel');
    await waitFor(client,'reading duty title keeps assignments',assignedState+" === "+q(dutyState));
    const absentDienstId=await evaluate(client,"Array.from(document.querySelectorAll("+q('#'+firstDienst+' [data-dienst-student]')+")).find(e=>e.textContent.includes('abwesend')).dataset.dienstStudent");
    const absentChip='#'+firstDienst+' [data-dienst-student='+q(absentDienstId)+']';
    const substitutionTrigger=absentChip+' button[title="Heutige Vertretung auswählen"]';
    await clickSelector(client,substitutionTrigger);
    const substituteDialog='dialog[open][aria-label="Vertretung auswählen"]';
    await waitFor(client,'substitution selection opens as native modal',"Boolean(document.querySelector("+q(substituteDialog)+"))");
    const substituteChoices=await evaluate(client,"Array.from(document.querySelectorAll("+q(substituteDialog+' [data-dienst-substitute-choice]')+")).map(b=>b.dataset.dienstSubstituteChoice)");
    if(substituteChoices.length!==dienstRosterCount-absentDienstStudents.length || substituteChoices.some(id=>absentDienstStudents.includes(id))) throw new Error('Substitution selection includes absent children or hides a present child.');
    for(const width of [820,1366]){
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:768,deviceScaleFactor:1,mobile:false});
      await sleep(150);
      const fits=await evaluate(client,"(() => {const d=document.querySelector("+q(substituteDialog)+"),r=d.getBoundingClientRect(),close=d.querySelector('[aria-label=\"Vertretungsauswahl schließen\"]').getBoundingClientRect(),cancel=Array.from(d.querySelectorAll('button')).find(b=>b.textContent.trim()==='Abbrechen').getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && close.height>=44 && close.bottom<=r.bottom && cancel.height>=44 && cancel.bottom<=r.bottom && Array.from(d.querySelectorAll('[data-dienst-substitute-choice]')).every(b=>b.getBoundingClientRect().height>=44);})()");
      if(!fits) throw new Error('Substitution dialog clips its closing controls or touch targets.');
    }
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-substitution.png'));
    const originalAssignedIds=JSON.parse(dutyState).map(row=>row[0]);
    const substituteId=substituteChoices.find(id=>!originalAssignedIds.includes(id));
    if(!substituteId) throw new Error('No independent present substitute available.');
    await clickSelector(client,substituteDialog+' [data-dienst-substitute-choice='+q(substituteId)+']');
    await waitFor(client,'temporary substitution assigned',"!document.querySelector("+q(substituteDialog)+") && document.querySelector("+q(absentChip)+").dataset.dienstSubstitute === "+q(substituteId));
    await assertDutyFits();
    const substitutionState=await evaluate(client,assignedState);
    await clickSelector(client,'button[aria-label="Alle Klassendienste anzeigen"]');
    await auditDutyOverview(8,'-substitution');
    await waitFor(client,'overview visibly retains absent child and today substitute',"(() => {const chip=document.querySelector("+q('[data-dienst-overview-student='+q(absentDienstId)+']')+");return chip?.dataset.dienstSubstitute === "+q(substituteId)+" && chip.textContent.includes('(fehlt)') && chip.textContent.includes('→') && Boolean(chip.querySelector('.line-through'));})()");
    await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    await waitFor(client,'return from overview preserves substitution',assignedState+" === "+q(substitutionState));

    await auditMenu('dienste','Minimieren');
    await openAuditWidget('dienste','Klassendienste');
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    await waitFor(client,'substitution and long title survive restore',assignedState+" === "+q(substitutionState)+" && document.querySelector("+q('#'+firstDienst+' [data-widget-text-preview]')+").textContent === "+q(longDienstTitle));
    await clickSelector(client,absentChip+' button[title="Vertretung aufheben"]');
    await waitFor(client,'removing substitute preserves original duties',assignedState+" === "+q(dutyState));
    await clickSelector(client,substitutionTrigger);
    await waitFor(client,'substitution selection reopened',"Boolean(document.querySelector("+q(substituteDialog)+"))");
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    await waitFor(client,'cancel substitution returns focus without assigning',"!document.querySelector("+q(substituteDialog)+") && document.activeElement.matches("+q(substitutionTrigger)+") && "+assignedState+" === "+q(dutyState));
    await clickSelector(client,'[data-widget-type="dienste"] button[aria-label$="Einstellungen öffnen"]');
    await clickButton(client,'Zuweisungen leeren',true);
    await waitFor(client,'clearing duties requires confirmation',"document.querySelector('#dienste-manage-dropdown').textContent.includes('Wirklich alle Zuweisungen leeren?')");
    await clickButton(client,'Nein',true);
    await clickSelector(client,'[data-widget-type="dienste"] button[aria-label$="Einstellungen schließen"]');
    await waitFor(client,'cancel clearing keeps duty assignments',assignedState+" === "+q(dutyState));
    // Assign the entire fixture through the UI: the card must not grow with the roster.
    await clickSelector(client,'#'+firstDienst+' button[title="Kinder zuordnen"]');
    await auditDutyAssignment('-long-title');
    const allDutyIds=await evaluate(client,"Array.from(document.querySelectorAll("+q(drawer+' [data-dienst-assign-student]')+")).map(b=>b.dataset.dienstAssignStudent)");
    let threeChildrenHeight;
    for(const id of allDutyIds){
      const choice=drawer+' [data-dienst-assign-student='+q(id)+']';
      if(!await evaluate(client,"document.querySelector("+q(choice)+").getAttribute('aria-pressed') === 'true'")) await clickSelector(client,choice);
      const count=await evaluate(client,"document.querySelectorAll("+q(drawer+' [aria-pressed="true"]')+").length");
      if(count===3) threeChildrenHeight=await evaluate(client,"document.querySelector("+q('#'+firstDienst+' [data-dienst-children-summary]')+").getBoundingClientRect().height");
    }
    await clickButton(client,'Schließen ✕',true);
    const childrenSummary='#'+firstDienst+' [data-dienst-children-summary]';
    await waitFor(client,'large duty list stays compact',"document.querySelector("+q(childrenSummary)+").textContent.includes("+q('Alle '+dienstRosterCount+' Kinder ansehen')+") && document.querySelectorAll("+q('#'+firstDienst+' [data-dienst-student]')+").length === 0");
    const fullSummaryHeight=await evaluate(client,"document.querySelector("+q(childrenSummary)+").getBoundingClientRect().height");
    if(!threeChildrenHeight || Math.abs(fullSummaryHeight-threeChildrenHeight)>1) throw new Error('Duty summary grows with the number of assigned children.');
    await clickSelector(client,'button[aria-label="Alle Klassendienste anzeigen"]');
    await auditDutyOverview(8,'-all-children');
    const overviewChildrenSelector='[data-dienst-overview='+q(firstDienst.replace('dienst-item-',''))+'] [data-dienst-overview-student]';
    const overviewChildren=await evaluate(client,'Array.from(document.querySelectorAll('+q(overviewChildrenSelector)+')).map(e=>e.dataset.dienstOverviewStudent)');
    if(overviewChildren.length!==dienstRosterCount || allDutyIds.some(id=>!overviewChildren.includes(id))) throw new Error('Overview hides assigned children behind a count or dialog.');
    await clickSelector(client,'[data-dienst-overview='+q(firstDienst.replace('dienst-item-',''))+']');
    await waitFor(client,'assigned overview card opens children',"Boolean(document.querySelector('dialog[open][aria-label=\"Eingeteilte Kinder\"]'))");
    await clickSelector(client,'dialog[open][aria-label="Eingeteilte Kinder"] header button');
    await waitFor(client,'children list returns to overview card',"document.activeElement.matches('[data-dienst-overview]')");
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    await clickSelector(client,childrenSummary);
    const childrenDialog='dialog[open][aria-label="Eingeteilte Kinder"]';
    const childrenRows=childrenDialog+' [data-dienst-student]';
    await waitFor(client,'all assigned children available in full list',"document.querySelectorAll("+q(childrenRows)+").length === "+dienstRosterCount);
    const allAssignedState="JSON.stringify(Array.from(document.querySelectorAll("+q(childrenRows)+")).map(e=>[e.dataset.dienstStudent,e.dataset.dienstSubstitute||null]))";
    const allAssigned=await evaluate(client,allAssignedState);
    if(new Set(JSON.parse(allAssigned).map(row=>row[0])).size!==dienstRosterCount) throw new Error('Assigned children are duplicated or missing.');
    for(const [width,listWidth] of [[820,390],[820,null],[1366,null]]){
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:768,deviceScaleFactor:1,mobile:false});
      await evaluate(client,"document.querySelector("+q(childrenDialog)+").style.width = "+q(listWidth ? listWidth+'px' : ''));
      await sleep(150);
      const fits=await evaluate(client,"(() => {const d=document.querySelector("+q(childrenDialog)+"),r=d.getBoundingClientRect(),body=d.querySelector('[data-dienst-children-list]'),close=d.querySelector('header button').getBoundingClientRect();const cards=Array.from(body.querySelectorAll('[data-dienst-student]'));cards.at(-1).scrollIntoView({block:'end'});const last=cards.at(-1).getBoundingClientRect(),b=body.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && close.height>=44 && close.top>=r.top && close.bottom<=r.bottom && body.scrollWidth<=body.clientWidth+1 && last.bottom<=b.bottom+1 && last.top>=b.top && cards.every(card=>{const c=card.getBoundingClientRect(),name=card.querySelector('span').getBoundingClientRect();return name.width>=100 && Array.from(card.querySelectorAll('button')).every(button=>{const t=button.getBoundingClientRect();return t.height>=44 && t.left>=c.left && t.right<=c.right+1;});});})()");
      if(!fits) throw new Error('Full duty children list clips names, touch targets or closing action at '+width+'px.');
      if(listWidth) await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-children-narrow.png'));
    }
    await evaluate(client,"document.querySelector("+q(childrenDialog+' [data-dienst-children-list]')+").scrollTop=0");
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-children.png'));
    const nestedSubstituteTrigger=childrenDialog+' [data-dienst-student='+q(absentDienstId)+'] button[title="Heutige Vertretung auswählen"]';
    await clickSelector(client,nestedSubstituteTrigger);
    await waitFor(client,'substitution opens above assigned children',"Boolean(document.querySelector("+q(substituteDialog)+"))");
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    await waitFor(client,'Escape returns to unchanged full children list',"!document.querySelector("+q(substituteDialog)+") && document.activeElement.matches("+q(nestedSubstituteTrigger)+") && "+allAssignedState+" === "+q(allAssigned));
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    await waitFor(client,'closing children list returns focus to summary',"!document.querySelector("+q(childrenDialog.replace('[open]',''))+") && document.activeElement.matches("+q(childrenSummary)+")");
    await clickSelector(client,childrenSummary);
    await waitFor(client,'children list can be reopened',"document.querySelectorAll("+q(childrenRows)+").length === "+dienstRosterCount);
    const lastDutyChild=allDutyIds.at(-1);
    await clickSelector(client,childrenDialog+' [data-dienst-student='+q(lastDutyChild)+'] button[title="Schüler abteilen"]');
    await waitFor(client,'removing child updates full list and compact summary',"document.querySelectorAll("+q(childrenRows)+").length === "+(dienstRosterCount-1)+" && document.querySelector("+q(childrenSummary)+").textContent.includes("+q('Alle '+(dienstRosterCount-1)+' Kinder ansehen')+")");
    for(const id of allDutyIds.filter(id=>!originalAssignedIds.includes(id) && id!==lastDutyChild)){
      await clickSelector(client,childrenDialog+' [data-dienst-student='+q(id)+'] button[title="Schüler abteilen"]');
    }
    await waitFor(client,'reducing full list keeps two original children',allAssignedState+" === "+q(dutyState)+" && !document.querySelector("+q(childrenSummary)+")");
    await clickSelector(client,childrenDialog+' header button');
    await waitFor(client,'closing reduced list returns focus to assignment action',"!document.querySelector("+q(childrenDialog.replace('[open]',''))+") && document.activeElement.matches("+q('#'+firstDienst+' button[title="Kinder zuordnen"]')+") && "+assignedState+" === "+q(dutyState));
    const turnDutyPage=async selector => {
      const before=await evaluate(client,"document.querySelector('#dienste-content-scrollable [id^=dienst-item-]').id");
      await clickSelector(client,selector);
      await waitFor(client,'duty page changed',"document.querySelector('#dienste-content-scrollable [id^=dienst-item-]').id !== "+q(before));
      await assertDutyFits();
    };
    const readDuties=async () => {
      while(await evaluate(client,"Boolean(document.querySelector('[aria-label=\"Vorherige Klassendienste\"]:not(:disabled)'))")) await turnDutyPage('[aria-label="Vorherige Klassendienste"]');
      const duties=[];
      for(let page=0;page<30;page++){
        const rows=await evaluate(client,"Array.from(document.querySelectorAll('#dienste-content-scrollable [id^=dienst-item-]')).map(e=>e.id)");
        duties.push(...rows);
        if(!await evaluate(client,"Boolean(document.querySelector('[aria-label=\"Weitere Klassendienste\"]:not(:disabled)'))")) break;
        await turnDutyPage('[aria-label="Weitere Klassendienste"]');
      }
      return duties;
    };
    const allDuties=await readDuties();
    if(allDuties.length<8 || new Set(allDuties).size!==allDuties.length) throw new Error('Duty pagination duplicates or hides a default service.');
    await auditMenu('dienste','Minimieren');
    await openAuditWidget('dienste','Klassendienste');
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    if(JSON.stringify(await readDuties())!==JSON.stringify(allDuties)) throw new Error('Duty pages change on restore.');
    const addDutyDialog='dialog[open][aria-label="Neuen Dienst hinzufügen"]';
    const openAddDuty=async () => {
      await clickSelector(client,'[data-widget-type="dienste"] button[aria-label$="Einstellungen öffnen"]');
      await clickButton(client,'Dienst hinzufügen',true);
      await waitFor(client,'new duty opens outside widget frame',"Boolean(document.querySelector("+q(addDutyDialog)+")) && !document.querySelector("+q('[data-widget-type="dienste"]')+").contains(document.querySelector("+q(addDutyDialog)+"))");
    };
    const addDutyClosed="!document.querySelector('#dienste-add-modal') && document.activeElement.matches('[data-widget-type=\"dienste\"] button[aria-label$=\"Einstellungen öffnen\"]')";
    await openAddDuty();
    await waitFor(client,'empty duty title cannot be added',"document.querySelector("+q(addDutyDialog+' button[type="submit"]')+").disabled");
    await setInputByLabel(client,'Diensttitel','   ');
    await waitFor(client,'whitespace duty title cannot be added',"document.querySelector("+q(addDutyDialog+' button[type="submit"]')+").disabled");
    await setInputByLabel(client,'Diensttitel','Dieser Entwurf wird abgebrochen');
    const newDutyEmoji=await evaluate(client,"Array.from(document.querySelector("+q(addDutyDialog+' select')+").options).find(o=>o.value!=='🧽').value");
    await setInputByLabel(client,'Dienstsymbol',newDutyEmoji);
    await clickSelector(client,addDutyDialog+' footer button[type="button"]');
    await waitFor(client,'cancel adding returns focus without creating duty',addDutyClosed);
    if(JSON.stringify(await readDuties())!==JSON.stringify(allDuties)) throw new Error('Cancelled duty changed the existing services.');
    await openAddDuty();
    await waitFor(client,'cancelled draft is cleared on reopening',"document.querySelector("+q(addDutyDialog+' input')+").value==='' && document.querySelector("+q(addDutyDialog+' select')+").value==='🧽'");
    await setInputByLabel(client,'Diensttitel','Auch dieser Entwurf wird nicht gespeichert');
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    await waitFor(client,'Escape adding returns focus without creating duty',addDutyClosed);
    await openAddDuty();
    const newDutyTitle='Neuer Dienst '+('b'.repeat(67));
    await setInputByLabel(client,'Diensttitel',newDutyTitle);
    await setInputByLabel(client,'Dienstsymbol',newDutyEmoji);
    for(const [width,dialogWidth] of [[820,390],[820,null],[1366,null]]){
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:768,deviceScaleFactor:1,mobile:false});
      await evaluate(client,"document.querySelector("+q(addDutyDialog)+").style.width = "+q(dialogWidth ? dialogWidth+'px' : ''));
      await sleep(150);
      const fits=await evaluate(client,"(() => {const d=document.querySelector("+q(addDutyDialog)+"),r=d.getBoundingClientRect(),controls=Array.from(d.querySelectorAll('input,select,button'));return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && d.scrollWidth<=d.clientWidth+1 && d.querySelector('input').maxLength===80 && controls.every(control=>{const c=control.getBoundingClientRect();return c.height>=44 && c.left>=r.left && c.right<=r.right && c.top>=r.top && c.bottom<=r.bottom;});})()");
      if(!fits) throw new Error('Adding duty clips labelled fields or action controls at '+width+'px.');
      if(dialogWidth) await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-add-narrow.png'));
    }
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-duty-add.png'));
    await clickSelector(client,addDutyDialog+' button[type="submit"]');
    await waitFor(client,'adding saves and returns focus',addDutyClosed);
    const dutiesAfterAdd=await readDuties();
    const newDutyIds=dutiesAfterAdd.filter(id=>!allDuties.includes(id));
    if(dutiesAfterAdd.length!==allDuties.length+1 || newDutyIds.length!==1 || !allDuties.every(id=>dutiesAfterAdd.includes(id))) throw new Error('Adding duty duplicates or changes an existing service.');
    const newDutySelector='#'+newDutyIds[0];
    // The new service is appended and is reachable on the final page.
    await waitFor(client,'new duty keeps long title, symbol and empty assignments',"document.querySelector("+q(newDutySelector+' [data-widget-text-preview]')+").textContent==="+q(newDutyTitle)+" && document.querySelector("+q(newDutySelector+' [role="img"]')+").textContent==="+q(newDutyEmoji)+" && document.querySelectorAll("+q(newDutySelector+' [data-dienst-student]')+").length===0");
    await auditMenu('dienste','Minimieren');
    await openAuditWidget('dienste','Klassendienste');
    if (await evaluate(client,"Boolean(document.querySelector('button[aria-label=\"Klassendienste bearbeiten\"]'))")) await clickSelector(client,'button[aria-label="Klassendienste bearbeiten"]');
    if(JSON.stringify(await readDuties())!==JSON.stringify(dutiesAfterAdd)) throw new Error('New duty does not survive restore.');
    await clickSelector(client,'button[aria-label="Alle Klassendienste anzeigen"]');
    await auditDutyOverview(9,'-added');
    const finalOverview=await evaluate(client,"Array.from(document.querySelectorAll('[data-dienst-overview]')).map(e=>e.dataset.dienstOverview)");
    if(!overviewDuties.every(id=>finalOverview.includes(id)) || finalOverview.length!==9) throw new Error('Added duty missing from complete overview.');
    await auditMenu('dienste','Minimieren');
    await openAuditWidget('dienste','Klassendienste');
    await auditDutyOverview(9,'-restored');
    await auditMenu('dienste','Widget schließen');
    if (process.env.KLASSIO_E2E_WIDGET_FOCUS === 'dienste') {
      console.log('Klassendienste browser audit passed at '+WIDTH+'px: all services and children, substitution, native dialogs, resize and restore.');
      return;
    }


    await openAuditWidget('instruction','Arbeitsauftrag');
    if(!await evaluate(client,"Boolean(document.querySelector('[role=dialog][aria-label=\\\"Arbeitsauftrag bearbeiten\\\"]'))")) await clickSelector(client,'[data-widget-type="instruction"] button[aria-label$="Einstellungen öffnen"]');
    await waitFor(client,'assignment editor available',"Boolean(document.querySelector('[role=dialog][aria-label=\"Arbeitsauftrag bearbeiten\"]'))");
    const assignmentText='Synthetischer Arbeitsauftrag: '+('Lies die Silben laut und zeichne das passende Bild. ').repeat(10)+'ENDE DES ARBEITSAUFTRAGS';
    await setInputByLabel(client,'Arbeitsauftrag Haupttext',assignmentText);
    await clickButton(client,'Anzeigen',true);
    const instructionRoot='[data-widget-type="instruction"]';
    await waitFor(client,'long assignment has text pages',"Boolean(document.querySelector("+q(instructionRoot+' [aria-label="Arbeitsauftrag-Textseiten"]')+"))");
    await sleep(250);
    const pages=[];
    for(let page=0;page<40;page++){
      pages.push(await evaluate(client,"document.querySelector('[data-instruction-text-page]').textContent"));
      const fits=await evaluate(client,"(() => {const text=document.querySelector('[data-instruction-text-page]'),root=document.querySelector("+q(instructionRoot)+"),r=root.getBoundingClientRect(),t=text.getBoundingClientRect();return t.top>=r.top && t.bottom<=r.bottom+1 && t.left>=r.left && t.right<=r.right+1 && Array.from(root.querySelectorAll('[aria-label=\"Arbeitsauftrag-Textseiten\"] button')).every(b=>{const t=b.getBoundingClientRect();return t.height>=44 && t.bottom<=r.bottom+1;});})()");
      if(!fits) throw new Error('Assignment text or page controls are clipped.');
      const next=instructionRoot+' [aria-label="Arbeitsauftrag-Textseiten"] button:last-child';
      if(await evaluate(client,"document.querySelector("+q(next)+").disabled")) break;
      await clickSelector(client,next);
    }
    if(pages.length<2 || pages.join('')!==assignmentText) throw new Error('Assignment pages lose original words.');
    const lastAssignmentPage=await evaluate(client,"document.querySelector('[data-instruction-text-page]').textContent");
    await auditMenu('instruction','Minimieren');
    await openAuditWidget('instruction','Arbeitsauftrag');
    await waitFor(client,'assignment restores selected text page',"document.querySelector('[data-instruction-text-page]').textContent === "+q(lastAssignmentPage));
    await clickSelector(client,instructionRoot+' button[aria-label$="Einstellungen öffnen"]');
    await setInputByLabel(client,'Arbeitsauftrag Haupttext','Lies die Silben.');
    for(let index=1;index<=8;index++){
      await setInputByPlaceholder(client,'Schritt hinzufügen','Synthetischer Schritt '+index);
      await evaluate(client,"Array.from(document.querySelectorAll('[role=dialog][aria-label=\"Arbeitsauftrag bearbeiten\"] button')).find(b=>b.textContent.trim()==='Hinzufügen').click()");
    }
    await clickButton(client,'Anzeigen',true);
    await waitFor(client,'assignment checklist displayed',"Boolean(document.querySelector("+q(instructionRoot+' button[aria-pressed]')+"))");
    await clickSelector(client,instructionRoot+' button[aria-pressed]');
    const readSteps=async () => {
      const group=instructionRoot+' [aria-label="Arbeitsschritte-Seiten"]';
      const turn=async selector => {
        const old=await evaluate(client,"document.querySelector("+q(instructionRoot+' button[aria-pressed]')+").getAttribute('aria-label')");
        await clickSelector(client,selector);
        await waitFor(client,'assignment checklist page changed',"document.querySelector("+q(instructionRoot+' button[aria-pressed]')+").getAttribute('aria-label') !== "+q(old));
      };
      while(await evaluate(client,"Boolean(document.querySelector("+q(group+' button:first-child:not(:disabled)')+"))")) await turn(group+' button:first-child');
      const result=[];
      for(let page=0;page<30;page++){
        const rows=await evaluate(client,"Array.from(document.querySelectorAll("+q(instructionRoot+' button[aria-pressed]')+")).map(b=>[b.getAttribute('aria-label'),b.getAttribute('aria-pressed')])");
        const fits=await evaluate(client,"(() => {const root=document.querySelector("+q(instructionRoot)+"),r=root.getBoundingClientRect();return Array.from(root.querySelectorAll('button[aria-pressed]')).every(b=>{const t=b.getBoundingClientRect();return t.height>=44 && t.top>=r.top && t.bottom<=r.bottom+1;});})()");
        if(!fits) throw new Error('Assignment checklist actions are clipped or smaller than touch targets.');
        result.push(...rows);
        if(!await evaluate(client,"Boolean(document.querySelector("+q(group+' button:last-child:not(:disabled)')+"))")) break;
        await turn(group+' button:last-child');
      }
      return result;
    };
    const checkedSteps=await readSteps();
    if(checkedSteps.length!==8 || checkedSteps.filter(row=>row[1]==='true').length!==1) throw new Error('Assignment checklist hides steps or loses completion.');
    await auditMenu('instruction','Minimieren');
    await openAuditWidget('instruction','Arbeitsauftrag');
    if(JSON.stringify(await readSteps())!==JSON.stringify(checkedSteps)) throw new Error('Assignment checklist loses state on restore.');
    await auditMenu('instruction','Widget schließen');

    for (const mode of ['Analog', 'Digital']) {
      await openAuditWidget('clock', 'Uhrzeit & Datum');
      const root='[data-widget-type="clock"]';
      await clickSelector(client, root+' button[aria-label$="Einstellungen öffnen"]');
      await clickButton(client,mode,true);
      await clickSelector(client,root+' [aria-label="Einstellungen schließen"]');
      const face="document.querySelector("+q(root+' svg[viewBox="0 0 100 100"]')+")";
      const display=mode==='Analog' ? "Boolean("+face+") && Array.from("+face+".querySelectorAll('text')).map(e=>e.textContent).join(',') === '12,1,2,3,4,5,6,7,8,9,10,11'" : "!"+face+" && Boolean(document.querySelector("+q(root+' [role="region"][aria-label^="Uhrzeit "]')+"))";
      await waitFor(client,mode+' clock displayed',display);
      await auditMenu('clock','Minimieren');
      await openAuditWidget('clock','Uhrzeit & Datum');
      await waitFor(client,mode+' clock survives restore',display);
      await auditMenu('clock','Widget schließen');
    }
    await openAuditWidget('wordclock','Deutsche Wort-Uhr');
    const wordRoot='[data-widget-type="wordclock"]';
    const wordText="document.querySelector("+q(wordRoot)+").textContent";
    await clickSelector(client,wordRoot+' button[aria-label$="Einstellungen öffnen"]');
    await clickButton(client,'💡 Üben',true);
    for (const [hour,minute,spoken] of [[23,55,'Fünf vor 12'],[23,30,'Halb 12'],[0,0,'Punkt 12 Uhr'],[10,15,'Viertel nach 10']]) {
      await setInputByLabel(client,'Stunde',String(hour));
      await setInputByLabel(client,'Minute',String(minute));
      await clickButton(client,'Fertig',true);
      const time=String(hour).padStart(2,'0')+':'+String(minute).padStart(2,'0');
      await waitFor(client,'word-clock practice '+time,wordText+".includes("+q(spoken)+") && "+wordText+".includes("+q(time)+")");
      if (hour !== 10) await clickSelector(client,wordRoot+' button[aria-label$="Einstellungen öffnen"]');
    }
    const practiceState=await evaluate(client,wordText);
    await auditMenu('wordclock','Minimieren');
    await openAuditWidget('wordclock','Deutsche Wort-Uhr');
    await waitFor(client,'word-clock practice survives restore',wordText+" === "+q(practiceState));
    await clickSelector(client,wordRoot+' button[aria-label$="Einstellungen öffnen"]');
    await clickButton(client,'⏱️ Echtzeit',true);
    await clickButton(client,'Fertig',true);
    await waitFor(client,'word-clock returns to live mode',wordText+".includes('⏱️ Echtzeit') && !"+wordText+".includes('💡 Übungsmodus')");
    await auditMenu('wordclock','Widget schließen');

    await openAuditWidget('calculator', 'Grundschulrechner');
    const calculatorFits = await evaluate(client, `(() => {const root=document.querySelector('#smartboard-calculator');const r=root.getBoundingClientRect();return Array.from(root.querySelector('[data-calculator-keypad]').querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.top>=r.top && t.bottom<=r.bottom+1 && t.height>=43;});})()`);
    if(!calculatorFits) throw new Error('Calculator clips a key or shrinks a touch target in its default size.');
    for(const [kind,value] of [['digit','2'],['selector','button[title="Addition (+)"]'],['digit','3'],['selector','button[title="Gleich (= / Enter)"]']]) {
      await evaluate(client, `(() => {const root=document.querySelector('#smartboard-calculator');const b=${q(kind)} === 'digit' ? Array.from(root.querySelectorAll('button')).find(b=>b.textContent.trim()===${q(value)}) : root.querySelector(${q(value)});b.click();})()`);
    }
    await waitFor(client, 'calculator result before minimize', `Boolean(document.querySelector('#smartboard-calculator div[title="5"]'))`);
    const calculatorState = await evaluate(client, `document.querySelector('#smartboard-calculator').textContent`);
    await auditMenu('calculator', 'Minimieren');
    await openAuditWidget('calculator', 'Grundschulrechner');
    if(await evaluate(client, `document.querySelector('#smartboard-calculator').textContent`) !== calculatorState) throw new Error('Calculator loses its state on restore.');
    await auditMenu('calculator', 'Größe');
    await clickButton(client, 'Tafelfläche', true);
    await evaluate(client, `document.querySelector('[data-widget-type="calculator"] button[aria-label="Größeneinstellung schließen"]').click()`);
    await sleep(400);
    await waitFor(client, 'board-size preset leaves room for lower grips within the available board', `(() => {
      const widget = document.querySelector('[data-widget-type="calculator"]');
      const stage = document.querySelector('#widget-board-stage');
      if(!widget || !stage) return false;
      const frame = widget.getBoundingClientRect();
      const board = stage.getBoundingClientRect();
      const dock = document.querySelector('.klassio-widget-dock');
      const archive = document.querySelector('#open-cockpit-widget-archive');
      // The legacy calculator lives in the archive, where the normal dock
      // is intentionally absent. Continue checking real clearance in both views.
      if(!dock && !archive) return false;
      const strips = [...(stage.closest('.klassio-cockpit-shell')?.querySelectorAll('.klassio-widget-dock, .klassio-minimized-strip') || [])]
        .map(el=>el.getBoundingClientRect()).filter(r=>r.height>0 && r.top>board.top);
      const bottom = Math.min(board.bottom, ...strips.map(r=>r.top));
      const grips = ['s','sw','se'].map(direction=>widget.querySelector('[data-widget-resize="'+direction+'"]'));
      return frame.bottom + 12 <= bottom && grips.every(grip=>{
        if(!grip)return false;
        const r=grip.getBoundingClientRect();
        const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
        return r.width>0 && r.height>0 && r.bottom<=bottom && Boolean(hit && grip.contains(hit));
      });
    })()`);
    const resizeBox = () => evaluate(client, `(() => {const r=document.querySelector('[data-widget-type="calculator"]').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};})()`);
    const dragResize = async (direction, dx, dy) => {
      await waitFor(client, 'resize interaction settled', `!document.querySelector('[data-widget-type="calculator"]').hasAttribute('data-widget-interacting')`);
      await sleep(300);
      const point = await evaluate(client, `(() => {const handle=document.querySelector('[data-widget-type="calculator"] [data-widget-resize=${q(direction)}]');const r=handle.getBoundingClientRect();for(const fraction of [0.5,0.2,0.8,0.05,0.95]){const x=r.x+r.width*(r.width>r.height?fraction:0.5),y=r.y+r.height*(r.height>r.width?fraction:0.5);const hit=document.elementFromPoint(x,y)?.closest('[data-widget-resize]')?.getAttribute('data-widget-resize');if(hit===${q(direction)})return {x,y,hit};}return {hit:null};})()`);
      if(point.hit !== direction) throw new Error('Resize handle is covered: ' + direction + ' hit ' + point.hit);
      await client.send('Input.dispatchMouseEvent', {type:'mouseMoved',x:point.x,y:point.y});
      await client.send('Input.dispatchMouseEvent', {type:'mousePressed',x:point.x,y:point.y,button:'left',clickCount:1});
      await client.send('Input.dispatchMouseEvent', {type:'mouseMoved',x:point.x+dx,y:point.y+dy,button:'left',buttons:1});
      await client.send('Input.dispatchMouseEvent', {type:'mouseReleased',x:point.x+dx,y:point.y+dy,button:'left',clickCount:1});
      await sleep(350);
    };
    for (const direction of ['n','ne','e','se','s','sw','w','nw']) {
      const before = await resizeBox();
      const dx = direction.includes('w') ? -12 : direction.includes('e') ? 12 : 0;
      const dy = direction.includes('n') ? -12 : direction.includes('s') ? 12 : 0;
      await dragResize(direction, dx, dy);
      await waitFor(client, 'widget grows from ' + direction, `(() => {const r=document.querySelector('[data-widget-type="calculator"]').getBoundingClientRect();return ${dx ? 'r.width > ' + (before.w+8) : 'Math.abs(r.width - ' + before.w + ') < 3'} && ${dy ? 'r.height > ' + (before.h+8) : 'Math.abs(r.height - ' + before.h + ') < 3'};})()`);
      const grown = await resizeBox();
      const anchorX = direction.includes('w') ? grown.x+grown.w : grown.x;
      const anchorY = direction.includes('n') ? grown.y+grown.h : grown.y;
      if(Math.abs(anchorX-(direction.includes('w') ? before.x+before.w : before.x)) > 3 || Math.abs(anchorY-(direction.includes('n') ? before.y+before.h : before.y)) > 3) throw new Error('Resize moves opposite edge: ' + direction);
      await dragResize(direction, -dx, -dy);
      console.log('Resize round trip', direction, {before, grown, shrunk:await resizeBox()});
      await waitFor(client, 'widget shrinks from ' + direction, `(() => {const r=document.querySelector('[data-widget-type="calculator"]').getBoundingClientRect();return Math.abs(r.width-${before.w})<3 && Math.abs(r.height-${before.h})<3 && !document.querySelector('[data-widget-type="calculator"]').hasAttribute('data-widget-interacting');})()`);
    }
    console.log('✓ Widget resizes from all four sides and all four corners; opposite edges remain anchored.');
    await auditMenu('calculator', 'Widget schließen');
    await openAuditWidget('compass', 'Geographie-Kompass');
    for(const zoom of [1,1.25,1.5]) {
      await evaluate(client, `document.documentElement.style.zoom=${q(String(zoom))}`);
      const overlap = await evaluate(client, `(() => {const a=document.querySelector('[data-compass-instrument]').getBoundingClientRect(),b=document.querySelector('[data-compass-explanation]').getBoundingClientRect();return Math.min(a.right,b.right)>Math.max(a.left,b.left)+1 && Math.min(a.bottom,b.bottom)>Math.max(a.top,b.top)+1;})()`);
      if(overlap) throw new Error('Compass covers its explanation at zoom ' + zoom);
    }
    await evaluate(client, `document.documentElement.style.zoom='1'`);
    const compassModeButton = '[data-widget-type="compass"] [aria-label="Lernmodus"] button';
    await clickSelector(client, compassModeButton+':nth-child(2)');
    await waitFor(client, 'compass practice task', `(() => {
      const root=document.querySelector('[data-widget-type="compass"]');
      const panel=root?.querySelector('[data-compass-explanation]');
      return Boolean(root?.querySelector('[aria-label="Lernmodus"] button:nth-child(2)[aria-pressed="true"]') &&
        panel?.querySelector('h3')?.textContent.trim() && panel?.textContent.includes('Aufgabe'));
    })()`);
    const compassDrag=await evaluate(client,`(() => {const r=document.querySelector('[data-widget-type="compass"]').getBoundingClientRect();return {x:r.x+80,y:r.y+23};})()`);
    await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...compassDrag});
    await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...compassDrag,button:'left',clickCount:1});
    await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:compassDrag.x,y:compassDrag.y+100,button:'left',buttons:1});
    await sleep(100);
    await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:compassDrag.x,y:compassDrag.y+100,button:'left',clickCount:1});
    await waitFor(client,'compass drag ends before closing',`!document.querySelector('[data-widget-type="compass"]').hasAttribute('data-widget-interacting')`);

    await auditMenu('compass', 'Widget schließen');
    await openAuditWidget('qrcode', 'QR-Code & Link', 'QR-Code');
    await setInputByLabel(client, 'URL oder Text für den QR-Code', 'Aufgabe Regenbogen 3');
    await waitFor(client, 'readable QR preview', `document.querySelector('#qrcode-canvas-wrapper canvas')?.getBoundingClientRect().width >= 159`);
    await evaluate(client, `document.querySelector('#qrcode-zoom-btn').click()`);
    await waitFor(client, 'QR dialog has current content and no stale preset title', `Boolean(document.querySelector('#qrcode-lightbox-dialog')) && document.querySelector('#qrcode-lightbox-dialog').textContent.includes('Aufgabe Regenbogen 3') && !document.querySelector('#qrcode-lightbox-dialog h3').textContent.includes('Lernportal Anton')`);
    await evaluate(client, `document.querySelector('#qrcode-lightbox-close-btn').click()`);
    await clickButton(client, 'Meine Links', true);
    await auditMenu('qrcode', 'Minimieren');
    await openAuditWidget('qrcode', 'QR-Code & Link', 'QR-Code');
    if(await evaluate(client, `document.querySelector('[aria-label="QR-Code und Links"] button[aria-pressed=true]').textContent.trim()`) !== 'Meine Links') throw new Error('QR mode resets after restoring.');
    await auditMenu('qrcode', 'Widget schließen');
    for(const [type,search,label] of [['timer','Timer / Sanduhr','Timer / Sanduhr'],['timeline','Tagesablauf','Tagesablauf'],['fractionvisualizer','Bruch-Visualisierer','Bruch-Visualisierer'],['fractions','Bruch-Visualisierer · Vergleich','Bruch-Visualisierer · Vergleich'],['wheel','Glücksrad','Glücksrad']]) {
      await openAuditWidget(type,search,label);
      if(type === 'timer') {
        const setTimerTime = async (minutes,seconds) => {
          await evaluate(client, `(() => {const root=document.querySelector('[data-widget-type="timer"]');const own=Array.from(root.querySelectorAll('button')).find(b=>b.getClientRects().length && b.textContent.includes('Eigene Zeit'));if(own)own.click();else root.querySelector('[aria-label="Weitere Optionen"]').click();})()`);
          if(!await evaluate(client, `Boolean(document.querySelector('[aria-label="Timer-Minuten"]'))`)) {
            await waitFor(client,'timer quick menu',`Boolean(document.querySelector('[role="dialog"][aria-label="Timer-Schnellauswahl"]'))`);
            await clickButton(client,'Eigene Zeit eingeben',true);
          }
          await waitFor(client,'custom timer dialog',`Boolean(document.querySelector('[role="dialog"][aria-label="Eigene Timer-Zeit"]'))`);
          await setInputByLabel(client,'Timer-Minuten',minutes);
          await setInputByLabel(client,'Timer-Sekunden',seconds);
          await evaluate(client, `Array.from(document.querySelectorAll('[aria-label="Eigene Timer-Zeit"] button')).find(b=>b.textContent.includes('Übernehmen')).click()`);
          await waitFor(client,'custom timer accepted',`!document.querySelector('[aria-label="Timer-Minuten"]')`);
        };
        await setTimerTime('720','0');
        const maximumText=await evaluate(client,`document.querySelector('[data-widget-type="timer"] [data-widget-content]').textContent`);
        await evaluate(client,`document.querySelector('[data-widget-type="timer"] button[title="1 Minute hinzufügen"]').click()`);
        if(await evaluate(client,`document.querySelector('[data-widget-type="timer"] [data-widget-content]').textContent`) !== maximumText) throw new Error('Timer exceeds twelve hours via minute control.');
        await setTimerTime('0','30');
        if(!await evaluate(client,`document.querySelector('[data-widget-type="timer"] button[title="1 Minute abziehen"]').disabled`)) throw new Error('Ready timer allows subtracting its last minute.');
        await clickButton(client,'Start',true);await clickButton(client,'Pause',true);
        await waitFor(client,'paused timer before restore',`document.querySelector('[data-widget-type="timer"]').textContent.includes('Weiter')`);
      }
      const restoreStateExpression = type === 'timer'
        ? `(() => {const root=document.querySelector('[data-widget-type="timer"] [data-widget-content]');return JSON.stringify({time:[...new Set(root.textContent.match(/[0-9]{2}:[0-9]{2}(?::[0-9]{2})?/g))],action:['Start','Pause','Weiter','Nochmals'].filter(action=>Array.from(root.querySelectorAll('button')).some(button=>button.textContent.trim()===action)),muted:Boolean(root.querySelector('button svg.lucide-volume-x'))});})()`
        : `document.querySelector('[data-widget-type=${q(type)}] [data-widget-content]').textContent`;
      const stateBefore = await evaluate(client, restoreStateExpression);
      await auditMenu(type,'Minimieren');
      await openAuditWidget(type,search,label);
      if(type !== 'timeline') {
        // Restoring a hidden widget triggers ResizeObserver and its responsive layout.
        // Timer layouts have different labels: compare its displayed time, action and sound state.
        // Other static widgets still require their complete original content after layout settles.
        await waitFor(client, type + ' restores its complete state after resize',
          `(${restoreStateExpression}) === ${q(stateBefore)}`);
      }
      await auditMenu(type,'Widget schließen');
    }
    // The regular time entry is one working tool, with independent state per mode.
    await openTeachingWidgetPicker();
    await clickButton(client, 'Kernwidgets');
    await setInputByLabel(client, 'Widget suchen', 'Stoppuhr');
    await waitFor(client, 'time search opens one integrated entry', `document.querySelectorAll('[data-testid^="cockpit-core-group-"]').length===1 && !document.querySelector('[data-testid="cockpit-core-group-timer"] [data-widget-card-action="variants"]')`);
    await clickSelector(client, '[data-testid="cockpit-core-group-timer"] [data-widget-card-action="primary"]');
    const timeRoot = '[data-widget-type="timer"]';
    const timePanel = mode => `${timeRoot} [data-time-tool-panel="${mode}"]`;
    const selectTimeTool = async mode => {
      await clickSelector(client, `${timeRoot} [data-time-tool-mode="${mode}"]`);
      await waitFor(client, 'time tool selected: '+mode, `document.querySelector('${timeRoot} [data-time-tool-mode="${mode}"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${timePanel(mode)}')?.getClientRects().length>0`);
    };
    await selectTimeTool('timer');
    await evaluate(client, `document.querySelector('${timePanel('timer')} button[title="Zurücksetzen"]').click()`);
    await evaluate(client, `Array.from(document.querySelectorAll('${timePanel('timer')} button')).find(b=>b.textContent.trim()==='Start').click()`);
    const countdownBefore = await evaluate(client, `document.querySelector('${timePanel('timer')}').textContent.match(/[0-9]{2}:[0-9]{2}/)?.[0]`);
    if (!countdownBefore) throw new Error('Running countdown has no readable time.');
    await selectTimeTool('stopwatch');
    await clickSelector(client, `${timePanel('stopwatch')} [data-stopwatch-action="start"]`);
    await selectTimeTool('clock');
    await waitFor(client, 'clock is functional within the time tool', `Boolean(document.querySelector('${timePanel('clock')} [aria-label^="Uhrzeit "]'))`);
    await clickSelector(client, `${timeRoot} button[aria-label$="Einstellungen öffnen"]`);
    await waitFor(client, 'active clock settings open through the shared gear', `Boolean(document.querySelector('${timePanel('clock')} [aria-label="Uhr-Einstellungen"]'))`);
    await waitFor(client, 'clock settings are opaque', `getComputedStyle(document.querySelector('${timePanel('clock')} [aria-label="Uhr-Einstellungen"]')).backgroundColor==='rgb(255, 255, 255)'`);
    await clickSelector(client, `${timePanel('clock')} [aria-label="Einstellungen schließen"]`);
    await sleep(1200);
    await selectTimeTool('timer');
    await waitFor(client, 'countdown continues across tool changes', `document.querySelector('${timePanel('timer')}').textContent.includes('Pause') && document.querySelector('${timePanel('timer')}').textContent.match(/[0-9]{2}:[0-9]{2}/)?.[0] !== ${q(countdownBefore)}`);
    await evaluate(client, `Array.from(document.querySelectorAll('${timePanel('timer')} button')).find(b=>b.textContent.trim()==='Pause').click()`);
    await selectTimeTool('stopwatch');
    await waitFor(client, 'hidden stopwatch elapsed time advances', `Array.from(document.querySelectorAll('${timePanel('stopwatch')} .tabular-nums')).some(span=>/^[0-9]{2}:[0-9]{2}$/.test(span.textContent.trim()) && span.textContent.trim()!=='00:00')`);
    await clickSelector(client, `${timePanel('stopwatch')} [data-stopwatch-action="stop"]`);
    await waitFor(client, 'stopwatch also continues and pauses independently', `document.querySelector('${timePanel('stopwatch')}').textContent.includes('Weiter')`);
    for (const [width,height] of [[1366,768],[820,900]]) {
      await client.send('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:false});
      await sleep(250);
      await waitFor(client, 'time mode controls fit at '+width, `(() => {const buttons=Array.from(document.querySelectorAll('${timeRoot} [data-time-tool-mode]'));return buttons.length===3 && buttons.every(button=>{const r=button.getBoundingClientRect(),top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return r.height>=44 && r.width>=44 && (top===button || button.contains(top));});})()`);
      await saveScreenshot(client, SCREENSHOT_PATH.replace('.png', '-time-tools-'+width+'.png'));
    }
    await client.send('Emulation.setDeviceMetricsOverride', {width:1366,height:768,deviceScaleFactor:1,mobile:false});
    await sleep(250);
    await auditMenu('timer', 'Minimieren');
    await openAuditWidget('timer', 'Timer', 'Timer');
    await waitFor(client, 'selected time mode and paused stopwatch survive minimize', `document.querySelector('${timeRoot} [data-time-tool-mode="stopwatch"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${timePanel('stopwatch')}').textContent.includes('Weiter')`);
    await selectTimeTool('timer');
    await auditMenu('timer', 'Widget schließen');
    for(const [type,search] of [['stopwatch','Stoppuhr'],['trafficlight','Status-Ampel'],['todo','Aufgaben-Checkliste'],['links','Materialien & Links']]) {
      await openAuditWidget(type,search);
      const root = `[data-widget-type="${type}"] [data-widget-content]`;
      const taskStateExpression = `JSON.stringify(Array.from(document.querySelectorAll('${root} button[aria-pressed][aria-label^="Aufgabe "]')).map(b=>[b.getAttribute('aria-label'),b.getAttribute('aria-pressed')]))`;
      if(type === 'stopwatch') {
        await evaluate(client, `document.querySelector('${root} [data-stopwatch-action="start"]').click()`);
        await sleep(350);
        await evaluate(client, `document.querySelector('${root} [data-stopwatch-action="stop"]').click()`);
        await waitFor(client,'stopwatch paused',`document.querySelector('${root}').textContent.includes('Weiter')`);
      }
      if(type === 'trafficlight') {
        await evaluate(client, `Array.from(document.querySelectorAll('${root} button')).find(b=>b.textContent.trim()==='Lautstärke').click()`);
        await waitFor(client,'traffic light scale mode',`Array.from(document.querySelectorAll('${root} button')).some(b=>b.textContent.trim()==='Lautstärke' && b.getAttribute('aria-pressed')==='true')`);
      }
      if(type === 'todo') {
        for (const task of ['Synthetischer Schritt: Seite 24 lesen', 'Synthetischer Zusatz: Bild zeichnen']) {
          if (task.includes('Zusatz')) await clickSelector(client, `${root} [aria-label="Neue Aufgabe als Zusatzaufgabe"]`);
          await setInputByLabel(client, 'Neuer Aufgabenschritt', task);
          await clickSelector(client, `${root} [aria-label="Schritt zur Liste hinzufügen"]`);
          await waitFor(client, 'own task is added once', `document.querySelectorAll('${root} button[aria-label=${q('Aufgabe '+task+' als erledigt markieren')}]').length === 1`);
        }
        const originalTask = 'Synthetischer Zusatz: Bild zeichnen';
        const correctedTask = 'Synthetischer Zusatz: Zwei Bilder zeichnen';
        const originalCheckbox = `${root} button[aria-label=${q('Aufgabe '+originalTask+' als erledigt markieren')}]`;
        await clickSelector(client, originalCheckbox);
        await waitFor(client, 'own task completion is stored', `document.querySelector('${root} button[aria-label=${q('Aufgabe '+originalTask+' als offen markieren')}]')?.getAttribute('aria-pressed') === 'true'`);
        await clickSelector(client, '[data-widget-type="todo"] button[aria-label$="Einstellungen öffnen"]');
        await evaluate(client, `document.querySelector('${root} button[aria-label=${q('Aufgabe '+originalTask+' als offen markieren')}]').closest('.group').querySelector('button[title="Text korrigieren"]').click()`);
        await setInputByLabel(client, 'Aufgabentext bearbeiten', correctedTask);
        await clickSelector(client, `${root} [aria-label="Aufgabentext speichern"]`);
        await clickSelector(client, `${root} [aria-label="Aufgaben-Einstellungen schließen"]`);
        await waitFor(client, 'editing preserves completed task', `document.querySelector('${root} button[aria-label=${q('Aufgabe '+correctedTask+' als offen markieren')}]')?.getAttribute('aria-pressed') === 'true'`);
        const editedState = await evaluate(client, taskStateExpression);
        await clickSelector(client, `${root} [aria-label="Neue Aufgabenliste anlegen"]`);
        await waitFor(client, 'reset requires confirmation', `document.querySelector('${root}').textContent.includes('Aktuelle Liste leeren?')`);
        await evaluate(client, `Array.from(document.querySelectorAll('${root} button')).find(b=>b.textContent.trim()==='Abbrechen').click()`);
        await waitFor(client, 'cancel reset preserves own tasks', `${taskStateExpression} === ${q(editedState)}`);
        const addControlsFit = await evaluate(client, `(() => {const root=document.querySelector('${root}'),r=root.getBoundingClientRect();return Array.from(root.querySelectorAll('form input,form button')).every(e=>{const b=e.getBoundingClientRect();return b.height>=44 && b.bottom<=r.bottom+1 && b.left>=r.left && b.right<=r.right+1;});})()`);
        if (!addControlsFit) throw new Error('Task entry controls are clipped or smaller than 44px.');
        const longTask = 'Synthetischer Langtext: '+('Lies die Silben laut und zeichne das passende Bild. '+ 'https://beispiel.test/'+ 'a'.repeat(90)+' ').repeat(12)+'ENDE DER AUFGABE';
        await setInputByLabel(client, 'Neuer Aufgabenschritt', longTask);
        await clickSelector(client, `${root} [aria-label="Schritt zur Liste hinzufügen"]`);
        await readLongWidgetText('todo', longTask, 'Aufgabe');
        await waitFor(client, 'reading long task never marks it complete', `document.querySelector('${root} button[aria-label=${q('Aufgabe '+longTask+' als erledigt markieren')}]')?.getAttribute('aria-pressed') === 'false'`);
      }
      if(type === 'links') {
        await waitFor(client,'link page navigation',`Boolean(document.querySelector('[aria-label="Linkseiten"]'))`);
        await evaluate(client,`document.querySelector('[aria-label="Nächste Linkseite"]').click()`);
        await waitFor(client,'second link page',`document.querySelector('[aria-label="Linkseiten"]').textContent.includes('Seite 2')`);
        const fits = await evaluate(client,`(() => {const root=document.querySelector('#widget-links-container'),r=root.getBoundingClientRect();return Array.from(root.querySelectorAll('[id^="link-open-btn"],[id^="link-qr-btn"],nav button')).every(b=>{const t=b.getBoundingClientRect();return t.height>=43 && t.bottom<=r.bottom+1 && t.top>=r.top;});})()`);
        if(!fits) throw new Error('Link actions or page controls are clipped.');
        const scroll = await evaluate(client,`(() => {const e=document.querySelector('#links-content-scrollable');return e.scrollHeight>e.clientHeight+2;})()`);
        if(scroll) throw new Error('Teaching links still require inner scrolling.');
      }
      const stateExpression = type === 'todo' ? taskStateExpression : `document.querySelector('${root}').textContent`;
      const before = await evaluate(client, stateExpression);
      await auditMenu(type,'Minimieren');
      await openAuditWidget(type,search);
      await waitFor(client, type+' restores its saved state after layout settles', `${stateExpression} === ${q(before)}`);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-widget-'+type+'.png'));
      await auditMenu(type,'Widget schließen');
    }
    await openAuditWidget('groups', 'Gruppen-Einteiler');
    await clickButton(client, 'Gruppen bilden', true);
    await waitFor(client, 'groups formed inside widget without automatic full screen', `Boolean(document.querySelector('[data-widget-type="groups"] [role="listitem"]')) && !document.querySelector('[role="dialog"][aria-label="Gruppen groß anzeigen"]')`);
    const readAllGroupAssignments = async () => {
      await clickSelector(client, '[data-widget-type="groups"] [aria-label="Alle Gruppen anzeigen"]');
      const state = await waitFor(client, 'all group assignments are available for comparison', `(() => {
        const dialog=document.querySelector('[role="dialog"][aria-label="Gruppen groß anzeigen"]');
        if(!dialog)return false;
        const assignments=Array.from(dialog.querySelectorAll('[data-group-id] [data-group-student]')).map(child=>[child.closest('[data-group-id]').dataset.groupId,child.dataset.groupStudent]);
        return assignments.length>0 && JSON.stringify(assignments.sort((a,b)=>a.join(':').localeCompare(b.join(':'))));
      })()`);
      await evaluate(client, `Array.from(document.querySelectorAll('[role="dialog"][aria-label="Gruppen groß anzeigen"] button')).find(b=>b.textContent.trim()==='Zurück zur Widgetgröße').click()`);
      await waitFor(client, 'groups return to widget size', `!document.querySelector('[role="dialog"][aria-label="Gruppen groß anzeigen"]')`);
      return state;
    };
    const groupState = await readAllGroupAssignments();
    await auditMenu('groups', 'Minimieren');
    await openAuditWidget('groups', 'Gruppen-Einteiler');
    if (await readAllGroupAssignments() !== groupState) throw new Error('Group membership changes after minimize and restore.');
    console.log('✓ all group assignments survive minimize');
    await auditMenu('groups', 'Widget schließen');

    await openAuditWidget('wheel', 'Glücksrad');
    await evaluate(client, `document.querySelector('[data-widget-type="wheel"] button[aria-label="Glücksrad drehen"]').click()`);
    await waitFor(client, 'wheel finishes a real draw', `Boolean(document.querySelector('[data-widget-type="wheel"] [title="Klicken für nochmal drehen"]'))`, 30000);
    const winner = await evaluate(client, `document.querySelector('[data-widget-type="wheel"] [title="Klicken für nochmal drehen"]').textContent`);
    await auditMenu('wheel', 'Minimieren');
    await openAuditWidget('wheel', 'Glücksrad');
    await waitFor(client, 'wheel winner survives minimize', `document.querySelector('[data-widget-type="wheel"] [title="Klicken für nochmal drehen"]')?.textContent === ${q(winner)}`);
    await auditMenu('wheel', 'Widget schließen');

    await openAuditWidget('starsreview', 'Sterne der Woche');
    if (await evaluate(client, `Boolean(document.querySelector('[data-stars-student]'))`)) throw new Error('Star rankings are revealed before consent.');
    await evaluate(client, `document.querySelector('[data-widget-type="starsreview"] button[aria-label$="Einstellungen öffnen"]').click()`);
    await waitFor(client, 'star ranking settings', `Boolean(document.querySelector('[aria-label="Sterne-Auswertung konfigurieren"]'))`);
    await clickButton(client, 'Alle Kinder', true);
    await clickButton(client, 'Fertig', true);
    await clickButton(client, '⭐ Ergebnisse jetzt zeigen', true);
    await waitFor(client, 'star results and pages', `Boolean(document.querySelector('[data-stars-results] [data-stars-student]'))`);
    const expectedStars = await evaluate(client, `Number(document.querySelector('[data-stars-results] > p').textContent.match(/(\\d+) Kinder/)[1])`);
    const starChildren = new Set();
    for (let page = 0; page < expectedStars; page++) {
      const layout = await waitFor(client, 'star rows and page controls fit without inner scrolling', `(() => {
        const root=document.querySelector('[data-stars-results]'),r=root.getBoundingClientRect();
        const rows=Array.from(root.querySelectorAll('[data-stars-student]'));
        const controls=Array.from(root.querySelectorAll('nav button'));
        const fits=root.scrollHeight<=root.clientHeight+2 && rows.length>0 && [...rows,...controls].every(e=>{const b=e.getBoundingClientRect();return b.top>=r.top && b.bottom<=r.bottom+1 && b.height>=44;});
        return fits && rows.map(e=>e.dataset.starsStudent);
      })()`);
      layout.forEach(id => starChildren.add(id));
      const hasNext = await evaluate(client, `Boolean(document.querySelector('[aria-label="Nächste Sterneseite"]:not(:disabled)'))`);
      if (!hasNext) break;
      const beforePage=await evaluate(client, `document.querySelector('[aria-label="Sterneseiten"]').textContent`);
      await clickSelector(client, '[aria-label="Nächste Sterneseite"]');
      await waitFor(client, 'next star page selected', `document.querySelector('[aria-label="Sterneseiten"]').textContent !== ${q(beforePage)}`);
    }
    if (starChildren.size !== expectedStars) throw new Error('Star pages omit or duplicate children: '+starChildren.size+'/'+expectedStars);
    const starsState=await evaluate(client, `Array.from(document.querySelectorAll('[data-stars-student]')).map(e=>e.dataset.starsStudent).join(',')`);
    await auditMenu('starsreview', 'Minimieren');
    await openAuditWidget('starsreview', 'Sterne der Woche');
    await waitFor(client, 'star page survives minimize', `Array.from(document.querySelectorAll('[data-stars-student]')).map(e=>e.dataset.starsStudent).join(',') === ${q(starsState)}`);
    await auditMenu('starsreview', 'Widget schließen');
    await openAuditWidget('kidattendance', 'Ich bin da!', 'Ich bin da!');
    const checkInRoot = `Array.from(document.querySelectorAll('[data-widget-type="kidattendance"]')).find(el=>el.getClientRects().length)`;
    // Compare every child's actual attendance status in the teacher view,
    // not responsive text that changes when the widget is resized.
    const checkInDialog = '[role="dialog"][aria-label="Lehrer-Anwesenheitskorrektur"]';
    const attendanceSnapshot = async () => {
      await evaluate(client, `${checkInRoot}.querySelector('button[aria-label="Anwesenheit bearbeiten: Da, Fehlt oder Entschuldigt"]').click()`);
      await waitFor(client, 'check-in correction lists children', `Boolean(document.querySelector(${q(checkInDialog+' [role="group"][aria-label^="Anwesenheit von "]')}))`);
      const snapshot = await evaluate(client, `JSON.stringify(Array.from(document.querySelectorAll(${q(checkInDialog+' [role="group"][aria-label^="Anwesenheit von "]')}), group => ({name:group.getAttribute('aria-label'),status:group.previousElementSibling.textContent.trim(),choices:Array.from(group.querySelectorAll('button[aria-pressed]'), button=>[button.getAttribute('aria-label'),button.getAttribute('aria-pressed')])})))`);
      await evaluate(client, `Array.from(document.querySelectorAll(${q(checkInDialog+' button')})).find(b=>b.textContent.trim()==='Schließen').click()`);
      await waitFor(client, 'check-in correction closes', `!document.querySelector(${q(checkInDialog)})`);
      return snapshot;
    };
    const checkInBefore = await attendanceSnapshot();
    const statsTabs = `${checkInRoot}?.querySelector('[data-presence-behavior-stats] [role="tablist"]')`;
    for (let attempt = 0; attempt < 2; attempt++) {
      await evaluate(client, `${checkInRoot}.querySelector('button[aria-label="Ich bin da Statistik öffnen"]').click()`);
      await waitFor(client, 'check-in statistics opens with recent weeks', `${statsTabs}?.querySelector('[aria-selected="true"]')?.textContent === 'Letzte 6 Wochen'`);
      await evaluate(client, `Array.from(${statsTabs}.querySelectorAll('[role="tab"]')).find(b=>b.textContent==='Gesamtes Schuljahr').click()`);
      await waitFor(client, 'check-in statistics selects school year', `${statsTabs}?.querySelector('[aria-selected="true"]')?.textContent === 'Gesamtes Schuljahr'`);
      if (attempt === 0) {
        await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-checkin-statistics.png'));
        await auditMenu('kidattendance', 'Minimieren');
        await openAuditWidget('kidattendance', 'Ich bin da!', 'Ich bin da!');
        await waitFor(client, 'check-in school year survives minimize and restore', `${statsTabs}?.querySelector('[aria-selected="true"]')?.textContent === 'Gesamtes Schuljahr'`);
      }
      await evaluate(client, `Array.from(${statsTabs}.querySelectorAll('[role="tab"]')).find(b=>b.textContent==='Letzte 6 Wochen').click()`);
      await waitFor(client, 'check-in statistics returns to recent weeks', `${statsTabs}?.querySelector('[aria-selected="true"]')?.textContent === 'Letzte 6 Wochen'`);
      await evaluate(client, `Array.from(${checkInRoot}.querySelectorAll('button')).find(b=>b.textContent.trim()==='Zur Anwesenheit zurück').click()`);
      await waitFor(client, 'check-in attendance view returns', `! ${checkInRoot}?.querySelector('[data-presence-behavior-stats]') && Boolean(${checkInRoot}?.querySelector('button[aria-label="Ich bin da Statistik öffnen"]'))`);
      if (await attendanceSnapshot() !== checkInBefore) throw new Error('Check-in attendance changed during statistics round trip.');
    }
    await auditMenu('kidattendance', 'Widget schließen');
    console.log('✓ Check-in widget: statistics opens twice, recent/year switches, selected year survives minimize, attendance remains unchanged.');
    await openPage(client, 'Wochenplan');
    await waitFor(client, 'weekly planner week selector', `Boolean(document.querySelector('button[title="Woche wählen"]'))`);
    const currentWidgetWeek = await evaluate(client, `Number(document.querySelector('button[title="Woche wählen"]').textContent.match(/KW\\s+(\\d+)/)[1])`);
    const ownHomework = 'Synthetische Widget-Hausübung: '+('Lies die Silben und erkläre das passende Bild. '+ 'https://beispiel.test/'+ 'b'.repeat(90)+' ').repeat(10)+'ENDE DER HAUSÜBUNG';
    await clickSelector(client, 'button[aria-label^="Hausübung für Montag"]');
    await waitFor(client, 'widget homework day editor', `Boolean(document.querySelector('[role="dialog"][aria-label^="Hausübungen Montag"]'))`);
    await setInputByPlaceholder(client, 'z. B. Deutsch', 'Deutsch');
    await setInputByLabel(client, 'Welche Hausübung?', ownHomework);
    const homeworkIssueDate = await evaluate(client, `document.querySelector('[role="dialog"][aria-label^="Hausübungen Montag"] input[type="date"]').min`);
    await setInputByLabel(client, 'Bis wann?', homeworkIssueDate);
    await clickButton(client, 'Hausübung speichern', true);
    await waitFor(client, 'own homework saved for current week', `Array.from(document.querySelectorAll('[role="dialog"][aria-label^="Hausübungen Montag"] [aria-label="Eingetragene Hausübungen"] article')).some(article=>article.textContent.includes(${q(ownHomework)}))`);
    await clickSelector(client, '[aria-label="Hausübungen schließen"]');
    await clickSelector(client, 'button[aria-label="Nächste Woche"]');
    await waitFor(client, 'teacher planner intentionally moved ahead', `Number(document.querySelector('button[title="Woche wählen"]')?.textContent.match(/KW\\s+(\\d+)/)[1]) !== ${currentWidgetWeek}`);
    await clickSidebar(client, 'Lehrercockpit');
    for (const [type, search, boardSelector, nextLabel, todayLabel] of [
      ['homework', 'Hausübungen', '.classroom-homework-widget', 'Nächste HÜ-Woche', null],
      ['classweeklyplan', 'Wochenplan der Kinder', '.classroom-weekly-plan', 'Nächste Woche', 'Aktuelle Woche anzeigen'],
    ]) {
      await openAuditWidget(type, search);
      const board = `[data-widget-type="${type}"] ${boardSelector}`;
      const weekExpression = `Number(document.querySelector('${board}')?.querySelector('p')?.textContent.match(/KW\\s+(\\d+)/)?.[1])`;
      await waitFor(client, type+' starts with actual week despite teacher planning ahead', `${weekExpression} === ${currentWidgetWeek} && document.querySelector('${board}').textContent.includes(${q(ownHomework)})`);
      await clickSelector(client, `${board} [aria-label="${nextLabel}"]`);
      await waitFor(client, type+' permits deliberate week navigation', `${weekExpression} !== ${currentWidgetWeek} && !document.querySelector('${board}').textContent.includes(${q(ownHomework)})`);
      const navigatedWeek = await evaluate(client, weekExpression);
      await auditMenu(type, 'Minimieren');
      await openAuditWidget(type, search);
      await waitFor(client, type+' chosen week survives minimize', `${weekExpression} === ${navigatedWeek}`);
      await evaluate(client, `Array.from(document.querySelectorAll('${board} button')).find(b=>${todayLabel ? `b.getAttribute('aria-label') === ${q(todayLabel)}` : `b.textContent.trim() === 'Heute'`}).click()`);
      await waitFor(client, type+' returns to current homework', `${weekExpression} === ${currentWidgetWeek} && document.querySelector('${board}').textContent.includes(${q(ownHomework)})`);
      await readLongWidgetText(type, ownHomework, 'Hausübung');
      await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-'+type+'.png'));
      await auditMenu(type, 'Widget schließen');
    }
    console.log('✓ Homework/children weekly plan: current week despite teacher planning ahead, own homework, navigation and restore.');
    await openAuditWidget('scoreboard', 'Gruppen-Punkte');
    const scoreRoot = '[data-widget-type="scoreboard"]';
    const readScores = `Array.from(document.querySelectorAll('${scoreRoot} [data-scoreboard-team]')).map(row=>({id:row.dataset.scoreboardTeam,score:Number(row.querySelector('[data-scoreboard-score]').textContent),winner:row.dataset.scoreboardWinner==='true'}))`;
    const teams = await evaluate(client, readScores);
    if(teams.length < 2 || teams.some(t=>t.score!==0)) throw new Error('Expected fresh scoreboard teams.');
    const teamRoot = id => scoreRoot+' [data-scoreboard-team='+q(id)+']';
    await clickSelector(client, teamRoot(teams[0].id)+' button[aria-label$="Punkt hinzufügen"]');
    await clickSelector(client, teamRoot(teams[0].id)+' button[aria-label$="Punkt hinzufügen"]');
    await clickSelector(client, teamRoot(teams[0].id)+' button[aria-label$="Punkt korrigieren"]');
    await clickSelector(client, teamRoot(teams[1].id)+' button[aria-label$="Punkt hinzufügen"]');
    await waitFor(client, 'scoreboard corrections produce a tie', `(${readScores}).slice(0,2).every(t=>t.score===1)`);
    await clickSelector(client, scoreRoot+' button[aria-label="Runde beenden"]');
    await waitFor(client, 'scoreboard highlights both tied winners', `(${readScores}).filter(t=>t.winner).length===2 && document.querySelector('${scoreRoot}').textContent.includes('Gleichstand!')`);
    const tiedScores = await evaluate(client, readScores);
    await auditMenu('scoreboard', 'Minimieren');
    await openAuditWidget('scoreboard', 'Gruppen-Punkte');
    await waitFor(client, 'scoreboard scores and winners survive restore', `JSON.stringify(${readScores})===${q(JSON.stringify(tiedScores))}`);
    await clickSelector(client, scoreRoot+' button[aria-label="Neue Runde starten"]');
    await waitFor(client, 'new round confirmation has usable targets', `Array.from(document.querySelectorAll('${scoreRoot} button[aria-label="Neue Runde bestätigen"],${scoreRoot} button[aria-label="Abbrechen"]')).length===2 && Array.from(document.querySelectorAll('${scoreRoot} button[aria-label="Neue Runde bestätigen"],${scoreRoot} button[aria-label="Abbrechen"]')).every(b=>{const r=b.getBoundingClientRect();return r.width>=44&&r.height>=44;})`);
    await clickSelector(client, scoreRoot+' button[aria-label="Abbrechen"]');
    if(JSON.stringify(await evaluate(client, readScores))!==JSON.stringify(tiedScores)) throw new Error('Cancelled round changes scores.');
    await clickSelector(client, scoreRoot+' button[aria-label="Neue Runde starten"]');
    await clickSelector(client, scoreRoot+' button[aria-label="Neue Runde bestätigen"]');
    await waitFor(client, 'new round preserves teams and clears scores and winners', `(${readScores}).every(t=>t.score===0&&!t.winner) && JSON.stringify((${readScores}).map(t=>t.id))===${q(JSON.stringify(teams.map(t=>t.id)))}`);
    await clickSelector(client, scoreRoot+' button[aria-label$="Einstellungen öffnen"]');
    await clickSelector(client, scoreRoot+' button[aria-label="Schrittweite +5"]');
    await waitFor(client, 'scoreboard step selection is announced', `document.querySelector('${scoreRoot} [aria-label="Schrittweite +5"]')?.getAttribute('aria-pressed')==='true'`);
    await clickSelector(client, scoreRoot+' button[aria-label="Scoreboard Optionen schließen"]');
    await clickSelector(client, teamRoot(teams[0].id)+' button[aria-label$="Punkt hinzufügen"]');
    await clickSelector(client, teamRoot(teams[0].id)+' button[aria-label$="Punkt korrigieren"]');
    await waitFor(client, 'step five adds five but correction removes one', `(${readScores})[0].score===4`);
    await auditMenu('scoreboard', 'Minimieren');
    await openAuditWidget('scoreboard', 'Gruppen-Punkte');
    await waitFor(client, 'scoreboard step and score survive restore', `(${readScores})[0].score===4 && document.querySelector('${scoreRoot}').textContent.includes('Schritt +5')`);
    await sleep(500); // Let the restored frame and closing options drawer finish animating.
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-scoreboard.png'));
    await auditMenu('scoreboard', 'Widget schließen');
    for (const [type, search, style, styleLabel] of [
      ['klassenglas', 'Klassenziel', 'jar', 'Belohnungsglas'],
      ['thermometer', 'Ziel-Thermometer', 'thermometer', 'Ziel-Thermometer'],
      ['classtarget', 'Klassen-Ziel', 'barometer', 'Fortschritts-Ring'],
      ['piggybank', 'Klassen-Sparschwein', 'jar', 'Belohnungsglas'],
    ]) {
      await openAuditWidget(type, search);
      const goalRoot = `[data-widget-type="${type}"] #class-reward-widget-root`;
      const settings = '[role="dialog"][aria-label="Klassenziel anpassen"]';
      const symbolLabel = type === 'piggybank' ? 'Münze (Sparschwein)' : 'Stern';
      const goalState = `(() => {const r=document.querySelector('${goalRoot}');return r&&{count:Number(r.dataset.classGoalCount),goal:Number(r.dataset.classGoalGoal),style:r.dataset.classGoalStyle};})()`;
      await clickSelector(client, `[data-widget-type="${type}"] button[aria-label$="Einstellungen öffnen"]`);
      await waitFor(client, type+' settings open', `Boolean(document.querySelector('${settings}'))`);
      await setInputByLabel(client, 'Zielanzahl', '0');
      await evaluate(client, `Array.from(document.querySelectorAll('${settings} button')).find(b=>b.textContent.trim()==='Speichern').click()`);
      await waitFor(client, type+' rejects an invalid goal without closing', `Boolean(document.querySelector('${settings} [role="alert"]'))`);
      await setInputByLabel(client, 'Zielanzahl', '3');
      await setInputByLabel(client, 'Belohnung / Ziel-Name', 'Gemeinsames Testziel');
      await clickSelector(client, settings+' button[aria-label='+q(symbolLabel)+']');
      await clickSelector(client, settings+' button[aria-label='+q(styleLabel)+']');
      await waitFor(client, type+' symbol and style selections are announced', `document.querySelector('${settings} [aria-label=${q(symbolLabel)}]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${settings} [aria-label=${q(styleLabel)}]')?.getAttribute('aria-pressed')==='true'`);
      await evaluate(client, `Array.from(document.querySelectorAll('${settings} button')).find(b=>b.textContent.trim()==='Speichern').click()`);
      await waitFor(client, type+' saves goal and its visualization', `!document.querySelector('${settings}') && (${goalState})?.goal===3 && (${goalState})?.style===${q(style)} && document.querySelector('${goalRoot}').textContent.includes('Gemeinsames Testziel')`);
      if((await evaluate(client, goalState)).count!==0) throw new Error('Previous goal reset did not clear shared count.');
      await waitFor(client, type+' cannot correct below zero', `document.querySelector('${goalRoot} #reward-correction-btn')?.disabled===true`);
      await clickSelector(client, goalRoot+' #reward-add-btn');
      await clickSelector(client, goalRoot+' #reward-add-btn');
      await clickSelector(client, goalRoot+' #reward-correction-btn');
      await waitFor(client, type+' adds and corrects shared progress', `(${goalState})?.count===1`);
      await auditMenu(type, 'Minimieren');
      await openAuditWidget(type, search);
      await waitFor(client, type+' count goal style and title survive restore', `(${goalState})?.count===1 && (${goalState})?.goal===3 && (${goalState})?.style===${q(style)} && document.querySelector('${goalRoot}').textContent.includes('Gemeinsames Testziel')`);
      await clickSelector(client, goalRoot+' #reward-reset-btn');
      await waitFor(client, type+' reset asks for confirmation', `Boolean(document.querySelector('[role="alertdialog"][aria-label="Klassenziel zurücksetzen"]'))`);
      await clickButton(client, 'Nein', true);
      await waitFor(client, type+' cancelled reset preserves count', `!document.querySelector('[role="alertdialog"][aria-label="Klassenziel zurücksetzen"]') && (${goalState})?.count===1`);
      await clickSelector(client, goalRoot+' #reward-add-btn');
      await clickSelector(client, goalRoot+' #reward-add-btn');
      await waitFor(client, type+' announces the reached goal', `(${goalState})?.count===3 && document.querySelector('${goalRoot}').textContent.includes('Klassenziel erreicht!')`);
      await waitFor(client, type+' reached banner leaves visualization and controls unobscured', `(() => {const root=document.querySelector('${goalRoot}'),banner=root.querySelector('[data-class-goal-banner]').getBoundingClientRect(),visual=root.querySelector('[data-class-goal-visual]').getBoundingClientRect(),r=root.getBoundingClientRect();return visual.top>=banner.bottom-1 && visual.height>30 && Array.from(root.querySelectorAll('#reward-add-btn,#reward-correction-btn,#reward-reset-btn')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44 && t.height>=44 && t.left>=r.left && t.right<=r.right+1 && t.bottom<=r.bottom+1;});})()`);
      await sleep(500);
      await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-'+type+'.png'));
      if(type==='piggybank' && !await evaluate(client, `document.querySelector('${goalRoot} #reward-add-btn').textContent.includes('🪙')`)) throw new Error('Piggybank loses its chosen coin symbol.');
      await clickSelector(client, goalRoot+' #reward-reset-btn');
      await clickButton(client, 'Ja, leeren', true);
      await waitFor(client, type+' confirmed reset clears only count', `(${goalState})?.count===0 && (${goalState})?.goal===3 && (${goalState})?.style===${q(style)} && document.querySelector('${goalRoot}').textContent.includes('Gemeinsames Testziel')`);
      await auditMenu(type, 'Widget schließen');
    }
    // One class goal, three direct visualizations; display changes never reset progress.
    await openTeachingWidgetPicker();
    await clickButton(client, 'Kernwidgets');
    await setInputByLabel(client, 'Widget suchen', 'Ziel-Thermometer');
    await waitFor(client, 'goal variants are one integrated entry', `document.querySelectorAll('[data-testid^="cockpit-core-group-"]').length===1 && !document.querySelector('[data-testid="cockpit-core-group-klassenglas"] [data-widget-card-action="variants"]')`);
    await clickSelector(client, '[data-testid="cockpit-core-group-klassenglas"] [data-widget-card-action="primary"]');
    const integratedGoal = '[data-widget-type="klassenglas"] #class-reward-widget-root';
    const integratedGoalState = `(() => {const r=document.querySelector('${integratedGoal}');return r&&{count:Number(r.dataset.classGoalCount),goal:Number(r.dataset.classGoalGoal),style:r.dataset.classGoalStyle};})()`;
    await clickSelector(client, integratedGoal+' #reward-add-btn');
    await waitFor(client, 'integrated goal begins with shared progress', `(${integratedGoalState})?.count===1 && (${integratedGoalState})?.goal===3`);
    const checkGoalControls = async label => {
      await sleep(250);
      try {
      await waitFor(client, label+' goal controls are touch friendly and unobstructed', `(() => {
        const root=document.querySelector('${integratedGoal}'),r=root.getBoundingClientRect();
        const buttons=Array.from(root.querySelectorAll('[data-class-goal-mode],#reward-add-btn,#reward-correction-btn,#reward-reset-btn'));
        return buttons.length===6 && buttons.every(button=>{const b=button.getBoundingClientRect(),top=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return b.width>=44 && b.height>=44 && b.left>=r.left-1 && b.right<=r.right+1 && b.bottom<=r.bottom+1 && [[b.left+6,b.top+6],[b.right-6,b.top+6],[b.left+6,b.bottom-6],[b.right-6,b.bottom-6],[b.left+b.width/2,b.top+b.height/2]].every(([x,y])=>{const hit=document.elementFromPoint(x,y);return hit===button || button.contains(hit);});});
      })()`);
      } catch (error) {
        console.log('Goal geometry diagnostic:', await evaluate(client, `(() => {
          const root=document.querySelector('${integratedGoal}'); if(!root)return 'missing root';
          const rect=el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};};
          const controls=Array.from(root.querySelectorAll('[data-class-goal-mode],#reward-add-btn,#reward-correction-btn,#reward-reset-btn'));
          return JSON.stringify({viewport:[innerWidth,innerHeight],root:rect(root),frame:rect(root.closest('[data-widget-type]')),controls:controls.map(button=>{const b=button.getBoundingClientRect();return {name:button.textContent.trim()||button.id,rect:rect(button),hits:[[b.left+6,b.top+6],[b.right-6,b.top+6],[b.left+6,b.bottom-6],[b.right-6,b.bottom-6],[b.left+b.width/2,b.top+b.height/2]].map(([x,y])=>{const hit=document.elementFromPoint(x,y);return button.contains(hit)?'ok':hit?.tagName+' '+hit?.id+' '+String(hit?.className).slice(0,160);})};})});
        })()`));
        await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-class-goal-failure.png'));
        throw error;
      }
    };
    for (const style of ['jar','barometer','thermometer']) {
      await clickSelector(client, integratedGoal+' [data-class-goal-mode="'+style+'"]');
      await waitFor(client, 'direct '+style+' keeps the shared goal and progress', `(${integratedGoalState})?.style===${q(style)} && (${integratedGoalState})?.count===1 && (${integratedGoalState})?.goal===3 && document.querySelector('${integratedGoal}').textContent.includes('Gemeinsames Testziel')`);
      await checkGoalControls(style);
      await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-class-goal-'+style+'.png'));
    }
    await auditMenu('klassenglas','Minimieren');
    await openAuditWidget('klassenglas','Klassenziel');
    await waitFor(client, 'goal visualization and progress survive minimize', `(${integratedGoalState})?.style==='thermometer' && (${integratedGoalState})?.count===1`);
    await client.send('Emulation.setDeviceMetricsOverride', {width:820,height:900,deviceScaleFactor:1,mobile:false});
    await checkGoalControls('tablet');
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-class-goal-tablet.png'));
    await client.send('Emulation.setDeviceMetricsOverride', {width:1366,height:768,deviceScaleFactor:1,mobile:false});
    await sleep(250);
    await clickSelector(client, integratedGoal+' [data-class-goal-mode="barometer"]');
    await clickSelector(client, integratedGoal+' #reward-add-btn');
    await clickSelector(client, integratedGoal+' #reward-add-btn');
    await waitFor(client, 'integrated display reaches the same shared goal', `(${integratedGoalState})?.count===3 && Boolean(document.querySelector('${integratedGoal} [data-class-goal-banner]'))`);
    await checkGoalControls('reached goal');
    await clickSelector(client, integratedGoal+' #reward-reset-btn');
    await clickButton(client, 'Ja, leeren', true);
    await waitFor(client, 'integrated reset keeps target and display', `(${integratedGoalState})?.count===0 && (${integratedGoalState})?.goal===3 && (${integratedGoalState})?.style==='barometer'`);
    await auditMenu('klassenglas','Widget schließen');
    await openAuditWidget('klassenglas','Klassenziel');
    await waitFor(client, 'saved display survives closing and reopening', `(${integratedGoalState})?.count===0 && (${integratedGoalState})?.goal===3 && (${integratedGoalState})?.style==='barometer'`);
    await auditMenu('klassenglas','Widget schließen');
    console.log('✓ Scoreboard/class goals: real points, correction, tied winners, new round cancellation/confirmation, step restore; all four goal variants validate settings, reach/reset goal and restore progress.');
    await openAuditWidget('breathing', 'Atempause');
    const breath = '[data-widget-type="breathing"]';
    const breathState = `document.querySelector('${breath} [data-breathing-running]')`;
    if(await evaluate(client, `Boolean(document.querySelector('${breath} [aria-label="Ton ausschalten"]'))`)) await clickSelector(client, breath+' [aria-label="Ton ausschalten"]');
    await clickSelector(client, breath+' [aria-label="Atemdauer 30s"]');
    await clickSelector(client, breath+' [aria-label="Atemmuster 4-2-4 (Ruhe)"]');
    await waitFor(client, 'breathing controls and visual fit together', `(() => {const root=${breathState},r=root.getBoundingClientRect(),v=root.querySelector('[data-breathing-visual]').getBoundingClientRect(),c=root.querySelector('[data-breathing-controls]').getBoundingClientRect();return v.bottom<=c.top+1 && Array.from(root.querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
    await clickSelector(client, breath+' [id^="breathing-toggle-btn-"]');
    await waitFor(client, 'breathing reaches real hold phase after inhaling', `${breathState}?.dataset.breathingRunning==='true' && ${breathState}?.dataset.breathingPhase==='hold'`, 10000);
    await clickSelector(client, breath+' [id^="breathing-toggle-btn-"]');
    const pausedBreath = await evaluate(client, `${breathState}.dataset.breathingElapsed`);
    await sleep(1100);
    if(await evaluate(client, `${breathState}.dataset.breathingElapsed`)!==pausedBreath) throw new Error('Paused breathing clock keeps advancing.');
    await auditMenu('breathing', 'Minimieren');
    await openAuditWidget('breathing', 'Atempause');
    await waitFor(client, 'paused breathing time rhythm duration and mute survive restore', `${breathState}?.dataset.breathingElapsed===${q(pausedBreath)} && ${breathState}?.dataset.breathingRunning==='false' && document.querySelector('${breath} [aria-label="Atemmuster 4-2-4 (Ruhe)"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${breath} [aria-label="Atemdauer 30s"]')?.getAttribute('aria-pressed')==='true' && Boolean(document.querySelector('${breath} [aria-label="Ton einschalten"]'))`);
    await clickSelector(client, breath+' [id^="breathing-toggle-btn-"]');
    await waitFor(client, 'breathing continues from paused time', `Number(${breathState}?.dataset.breathingElapsed)>${Number(pausedBreath)}`);
    await clickSelector(client, breath+' [aria-label="Atempause zurücksetzen"]');
    await waitFor(client, 'breathing reset preserves chosen settings and clears clock', `${breathState}?.dataset.breathingRunning==='false' && ${breathState}?.dataset.breathingElapsed==='0' && document.querySelector('${breath} [aria-label="Atemmuster 4-2-4 (Ruhe)"]')?.getAttribute('aria-pressed')==='true'`);
    await clickSelector(client, breath+' [aria-label="Atemdauer Endlos"]');
    await clickSelector(client, breath+' [aria-label="Ton einschalten"]');
    await auditMenu('breathing', 'Minimieren');
    await openAuditWidget('breathing', 'Atempause');
    await waitFor(client, 'breathing endless duration and sound choice survive restore', `document.querySelector('${breath} [aria-label="Atemdauer Endlos"]')?.getAttribute('aria-pressed')==='true' && Boolean(document.querySelector('${breath} [aria-label="Ton ausschalten"]'))`);
    await sleep(400);
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-breathing.png'));
    await auditMenu('breathing', 'Widget schließen');
    // Observe genuine Chrome AudioContexts/GainNodes, without replacing audio with a mock.
    await evaluate(client, `window.__auditNativeAudioContext=window.AudioContext;window.__auditCalmContexts=[];window.AudioContext=class extends window.__auditNativeAudioContext {constructor(...args){super(...args);this.auditGains=[];window.__auditCalmContexts.push(this);}createGain(){const gain=super.createGain();this.auditGains.push(gain);return gain;}}`);
    try {
      await openAuditWidget('calmrain', 'Fokus-Klänge');
      const calm = '[data-widget-type="calmrain"]';
      const calmState = `document.querySelector('${calm} [data-calm-playing]')`;
      const masterLabel = await evaluate(client, `Array.from(document.querySelectorAll('${calm} input[type="range"]')).find(i=>['Gesamtlautstärke','Master-Lautstärke'].includes(i.getAttribute('aria-label'))).getAttribute('aria-label')`);
      await setInputByLabel(client, masterLabel, '35');
      // The compact mixer uses chips; the standard mixer exposes tracks and sliders together.
      const windChip = calm+' #calmrain-track-btn-wind, '+calm+' button[aria-label^="Wind "]';
      await waitFor(client, 'focus sound wind toggle available', `Boolean(document.querySelector(${q(windChip)}))`);
      if(await evaluate(client, `document.querySelector(${q(windChip)})?.getAttribute('aria-pressed')!=='true'`)) await clickSelector(client, windChip);
      await evaluate(client, `Array.from(document.querySelectorAll('${calm} button')).find(b=>b.textContent.trim()==='Regler')?.click()`);
      const windSlider = calm+' [aria-label="Lautstärke für Wind"], '+calm+' [aria-label="Lautstärke Wind"]';
      await waitFor(client, 'focus sound mixer exposes enabled wind volume', `Boolean(document.querySelector(${q(windSlider)}) && !document.querySelector(${q(windSlider)}).disabled)`);
      const windVolumeLabel = await evaluate(client, `document.querySelector(${q(windSlider)}).getAttribute('aria-label')`);
      await setInputByLabel(client, windVolumeLabel, '25');
      await clickSelector(client, calm+' [aria-label="Klangdauer 5m"]');
      await clickSelector(client, calm+' [id^="calmrain-toggle-btn-"]');
      await waitFor(client, 'focus sounds start a genuine Chrome audio context and timer', `${calmState}?.dataset.calmPlaying==='true' && Number(${calmState}?.dataset.calmRemaining)>290 && window.__auditCalmContexts.length===1 && window.__auditCalmContexts[0].state==='running' && Math.abs(window.__auditCalmContexts[0].auditGains[0].gain.value-0.35)<0.001`);
      await setInputByLabel(client, masterLabel, '0');
      await waitFor(client, 'focus sounds mute the actual master gain completely', `window.__auditCalmContexts[0].auditGains[0].gain.value===0`);
      await auditMenu('calmrain', 'Minimieren');
      await openAuditWidget('calmrain', 'Fokus-Klänge');
      await waitFor(client, 'focus sounds retain playing muted state and timer on restore', `${calmState}?.dataset.calmPlaying==='true' && Number(${calmState}?.dataset.calmRemaining)>280 && window.__auditCalmContexts.length===1 && window.__auditCalmContexts[0].auditGains[0].gain.value===0 && document.querySelector('${calm} [aria-label="Klangdauer 5m"]')?.getAttribute('aria-pressed')==='true'`);
      await waitFor(client, 'focus sound mixer selection and volume survive restore', `document.querySelector(${q(windSlider)})?.value==='25' && document.querySelector(${q(windSlider)})?.disabled===false`);
      await setInputByLabel(client, masterLabel, '35');
      await waitFor(client, 'focus sounds restore selected audible gain', `Math.abs(window.__auditCalmContexts[0].auditGains[0].gain.value-0.35)<0.001`);
      await clickSelector(client, calm+' [aria-label="Klangdauer Endlos"]');
      await waitFor(client, 'focus sounds switch a running timer to endless', `${calmState}?.dataset.calmRemaining==='endless'`);
      await clickSelector(client, calm+' [id^="calmrain-toggle-btn-"]');
      await waitFor(client, 'focus sounds stop and close audio resources', `${calmState}?.dataset.calmPlaying==='false' && window.__auditCalmContexts.every(c=>c.state==='closed')`);
      await waitFor(client, 'master slider has a 44px interaction surface', `Array.from(document.querySelectorAll('${calm} input[type="range"]')).filter(i=>['Gesamtlautstärke','Master-Lautstärke'].includes(i.getAttribute('aria-label'))).every(i=>i.getBoundingClientRect().height>=44)`);
      for (const track of ['Regen','Wind','Kaminfeuer','Waldvögel','Waldbach']) {
        const slider = calm+' input[aria-label='+q('Lautstärke für '+track)+'], '+calm+' input[aria-label='+q('Lautstärke '+track)+']';
        await waitFor(client, 'mixer exposes '+track, `Boolean(document.querySelector(${q(slider)}))`);
        await evaluate(client, `document.querySelector(${q(slider)}).scrollIntoView({block:'nearest'})`);
        await waitFor(client, 'mixer reaches '+track+' with primary controls always visible', `(() => {const root=${calmState},r=root.getBoundingClientRect(),m=root.querySelector('[data-calm-mixer]').getBoundingClientRect(),s=document.querySelector(${q(slider)}).getBoundingClientRect();return s.top>=m.top-1&&s.bottom<=m.bottom+1&&Array.from(root.querySelectorAll('[data-calm-primary] button,[data-calm-primary] input')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
      }
      await sleep(400);
      await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-calmrain.png'));
      await clickSelector(client, calm+' [id^="calmrain-toggle-btn-"]');
      await waitFor(client, 'focus sounds restart with a fresh audio context', `window.__auditCalmContexts.length===2 && window.__auditCalmContexts[1].state==='running'`);
      await auditMenu('calmrain', 'Widget schließen');
      await waitFor(client, 'closing focus sounds releases the active audio context', `window.__auditCalmContexts.every(c=>c.state==='closed')`);
    } finally {
      await evaluate(client, `window.AudioContext=window.__auditNativeAudioContext;delete window.__auditNativeAudioContext;delete window.__auditCalmContexts`);
    }
    console.log('✓ Breathing/focus sounds: real breath phase, pause/resume/reset and restore; genuine audio start, exact zero mute, timer switch, stop/restart and close cleanup.');
    await openAuditWidget('dice', 'Tafel-Würfel');
    const diceRoot = '[data-widget-type="dice"]';
    const diceState = `document.querySelector('${diceRoot} [data-classroom-dice]')`;
    const diceValues = `JSON.parse(${diceState}.dataset.diceValues)`;
    await clickSelector(client, diceRoot+' [aria-label="6 Würfel auswählen"]');
    await waitFor(client, 'six dice and all controls fit at native size', `(() => {const root=${diceState},r=root.getBoundingClientRect();return (${diceValues}).length===6&&root.scrollWidth<=root.clientWidth+1&&root.scrollHeight<=root.clientHeight+1&&Array.from(root.querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
    await clickButton(client, 'Rechenrunde', true);
    if(!await evaluate(client, `document.querySelector('${diceRoot} [aria-label="Einen Würfel hinzufügen"]').disabled`)) throw new Error('Dice count exceeds six.');
    for (const [mode,label] of [['sum','Summe'],['diff','Differenz'],['prod','Produkt']]) {
      await clickSelector(client, diceRoot+' [aria-label='+q('Rechenart '+label)+']');
      await clickSelector(client, diceRoot+' [aria-label="Würfelergebnis aufdecken"]');
      const expected = await evaluate(client, `(${diceValues}).reduce((a,v,i)=>${mode==='sum'?'a+v':mode==='prod'?'a*v':'i===0?v:a-v'},${mode==='prod'?1:0})`);
      await waitFor(client, 'dice calculate actual '+label, `Number(Array.from(document.querySelector('${diceRoot} [aria-label="Ergebnis wieder verdecken"]').querySelectorAll('span')).at(-1).textContent)===${expected}`);
      await waitFor(client, 'six dice '+label+' result and actions fit without inner scrolling', `(() => {const root=${diceState},r=root.getBoundingClientRect();return root.scrollWidth<=root.clientWidth+1&&root.scrollHeight<=root.clientHeight+1&&Array.from(root.querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
      await clickSelector(client, diceRoot+' [aria-label="Ergebnis wieder verdecken"]');
      await waitFor(client, 'dice cover '+label+' again', `Boolean(document.querySelector('${diceRoot} [aria-label="Würfelergebnis aufdecken"]'))`);
    }
    await clickSelector(client, diceRoot+' [aria-label="Würfel werfen"]');
    await waitFor(client, 'dice block count changes during the real roll', `${diceState}?.dataset.diceRolling==='true' && document.querySelector('${diceRoot} [aria-label="6 Würfel auswählen"]').disabled && document.querySelector('${diceRoot} [aria-label="Einen Würfel entfernen"]').disabled`);
    await waitFor(client, 'dice finish with six valid faces', `${diceState}?.dataset.diceRolling==='false' && (${diceValues}).length===6 && (${diceValues}).every(v=>Number.isInteger(v)&&v>=1&&v<=6)`);
    const rolledDice = await evaluate(client, `${diceState}.dataset.diceValues`);
    await clickSelector(client, diceRoot+' [aria-label="Würfelergebnis aufdecken"]');
    await auditMenu('dice', 'Minimieren');
    await openAuditWidget('dice', 'Tafel-Würfel');
    await waitFor(client, 'dice faces mode and revealed result survive restore', `${diceState}?.dataset.diceValues===${q(rolledDice)} && ${diceState}?.dataset.diceMode==='prod' && Boolean(document.querySelector('${diceRoot} [aria-label="Ergebnis wieder verdecken"]'))`);
    await sleep(400);
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-dice.png'));
    await clickSelector(client, diceRoot+' [aria-label="1 Würfel auswählen"]');
    await waitFor(client, 'single die prevents removal and hides arithmetic mode controls', `(${diceValues}).length===1 && document.querySelector('${diceRoot} [aria-label="Einen Würfel entfernen"]').disabled && !document.querySelector('${diceRoot} [aria-label="Rechenart Summe"]')`);
    await clickSelector(client, diceRoot+' [aria-label="Einen Würfel hinzufügen"]');
    await waitFor(client, 'dice add and remove preserve the other face', `(${diceValues}).length===2`);
    const firstFace = await evaluate(client, `(${diceValues})[0]`);
    await clickSelector(client, diceRoot+' [aria-label="Einen Würfel entfernen"]');
    if(await evaluate(client, `(${diceValues})[0]`)!==firstFace) throw new Error('Removing a die changes the remaining face.');
    await auditMenu('dice', 'Widget schließen');
    await evaluate(client, `window.__auditNativePianoContext=window.AudioContext;window.__auditPianoContexts=[];window.AudioContext=class extends window.__auditNativePianoContext {constructor(...a){super(...a);this.auditOscillators=[];window.__auditPianoContexts.push(this);}createOscillator(){const o=super.createOscillator();this.auditOscillators.push(o);return o;}}`);
    try {
      await openAuditWidget('piano', 'Klassen-Klavier');
      const piano = '[data-widget-type="piano"]';
      const pianoRegion = piano+' [aria-label="Klassen-Klavier"]';
      await waitFor(client, 'all eight piano keys have visible 44px targets', `(() => {const root=document.querySelector('${pianoRegion}'),r=root.getBoundingClientRect(),keys=Array.from(root.querySelectorAll('button[aria-label*="Taste "]'));return keys.length===8 && keys.every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
      const notes = [['Do','C4',261.63],['Re','D4',293.66],['Mi','E4',329.63],['Fa','F4',349.23],['Sol','G4',392],['La','A4',440],['Si','B4',493.88],['Do','C5',523.25]];
      for (let i=0;i<notes.length;i++) {
        const [name,note,hz]=notes[i];
        await clickSelector(client, piano+' button[aria-label='+q(name+', '+note+', Taste '+(i+1))+']');
        await waitFor(client, 'piano plays genuine '+note+' frequency', `window.__auditPianoContexts.length===1 && window.__auditPianoContexts[0].state==='running' && window.__auditPianoContexts[0].auditOscillators.length===${(i+1)*3} && Math.abs(window.__auditPianoContexts[0].auditOscillators[${i*3}].frequency.value-${hz})<0.01 && document.querySelector('${piano} [role="status"]').textContent.includes(${q(note)})`);
      }
      const pressPianoKey = async key => {
        await client.send('Input.dispatchKeyEvent',{type:'keyDown',key,code:'Digit'+key});
        await client.send('Input.dispatchKeyEvent',{type:'keyUp',key,code:'Digit'+key});
      };
      await evaluate(client, `document.querySelector('${pianoRegion}').focus()`);
      await pressPianoKey('3');
      await waitFor(client, 'piano number key plays the matching note', `window.__auditPianoContexts[0].auditOscillators.length===27 && Math.abs(window.__auditPianoContexts[0].auditOscillators[24].frequency.value-329.63)<0.01`);
      await clickSelector(client, piano+' button[aria-label$="Einstellungen öffnen"]');
      const pianoSetting = async text => evaluate(client, `Array.from(document.querySelectorAll('${piano} button')).find(b=>b.textContent.trim()===${q(text)}).click()`);
      await pianoSetting('C D E');
      await pianoSetting('Leise');
      await pianoSetting('Farbpunkte anzeigen');
      await pressPianoKey('2');
      if(await evaluate(client, `window.__auditPianoContexts[0].auditOscillators.length`)!==27) throw new Error('Piano keyboard plays while settings are open.');
      await pianoSetting('Fertig');
      await auditMenu('piano', 'Minimieren');
      await openAuditWidget('piano', 'Klassen-Klavier');
      await clickSelector(client, piano+' button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client, 'piano label volume and color settings survive restore', `['C D E','Leise','Farbpunkte ausblenden'].every(text=>Array.from(document.querySelectorAll('${piano} button')).some(b=>b.textContent.trim()===text && b.getAttribute('aria-pressed')===(text==='Farbpunkte ausblenden'?'false':'true')))`);
      await pianoSetting('Fertig');
      await evaluate(client, `document.querySelector('${pianoRegion}').focus()`);
      await pressPianoKey('4');
      await waitFor(client, 'piano reuses its audio context after restore', `window.__auditPianoContexts.length===1 && window.__auditPianoContexts[0].auditOscillators.length===30 && Math.abs(window.__auditPianoContexts[0].auditOscillators[27].frequency.value-349.23)<0.01`);
      await sleep(400);
      await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-widget-piano.png'));
      await auditMenu('piano', 'Widget schließen');
      await waitFor(client, 'closing piano releases its genuine audio context', `window.__auditPianoContexts.every(c=>c.state==='closed')`);
    } finally {
      await evaluate(client, `window.AudioContext=window.__auditNativePianoContext;delete window.__auditNativePianoContext;delete window.__auditPianoContexts`);
    }
    console.log('✓ Dice/piano: six dice, real arithmetic and roll, count bounds and restore; eight genuine note frequencies, keyboard/settings guard, persisted options and audio cleanup.');



    // Five-widget math batch: independently calculate displayed tasks, then use the real UI.
    const auditWidgetMinimum = async type => {
      if(['trafficlight','breathing','weather','image','zahlenraum','anschauung','numberline','wortsatzwerkstatt','soundmachine','drawing','noisemeter','noisescales','aiquiz','phases','dailyquotes','tischcheck','faircall','watertracker','moodmeter','toothbrush','emotions','sounds','rhythm','soundmemory','guitartuner','tonetrainer','animalvoice','challenge','secretagent','weightscale','reflexgame','clockpuzzle','geometry','angledetective','estimationjar','shapepuzzle','divrobot','fractions','fractioncake','fractiongrid','moneycalc','mathcards','mathchain','multitrainer','kopfrechnen','vocabulary','spellingdetective','abcorder','wordbuilder','scrambler','compoundsplit','sentencebuilding','weekdays','constellation','planetarium'].includes(type)){
        // Earlier routines may leave a restored window at the lower board edge.
        // Use the real size preset and drag header before testing the visible grip.
        await auditMenu(type,'Größe');await clickButton(client,'Passend',true);
        await clickSelector(client,'[data-widget-type="'+type+'"] [aria-label="Größeneinstellung schließen"]');
        const start=await evaluate(client,`(() => {const r=document.querySelector('[data-widget-type=${q(type)}]').getBoundingClientRect();return {x:r.x+70,y:r.y+23};})()`);
        await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...start});
        await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...start,button:'left',clickCount:1});
        const end={x:Math.max(1,start.x-1000),y:Math.max(1,start.y-1000)};
        await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...end,button:'left',buttons:1});await sleep(200);
        await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...end,button:'left',clickCount:1});
        await waitFor(client,type+' real header drag settles before resize',`!document.querySelector('[data-widget-type=${q(type)}]').hasAttribute('data-widget-interacting')`);
      }
      const minimumSizes={trafficlight:[460,560],breathing:[360,500],weather:[460,480],image:[620,480],zahlenraum:[760,560],anschauung:[760,560],numberline:[760,560],wortsatzwerkstatt:[620,560],soundmachine:[760,560],drawing:[700,480],noisemeter:[460,460],noisescales:[460,420],aiquiz:[700,560],phases:[460,560],dailyquotes:[640,560],tischcheck:[640,560],faircall:[640,560],watertracker:[640,560],moodmeter:[640,560],toothbrush:[640,560],emotions:[640,560],sounds:[840,560],rhythm:[760,560],soundmemory:[760,560],guitartuner:[760,560],tonetrainer:[840,560],animalvoice:[760,560],challenge:[460,560],secretagent:[760,560],weightscale:[740,560],reflexgame:[640,560],clockpuzzle:[760,560],geometry:[760,560],angledetective:[740,560],estimationjar:[760,560],shapepuzzle:[640,560],divrobot:[760,560],fractions:[640,560],fractioncake:[640,560],fractiongrid:[640,560],moneycalc:[760,560],mathcards:[640,560],mathchain:[640,560],mathduel:[760,560],mathpyramid:[740,560],mathbalancer:[640,560],riddle:[700,560],colormixer:[760,560],shadowshapes:[840,560],clocksync:[740,560],kidweather:[760,560],constellation:[720,560],planetarium:[720,560],flagquiz:[700,560],geographyquiz:[700,560],wastebin:[820,560],bodyparts:[620,560],compass:[620,560],weekdays:[620,560],trafficquiz:[800,560],watercycle:[760,560],dictionary:[460,540],patternmaker:[580,520],alphabetsoup:[640,560],morsecode:[620,560],hangman:[640,560],sorting:[420,520],vocabulary:[640,560],spellingdetective:[640,560],wordbuilder:[620,560],scrambler:[620,560],compoundsplit:[620,560],wordchain:[500,520],wordgrid:[640,560],wordscramble:[600,560],secretcode:[440,420],storyemojis:[640,560],abcorder:[640,560],sentencebuilding:[620,560],wordexplorer:[520,540],rhymemachine:[500,540],punctuationzoo:[620,560]};
      const [minimumWidth,minimumHeight]=minimumSizes[type]||[460,560];
      await waitFor(client,type+' resize grip is reachable after opening', `(() => {const h=document.querySelector('[data-widget-type=${q(type)}] [data-widget-resize="se"]'),r=h.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('[data-widget-resize]')?.dataset.widgetResize==='se';})()`);
      const point=await evaluate(client, `(() => {const h=document.querySelector('[data-widget-type=${q(type)}] [data-widget-resize="se"]'),r=h.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
      await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
      const end={x:Math.max(1,point.x-500),y:Math.max(1,point.y-500)};
      await waitFor(client,type+' resize gesture started',`document.querySelector('[data-widget-type=${q(type)}]').hasAttribute('data-widget-interacting')`);
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:Math.round((point.x+end.x)/2),y:Math.round((point.y+end.y)/2),button:'left',buttons:1});
      await sleep(100);
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...end,button:'left',buttons:1});
      // Keep the exact minimum-size assertion and record geometry if it fails.
      try {
        await waitFor(client,type+' live drag reaches its configured minimum', `(() => {const r=document.querySelector('[data-widget-type=${q(type)}]').getBoundingClientRect();return Math.abs(r.width-${minimumWidth})<4&&Math.abs(r.height-${minimumHeight})<4;})()`);
      } catch(error) {
        console.log('Resize diagnostic '+type,await evaluate(client,`(() => {const rect=n=>{const r=n?.getBoundingClientRect();return r&&{x:r.x,y:r.y,w:r.width,h:r.height};};const frame=document.querySelector('[data-widget-type=${q(type)}]');return JSON.stringify({viewport:[innerWidth,innerHeight],frame:rect(frame),stage:rect(frame?.closest('#widget-board-stage')),grip:rect(frame?.querySelector('[data-widget-resize="se"]')),interacting:frame?.hasAttribute('data-widget-interacting')});})()`),{point,end,minimumWidth,minimumHeight});
        throw error;
      } finally {
        await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...end,button:'left',clickCount:1});
      }
      await waitFor(client,type+' really reaches its configured minimum', `(() => {const r=document.querySelector('[data-widget-type=${q(type)}]').getBoundingClientRect();return Math.abs(r.width-${minimumWidth})<4&&Math.abs(r.height-${minimumHeight})<4;})()`);
    };
    const pressAuditKey = async (key,code=key) => {
      // Native dialog cancellation uses Chrome's virtual key code as well as
      // the DOM key. Without it, React sees Escape but the browser does not
      // perform its default action or emit the native cancel event.
      const nativeKey = key === 'Escape' ? { windowsVirtualKeyCode: 27 } : {};
      await client.send('Input.dispatchKeyEvent',{type:'keyDown',key,code,...nativeKey});
      await client.send('Input.dispatchKeyEvent',{type:'keyUp',key,code,...nativeKey});
    };
    const clickMathText = async (scope,text) => {
      await evaluate(client, `(() => {const b=Array.from(document.querySelectorAll(${q(scope+' button')})).find(b=>b.textContent.trim()===${q(text)});if(!b)throw new Error('Math control missing: '+${q(text)});b.click();})()`);
    };
    const calculateMathQuestion = question => {
      const missing=question.match(/^\? × (\d+) = (\d+)$/);
      if(missing) return Number(missing[2])/Number(missing[1]);
      const divisor=question.match(/^(\d+) ÷ \? = (\d+)$/);
      if(divisor) return Number(divisor[1])/Number(divisor[2]);
      const tokens=question.split(' ');
      if(tokens.length<3||tokens.length%2!==1) throw new Error('Unexpected displayed math task: '+question);
      let result=Number(tokens[0]);
      for(let i=1;i<tokens.length;i+=2){const operand=Number(tokens[i+1]);switch(tokens[i]){case '+':result+=operand;break;case '-':result-=operand;break;case '×':result*=operand;break;case '÷':result/=operand;break;default:throw new Error('Unknown math operator');}}
      if(!Number.isInteger(result)||result<0)throw new Error('Invalid displayed math result: '+question);
      return result;
    };
    const mathDialog='dialog[open][aria-label="Kopfrechnen-Einstellungen"]';
    for(const [type,search,mode] of [
      ['kopfrechnen','Kopfrechentrainer','flash'],
      ['mathcards','Mathe-Karten','flash'],
      ['multitrainer','Multi-Trainer','tables'],
      ['mathchain','Rechenkette','chain'],
    ]) {
      await openAuditWidget(type,search);
      const frame='[data-widget-type="'+type+'"]', root=frame+' [data-mental-math-mode]';
      const state=`document.querySelector(${q(root)})`, task=`document.querySelector(${q(root+' [data-mental-math-question]')})`;
      // The fresh grade-three demo class defaults to multiplication; legacy aliases retain their own modes.
      const initialMode = type === 'kopfrechnen' ? 'tables' : mode;
      await waitFor(client,type+' opens its grade preset or migrated mode',`${state}?.dataset.mentalMathMode===${q(initialMode)}`);
      if (initialMode !== mode) {
        await clickMathText(root,'Blitzrechnen');
        await waitFor(client,'teacher can explicitly select flash arithmetic',`${state}?.dataset.mentalMathMode===${q(mode)}`);
      }
      await auditWidgetMinimum(type);
      await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client,type+' opens a native settings dialog',`Boolean(document.querySelector(${q(mathDialog)}))`);
      if(mode==='flash'){
        await clickMathText(mathDialog,type==='mathcards'?'ZR1000':'ZR20');
        // Exercise operation toggles without allowing an empty set.
        for(const op of ['+','-','×','÷']){
          const selected=await evaluate(client,`document.querySelector(${q(mathDialog+' [aria-label="Rechenart '+op+'"]')}).getAttribute('aria-pressed')==='true'`);
          if(selected !== (op==='+'))await clickSelector(client,mathDialog+' [aria-label="Rechenart '+op+'"]');
        }
      } else if(mode==='tables'){
        await clickMathText(mathDialog,'Kernaufgaben (2, 5, 10)');
        await clickMathText(mathDialog,'? × 4 = 24');
      } else {
        await clickMathText(mathDialog,'5');
        await clickMathText(mathDialog,'Anspruchsvoll');
        await clickMathText(mathDialog,'Zwischenschritte einblenden');
      }
      await waitFor(client,type+' settings do not overflow horizontally and have reachable 44px controls',`(() => {const d=document.querySelector(${q(mathDialog)}),r=d.getBoundingClientRect();return d.scrollWidth<=d.clientWidth+1&&r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight&&Array.from(d.querySelectorAll('button')).every(b=>b.getBoundingClientRect().height>=44);})()`);
      await pressAuditKey('Escape');
      await waitFor(client,type+' closes settings and returns focus',`!document.querySelector(${q(mathDialog)}) && document.activeElement?.matches(${q(frame+' button[aria-label$="Einstellungen öffnen"]')})`);
      const question=await evaluate(client,`${task}.dataset.mentalMathQuestion`), expected=calculateMathQuestion(question);
      if(!await evaluate(client,`${task}.textContent.replace(/\\s/g,'').includes(${q(question.replace(/\s/g,''))})`))throw new Error(type+' task instrumentation disagrees with the visible formula.');
      if(await evaluate(client,`Boolean(document.querySelector(${q(root+' [data-mental-math-answer]')}))`))throw new Error(type+' starts with its answer exposed.');
      await clickMathText(root,'Lösung aufdecken');
      await waitFor(client,type+' reveals independently calculated answer',`Number(document.querySelector(${q(root+' [data-mental-math-answer]')})?.textContent)===${expected}`);
      await clickMathText(root,'Lösung verbergen');
      await clickSelector(client,root+' [aria-label="Schüler-Modus"]');
      await waitFor(client,type+' presentation changes preserve the problem',`${task}.dataset.mentalMathQuestion===${q(question)} && ${state}.dataset.mentalMathPresentation==='student'`);
      const fits=`(() => {const el=${state},r=el.getBoundingClientRect();const f=${task}.getBoundingClientRect();return f.top>=el.firstElementChild.getBoundingClientRect().bottom-1&&f.bottom<=el.lastElementChild.getBoundingClientRect().top+1&&el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1&&Array.from(el.querySelectorAll('button,input')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1;});})()`;
      await waitFor(client,type+' student keypad and actions fit at the true minimum',fits);
      await setInputByLabel(client,'Ergebnis eingeben',String(expected+1));
      await clickMathText(root,'Prüfen');
      await waitFor(client,type+' wrong answer preserves task and hides solution',`${state}.dataset.mentalMathFeedback==='try_again' && ${task}.dataset.mentalMathQuestion===${q(question)} && !document.querySelector(${q(root+' [data-mental-math-answer]')})`);
      await waitFor(client,type+' retry feedback fits with the keypad',fits);
      await clickSelector(client,root+' [aria-label="Ergebnis löschen"]');
      for(const digit of String(expected))await clickMathText(root,digit);
      await clickMathText(root,'0');
      await clickSelector(client,root+' [aria-label="Letzte Ziffer löschen"]');
      await waitFor(client,type+' touchscreen keypad enters and deletes actual digits',`document.querySelector(${q(root+' input[aria-label="Ergebnis eingeben"]')}).value===${q(String(expected))}`);
      await evaluate(client,`document.querySelector(${q(root+' input')}).focus()`);
      await pressAuditKey('Enter');
      await waitFor(client,type+' keyboard checks the genuine result',`${state}.dataset.mentalMathFeedback==='correct' && Number(document.querySelector(${q(root+' [data-mental-math-answer]')})?.textContent)===${expected}`);
      await auditMenu(type,'Minimieren');
      await openAuditWidget(type,search);
      await waitFor(client,type+' task answer feedback and presentation survive restore',`${state}?.dataset.mentalMathFeedback==='correct' && ${state}.dataset.mentalMathPresentation==='student' && ${task}.dataset.mentalMathQuestion===${q(question)} && document.querySelector(${q(root+' input')}).value===${q(String(expected))}`);
      await waitFor(client,type+' correct feedback fits after restore',fits);
      await sleep(400);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'.png'));
      if(['mathcards','mathchain','multitrainer'].includes(type)){
        await setInputByLabel(client,'Ergebnis eingeben',String(expected+1));
        await waitFor(client,type+' editing a correct answer clears stale success',`${state}.dataset.mentalMathFeedback==='idle'&&!document.querySelector(${q(root+' [data-mental-math-answer]')})`);
        await auditMenu(type,'Widget schließen');await openAuditWidget(type,search);
        await waitFor(client,type+' close preserves exact task and unfinished answer',`${task}.dataset.mentalMathQuestion===${q(question)}&&document.querySelector(${q(root+' input')}).value===${q(String(expected+1))}`);
        await setInputByLabel(client,'Ergebnis eingeben',String(expected));await clickMathText(root,'Prüfen');
        await waitFor(client,type+' repaired answer is checked again',`${state}.dataset.mentalMathFeedback==='correct'`);
      }
      await clickMathText(root,'Weiter');
      await waitFor(client,type+' continue clears input feedback and answer',`${state}.dataset.mentalMathFeedback==='idle' && document.querySelector(${q(root+' input')}).value==='' && !document.querySelector(${q(root+' [data-mental-math-answer]')})`);
      // Every alias must also retain settings without changing the current task.
      const nextQuestion=await evaluate(client,`${task}.dataset.mentalMathQuestion`);
      await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
      const setting=mode==='flash'?(type==='mathcards'?'ZR1000':'ZR20'):mode==='tables'?'? × 4 = 24':'5';
      if(!await evaluate(client,`Array.from(document.querySelectorAll(${q(mathDialog+' button')})).some(b=>b.textContent.trim()===${q(setting)}&&b.getAttribute('aria-pressed')==='true')`))throw new Error(type+' loses its selected setting.');
      await clickSelector(client,mathDialog+' [aria-label="Kopfrechnen-Einstellungen schließen"]');
      await waitFor(client,type+' closing settings does not generate a new task',`!document.querySelector(${q(mathDialog)}) && ${task}.dataset.mentalMathQuestion===${q(nextQuestion)}`);
      if(mode==='tables') {
        for(const variant of ['24 ÷ 6 = ?','6 × 4 = ?']){
          await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
          await clickMathText(mathDialog,variant);
          await clickSelector(client,mathDialog+' [aria-label="Kopfrechnen-Einstellungen schließen"]');
          const answer=calculateMathQuestion(await evaluate(client,`${task}.dataset.mentalMathQuestion`));
          await setInputByLabel(client,'Ergebnis eingeben',String(answer));
          await clickMathText(root,'Prüfen');
          await waitFor(client,'table variant '+variant+' checks actual arithmetic',`${state}.dataset.mentalMathFeedback==='correct' && Number(document.querySelector(${q(root+' [data-mental-math-answer]')})?.textContent)===${answer}`);
        }
      }
      await auditMenu(type,'Widget schließen');
    }
    await openAuditWidget('sorting','Zahlensortierer');
    const sortingFrame='[data-widget-type="sorting"]',sortingRoot=sortingFrame+' [aria-label="Zahlensortierer"]';
    const sortingNumbers=`Array.from(document.querySelectorAll(${q(sortingRoot+' button[aria-label$=" wählen"]')})).map(b=>Number(b.textContent.trim().replace(',','.')))`;
    const sortingResult=`Array.from(document.querySelectorAll(${q(sortingRoot+' [aria-label="Bereits richtig sortierte Zahlen"] span')})).map(el=>el.textContent.trim())`;
    const sortingStatus=`document.querySelector(${q(sortingRoot+' [role="status"]')}).textContent`;
    await auditWidgetMinimum('sorting');
    await clickSelector(client,sortingFrame+' button[aria-label$="Einstellungen öffnen"]');
    await clickMathText(sortingRoot,'7 Zahlen');
    await clickMathText(sortingRoot,'Bestätigungston an');
    await clickMathText(sortingRoot,'Zahlenraum 1000');
    await clickMathText(sortingRoot,'Fertig');
    for(const [range,direction] of [['Zahlenraum 1000','asc'],['Dezimalzahlen 0–10','asc'],['Negative Zahlen −50 bis 50','desc']]){
      if(range!=='Zahlenraum 1000'){
        await clickSelector(client,sortingFrame+' button[aria-label$="Einstellungen öffnen"]');
        await clickMathText(sortingRoot,range);
        await clickMathText(sortingRoot,direction==='asc'?'Klein → groß':'Groß → klein');
        await clickMathText(sortingRoot,'Fertig');
      }
      await waitFor(client,'seven sorting numbers fit natively without inner scrolling',`(() => {const root=document.querySelector(${q(sortingRoot)}),r=root.getBoundingClientRect();return (${sortingNumbers}).length===7&&root.scrollWidth<=root.clientWidth+1&&root.scrollHeight<=root.clientHeight+1&&Array.from(root.querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left&&t.right<=r.right+1&&t.top>=r.top&&t.bottom<=r.bottom+1;});})()`);
      const numbers=await evaluate(client,sortingNumbers),ordered=[...numbers].sort((a,b)=>direction==='asc'?a-b:b-a);
      if(new Set(numbers).size!==7)throw new Error('Sorting task contains duplicates.');
      const numberSelector=n=>sortingRoot+' [aria-label='+q(String(n).replace('.',',')+' wählen')+']';
      await clickSelector(client,numberSelector(ordered.at(-1)));
      await waitFor(client,'wrong sorting choice leaves every result slot empty',`(${sortingStatus}).includes(${q(direction==='asc'?'zu groß':'zu klein')}) && (${sortingResult}).every(text=>text==='·')`);
      await clickSelector(client,numberSelector(ordered[0]));
      await auditMenu('sorting','Minimieren');
      await openAuditWidget('sorting','Zahlensortierer');
      await waitFor(client,'sorting numbers and first correct step survive restore',`JSON.stringify(${sortingNumbers})===${q(JSON.stringify(numbers))} && (${sortingResult})[0]===${q(String(ordered[0]).replace('.',','))}`);
      for(const number of ordered.slice(1))await clickSelector(client,numberSelector(number));
      await waitFor(client,'sorting completes the genuine '+direction+' order',`(${sortingStatus}).includes('Geschafft!') && JSON.stringify(${sortingResult})===${q(JSON.stringify(ordered.map(n=>String(n).replace('.',','))))} && Array.from(document.querySelectorAll(${q(sortingRoot+' button[aria-label$=" wählen"]')})).every(b=>b.disabled)`);
      await sleep(400);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-sorting-'+direction+(range.includes('Dezimal')?'-decimal':'')+'.png'));
      await clickMathText(sortingRoot,'Neue Aufgabe');
      await waitFor(client,'new sorting task clears results and re-enables seven choices',`(${sortingResult}).every(text=>text==='·') && Array.from(document.querySelectorAll(${q(sortingRoot+' button[aria-label$=" wählen"]')})).every(b=>!b.disabled)`);
    }
    await clickSelector(client,sortingFrame+' button[aria-label$="Einstellungen öffnen"]');
    for(const label of ['7 Zahlen','Groß → klein','Negative Zahlen −50 bis 50'])if(!await evaluate(client,`Array.from(document.querySelectorAll(${q(sortingRoot+' button')})).some(b=>b.textContent.trim()===${q(label)}&&b.getAttribute('aria-pressed')==='true')`))throw new Error('Sorting loses setting '+label);
    if(!await evaluate(client,`Array.from(document.querySelectorAll(${q(sortingRoot+' button')})).some(b=>b.textContent.trim()==='Bestätigungston aus'&&b.getAttribute('aria-pressed')==='false')`))throw new Error('Sorting loses disabled audio setting.');
    await clickMathText(sortingRoot,'Fertig');
    await auditMenu('sorting','Widget schließen');
    console.log('✓ Five math widgets: independently calculated answers, wrong/correct input, real keypad and keyboard, native minimum layouts/settings, restore and continue; sorting seven integers/decimals/negative numbers in both directions.');

    // Five German widgets: edit real lists/tasks, then exercise their actual lesson workflows.
    const languageFits = root => `(() => {const el=document.querySelector(${q(root)}),r=el.getBoundingClientRect();return el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1&&Array.from(el.querySelectorAll('button,input,[role="button"],[data-abc-word]')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1&&(b.disabled||b.contains(document.elementFromPoint(t.x+t.width/2,t.y+t.height/2)));});})()`;
    const listDialog='dialog[open][aria-label="Lernwortliste verwalten"]';
    for(const [type,search,initialMode] of [['vocabulary','Lernwörter-Studio','cards'],['spellingdetective','Rechtschreib-Detektiv','spelling'],['abcorder','ABC-Sortierer','alphabet']]){
      await openAuditWidget(type,search);
      const frame='[data-widget-type="'+type+'"]',root=frame+' [data-learning-word-mode]',state=`document.querySelector(${q(root)})`;
      await waitFor(client,type+' opens the right learning mode',`${state}?.dataset.learningWordMode===${q(initialMode)}`);
      await auditWidgetMinimum(type);
      await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client,type+' opens the native list editor',`Boolean(document.querySelector(${q(listDialog)}))`);
      // Only seeded CI data is changed. Replace the sample words with a known teacher list.
      await evaluate(client,`(() => {const dialog=document.querySelector(${q(listDialog)});for(const b of Array.from(dialog.querySelectorAll('button[aria-label$=" löschen"]')))b.click();})()`);
      await waitFor(client,type+' deletes the sample word list',`document.querySelectorAll(${q(listDialog+' [data-managed-word]')}).length===0`);
      await clickMathText(listDialog,'Import (Liste / Komma)');
      const words=['Sommer','Apfel','Zebra','Biene','Hase','Katze','Wasser'];
      await setInputByLabel(client,'Lernwörter importieren',words.concat('Sommer').join('\n'));
      await clickMathText(listDialog,'Wörter importieren');
      await waitFor(client,type+' imports seven words and skips a duplicate',`document.querySelectorAll(${q(listDialog+' [data-managed-word]')}).length===7 && document.querySelector(${q(listDialog)}).textContent.includes('Dublette')`);
      await clickSelector(client,listDialog+' [aria-label="Wort Zebra bearbeiten"]');
      await setInputByLabel(client,'Lernwort bearbeiten','Ziege');
      await clickSelector(client,listDialog+' [aria-label="Wortänderung speichern"]');
      await waitFor(client,type+' edits the real word rather than adding another',`document.querySelectorAll(${q(listDialog+' [data-managed-word]')}).length===7 && Boolean(document.querySelector(${q(listDialog+' [data-managed-word="Ziege"]')})) && !document.querySelector(${q(listDialog+' [data-managed-word="Zebra"]')})`);
      await clickSelector(client,listDialog+' [aria-label="Wort Ziege löschen"]');
      await setInputByLabel(client,'Neues Lernwort','Blume');
      await clickMathText(listDialog,'Hinzufügen');
      await waitFor(client,type+' adds a single replacement word',`document.querySelectorAll(${q(listDialog+' [data-managed-word]')}).length===7 && Boolean(document.querySelector(${q(listDialog+' [data-managed-word="Blume"]')}))`);
      await pressAuditKey('Escape');
      await waitFor(client,type+' closes list editor with focus on its gear',`!document.querySelector(${q(listDialog)}) && document.activeElement?.matches(${q(frame+' .cockpit-widget-settings-trigger')})`);
      await clickSelector(client,root+' #mode-btn-cards');
      await waitFor(client,type+' shows the first actual teacher word',`document.querySelector(${q(root+' [data-learning-word-visible]')})?.textContent.trim()==='Sommer' && ${state}.dataset.learningWordCount==='7'`);
      await waitFor(client,type+' card controls fit at the dragged minimum',languageFits(root));
      await evaluate(client,`document.querySelector(${q(root+' [role="button"]')}).focus()`);
      await pressAuditKey(' ','Space');
      await waitFor(client,type+' Space covers the card exactly once',`${state}.dataset.learningWordCovered==='true' && !document.querySelector(${q(root+' [data-learning-word-visible]')})`);
      await pressAuditKey(' ','Space');
      await waitFor(client,type+' Space reveals the same card',`${state}.dataset.learningWordCovered==='false' && document.querySelector(${q(root+' [data-learning-word-visible]')})?.textContent.trim()==='Sommer'`);
      await evaluate(client,`${state}.focus()`);
      await pressAuditKey('ArrowRight');
      await waitFor(client,type+' keyboard advances exactly one word',`${state}.dataset.learningWordIndex==='1' && document.querySelector(${q(root+' [data-learning-word-visible]')})?.textContent.trim()==='Apfel'`);
      await clickSelector(client,root+' #cards-btn-prev');
      await clickSelector(client,root+' #cards-btn-prev');
      await waitFor(client,type+' previous wraps to the last teacher word',`${state}.dataset.learningWordIndex==='6' && document.querySelector(${q(root+' [data-learning-word-visible]')})?.textContent.trim()==='Blume'`);
      await clickSelector(client,root+' #cards-btn-next');
      await clickSelector(client,root+' #mode-btn-spelling');
      await clickMathText(root,'Doppel-Konsonant');
      await clickSelector(client,root+' [aria-label="Buchstabe 3: m"]');
      await clickSelector(client,root+' [aria-label="Buchstabe 4: m"]');
      await waitFor(client,type+' marks both actual double consonants',`document.querySelectorAll(${q(root+' [data-word-highlight="doppelkonsonant"]')}).length===2`);
      await waitFor(client,type+' spelling letters categories and marked range all fit',languageFits(root));
      await auditMenu(type,'Minimieren');
      await openAuditWidget(type,search);
      await waitFor(client,type+' spelling word list and highlights survive restore',`${state}?.dataset.learningWordMode==='spelling' && ${state}.dataset.learningWordCount==='7' && document.querySelectorAll(${q(root+' [data-word-highlight="doppelkonsonant"]')}).length===2`);
      await waitFor(client,type+' spelling controls fit after restore',languageFits(root));
      await sleep(400);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'-spelling.png'));
      await clickSelector(client,root+' #mode-btn-alphabet');
      await waitFor(client,type+' ABC list has multiple native pages',`!document.querySelector(${q(root+' [aria-label="Nächste ABC-Seite"]')}).disabled`);
      await clickSelector(client,root+' [aria-label="Wort Apfel nach oben verschieben"]');
      await waitFor(client,type+' ABC move changes the genuine word order',`document.querySelector(${q(root+' [data-abc-word]')})?.dataset.abcWord==='Apfel'`);
      await clickMathText(root,'Automatisch sortieren (de-AT)');
      const expectedWords=['Sommer','Apfel','Biene','Hase','Katze','Wasser','Blume'].sort((a,b)=>a.localeCompare(b,'de-AT'));
      const allWords=[];
      for(let page=0;page<10;page++){
        await waitFor(client,type+' ABC page '+page+' fits without a scroll pane',languageFits(root));
        allWords.push(...await evaluate(client,`Array.from(document.querySelectorAll(${q(root+' [data-abc-word]')})).map(el=>el.dataset.abcWord)`));
        if(await evaluate(client,`document.querySelector(${q(root+' [aria-label="Nächste ABC-Seite"]')}).disabled`))break;
        await clickSelector(client,root+' [aria-label="Nächste ABC-Seite"]');
      }
      if(JSON.stringify(allWords)!==JSON.stringify(expectedWords))throw new Error(type+' ABC pages lose or misorder teacher words: '+JSON.stringify(allWords));
      await waitFor(client,type+' last ABC word cannot move down',`document.querySelector(${q(root+' [aria-label="Wort Wasser nach unten verschieben"]')}).disabled`);
      await sleep(400);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'-abc.png'));
      await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client,type+' word editor retains the actual seven-word list',`document.querySelectorAll(${q(listDialog+' [data-managed-word]')}).length===7`);
      await clickSelector(client,listDialog+' [aria-label="Lernwortliste schließen"]');
      await auditMenu(type,'Widget schließen');
    }
    const workshopDialog='dialog[open][aria-label="Wörter und Sätze bearbeiten"]';
    for(const [type,search,label,mode,target,parts] of [
      ['wortsatzwerkstatt','wortsatzwerkstatt','Wort- & Satzwerkstatt','word','SOMMER',['SOM','MER']],
      ['wordbuilder','Wort-Baukasten','Wort-Baukasten','word','SOMMER',['SOM','MER']],
      ['scrambler','scrambler','Wort- & Satzwerkstatt','sentence','Wir lesen heute im Garten.',['Wir','lesen','heute','im','Garten.']],
      ['compoundsplit','Zusammengesetzte Wörter','Zusammengesetzte Wörter','compound','Schultasche',['Schul','tasche']],
      ['sentencebuilding','Satzbau','Satzbau','sentence','Wir lesen heute im Garten.',['Wir','lesen','heute','im','Garten.']],
    ]){
      await openAuditWidget(type,search,label);
      const frame='[data-widget-type="'+type+'"]',root=frame+' [data-language-workshop-mode]',state=`document.querySelector(${q(root)})`;
      if (type === 'wortsatzwerkstatt' && await evaluate(client, `Boolean(document.querySelector(${q(frame+' [data-reading-mode]')}))`)) {
        await clickMathText(frame, 'Alle Übungen');
      }
      const cards=`Array.from(document.querySelectorAll(${q(root+' button[id^="card-item-"]')})).map(b=>b.querySelector('span').textContent)`;
      await waitFor(client,type+' starts its migrated task mode',`${state}?.dataset.languageWorkshopMode===${q(mode)}`);
      await auditWidgetMinimum(type);
      await clickSelector(client,frame+' button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client,type+' gear opens its native task editor',`Boolean(document.querySelector(${q(workshopDialog)}))`);
      if(mode==='word'){
        await setInputByLabel(client,'Zielwort',target);
        await setInputByLabel(client,'Wortbausteine','SON-MER');
        await clickMathText(workshopDialog,'Hinzufügen');
        await waitFor(client,'impossible word parts are rejected in the real editor',`document.querySelector(${q(workshopDialog+' [role="alert"]')})?.textContent.includes('genau das Zielwort')`);
        await setInputByLabel(client,'Wortbausteine',parts.join('|'));
      }else if(mode==='compound'){
        await setInputByLabel(client,'Zusammengesetztes Wort',target);
        await setInputByLabel(client,'Wortbestandteile','Schuh|tasche');
        await clickMathText(workshopDialog,'Hinzufügen');
        await waitFor(client,'impossible compound parts are rejected in the real editor',`document.querySelector(${q(workshopDialog+' [role="alert"]')})?.textContent.includes('zusammengesetzte Wort')`);
        await setInputByLabel(client,'Wortbestandteile',parts.join('|'));
      }else await setInputByLabel(client,'Vollständiger Satz',target);
      await clickMathText(workshopDialog,'Hinzufügen');
      await waitFor(client,type+' accepts the corrected teacher task',`!document.querySelector(${q(workshopDialog+' [role="alert"]')}) && Array.from(document.querySelectorAll(${q(workshopDialog+' input')})).every(input=>input.value==='')`);
      await pressAuditKey('Escape');
      await waitFor(client,type+' Escape closes editor and returns gear focus',`!document.querySelector(${q(workshopDialog)}) && document.activeElement?.matches(${q(frame+' .cockpit-widget-settings-trigger')})`);
      await clickSelector(client,root+' #btn-prev-task'); // Wrap from the first preset to the new teacher task.
      await waitFor(client,type+' actual cards contain the teacher task',`JSON.stringify((${cards}).slice().sort())===${q(JSON.stringify(parts.slice().sort()))}`);
      const orderCards=async desired=>{
        for(let destination=0;destination<desired.length;destination++){
          let values=await evaluate(client,cards),position=values.indexOf(desired[destination],destination);
          if(position<0)throw new Error('Teacher card missing: '+desired[destination]);
          if(position===destination)continue;
          await clickSelector(client,root+' #card-item-'+position);
          while(position>destination){await clickSelector(client,root+' #btn-move-left');position--;}
        }
      };
      await orderCards(parts.slice().reverse());
      await clickSelector(client,root+' #btn-check');
      await waitFor(client,type+' wrong real arrangement is not accepted',`Boolean(document.querySelector(${q(root+' #feedback-incorrect')}))`);
      await waitFor(client,type+' wrong arrangement and all controls fit at minimum',languageFits(root));
      await orderCards(parts);
      await clickSelector(client,root+' #btn-check');
      await waitFor(client,type+' manually ordered teacher task checks correctly',`Boolean(document.querySelector(${q(root+' #feedback-correct')})) && JSON.stringify(${cards})===${q(JSON.stringify(parts))}`);
      // Genuine local keyboard move must not be intercepted by another widget.
      await clickSelector(client,root+' #card-item-1');
      await evaluate(client,`${state}.focus()`);
      await pressAuditKey('ArrowLeft');
      await waitFor(client,type+' focused keyboard moves the selected card once',`(${cards})[0]===${q(parts[1])}`);
      await clickSelector(client,root+' #btn-show-solution');
      await waitFor(client,type+' visible solution restores the genuine teacher order',`JSON.stringify(${cards})===${q(JSON.stringify(parts))} && Boolean(document.querySelector(${q(root+' #feedback-correct')}))`);
      if(mode==='word')await clickSelector(client,root+' #btn-toggle-cover');
      if(mode==='compound')await clickSelector(client,root+' #btn-toggle-compound-split');
      await auditMenu(type,'Minimieren');
      await openAuditWidget(type,search,label);
      await waitFor(client,type+' task mode cards and success survive restore',`${state}?.dataset.languageWorkshopMode===${q(mode)} && JSON.stringify(${cards})===${q(JSON.stringify(parts))} && Boolean(document.querySelector(${q(root+' #feedback-correct')}))`);
      if(mode==='word'&&!await evaluate(client,`document.querySelector(${q(root+' #btn-toggle-cover')}).textContent.includes('Aufdecken')`))throw new Error('Word cover state is lost.');
      if(mode==='compound'&&!await evaluate(client,`document.querySelector(${q(root+' #btn-toggle-compound-split')}).textContent.includes('Zusammenfügen')`))throw new Error('Compound separation state is lost.');
      await waitFor(client,type+' solution and controls fit after restore',languageFits(root));
      await auditMenu(type,'Widget schließen');await openAuditWidget(type,search,label);await waitFor(client,type+' actual success survives complete close',`${state}?.dataset.languageWorkshopMode===${q(mode)} && JSON.stringify(${cards})===${q(JSON.stringify(parts))} && Boolean(document.querySelector(${q(root+' #feedback-correct')}))`);
      await sleep(400);
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'.png'));
      await clickSelector(client,root+' #btn-next-task');
      await waitFor(client,type+' next task clears previous feedback',`!document.querySelector(${q(root+' #feedback-correct')}) && !document.querySelector(${q(root+' #feedback-incorrect')})`);
      await auditMenu(type,'Widget schließen');
    }
    console.log('✓ Five German widgets: native editors/gear/focus, seven teacher words with import/edit/delete, card Space and navigation, spelling ranges, complete ABC pages, real word/sentence/compound tasks, wrong/correct order, keyboard/solution and restore at exact minimum sizes.');

    // Five further German widgets: solve the visible game, rather than seeding lifecycle answers.
    const wordplayScreens = async type => { await waitFor(client,type+' all native lesson controls fit',languageFits('[data-widget-type="'+type+'"] [data-wordplay-root]')); await sleep(400);await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'.png')); };
    await openAuditWidget('wordchain','Wortketten-Spiel');
    await auditWidgetMinimum('wordchain');
    const chainRoot='[data-widget-type="wordchain"] [data-wordchain-count]';
    await evaluate(client,`document.querySelector(${q(chainRoot)}).dataset.wordplayRoot=''`);
    await setInputByLabel(client,'Nächstes Kettenwort','Maus');
    await clickMathText(chainRoot,'Senden');
    await waitFor(client,'wordchain rejects an incorrect first letter',`document.querySelector(${q(chainRoot+' [role="status"]')})?.textContent.includes("'R'") && document.querySelector(${q(chainRoot)}).dataset.wordchainCount==='4'`);
    await clickMathText(chainRoot,'💡 Tipp');
    await waitFor(client,'wordchain offers real R word hints',`Array.from(document.querySelectorAll(${q(chainRoot+' button')})).some(b=>b.textContent.trim().startsWith('Robbe')||b.textContent.trim().startsWith('Rakete')||b.textContent.trim().startsWith('Regen')||b.textContent.trim().startsWith('Ring')||b.textContent.trim().startsWith('Rad'))`);
    const appended=['Robbe','Ente','Eis','Sonne','Erde','Eimer','Rad','Dach','Hund','Dino','Opa','Ast','Tanne'];
    for(const word of appended){await setInputByLabel(client,'Nächstes Kettenwort',word);await clickMathText(chainRoot,'Senden');}
    await waitFor(client,'wordchain stores seventeen actual chain words',`document.querySelector(${q(chainRoot)}).dataset.wordchainCount==='17'`);
    await setInputByLabel(client,'Nächstes Kettenwort','Esel');await clickMathText(chainRoot,'Senden');
    await waitFor(client,'wordchain rejects a duplicate',`document.querySelector(${q(chainRoot+' [role="status"]')})?.textContent.includes('bereits verwendet') && document.querySelector(${q(chainRoot)}).dataset.wordchainCount==='17'`);
    await clickMathText(chainRoot,'Zurück ⬅️');
    await waitFor(client,'wordchain removes precisely its last word',`document.querySelector(${q(chainRoot)}).dataset.wordchainCount==='16' && document.querySelector(${q(chainRoot)}).dataset.wordchainLetter==='T'`);
    while(!await evaluate(client,`document.querySelector(${q(chainRoot+' [aria-label="Vorherige Kettenseite"]')}).disabled`))await clickSelector(client,chainRoot+' [aria-label="Vorherige Kettenseite"]');
    const chainWords=[];
    for(let page=0;page<10;page++){await waitFor(client,'wordchain page '+page+' remains readable',languageFits(chainRoot));chainWords.push(...await evaluate(client,`Array.from(document.querySelectorAll(${q(chainRoot+' [data-chain-word]')})).map(b=>b.dataset.chainWord)`));if(await evaluate(client,`document.querySelector(${q(chainRoot+' [aria-label="Nächste Kettenseite"]')}).disabled`))break;await clickSelector(client,chainRoot+' [aria-label="Nächste Kettenseite"]');}
    if(JSON.stringify(chainWords)!==JSON.stringify(['Esel','Löwe','Elefant','Tiger',...appended.slice(0,-1)]))throw Error('Wortketten pages lost real words');
    await setInputByLabel(client,'Nächstes Kettenwort','Tanne');
    await auditMenu('wordchain','Minimieren');await openAuditWidget('wordchain','Wortketten-Spiel');
    await waitFor(client,'wordchain restores chain and draft',`document.querySelector(${q(chainRoot)}).dataset.wordchainCount==='16' && document.querySelector(${q(chainRoot+' input')}).value==='Tanne'`);
    await evaluate(client,`document.querySelector(${q(chainRoot)}).dataset.wordplayRoot=''`);await wordplayScreens('wordchain');await auditMenu('wordchain','Widget schließen');

    await openAuditWidget('wordgrid','Buchstaben-Suchgitter');await auditWidgetMinimum('wordgrid');
    const gridRoot='[data-widget-type="wordgrid"] [data-wordgrid-difficulty]';
    for(const [difficulty,label,count,size] of [['easy','Leicht (5×5)',3,5],['medium','Mittel (6×6)',4,6],['hard','Schwer (9×9)',5,9]]){
      await clickMathText(gridRoot,label);
      await waitFor(client,'wordgrid '+difficulty+' has the expected genuine grid',`document.querySelectorAll(${q(gridRoot+' [data-grid-cell]')}).length===${size*size} && document.querySelector(${q(gridRoot)}).dataset.wordgridDifficulty===${q(difficulty)}`);
      await clickSelector(client,gridRoot+' [data-grid-cell="0-0"]');
      await evaluate(client,`Array.from(document.querySelectorAll(${q(gridRoot+' button')})).find(b=>b.textContent.startsWith('Wort prüfen')).click()`);
      await waitFor(client,'wordgrid rejects a single unrelated letter',`document.querySelector(${q(gridRoot)}).dataset.wordgridStars==='0' && document.querySelector(${q(gridRoot+' [role="status"]')}).textContent.includes('Kein passendes Wort')`);
      const targets=await evaluate(client,`Array.from(document.querySelectorAll(${q(gridRoot+' [data-grid-target]')})).map(b=>b.dataset.gridTarget)`);
      if(targets.length!==count)throw Error('Unexpected target count');
      for(const word of targets){
        const path=await evaluate(client,`(() => {const cells=Array.from(document.querySelectorAll(${q(gridRoot+' [data-grid-cell]')})),map=new Map(cells.map(b=>[b.dataset.gridCell,b.textContent.trim()]));for(let r=0;r<${size};r++)for(let c=0;c<${size};c++)for(const [dr,dc] of [[0,1],[1,0]]){const keys=Array.from({length:${word.length}},(_,i)=>(r+i*dr)+'-'+(c+i*dc));if(keys.map(k=>map.get(k)||'').join('')===${q(word)})return keys;}return null;})()`);
        if(!path)throw Error('Impossible requested word: '+word);
        for(const key of path)await clickSelector(client,gridRoot+' [data-grid-cell="'+key+'"]');
        await evaluate(client,`Array.from(document.querySelectorAll(${q(gridRoot+' button')})).find(b=>b.textContent.startsWith('Wort prüfen')).click()`);
        await waitFor(client,'wordgrid actually accepts '+word,`document.querySelector(${q(gridRoot+' [data-grid-target="'+word+'"]')}).dataset.gridFound==='true'`);
      }
      await waitFor(client,'wordgrid '+difficulty+' completes all requested words',`document.querySelector(${q(gridRoot)}).dataset.wordgridStars===${q(String(count))} && document.querySelector(${q(gridRoot+' [role="status"]')}).textContent.includes('alle Wörter')`);
      await waitFor(client,'wordgrid '+difficulty+' all letters and controls fit',languageFits(gridRoot));
    }
    const gridSnapshot=await evaluate(client,`Array.from(document.querySelectorAll(${q(gridRoot+' [data-grid-cell]')})).map(b=>b.textContent).join('')`);
    await auditMenu('wordgrid','Minimieren');await openAuditWidget('wordgrid','Buchstaben-Suchgitter');
    await waitFor(client,'wordgrid restores the exact solved hard grid and stars',`document.querySelector(${q(gridRoot)}).dataset.wordgridDifficulty==='hard' && document.querySelector(${q(gridRoot)}).dataset.wordgridStars==='5' && Array.from(document.querySelectorAll(${q(gridRoot+' [data-grid-cell]')})).map(b=>b.textContent).join('')===${q(gridSnapshot)}`);
    await evaluate(client,`document.querySelector(${q(gridRoot)}).dataset.wordplayRoot=''`);await wordplayScreens('wordgrid');await auditMenu('wordgrid','Widget schließen');

    await openAuditWidget('wordscramble','Wort-Salat');await auditWidgetMinimum('wordscramble');
    const saladRoot='[data-widget-type="wordscramble"] [data-wordscramble-difficulty]';
    await clickMathText(saladRoot,'Experte');
    await waitFor(client,'word salad expert loads its eleven-letter first task',`document.querySelector(${q(saladRoot)}).dataset.wordscrambleDifficulty==='expert' && document.querySelectorAll(${q(saladRoot+' [data-scramble-letter]')}).length===11`);
    const chooseSaladLetter=async char=>{await evaluate(client,`Array.from(document.querySelectorAll(${q(saladRoot+' [data-scramble-letter]')})).find(b=>!b.disabled&&b.textContent.trim()===${q(char)}).click()`);};
    await chooseSaladLetter('A');await chooseSaladLetter('H');
    await waitFor(client,'word salad does not accept a wrong prefix',`document.querySelector(${q(saladRoot)}).dataset.wordscrambleSolved==='false' && document.querySelector(${q(saladRoot)}).dataset.wordscrambleScore==='0'`);
    await clickMathText(saladRoot,'Tipp 💡');
    await waitFor(client,'word salad hint reuses a misplaced selected letter',`Array.from(document.querySelectorAll(${q(saladRoot+' [data-scramble-slot]')})).map(b=>b.textContent.trim()).join('')==='H'`);
    await clickMathText(saladRoot,'Tipp 💡');
    await waitFor(client,'word salad second hint adds the next real letter',`Array.from(document.querySelectorAll(${q(saladRoot+' [data-scramble-slot]')})).map(b=>b.textContent.trim()).join('')==='HA'`);
    for(const char of 'USAUFGABE')await chooseSaladLetter(char);
    await waitFor(client,'word salad scores the real solved expert word exactly once',`document.querySelector(${q(saladRoot)}).dataset.wordscrambleSolved==='true' && document.querySelector(${q(saladRoot)}).dataset.wordscrambleScore==='1'`);
    await auditMenu('wordscramble','Minimieren');await openAuditWidget('wordscramble','Wort-Salat');
    await waitFor(client,'word salad restores solution without scoring it twice',`document.querySelector(${q(saladRoot)}).dataset.wordscrambleSolved==='true' && document.querySelector(${q(saladRoot)}).dataset.wordscrambleScore==='1'`);
    await evaluate(client,`document.querySelector(${q(saladRoot)}).dataset.wordplayRoot=''`);await wordplayScreens('wordscramble');
    await clickMathText(saladRoot,'Nächstes Wort ➔');await waitFor(client,'word salad next task clears the previous answer',`document.querySelector(${q(saladRoot)}).dataset.wordscrambleIndex==='1' && document.querySelector(${q(saladRoot)}).dataset.wordscrambleSolved==='false'`);await auditMenu('wordscramble','Widget schließen');

    await openAuditWidget('secretcode','Geheimsprachen-Box');await auditWidgetMinimum('secretcode');
    const codeRoot='[data-widget-type="secretcode"] [data-secretcode-method]';
    await setInputByLabel(client,'Klartext','XYZ ABC!');await setInputByLabel(client,'Caesar-Verschiebung','10');
    await waitFor(client,'Caesar encryption wraps Z to A correctly',`document.querySelector(${q(codeRoot+' output')}).textContent.trim()==='HIJ KLM!'`);
    await clickMathText(codeRoot,'ROT13');
    await waitFor(client,'ROT13 displays the independently calculated code',`document.querySelector(${q(codeRoot+' output')}).textContent.trim()==='KLM NOP!'`);
    await setInputByLabel(client,'Klartext','KLM NOP!');await waitFor(client,'ROT13 decrypts the same message',`document.querySelector(${q(codeRoot+' output')}).textContent.trim()==='XYZ ABC!'`);
    await auditMenu('secretcode','Minimieren');await openAuditWidget('secretcode','Geheimsprachen-Box');
    await waitFor(client,'secret code restores method text and encoded result',`document.querySelector(${q(codeRoot)}).dataset.secretcodeMethod==='rot13' && document.querySelector(${q(codeRoot+' input')}).value==='KLM NOP!' && document.querySelector(${q(codeRoot+' output')}).textContent.trim()==='XYZ ABC!'`);
    await evaluate(client,`document.querySelector(${q(codeRoot)}).dataset.wordplayRoot=''`);await wordplayScreens('secretcode');await auditMenu('secretcode','Widget schließen');

    await openAuditWidget('storyemojis','Story-Emojis');await auditWidgetMinimum('storyemojis');
    const storyRoot='[data-widget-type="storyemojis"] [id^="storyemojis-widget-"]',storyDialog='dialog[open][aria-label="Story-Emojis Einstellungen"]';
    await clickSelector(client,'[data-widget-type="storyemojis"] .cockpit-widget-settings-trigger');
    await waitFor(client,'Story Emojis gear opens the native editor',`Boolean(document.querySelector(${q(storyDialog)}))`);
    await clickSelector(client,storyDialog+' #storyemojis-popover-count-6');
    await setInputByLabel(client,'Oder eigener Arbeitsauftrag:','Erzähle eine Geschichte über Freundschaft.');await clickMathText(storyDialog,'Setzen');
    await clickSelector(client,storyDialog+' #storyemojis-toggle-labels-btn');
    await pressAuditKey('Escape');
    await waitFor(client,'Story Emojis editor closes and returns gear focus',`!document.querySelector(${q(storyDialog)}) && document.activeElement?.matches('[data-widget-type="storyemojis"] .cockpit-widget-settings-trigger')`);
    await waitFor(client,'Story Emojis displays six impulses and the teacher prompt',`document.querySelectorAll(${q(storyRoot+' [data-story-emoji-id]')}).length===6 && document.querySelector(${q(storyRoot)}).textContent.includes('Erzähle eine Geschichte über Freundschaft.')`);
    const firstStoryId=await evaluate(client,`document.querySelector(${q(storyRoot+' #storyemojis-card-0')}).dataset.storyEmojiId`);
    await clickSelector(client,storyRoot+' #storyemojis-lock-toggle-0');await clickSelector(client,storyRoot+' #storyemojis-roll-new-button');
    await waitFor(client,'Story Emojis locked picture survives a new story',`document.querySelector(${q(storyRoot+' #storyemojis-card-0')}).dataset.storyEmojiId===${q(firstStoryId)} && document.querySelector(${q(storyRoot+' #storyemojis-card-0')}).dataset.storyLocked==='true'`);
    await clickSelector(client,storyRoot+' #storyemojis-move-right-0');
    await waitFor(client,'Story Emojis moves the real locked picture one position',`document.querySelector(${q(storyRoot+' #storyemojis-card-1')}).dataset.storyEmojiId===${q(firstStoryId)} && document.querySelector(${q(storyRoot+' #storyemojis-card-1')}).dataset.storyLocked==='true'`);
    const secondStoryId=await evaluate(client,`document.querySelector(${q(storyRoot+' #storyemojis-card-0')}).dataset.storyEmojiId`);
    await clickSelector(client,storyRoot+' #storyemojis-reroll-item-0');
    await waitFor(client,'Story Emojis replaces only the requested unlocked picture',`document.querySelector(${q(storyRoot+' #storyemojis-card-0')}).dataset.storyEmojiId!==${q(secondStoryId)} && document.querySelector(${q(storyRoot+' #storyemojis-card-1')}).dataset.storyEmojiId===${q(firstStoryId)}`);
    const storySnapshot=await evaluate(client,`Array.from(document.querySelectorAll(${q(storyRoot+' [data-story-emoji-id]')})).map(b=>[b.dataset.storyEmojiId,b.dataset.storyLocked])`);
    await auditMenu('storyemojis','Minimieren');await openAuditWidget('storyemojis','Story-Emojis');
    await waitFor(client,'Story Emojis restores exact picture order locks and teacher prompt',`JSON.stringify(Array.from(document.querySelectorAll(${q(storyRoot+' [data-story-emoji-id]')})).map(b=>[b.dataset.storyEmojiId,b.dataset.storyLocked]))===${q(JSON.stringify(storySnapshot))} && document.querySelector(${q(storyRoot)}).textContent.includes('Erzähle eine Geschichte über Freundschaft.')`);
    await evaluate(client,`document.querySelector(${q(storyRoot)}).dataset.wordplayRoot=''`);await wordplayScreens('storyemojis');await auditMenu('storyemojis','Widget schließen');
    // Next five German catalog entries: aliases above plus three distinct lesson tools.
    await openAuditWidget('wordexplorer','Wort-Analysator');await auditWidgetMinimum('wordexplorer');
    const explorerRoot='[data-widget-type="wordexplorer"] [data-wordplay-root]';
    for(const [word,count,capital] of [['Schule',2,'Ja (Groß)'],['feiern',2,'Nein (Klein)'],['Äpfel',2,'Ja (Groß)'],['',0,'Nein (Klein)']]){
      await setInputByLabel(client,'Wort untersuchen',word);
      await waitFor(client,'word explorer analyzes '+word,`document.querySelector(${q(explorerRoot)}).dataset.wordexplorerWord===${q(word)} && document.querySelector('[aria-label="Silbenzahl korrigieren"]').value===${q(String(count))} && document.querySelector(${q(explorerRoot)}).textContent.includes(${q(capital)})`);
    }
    const longWord='Donaudampfschifffahrtsgesellschaft';
    await setInputByLabel(client,'Wort untersuchen',longWord);
    await setInputByLabel(client,'Silbenzahl korrigieren','9');
    await waitFor(client,'word explorer shows uncertainty and corrected count',`document.querySelector(${q(explorerRoot)}).textContent.includes('Schätzung') && !document.querySelector(${q(explorerRoot)}).textContent.includes('Nomen?') && document.querySelector('[aria-label="Silbenzahl korrigieren"]').value==='9'`);
    await wordplayScreens('wordexplorer');
    await auditMenu('wordexplorer','Minimieren');await openAuditWidget('wordexplorer','Wort-Analysator');
    await waitFor(client,'word explorer restores exact casing and teacher correction',`document.querySelector('[aria-label="Wort untersuchen"]').value===${q(longWord)} && document.querySelector('[aria-label="Silbenzahl korrigieren"]').value==='9'`);
    await auditMenu('wordexplorer','Widget schließen');

    await openAuditWidget('rhymemachine','Reim-Maschine');await auditWidgetMinimum('rhymemachine');
    const rhymeRoot='[data-widget-type="rhymemachine"] [data-wordplay-root]';
    await waitFor(client,'rhyme round is ready',`document.querySelectorAll(${q(rhymeRoot+' [data-rhyme-choice]')}).length===4 && !Array.from(document.querySelectorAll(${q(rhymeRoot+' button')})).find(b=>b.textContent.includes('Drehen!')).disabled`);
    const controlledRandom = async (value,action) => {
      await evaluate(client,`window.klassioAuditRandom=Math.random;Math.random=()=>${value}`);
      try {await action();} finally {await evaluate(client,'Math.random=window.klassioAuditRandom;delete window.klassioAuditRandom');}
    };
    for(const [index,base,right,wrong] of [[0,'Maus','Haus','Katze'],[5,'Hand','Sand','Wolke'],[2,'Katze','Tatze','Mund']]){
      await controlledRandom((index+0.1)/20,async()=>{
        await clickMathText(rhymeRoot,'🎰 Drehen!');
        await waitFor(client,'real rhyme round '+base,`document.querySelector(${q(rhymeRoot)}).dataset.rhymeBase===${q(base)} && document.querySelectorAll(${q(rhymeRoot+' [data-rhyme-choice]')}).length===4 && !Array.from(document.querySelectorAll(${q(rhymeRoot+' button')})).find(b=>b.textContent.includes('Drehen!')).disabled`);
      });
      await clickSelector(client,rhymeRoot+' [data-rhyme-choice="'+wrong+'"]');
      await waitFor(client,'rhyme wrong answer remains correctable',`document.querySelector(${q(rhymeRoot+' [role="status"]')}).textContent.includes('Daneben')`);
      await clickSelector(client,rhymeRoot+' [data-rhyme-choice="'+right+'"]');
      await waitFor(client,'rhyme real answer accepted',`document.querySelector(${q(rhymeRoot+' [role="status"]')}).textContent.includes('Absolut richtig')`);
    }
    const rhymeSnapshot=await evaluate(client,`document.querySelector(${q(rhymeRoot)}).innerText`);
    await wordplayScreens('rhymemachine');await auditMenu('rhymemachine','Minimieren');await openAuditWidget('rhymemachine','Reim-Maschine');
    await sleep(1000);
    await waitFor(client,'rhyme restores exact round choices and solved feedback',`document.querySelector(${q(rhymeRoot)}).innerText===${q(rhymeSnapshot)}`);
    await auditMenu('rhymemachine','Widget schließen');

    await openAuditWidget('punctuationzoo','Satzzeichen-Zoo');await auditWidgetMinimum('punctuationzoo');
    const zooRoot='[data-widget-type="punctuationzoo"] [data-wordplay-root]';
    const zooSentences=['Wohin hüpft der kleine grüne Frosch','Das gestreifte Zebra knabbert an frischem Heu','Lauf schnell weg vor dem hungrigen Löwen'];
    for(const [index,mark] of [[0,'?'],[1,'.'],[2,'!']]){
      const current=await evaluate(client,`document.querySelector(${q(zooRoot)}).dataset.zooSentence`);
      if(current!==zooSentences[index])await controlledRandom((index+0.1)/10,async()=>{
        await clickMathText(zooRoot,'Nächstes Tier 🦒 →');
        await waitFor(client,'real zoo sentence '+index,`document.querySelector(${q(zooRoot)}).dataset.zooSentence===${q(zooSentences[index])}`);
      });
      const wrong=mark==='?'?'.':'?';
      await evaluate(client,`Array.from(document.querySelectorAll(${q(zooRoot+' [data-zoo-choice]')})).find(b=>b.querySelector('span').textContent===${q(wrong)}).click()`);
      await waitFor(client,'zoo keeps cage locked after wrong mark',`document.querySelector(${q(zooRoot)}).dataset.zooLocked==='true' && document.querySelector(${q(zooRoot)}).textContent.includes('Das passt leider nicht')`);
      await evaluate(client,`Array.from(document.querySelectorAll(${q(zooRoot+' [data-zoo-choice]')})).find(b=>b.querySelector('span').textContent===${q(mark)}).click()`);
      await waitFor(client,'zoo accepts '+mark+' once and shows explanation',`document.querySelector(${q(zooRoot)}).dataset.zooLocked==='false' && document.querySelector(${q(zooRoot)}).dataset.zooStreak==='1' && Array.from(document.querySelectorAll(${q(zooRoot+' [data-zoo-choice]')})).every(b=>b.disabled)`);
      await wordplayScreens('punctuationzoo');
    }
    const zooSnapshot=await evaluate(client,`document.querySelector(${q(zooRoot)}).innerText`);
    await auditMenu('punctuationzoo','Minimieren');await openAuditWidget('punctuationzoo','Satzzeichen-Zoo');
    await waitFor(client,'zoo restores solved sentence and explanation',`document.querySelector(${q(zooRoot)}).innerText===${q(zooSnapshot)} && document.querySelector(${q(zooRoot)}).dataset.zooLocked==='false'`);
    await auditMenu('punctuationzoo','Widget schließen');
    console.log('✓ Next five German widgets: actual ABC list and sentence task, corrected word analysis, unambiguous rhymes, all three punctuation types, native minima and saved restore.');
    console.log('✓ Five wordplay widgets: paged real chains/errors/hints/drafts, all grid words solved at every level including 9×9, expert anagram/hint repair/scoring, Caesar wrap and ROT13 roundtrip, six story images/lock/move/reroll/prompt/native gear, exact minimums and restore.');



    // Fourth five-widget language/play block: real actions and preserved rounds.
    await openAuditWidget('dictionary','Bildwörterbuch');await auditWidgetMinimum('dictionary');
    const dictRoot='[data-widget-type="dictionary"] [data-wordplay-root]';
    await clickMathText(dictRoot,'Weiter');
    const dictSnapshot=await evaluate(client,`document.querySelector(${q(dictRoot)}).innerText`);
    await wordplayScreens('dictionary');await auditMenu('dictionary','Minimieren');await openAuditWidget('dictionary','Bildwörterbuch');
    await waitFor(client,'dictionary restores current learning card',`document.querySelector(${q(dictRoot)}).innerText===${q(dictSnapshot)}`);
    await clickMathText(dictRoot,'Zuordnen');
    const dictAnswer=await evaluate(client,`document.querySelector(${q(dictRoot+' [aria-label$=" vorlesen"]')}).getAttribute('aria-label').replace(/ vorlesen$/,'')`);
    await evaluate(client,`Array.from(document.querySelectorAll(${q(dictRoot+' [aria-label^="Bild auswählen:"]')})).find(b=>b.getAttribute('aria-label')!==${q('Bild auswählen: '+dictAnswer)}).click()`);
    await waitFor(client,'dictionary wrong choice can be retried',`document.querySelector(${q(dictRoot+' [role="status"]')}).textContent.includes('noch einmal')`);
    await clickSelector(client,dictRoot+' [aria-label="Bild auswählen: '+dictAnswer+'"]');
    await waitFor(client,'dictionary accepts visible matching picture',`document.querySelector(${q(dictRoot+' [role="status"]')}).textContent.includes('Richtig')`);
    await wordplayScreens('dictionary');await auditMenu('dictionary','Widget schließen');

    await openAuditWidget('patternmaker','Sequenz-Muster-Macher');await auditWidgetMinimum('patternmaker');
    const patternRoot='[data-widget-type="patternmaker"] [data-wordplay-root]';
    await clickMathText(patternRoot,'Leicht');
    await waitFor(client,'pattern shows real alternating colors',`document.querySelector(${q(patternRoot)}).textContent.includes('🔴') && document.querySelector(${q(patternRoot)}).dataset.patternCorrect==='🔵'`);
    await clickSelector(client,patternRoot+' [data-pattern-choice="🔴"]');
    await waitFor(client,'pattern wrong answer is retryable',`document.querySelector(${q(patternRoot+' [role="status"]')}).textContent.includes('nochmal')`);
    await clickSelector(client,patternRoot+' [data-pattern-choice="🔵"]');
    await waitFor(client,'pattern scores once',`document.querySelector(${q(patternRoot)}).dataset.patternStreak==='1' && document.querySelector(${q(patternRoot)}).dataset.patternSolved==='true'`);
    await sleep(1300);await wordplayScreens('patternmaker');await auditMenu('patternmaker','Minimieren');await openAuditWidget('patternmaker','Sequenz-Muster-Macher');
    await waitFor(client,'pattern solved round survives restore',`document.querySelector(${q(patternRoot)}).dataset.patternStreak==='1' && document.querySelector(${q(patternRoot)}).dataset.patternSolved==='true'`);
    await clickMathText(patternRoot,'Nächstes Muster');await waitFor(client,'next pattern unlocks',`document.querySelector(${q(patternRoot)}).dataset.patternSolved==='false'`);await auditMenu('patternmaker','Widget schließen');

    await openAuditWidget('alphabetsoup','Buchstaben-Suppe');await auditWidgetMinimum('alphabetsoup');
    const soupRoot='[data-widget-type="alphabetsoup"] [data-wordplay-root]';
    await clickMathText(soupRoot,'💥 Extrem');
    await waitFor(client,'expert soup letters rendered',`document.querySelectorAll(${q(soupRoot+' [data-soup-letter]')}).length>=19`);
    const soupWord=await evaluate(client,`document.querySelector(${q(soupRoot)}).dataset.soupWord`);
    await evaluate(client,`Array.from(document.querySelectorAll(${q(soupRoot+' [data-soup-letter]')})).find(b=>b.dataset.soupLetter!==${q(soupWord[0])}).click()`);
    await waitFor(client,'soup wrong letter resets attempt',`document.querySelector(${q(soupRoot)}).dataset.soupInput==='' && document.querySelector(${q(soupRoot+' [role="status"]')}).textContent.includes('falsch')`);
    for(let i=0;i<soupWord.length;i++){
      await evaluate(client,`Array.from(document.querySelectorAll(${q(soupRoot+' [data-soup-letter]')})).find(b=>!b.disabled && b.dataset.soupLetter===${q(soupWord[i])}).click()`);
      await waitFor(client,'soup accepts letter '+i,`document.querySelector(${q(soupRoot)}).dataset.soupInput===${q(soupWord.slice(0,i+1))}`);
    }
    await sleep(1400);await wordplayScreens('alphabetsoup');await auditMenu('alphabetsoup','Minimieren');await openAuditWidget('alphabetsoup','Buchstaben-Suppe');
    await waitFor(client,'soup solved word survives restore',`document.querySelector(${q(soupRoot)}).dataset.soupInput===${q(soupWord)} && document.querySelector(${q(soupRoot)}).dataset.soupWord===${q(soupWord)}`);await auditMenu('alphabetsoup','Widget schließen');

    await openAuditWidget('morsecode','Morse-Code-Station');await auditWidgetMinimum('morsecode');
    const morseRoot='[data-widget-type="morsecode"] [data-wordplay-root]';
    await clickMathText(morseRoot,'📚 Anleitung');await wordplayScreens('morsecode');await clickMathText(morseRoot,'📚 Spiel');
    await setInputByLabel(client,'Morse-Wort entschlüsseln','NEIN');await clickMathText(morseRoot,'Raten 🔎');
    await waitFor(client,'morse wrong answer shown',`document.querySelector(${q(morseRoot+' [role="status"]')}).textContent.includes('Huch')`);
    await setInputByLabel(client,'Morse-Wort entschlüsseln','SOS');await pressAuditKey('Enter');
    await waitFor(client,'morse keyboard answer accepted',`document.querySelector(${q(morseRoot+' [role="status"]')}).textContent.includes('Perfekt entschlüsselt')`);
    await wordplayScreens('morsecode');await clickMathText(morseRoot,'🔊 Abspielen!');
    await waitFor(client,'morse playback starts',`document.querySelector(${q(morseRoot)}).dataset.morsePlaying==='true'`);
    await auditMenu('morsecode','Minimieren');await openAuditWidget('morsecode','Morse-Code-Station');
    await waitFor(client,'morse interrupted playback is stopped but input restored',`document.querySelector(${q(morseRoot)}).dataset.morsePlaying==='false' && document.querySelector('[aria-label="Morse-Wort entschlüsseln"]').value==='SOS'`);
    await auditMenu('morsecode','Widget schließen');

    await openAuditWidget('hangman','Blumen-Rätsel');await auditWidgetMinimum('hangman');
    const flowerRoot='[data-widget-type="hangman"] [data-wordplay-root]';
    await setInputByLabel(client,'Geheimes Wort für das Blumen-Rätsel','ÄPFEL');await clickMathText(flowerRoot,'Spiel Starten');
    await clickSelector(client,flowerRoot+' [aria-label="Buchstabe X wählen"]');await clickSelector(client,flowerRoot+' [aria-label="Buchstabe Ä wählen"]');
    await waitFor(client,'flower counts wrong attempt once',`document.querySelector(${q(flowerRoot+' [role="status"]')}).textContent.includes('1 von 6')`);
    await wordplayScreens('hangman');await auditMenu('hangman','Minimieren');await openAuditWidget('hangman','Blumen-Rätsel');
    await waitFor(client,'flower restores guesses and mistakes',`document.querySelector(${q(flowerRoot+' [aria-label="Buchstabe Ä – richtig"]')})?.disabled && document.querySelector(${q(flowerRoot+' [role="status"]')}).textContent.includes('1 von 6')`);
    for(const letter of ['P','F','E','L'])await clickSelector(client,flowerRoot+' [aria-label="Buchstabe '+letter+' wählen"]');
    await waitFor(client,'flower real word is won',`document.querySelector(${q(flowerRoot+' [role="status"]')}).textContent.includes('Richtig gelöst')`);await wordplayScreens('hangman');await auditMenu('hangman','Widget schließen');
    console.log('✓ Fourth five-widget block: dictionary matching/retry, pattern score/explicit next, expert soup spelling/grid, Morse guide/keyboard/playback cleanup, flower mistakes/umlaut/win; native minima and exact restore.');

    const discoveryFixture={"body":[["Welcher Körperteil verarbeitet Sinneseindrücke und steuert Denken und Erinnern?","Gehirn"],["Welches Organ versorgt den Körper beim Atmen mit Sauerstoff?","Lunge"],["Welcher Muskel pumpt das Blut durch deinen Körper?","Herz"],["Welches Organ verarbeitet Nährstoffe und übernimmt viele Aufgaben im Stoffwechsel?","Leber"],["Welches Organ sammelt Nahrung und vermischt sie mit Magensaft?","Magen"],["Wo werden viele Nährstoffe aus der Nahrung in den Körper aufgenommen?","Darm"],["Was stützt deinen Körper und schützt zum Beispiel Gehirn, Herz und Lunge?","Knochen"]],"traffic":[["Was ordnet das Verkehrszeichen „HALT“ an?","Anhalten und anschließend Vorrang geben"],["Was bedeutet das umgedrehte Dreieck „VORRANG GEBEN“?","Ich muss dem bevorrechtigten Verkehr Vorrang geben"],["Was zeigt die gelbe Raute „VORRANGSTRASSE“ an?","Beginn und Verlauf einer Vorrangstraße"],["Was bedeutet der rote Kreis mit weißem Querbalken?","Einfahrt verboten"],["Was gilt beim Verkehrszeichen „FAHRVERBOT FÜR FAHRRÄDER“?","Radfahren ist verboten, Schieben ist erlaubt"],["Was bedeutet das runde blaue Radweg-Zeichen?","Einspurige Fahrräder müssen diesen Radweg benützen"],["Was bedeutet das eckige blaue Radweg-Zeichen?","Der Radweg darf benutzt werden, muss aber nicht"],["Was zeigt das Hinweiszeichen „EINBAHNSTRASSE“ an?","Die zulässige Fahrtrichtung der Einbahnstraße"],["Du willst mit dem Fahrrad einen Schutzweg („Zebrastreifen“) benutzen. Was ist richtig?","Absteigen und das Fahrrad als Fußgänger schieben"],["Wie schnell darfst du dich einer ungeregelten Radfahrerüberfahrt grundsätzlich höchstens nähern?","10 km/h"],["Keine Ampel, kein Vorrangzeichen und keine besondere Regelung: Was gilt grundsätzlich?","Der von rechts kommende Verkehr hat Vorrang"],["Wer hat in Österreich im Kreisverkehr automatisch Vorrang?","Niemand automatisch – die Beschilderung entscheidet"],["Was musst du vor einer Fahrtrichtungsänderung mit dem Fahrrad tun?","Prüfen, ob es sicher ist, und die Änderung rechtzeitig deutlich anzeigen"],["Für wen besteht beim Radfahren in Österreich gesetzliche Helmpflicht?","Für Kinder unter 12 Jahren"],["Darfst du während des Radfahrens mit dem Handy telefonieren?","Nur mit einer zulässigen Freisprecheinrichtung"],["Warum ist der Bereich neben einem rechts abbiegenden Lkw besonders gefährlich?","Du kannst trotz Spiegeln für den Fahrer schwer oder gar nicht sichtbar sein"]],"water":[["Was passiert bei der Kondensation?","Wasserdampf wird zu winzigen Wassertröpfchen oder Eiskristallen"],["Woraus bestehen Wolken hauptsächlich?","Aus winzigen Wassertröpfchen und/oder Eiskristallen"],["Was kann Niederschlag sein?","Regen, Schnee, Graupel oder Hagel"],["Was bedeutet Versickerung oder Infiltration?","Wasser dringt in Boden und Gestein ein"],["Was ist Oberflächenabfluss?","Wasser fließt über die Landoberfläche zu Bächen, Flüssen und Seen"],["Kann Grundwasser wieder an die Oberfläche gelangen?","Ja, zum Beispiel über Quellen oder als Zufluss zu Flüssen und Meeren"],["Was ist Transpiration?","Pflanzen geben Wasser über ihre Blätter an die Atmosphäre ab"],["Hat der Wasserkreislauf einen einzigen festen Anfang und ein einziges Ende?","Nein, Wasser bewegt sich ständig zwischen verschiedenen Speichern und auf verschiedenen Wegen"],["Was treibt einen großen Teil der Verdunstung im Wasserkreislauf an?","Energie der Sonne"],["Was kann nach einem Niederschlag auf dem Land passieren?","Ein Teil fließt oberirdisch ab, ein Teil versickert und ein Teil wird gespeichert"]],"paths":[["Oberflächenweg",["Verdunstung","Kondensation","Niederschlag","Oberflächenabfluss","Gewässer"]],["Grundwasserweg",["Verdunstung","Kondensation","Niederschlag","Versickerung","Grundwasser","Gewässer"]]]};
    // Five discovery widgets: real answers, exact restore, settings and minimum-size controls.
    const discoveryRoot = type => '[data-widget-type="'+type+'"] [role="region"]';
    const discoveryScreen = async type => {
      try {
        await waitFor(client,type+' native controls and contents fit',languageFits(discoveryRoot(type)));
      } catch(error) {
        console.log('Discovery geometry diagnostic',type,await evaluate(client,`(() => {const root=document.querySelector(${q(discoveryRoot(type))});if(!root)return 'missing root';const rect=n=>{const r=n?.getBoundingClientRect();return r&&{x:r.x,y:r.y,w:r.width,h:r.height};};const r=root.getBoundingClientRect();return JSON.stringify({root:rect(root),frame:rect(root.closest('[data-widget-type]')),scroll:[root.scrollWidth,root.scrollHeight,root.clientWidth,root.clientHeight],controls:Array.from(root.querySelectorAll('button,input,[role="button"],[data-abc-word]')).map(b=>{const t=b.getBoundingClientRect(),hit=document.elementFromPoint(t.x+t.width/2,t.y+t.height/2);return {label:b.getAttribute('aria-label')||b.textContent.trim(),rect:rect(b),inside:t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1,hit:b.disabled||b.contains(hit),cover:hit?.getAttribute('aria-label')||hit?.className};}).filter(b=>b.rect.w<44||b.rect.h<44||!b.inside||!b.hit)});})()`));
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-discovery-failure-'+type+'.png'));
        throw error;
      }
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'.png'));
    };
    const restoreDiscovery = async (type,label) => {
      const root=discoveryRoot(type);
      const snapshot=await evaluate(client,`document.querySelector(${q(root)}).innerText`);
      await auditMenu(type,'Minimieren');await openAuditWidget(type,label);
      await waitFor(client,type+' exact task, answer and feedback survive restore',`document.querySelector(${q(root)}).innerText===${q(snapshot)}`);
      await discoveryScreen(type);
      await auditMenu(type,'Widget schließen');await openAuditWidget(type,label);
      await waitFor(client,type+' exact task survives full close and remount',`document.querySelector(${q(root)}).innerText===${q(snapshot)}`);
      await discoveryScreen(type);
    };
    const discoverySettings = async type => {
      await clickSelector(client,'[data-widget-type="'+type+'"] button[aria-label$="Einstellungen öffnen"]');
      await waitFor(client,type+' native settings open',`document.querySelector(${q(discoveryRoot(type))}).textContent.includes('Einstellungen')`);
      await pressAuditKey('Escape');
      await waitFor(client,type+' Escape closes settings',`!document.querySelector(${q(discoveryRoot(type))}).textContent.includes('Einstellungen')`);
    };
    await openAuditWidget('bodyparts','Körper-Entdecker');await auditWidgetMinimum('bodyparts');
    const bodyRoot=discoveryRoot('bodyparts');
    for(const name of ['Gehirn','Lunge','Herz','Leber','Magen','Darm','Knochen']) {
      await evaluate(client,`Array.from(document.querySelectorAll(${q(bodyRoot+' button')})).find(b=>b.textContent.trim().endsWith(${q(name)})).click()`);
      await discoveryScreen('bodyparts');
    }
    await clickMathText(bodyRoot,'Zuordnen');
    await waitFor(client,'body quiz question appears',`Boolean(document.querySelector(${q(bodyRoot+' p.text-accent')}))`);
    const bodyQuestion=await evaluate(client,`document.querySelector(${q(bodyRoot+' p.text-accent')}).textContent`);
    const bodyExpected=discoveryFixture.body.find(([question])=>question===bodyQuestion)?.[1];
    if(!bodyExpected)throw Error('Unknown visible body question: '+bodyQuestion);
    await evaluate(client,`Array.from(document.querySelectorAll(${q(bodyRoot+' button')})).find(b=>!b.textContent.trim().endsWith(${q(bodyExpected)})&&b.className.includes('min-h-16')).click()`);
    await waitFor(client,'body allows wrong answer retry',`document.querySelector(${q(bodyRoot+' [role="status"]')}).textContent.includes('noch einmal')`);
    await evaluate(client,`Array.from(document.querySelectorAll(${q(bodyRoot+' button')})).find(b=>b.textContent.trim().endsWith(${q(bodyExpected)})).click()`);
    await waitFor(client,'body correct organ feedback',`document.querySelector(${q(bodyRoot+' [role="status"]')}).textContent.includes('Richtig')`);
    await restoreDiscovery('bodyparts','Körper-Entdecker');await discoverySettings('bodyparts');await clickMathText(bodyRoot,'Nächste Aufgabe');await auditMenu('bodyparts','Widget schließen');

    await openAuditWidget('compass','Geographie-Kompass');await auditWidgetMinimum('compass');
    const compassRoot=discoveryRoot('compass');
    await clickMathText(compassRoot,'Erkunden');await sleep(100);
    for(const label of ['N','NO','O','SO','S','SW','W','NW']) {
      await evaluate(client,`Array.from(document.querySelectorAll(${q(compassRoot+' [aria-label="Himmelsrichtung wählen"] button')})).find(b=>b.querySelector('span').textContent===${q(label)}).click()`);
      await discoveryScreen('compass');
    }

    await clickMathText(compassRoot,'Üben');
    const compassGradeSelector=compassRoot+' label select';
    await waitFor(client,'compass grade selector appears',`Boolean(document.querySelector(${q(compassGradeSelector)}))`);
    // Stufe 1 intentionally uses an arrow instead of a direction name.
    // Select it explicitly; solve the actual visible exercise below.
    await evaluate(client,`(() => {const select=document.querySelector(${q(compassGradeSelector)});
      const setter=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;
      setter.call(select,'1');select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(client,'compass grade one arrow task',`document.querySelector(${q(compassRoot+' [data-compass-explanation] h3')})?.textContent.includes('wie den Pfeil')`);
    const compassTarget=await evaluate(client,`document.querySelector(${q(compassRoot+' [data-compass-explanation] h3')}).textContent.trim().split(':').pop().trim()`);
    const directionArrows=['↑','↗','→','↘','↓','↙','←','↖'];
    const directionLabels=['N','NO','O','SO','S','SW','W','NW'];
    const expectedDirection=directionLabels[directionArrows.indexOf(compassTarget)];
    if(!expectedDirection)throw Error('Unknown visible compass direction: '+compassTarget);
    const wrongDirection=await evaluate(client,`Array.from(document.querySelectorAll(${q(compassRoot+' [aria-label="Himmelsrichtung wählen"] button')})).find(b=>b.textContent.trim()!==${q(expectedDirection)}).textContent.trim()`);
    await clickMathText(compassRoot,wrongDirection);await clickMathText(compassRoot,'Prüfen');
    await waitFor(client,'compass rejects wrong direction',`document.querySelector(${q(compassRoot+' [role="status"]')}).textContent.includes('Noch nicht')`);
    await clickMathText(compassRoot,expectedDirection);await clickMathText(compassRoot,'Prüfen');
    await waitFor(client,'compass accepts correct direction',`document.querySelector(${q(compassRoot+' [role="status"]')}).textContent.includes('Richtig')`);
    await restoreDiscovery('compass','Geographie-Kompass');await discoverySettings('compass');await clickMathText(compassRoot,'Nächste Aufgabe');await auditMenu('compass','Widget schließen');

    await openAuditWidget('weekdays','Wochentage-Trainer');await auditWidgetMinimum('weekdays');
    const calendarRoot=discoveryRoot('weekdays');
    const otherDay=await evaluate(client,`Array.from(document.querySelectorAll(${q(calendarRoot+' [aria-label="Wochentage auswählen"] button')})).find(b=>b.getAttribute('aria-pressed')==='false').querySelector('span').textContent`);
    await clickMathText(calendarRoot,otherDay);
    await waitFor(client,'calendar distinguishes a selected day from the real today',`document.querySelector(${q(calendarRoot+' .grid-cols-3')}).textContent.includes('Ausgewählt') && document.querySelector(${q(calendarRoot+' .grid-cols-3')}).textContent.includes('Davor')`);

    for(const [view,items] of [['Wochentage',['Montag','Dienstag','Mittwoch','Donnerstag','Freitag','Samstag','Sonntag']],['Monate',['Januar','Februar','März','April','Mai','Juni','Juli','August','September','Oktober','November','Dezember']]]) {
      await clickMathText(calendarRoot,view);await clickMathText(calendarRoot,'Üben');
      await sleep(100); // View/mode changes prepare a new round after the render.
      const prompt=await evaluate(client,`document.querySelector(${q(calendarRoot+' p.text-accent')}).textContent`);
      const match=prompt.match(/kommt (vor|nach) (.+)\?/);
      const expected=items[(items.indexOf(match[2])+(match[1]==='vor'?-1:1)+items.length)%items.length];
      await clickMathText(calendarRoot,items.find(item=>item!==expected));await clickMathText(calendarRoot,'Prüfen');
      await waitFor(client,'calendar retries wrong '+view,`document.querySelector(${q(calendarRoot+' [role="status"]')}).textContent.includes('Noch nicht')`);
      await clickMathText(calendarRoot,expected);await clickMathText(calendarRoot,'Prüfen');
      await waitFor(client,'calendar solves visible '+view,`document.querySelector(${q(calendarRoot+' [role="status"]')}).textContent.includes('Richtig')`);
      await restoreDiscovery('weekdays','Wochentage-Trainer');await clickMathText(calendarRoot,'Nächste Aufgabe');await discoveryScreen('weekdays');
    }
    await discoverySettings('weekdays');await auditMenu('weekdays','Widget schließen');

    await openAuditWidget('trafficquiz','Fahrrad-Führerschein');await auditWidgetMinimum('trafficquiz');
    const trafficRoot=discoveryRoot('trafficquiz');
    const answerVisibleTraffic = async wrong => {
      const question=await evaluate(client,`document.querySelector(${q(trafficRoot+' h3')}).textContent`);
      const expected=discoveryFixture.traffic.find(([text])=>text===question)?.[1];
      if(!expected)throw Error('Unknown visible traffic question: '+question);
      const option=wrong?await evaluate(client,`Array.from(document.querySelectorAll(${q(trafficRoot+' [aria-label="Antworten"] button')})).find(b=>b.textContent.trim()!==${q(expected)}).textContent.trim()`):expected;
      await clickMathText(trafficRoot,option);
      await waitFor(client,'traffic gives answer feedback',`document.querySelector(${q(trafficRoot+' [role="status"]')}).textContent.includes(${q(wrong?'Nicht ganz':'Richtig')})`);
      await discoveryScreen('trafficquiz');
    };
    await answerVisibleTraffic(true);await restoreDiscovery('trafficquiz','Fahrrad-Führerschein');await clickMathText(trafficRoot,'Nächste Frage');await answerVisibleTraffic(false);
    await discoverySettings('trafficquiz');await clickMathText(trafficRoot,'Übungsprüfung');
    for(let i=0;i<5;i++) {
      await answerVisibleTraffic(false);
      if(i===1)await restoreDiscovery('trafficquiz','Fahrrad-Führerschein');
      await clickMathText(trafficRoot,i===4?'Ergebnis':'Weiter');
    }
    await waitFor(client,'traffic real five question exam complete',`document.querySelector(${q(trafficRoot)}).textContent.includes('5 von 5 Antworten richtig')`);
    await restoreDiscovery('trafficquiz','Fahrrad-Führerschein');await auditMenu('trafficquiz','Widget schließen');

    await openAuditWidget('watercycle','Wasserkreislauf-Puzzle');await auditWidgetMinimum('watercycle');
    const waterRoot=discoveryRoot('watercycle');
    await discoveryScreen('watercycle');await clickMathText(waterRoot,'Puzzle');
    await clickMathText(waterRoot,'Prüfen');
    await waitFor(client,'water puzzle starts unsolved',`document.querySelector(${q(waterRoot+' [role="status"]')}).textContent.includes('Noch nicht')`);
    const waterTitle=await evaluate(client,`document.querySelector(${q(waterRoot+' p.text-accent')}).textContent`);
    const waterPath=discoveryFixture.paths.find(([title])=>title===waterTitle)?.[1];
    if(!waterPath)throw Error('Unknown visible water path: '+waterTitle);
    for(let target=0;target<waterPath.length;target++) {
      let current=await evaluate(client,`Array.from(document.querySelectorAll(${q(waterRoot+' button[aria-label$=" nach oben"]')})).findIndex(b=>b.getAttribute('aria-label')===${q(waterPath[target]+' nach oben')})`);
      while(current>target){await clickSelector(client,waterRoot+' button[aria-label='+q(waterPath[target]+' nach oben')+']');current--;}
    }
    await clickMathText(waterRoot,'Prüfen');
    await waitFor(client,'water solves displayed path using arrows',`document.querySelector(${q(waterRoot+' [role="status"]')}).textContent.includes('Richtig')`);
    await restoreDiscovery('watercycle','Wasserkreislauf-Puzzle');await discoverySettings('watercycle');await clickMathText(waterRoot,'Quiz');
    for(let i=0;i<5;i++) {
      const question=await evaluate(client,`document.querySelector(${q(waterRoot+' h3')}).textContent`);
      const expected=discoveryFixture.water.find(([text])=>text===question)?.[1];
      if(!expected)throw Error('Unknown visible water question: '+question);
      await clickMathText(waterRoot,expected);await discoveryScreen('watercycle');
      if(i===1)await restoreDiscovery('watercycle','Wasserkreislauf-Puzzle');
      await clickMathText(waterRoot,i===4?'Neues Quiz':'Weiter');
    }
    await auditMenu('watercycle','Widget schließen');
    console.log('✓ Discovery block: seven organs/retry, compass directions, weekday/month arithmetic, real traffic exam and water puzzle/quiz; exact state restore, gear/Escape, native minima and reachable controls.');
    // Nature and geography block: solve actual displayed tasks; no seeded lifecycle answers.
    const natureFixture={"sky":[{"name":"Cassiopeia","stars":[{"id":"caph","name":"Caph"},{"id":"schedar","name":"Schedar"},{"id":"gamma-cas","name":"Gamma Cassiopeiae"},{"id":"ruchbah","name":"Ruchbah"},{"id":"segin","name":"Segin"}],"edges":[{"a":"caph","b":"schedar"},{"a":"schedar","b":"gamma-cas"},{"a":"gamma-cas","b":"ruchbah"},{"a":"ruchbah","b":"segin"}]},{"name":"Orion","stars":[{"id":"betelgeuse","name":"Betelgeuse"},{"id":"bellatrix","name":"Bellatrix"},{"id":"alnitak","name":"Alnitak"},{"id":"alnilam","name":"Alnilam"},{"id":"mintaka","name":"Mintaka"},{"id":"saiph","name":"Saiph"},{"id":"rigel","name":"Rigel"}],"edges":[{"a":"betelgeuse","b":"bellatrix"},{"a":"betelgeuse","b":"alnitak"},{"a":"bellatrix","b":"mintaka"},{"a":"alnitak","b":"alnilam"},{"a":"alnilam","b":"mintaka"},{"a":"alnitak","b":"saiph"},{"a":"mintaka","b":"rigel"}]},{"name":"Großer Wagen","stars":[{"id":"dubhe","name":"Dubhe"},{"id":"merak","name":"Merak"},{"id":"phecda","name":"Phecda"},{"id":"megrez","name":"Megrez"},{"id":"alioth","name":"Alioth"},{"id":"mizar","name":"Mizar"},{"id":"alkaid","name":"Alkaid"}],"edges":[{"a":"alkaid","b":"mizar"},{"a":"mizar","b":"alioth"},{"a":"alioth","b":"megrez"},{"a":"megrez","b":"phecda"},{"a":"phecda","b":"merak"},{"a":"merak","b":"dubhe"},{"a":"dubhe","b":"megrez"}]},{"name":"Sommerdreieck","stars":[{"id":"vega","name":"Vega"},{"id":"deneb","name":"Deneb"},{"id":"altair","name":"Altair"}],"edges":[{"a":"vega","b":"deneb"},{"a":"deneb","b":"altair"},{"a":"altair","b":"vega"}]}],"planets":[["Welcher Planet ist der Sonne am nächsten?","Merkur"],["Welcher Planet ist am heißesten?","Venus"],["Welcher Planet ist der größte?","Jupiter"],["Welcher Planet heißt auch „Roter Planet“?","Mars"],["Welcher Planet ist besonders für sein auffälliges Ringsystem bekannt?","Saturn"],["Welcher Planet dreht sich beinahe „auf der Seite“?","Uranus"],["Welcher der acht Planeten ist am weitesten von der Sonne entfernt?","Neptun"],["Wie viele Planeten hat unser Sonnensystem?","8"]],"flags":[["dz","Algerien"],["ao","Angola"],["bj","Benin"],["bw","Botsuana"],["bf","Burkina Faso"],["bi","Burundi"],["cv","Cabo Verde"],["cm","Kamerun"],["cf","Zentralafrikanische Republik"],["td","Tschad"],["km","Komoren"],["cd","Demokratische Republik Kongo"],["cg","Republik Kongo"],["ci","Elfenbeinküste"],["dj","Dschibuti"],["eg","Ägypten"],["gq","Äquatorialguinea"],["er","Eritrea"],["sz","Eswatini"],["et","Äthiopien"],["ga","Gabun"],["gm","Gambia"],["gh","Ghana"],["gn","Guinea"],["gw","Guinea-Bissau"],["ke","Kenia"],["ls","Lesotho"],["lr","Liberia"],["ly","Libyen"],["mg","Madagaskar"],["mw","Malawi"],["ml","Mali"],["mr","Mauretanien"],["mu","Mauritius"],["ma","Marokko"],["mz","Mosambik"],["na","Namibia"],["ne","Niger"],["ng","Nigeria"],["rw","Ruanda"],["st","São Tomé und Príncipe"],["sn","Senegal"],["sc","Seychellen"],["sl","Sierra Leone"],["so","Somalia"],["za","Südafrika"],["ss","Südsudan"],["sd","Sudan"],["tz","Tansania"],["tg","Togo"],["tn","Tunesien"],["ug","Uganda"],["zm","Sambia"],["zw","Simbabwe"],["af","Afghanistan"],["am","Armenien"],["az","Aserbaidschan"],["bh","Bahrain"],["bd","Bangladesch"],["bt","Bhutan"],["bn","Brunei"],["kh","Kambodscha"],["cn","China"],["cy","Zypern"],["ge","Georgien"],["in","Indien"],["id","Indonesien"],["ir","Iran"],["iq","Irak"],["il","Israel"],["jp","Japan"],["jo","Jordanien"],["kz","Kasachstan"],["kw","Kuwait"],["kg","Kirgisistan"],["la","Laos"],["lb","Libanon"],["my","Malaysia"],["mv","Malediven"],["mn","Mongolei"],["mm","Myanmar"],["np","Nepal"],["kp","Nordkorea"],["om","Oman"],["pk","Pakistan"],["ps","Palästina"],["ph","Philippinen"],["qa","Katar"],["sa","Saudi-Arabien"],["sg","Singapur"],["kr","Südkorea"],["lk","Sri Lanka"],["sy","Syrien"],["tj","Tadschikistan"],["th","Thailand"],["tl","Timor-Leste"],["tr","Türkei"],["tm","Turkmenistan"],["ae","Vereinigte Arabische Emirate"],["uz","Usbekistan"],["vn","Vietnam"],["ye","Jemen"],["al","Albanien"],["ad","Andorra"],["at","Österreich"],["by","Belarus"],["be","Belgien"],["ba","Bosnien und Herzegowina"],["bg","Bulgarien"],["hr","Kroatien"],["cz","Tschechien"],["dk","Dänemark"],["ee","Estland"],["fi","Finnland"],["fr","Frankreich"],["de","Deutschland"],["gr","Griechenland"],["va","Vatikanstadt"],["hu","Ungarn"],["is","Island"],["ie","Irland"],["it","Italien"],["lv","Lettland"],["li","Liechtenstein"],["lt","Litauen"],["lu","Luxemburg"],["mt","Malta"],["md","Moldau"],["mc","Monaco"],["me","Montenegro"],["nl","Niederlande"],["mk","Nordmazedonien"],["no","Norwegen"],["pl","Polen"],["pt","Portugal"],["ro","Rumänien"],["ru","Russland"],["sm","San Marino"],["rs","Serbien"],["sk","Slowakei"],["si","Slowenien"],["es","Spanien"],["se","Schweden"],["ch","Schweiz"],["ua","Ukraine"],["gb","Vereinigtes Königreich"],["ag","Antigua und Barbuda"],["bs","Bahamas"],["bb","Barbados"],["bz","Belize"],["ca","Kanada"],["cr","Costa Rica"],["cu","Kuba"],["dm","Dominica"],["do","Dominikanische Republik"],["sv","El Salvador"],["gd","Grenada"],["gt","Guatemala"],["ht","Haiti"],["hn","Honduras"],["jm","Jamaika"],["mx","Mexiko"],["ni","Nicaragua"],["pa","Panama"],["kn","St. Kitts und Nevis"],["lc","St. Lucia"],["vc","St. Vincent und die Grenadinen"],["tt","Trinidad und Tobago"],["us","USA"],["ar","Argentinien"],["bo","Bolivien"],["br","Brasilien"],["cl","Chile"],["co","Kolumbien"],["ec","Ecuador"],["gy","Guyana"],["py","Paraguay"],["pe","Peru"],["sr","Suriname"],["uy","Uruguay"],["ve","Venezuela"],["au","Australien"],["fj","Fidschi"],["ki","Kiribati"],["mh","Marshallinseln"],["fm","Mikronesien"],["nr","Nauru"],["nz","Neuseeland"],["pw","Palau"],["pg","Papua-Neuguinea"],["ws","Samoa"],["sb","Salomonen"],["to","Tonga"],["tv","Tuvalu"],["vu","Vanuatu"]]};
    const natureClick = async (root,text) => {
      const selector=await evaluate(client,`(() => {const buttons=Array.from(document.querySelectorAll(${q(root+' button')}));const i=buttons.findIndex(b=>b.textContent.trim()===${q(text)});if(i<0)throw Error('Missing nature control '+${q(text)});buttons[i].dataset.natureAction='current';return ${q(root)}+' [data-nature-action="current"]';})()`);
      await clickSelector(client,selector);
      await evaluate(client,`document.querySelector(${q(selector)})?.removeAttribute('data-nature-action')`);
      await sleep(100);
    };
    const natureRestore=async(type,label)=>{
      const root=discoveryRoot(type),snapshot=await evaluate(client,`({text:document.querySelector(${q(root)}).innerText,inputs:Array.from(document.querySelectorAll(${q(root+' input')})).map(i=>i.value)})`);
      for(const action of ['Minimieren','Widget schließen']) {
        await auditMenu(type,action);await openAuditWidget(type,label);
        await waitFor(client,type+' preserves task feedback and inputs after '+action,`JSON.stringify(({text:document.querySelector(${q(root)}).innerText,inputs:Array.from(document.querySelectorAll(${q(root+' input')})).map(i=>i.value)}))===${q(JSON.stringify(snapshot))}`);
        await discoveryScreen(type);
      }
    };
    await openAuditWidget('constellation','Sternbilder-Zeichner');await auditWidgetMinimum('constellation');
    const skyRoot=discoveryRoot('constellation');
    for(const pattern of natureFixture.sky) {
      await waitFor(client,'displayed sky pattern '+pattern.name,`document.querySelector(${q(skyRoot+' h3')}).textContent===${q(pattern.name)}`);
      await discoveryScreen('constellation');
      await waitFor(client,'star names have readable text contrast',`(() => {const luminance=color=>{const rgb=color.match(/[\\d.]+/g).slice(0,3).map(Number).map(v=>{v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;});return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722;};const labels=Array.from(document.querySelectorAll(${q(skyRoot+' [data-star-name]')}));return labels.length>0&&labels.every(el=>{const style=getComputedStyle(el),a=luminance(style.color),b=luminance(style.backgroundColor);return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)>=4.5;});})()`);
      await clickSelector(client,skyRoot+' button[aria-label='+q(pattern.stars[0].name)+']');
      await waitFor(client,'sky discovery selects real star',`document.querySelector(${q(skyRoot+' [role="status"]')}).textContent.includes(${q(pattern.stars[0].name)})`);
      await natureClick(skyRoot,'Verbinden');
      const starName=id=>pattern.stars.find(s=>s.id===id).name;
      const first=pattern.edges[0],wrong=pattern.stars.find(s=>s.id!==first.a&&s.id!==first.b);
      await clickSelector(client,skyRoot+' button[aria-label='+q(wrong.name)+']');
      await waitFor(client,'sky rejects unmarked star',`document.querySelector(${q(skyRoot+' [role="status"]')}).textContent.includes('Noch nicht')`);
      for(let i=0;i<pattern.edges.length;i++) {
        const edge=pattern.edges[i];
        await clickSelector(client,skyRoot+' button[aria-label='+q(starName(edge.a))+']');
        if(i===1)await natureRestore('constellation','Sternbilder-Zeichner');
        await clickSelector(client,skyRoot+' button[aria-label='+q(starName(edge.b))+']');
      }
      await waitFor(client,'sky actual complete pattern '+pattern.name,`document.querySelector(${q(skyRoot+' [role="status"]')}).textContent.includes('vollständig verbunden') && document.querySelectorAll(${q(skyRoot+' svg line')}).length===${pattern.edges.length}`);
      await natureRestore('constellation','Sternbilder-Zeichner');
      await natureClick(skyRoot,'Entdecken');await clickSelector(client,skyRoot+' [aria-label="Nächstes Himmelsmuster"]');
    }
    await discoverySettings('constellation');await auditMenu('constellation','Widget schließen');

    await openAuditWidget('planetarium','Planetensystem');await auditWidgetMinimum('planetarium');
    const planetRoot=discoveryRoot('planetarium');
    for(const name of ['Sonne','Merkur','Venus','Erde','Mars','Jupiter','Saturn','Uranus','Neptun']) {
      const label=await evaluate(client,`Array.from(document.querySelectorAll(${q(planetRoot+' button')})).find(b=>b.textContent.trim().endsWith(${q(name)}))?.textContent.trim()`);
      await natureClick(planetRoot,label);await discoveryScreen('planetarium');
      await waitFor(client,'planet selection '+name,`document.querySelector(${q(planetRoot+' h3')}).textContent===${q(name)}`);
    }
    await natureRestore('planetarium','Planetensystem');await natureClick(planetRoot,'Umläufe');
    await setInputByLabel(client,'Alter auf der Erde','18');
    await waitFor(client,'planet orbit ages retain real Earth input',`document.querySelector(${q(planetRoot+' input')}).value==='18' && document.querySelector(${q(planetRoot)}).textContent.includes('18,0')`);
    await natureRestore('planetarium','Planetensystem');await natureClick(planetRoot,'Quiz');
    const answerPlanet=async(wrong=false)=>{
      const text=await evaluate(client,`document.querySelector(${q(planetRoot+' .text-base.font-black.leading-snug')}).textContent`);
      const expected=natureFixture.planets.find(([question])=>question===text)?.[1];if(!expected)throw Error('Unknown planet quiz '+text);
      const answer=wrong?await evaluate(client,`Array.from(document.querySelectorAll(${q(planetRoot+' button')})).find(b=>b.textContent.trim()!==${q(expected)}&&b.className.includes('min-h-12')).textContent.trim()`):expected;
      await natureClick(planetRoot,answer);await discoveryScreen('planetarium');
      await waitFor(client,'planet quiz response',`document.querySelector(${q(planetRoot)}).textContent.includes(${q(wrong?'Richtig ist:':'Richtig.')})`);
    };
    for(let i=0;i<5;i++){await answerPlanet(i===0);if(i===1)await natureRestore('planetarium','Planetensystem');if(i<4)await natureClick(planetRoot,'Nächste Frage');}
    await waitFor(client,'planet five-question quiz completes with actual four correct answers',`document.querySelector(${q(planetRoot)}).textContent.includes('4 richtig') && document.querySelector(${q(planetRoot)}).textContent.includes('Quiz neu starten')`);
    await natureRestore('planetarium','Planetensystem');await discoverySettings('planetarium');await natureClick(planetRoot,'Quiz neu starten');await auditMenu('planetarium','Widget schließen');

    await openAuditWidget('geographyquiz','Bundesländer-Forscher');await auditWidgetMinimum('geographyquiz');
    const geoRoot=discoveryRoot('geographyquiz');
    const geoPairs=[['Burgenland','Eisenstadt'],['Kärnten','Klagenfurt'],['Niederösterreich','Sankt Pölten'],['Oberösterreich','Linz'],['Salzburg','Salzburg'],['Steiermark','Graz'],['Tirol','Innsbruck'],['Vorarlberg','Bregenz'],['Wien','Wien']];
    await waitFor(client,'all nine state buttons exist together',`document.querySelectorAll(${q(geoRoot+' [aria-label="Alle neun Bundesländer"] button')}).length===9`);
    await natureClick(geoRoot,'Üben');
    for(const [name,capital] of geoPairs) {
      await natureClick(geoRoot,name);await setInputByLabel(client,'Landeshauptstadt','Feldkirch');await natureClick(geoRoot,'Prüfen');
      await waitFor(client,'state wrong answer '+name,`document.querySelector(${q(geoRoot+' [role="status"]')}).textContent.includes('Noch nicht')`);
      await setInputByLabel(client,'Landeshauptstadt',capital);await natureClick(geoRoot,'Prüfen');
      await waitFor(client,'state genuine correct answer '+name,`document.querySelector(${q(geoRoot+' [role="status"]')}).textContent.startsWith('Richtig!')`);
      await discoveryScreen('geographyquiz');
    }
    await natureRestore('geographyquiz','Bundesländer-Forscher');await natureClick(geoRoot,'Nächstes Bundesland');
    await setInputByLabel(client,'Landeshauptstadt','Eigener Entwurf');await natureRestore('geographyquiz','Bundesländer-Forscher');
    await natureClick(geoRoot,'Lösung zeigen');await waitFor(client,'state solution reveals correct city',`document.querySelector(${q(geoRoot+' [role="status"]')}).textContent==='Lösung: Eisenstadt'`);
    await natureClick(geoRoot,'Entdecken');await discoveryScreen('geographyquiz');await auditMenu('geographyquiz','Widget schließen');

    await openAuditWidget('flagquiz','Flaggenquiz');await auditWidgetMinimum('flagquiz');
    const flagRoot=discoveryRoot('flagquiz');
    for(let i=0;i<3;i++) {
      await waitFor(client,'flag image succeeds or explicit retry shown',`(() => {const img=document.querySelector(${q(flagRoot+' img')});return Boolean(img?.complete&&img.naturalWidth>0)||document.querySelector(${q(flagRoot)}).textContent.includes('Flagge konnte nicht geladen werden.');})()`);
      const code=await evaluate(client,`document.querySelector(${q(flagRoot+' img')})?.src.split('/').pop().replace('.svg','')`);
      if(!code)throw Error('Flag image missing; cannot solve the visible flag');
      const expected=natureFixture.flags.find(([c])=>c===code)?.[1];if(!expected)throw Error('Unknown pictured flag '+code);
      const answer=i===0?await evaluate(client,`Array.from(document.querySelectorAll(${q(flagRoot+' [aria-label="Länder auswählen"] button')})).find(b=>b.textContent.trim()!==${q(expected)}).textContent.trim()`):expected;
      await natureClick(flagRoot,answer);await discoveryScreen('flagquiz');
      await natureRestore('flagquiz','Flaggenquiz');await natureClick(flagRoot,'Nächste Flagge');
    }
    await client.send('Network.enable');
    await client.send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
    try {
      await natureClick(flagRoot,'Andere Flagge');
      await waitFor(client,'different local flag loads while the browser is offline',`(() => {const img=document.querySelector(${q(flagRoot+' img')});return Boolean(img?.complete&&img.naturalWidth>0);})()`);
    } finally {
      await client.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
    }
    await clickSelector(client,'[data-widget-type="flagquiz"] button[aria-label$="Einstellungen öffnen"]');
    // The settings overlay covers the quiz; only its active controls must be hit-testable.
    const flagSettingsRoot=flagRoot+' > .absolute';
    await waitFor(client,'flag settings usable together',languageFits(flagSettingsRoot));
    const europeSetting=await evaluate(client,`(() => {const button=Array.from(document.querySelectorAll(${q(flagSettingsRoot+' button')})).find(b=>b.textContent.trim().startsWith('Europa'));if(!button)throw Error('Missing Europe filter');button.dataset.natureAction='europe';return ${q(flagSettingsRoot)}+' [data-nature-action="europe"]';})()`);
    await clickSelector(client,europeSetting);
    await waitFor(client,'flag filter updates before Escape',`document.querySelector(${q(flagRoot)}).textContent.includes('Europa')&&document.querySelector(${q(flagRoot)}).textContent.includes('Noch keine Antwort')`);
    // Several native filter edits must not detach the global Escape handler.
    const africaSetting=await evaluate(client,`(() => {const button=Array.from(document.querySelectorAll(${q(flagSettingsRoot+' button')})).find(b=>b.textContent.trim().startsWith('Afrika'));button.dataset.natureAction='africa';return ${q(flagSettingsRoot)}+' [data-nature-action="africa"]';})()`);
    await clickSelector(client,africaSetting);
    await waitFor(client,'flag Africa filter is selected',`document.querySelector(${q(africaSetting)})?.getAttribute('aria-pressed')==='true'`);
    await clickSelector(client,europeSetting);
    await waitFor(client,'flag Europe filter is restored',`document.querySelector(${q(europeSetting)})?.getAttribute('aria-pressed')==='true'`);
    await evaluate(client,`(() => {window.__flagEscapeEvents=[];window.__flagEscapeObserver=e=>window.__flagEscapeEvents.push({key:e.key,trusted:e.isTrusted,phase:e.eventPhase,target:e.target?.getAttribute?.('aria-label')||e.target?.tagName});window.addEventListener('keydown',window.__flagEscapeObserver,true);document.querySelector(${q(europeSetting)})?.focus();})()`);
    await pressAuditKey('Escape');
    try {
      await waitFor(client,'flag settings close before reopening',`!document.querySelector(${q(flagSettingsRoot)})&&Boolean(document.querySelector('[data-widget-type="flagquiz"] button[aria-label$="Einstellungen öffnen"]'))`);
    } catch (error) {
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-flag-escape-failure.png'));
      const diagnostics=await evaluate(client,`({events:window.__flagEscapeEvents,overlay:!!document.querySelector(${q(flagSettingsRoot)}),buttons:Array.from(document.querySelectorAll('[data-widget-type="flagquiz"] button')).map(b=>({text:b.textContent.trim(),label:b.getAttribute('aria-label'),expanded:b.getAttribute('aria-expanded')})),focus:document.activeElement?.outerHTML,regions:Array.from(document.querySelectorAll(${q(flagRoot)})).map(r=>({label:r.getAttribute('aria-label'),text:r.textContent.slice(0,350)}))})`);
      throw new Error(String(error)+' · '+JSON.stringify(diagnostics));
    } finally {
      await evaluate(client,'window.removeEventListener("keydown",window.__flagEscapeObserver,true);delete window.__flagEscapeObserver;');
    }
    await waitFor(client,'flag filter actually applies and starts a new round',`document.querySelector(${q(flagRoot)}).textContent.includes('Europa')&&document.querySelector(${q(flagRoot)}).textContent.includes('Noch keine Antwort')`);
    await discoverySettings('flagquiz');await auditMenu('flagquiz','Widget schließen');

    await openAuditWidget('wastebin','Müll-Trenner');await auditWidgetMinimum('wastebin');
    const wasteRoot=discoveryRoot('wastebin');
    const wastePairs=[['Apfelrest','Biomüll'],['Bananenschale','Biomüll'],['Welke Blumen','Biomüll'],['Zeitung','Altpapier'],['Karton','Altpapier'],['Schulheft ohne Plastikhülle','Altpapier'],['Joghurtbecher','Verpackung'],['Getränkedose','Verpackung'],['Getränkekarton','Verpackung'],['Batterie','Sammelstelle'],['LED-Lampe','Sammelstelle'],['Kaputter Taschenrechner','Sammelstelle'],['Benutztes Pflaster','Restmüll'],['Kaugummi','Restmüll'],['Kaputtes Plastiklineal','Restmüll']];
    const seenWaste=[];
    for(let i=0;i<15;i++) {
      const name=await evaluate(client,`document.querySelector(${q(wasteRoot+' .text-xl.font-black')}).textContent`);
      const expected=wastePairs.find(([n])=>n===name)?.[1];if(!expected)throw Error('Unknown displayed waste '+name);seenWaste.push(name);
      const answer=i===0?(expected==='Restmüll'?'Biomüll':'Restmüll'):expected;
      const bin=await evaluate(client,`Array.from(document.querySelectorAll(${q(wasteRoot+' button')})).find(b=>b.querySelector('span.block.mt-1')?.textContent===${q(answer)}).textContent.trim()`);
      await natureClick(wasteRoot,bin);await discoveryScreen('wastebin');
      await waitFor(client,'waste explanation and rule stay inside their panel',`(() => {const panel=document.querySelector(${q(wasteRoot+' [data-wastebin-question]')}),explanation=document.querySelector(${q(wasteRoot+' [data-wastebin-explanation]')});if(!panel||!explanation)return false;const p=panel.getBoundingClientRect(),e=explanation.getBoundingClientRect();return e.top>=p.top&&e.bottom<=p.bottom&&e.left>=p.left&&e.right<=p.right&&explanation.scrollHeight<=explanation.clientHeight+1;})()`);
      await waitFor(client,'rest waste label stays white after answering',`getComputedStyle(document.querySelector(${q(wasteRoot+' [data-wastebin-choice="rest"] span.block.mt-1')})).color==='rgb(255, 255, 255)'`);
      await waitFor(client,'waste explanation reflects actual answer',`document.querySelector(${q(wasteRoot)}).textContent.includes(${q(i===0?'Noch nicht.':'Richtig zugeordnet.')})`);
      if(i===0||i===14)await natureRestore('wastebin','Müll-Trenner');
      await natureClick(wasteRoot,'Nächster Gegenstand');
    }
    if(new Set(seenWaste).size!==15)throw Error('Waste cycle repeated before all fifteen examples');
    await waitFor(client,'waste score counts each actual answer once',`document.querySelector(${q(wasteRoot)}).textContent.includes('14/15 richtig')`);
    await auditMenu('wastebin','Widget schließen');
    console.log('✓ Nature block: every sky pattern connected; all nine solar bodies and real planet quiz; nine Austrian states with wrong/correct capitals; pictured flags/filter; all fifteen waste examples; physical clicks, native minima and full close/remount.');
    console.log('✓ Widget block: groups stay in widget, real wheel winner restored, all star children reachable without inner scrolling.');
    console.log('✓ Widget block: 12 widgets checked; stopwatch pause and traffic light mode survive restore.');
    console.log('✓ Audit regression: calculator keys/result/restore, compass layout at 100/125/150%, QR alias/readability/title/mode restore');
    // Content audit: real child-facing tasks, physical choices and persisted lesson progress.
    // Tafelbild: genuine browser file upload, rendered geometry and complete restoration.
    await openAuditWidget('image','Tafelbild');await auditWidgetMinimum('image');
    const imageRoot='[data-widget-type="image"] [data-practice-root="image"]';
    const imageDialog=label=>'dialog[open][aria-label='+q(label)+']';
    const imagePhysicalClick=async expression=>{
      const point=await evaluate(client,`(()=>{const b=${expression};if(!b)throw new Error('Missing image control');const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
      await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
      await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});
    };
    const imageClick=async(label,root=imageRoot)=>imagePhysicalClick(`document.querySelector(${q(root+' [aria-label='+q(label)+']')})`);
    const imageTextClick=async(text,root=imageRoot)=>imagePhysicalClick(`Array.from(document.querySelectorAll(${q(root+' button')})).find(b=>b.textContent.trim()===${q(text)})`);
    const imageUpload=async path=>{
      const doc=await client.send('DOM.getDocument');
      const {nodeId}=await client.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:imageRoot+' input[type="file"]'});
      await client.send('DOM.setFileInputFiles',{nodeId,files:[path]});
    };
    const imagePath=SCREENSHOT_PATH.replace(/\.png$/,'-fixture-image-landscape.png');
    const portraitPath=SCREENSHOT_PATH.replace(/\.png$/,'-fixture-image-portrait.png');
    for(const [path,width,height] of [[imagePath,1200,400],[portraitPath,400,1200]]){
      const data=await evaluate(client,`(()=>{const c=document.createElement('canvas');c.width=${width};c.height=${height};const ctx=c.getContext('2d');ctx.fillStyle='#128b82';ctx.fillRect(0,0,c.width,c.height);ctx.fillStyle='#ff7f00';ctx.fillRect(0,0,100,100);return c.toDataURL('image/png').split(',')[1];})()`);
      await fs.writeFile(path,Buffer.from(data,'base64'));
    }
    const invalidImagePath=SCREENSHOT_PATH.replace(/\.png$/,'-invalid-image.txt');
    const corruptImagePath=SCREENSHOT_PATH.replace(/\.png$/,'-corrupt-image.png');
    await fs.writeFile(invalidImagePath,'Not an image');await fs.writeFile(corruptImagePath,'Damaged PNG');
    const imageFits=`(()=>{const el=document.querySelector(${q(imageRoot)}),r=el.getBoundingClientRect();return el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1&&Array.from(el.querySelectorAll('button')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left-1&&t.right<=r.right+1&&t.bottom<=r.bottom+1&&(b.disabled||b.contains(document.elementFromPoint(t.x+t.width/2,t.y+t.height/2)));});})()`;
    await waitFor(client,'empty image upload controls fit at actual minimum',imageFits);
    await imageTextClick('Web-URL');
    await setInputByLabel(client,'HTTPS-Bildadresse','http://example.org/unsafe-image.png');
    await imageTextClick('Übernehmen',imageDialog('Tafelbild-Webadresse'));
    await waitFor(client,'invalid image URL is explained inside its visible modal',`document.querySelector(${q(imageDialog('Tafelbild-Webadresse')+' [role="alert"]')})?.textContent.includes('HTTPS-Bildadresse')&&!document.querySelector(${q(imageRoot+' img')})`);
    await pressAuditKey('Escape');await waitFor(client,'image address Escape returns focus',`!document.querySelector('dialog[open]')&&document.activeElement.tagName==='BUTTON'&&document.activeElement.textContent.includes('Web-URL')`);
    await imageUpload(imagePath);
    await waitFor(client,'real file selection decodes the landscape PNG',`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200&&document.querySelector(${q(imageRoot+' img')})?.naturalHeight===400`);
    for(const degrees of [90,180,270,0]){
      await imageClick('Bild 90° drehen');
      await waitFor(client,'rotated '+degrees+' degree image fits without clipping',`(()=>{const root=document.querySelector(${q(imageRoot)}),stage=root.querySelector('[data-image-stage]').getBoundingClientRect(),img=root.querySelector('img').getBoundingClientRect();return root.dataset.imageRotation==='${degrees}'&&img.width>0&&img.left>=stage.left-1&&img.right<=stage.right+1&&img.top>=stage.top-1&&img.bottom<=stage.bottom+1;})()`);
    }
    await imageClick('Bild vergrößern');await imageClick('Bild vergrößern');
    await waitFor(client,'image zoom is 150 percent',`document.querySelector(${q(imageRoot)}).dataset.imageScale==='1.5'`);
    const stagePoint=await evaluate(client,`(()=>{const r=document.querySelector(${q(imageRoot+' [data-image-stage]')}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...stagePoint,button:'left',clickCount:1});
    await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:stagePoint.x+30,y:stagePoint.y+20,buttons:1,button:'left'});await sleep(150);
    await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:stagePoint.x+30,y:stagePoint.y+20,button:'left'});
    await waitFor(client,'real image pointer drag translates in screen coordinates',`document.querySelector(${q(imageRoot+' img')}).style.transform.includes('translate(30px, 20px)')`);
    await imageTextClick('Beschriften');await setInputByLabel(client,'Bildbeschreibung','Unser Tafelbild: 47 = 40 + 7');
    await imageTextClick('Speichern',imageDialog('Tafelbild beschriften'));
    await imageTextClick('Beschriften');await setInputByLabel(client,'Bildbeschreibung','Dieser Entwurf wird verworfen');await pressAuditKey('Escape');
    await waitFor(client,'caption Escape restores its real opener and preserves saved caption',`!document.querySelector('dialog[open]')&&document.activeElement.textContent.trim()==='Beschriften'&&document.querySelector(${q(imageRoot+' img')}).alt==='Unser Tafelbild: 47 = 40 + 7'`);
    await imageClick('Bild 90° drehen');
    await auditMenu('image','Minimieren');await openAuditWidget('image','Tafelbild');
    await waitFor(client,'image zoom rotation caption and pan survive minimizing',`(()=>{const r=document.querySelector(${q(imageRoot)}),img=r.querySelector('img');return r.dataset.imageScale==='1.5'&&r.dataset.imageRotation==='90'&&img.alt==='Unser Tafelbild: 47 = 40 + 7'&&img.style.transform.includes('translate(30px, 20px)');})()`);
    await auditMenu('image','Widget schließen');await openAuditWidget('image','Tafelbild');
    await waitFor(client,'image and its actual transformations survive complete reopening',`(()=>{const r=document.querySelector(${q(imageRoot)}),img=r.querySelector('img');return img?.naturalWidth===1200&&r.dataset.imageScale==='1.5'&&r.dataset.imageRotation==='90'&&img.alt==='Unser Tafelbild: 47 = 40 + 7'&&img.style.transform.includes('translate(30px, 20px)');})()`);
    await imagePhysicalClick(`document.querySelector('[data-widget-type="image"] button[aria-label$="Einstellungen öffnen"]')`);
    await waitFor(client,'image settings use the native modal',`Boolean(document.querySelector(${q(imageDialog('Tafelbild einstellen'))}))`);
    await pressAuditKey('Escape');await waitFor(client,'image Escape restores gear focus',`!document.querySelector('dialog[open]')&&document.activeElement.matches('[data-widget-type="image"] button[aria-label$="Einstellungen öffnen"]')`);
    await imageClick('Tafelbild-Vollbild öffnen');await waitFor(client,'image lightbox uses native top layer',`Boolean(document.querySelector(${q(imageDialog('Tafelbild-Vollbild'))}))`);
    await imageClick('Bildzoom zurücksetzen',imageDialog('Tafelbild-Vollbild'));
    await waitFor(client,'full screen rotated image is fitted to its own stage',`(()=>{const d=document.querySelector(${q(imageDialog('Tafelbild-Vollbild'))}),s=d.querySelector('[data-image-stage]').getBoundingClientRect(),i=d.querySelector('img').getBoundingClientRect();return i.left>=s.left-1&&i.right<=s.right+1&&i.top>=s.top-1&&i.bottom<=s.bottom+1;})()`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-image-lightbox.png'));
    await pressAuditKey('Escape');await waitFor(client,'lightbox Escape restores its opener',`!document.querySelector('dialog[open]')&&document.activeElement.getAttribute('aria-label')==='Tafelbild-Vollbild öffnen'`);
    await imageUpload(invalidImagePath);await waitFor(client,'unsupported file leaves previous image intact',`document.querySelector(${q(imageRoot+' [role="alert"]')})?.textContent.includes('Nicht unterstütztes Format')&&document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200`);
    await imageUpload(corruptImagePath);await waitFor(client,'corrupted PNG reports processing failure without replacing the image',`document.querySelector(${q(imageRoot+' [role="alert"]')})?.textContent.includes('nicht verarbeitet')&&document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200`);
    await evaluate(client,`window.__imageReader=FileReader;window.FileReader=class extends window.__imageReader{readAsDataURL(file){const handler=this.onload;this.onload=e=>{window.__imagePending=()=>handler?.call(this,e);};super.readAsDataURL(file);}}`);
    try{
      await imageUpload(portraitPath);await waitFor(client,'slow file decoding is actually pending',`Boolean(window.__imagePending)`);
      await evaluate(client,'window.FileReader=window.__imageReader');await imageUpload(imagePath);
      await waitFor(client,'newer upload commits while older read is pending',`document.querySelector(${q(imageRoot)}).dataset.imageRotation==='0'&&document.querySelector(${q(imageRoot+' img')})?.alt.includes('fixture-image-landscape')`);
      await evaluate(client,'window.__imagePending();delete window.__imagePending');await sleep(300);
      if(await evaluate(client,`document.querySelector(${q(imageRoot+' img')}).naturalWidth`)!==1200)throw new Error('Late image decoding overwrites the newer source.');
    }finally{await evaluate(client,'window.FileReader=window.__imageReader;delete window.__imageReader;delete window.__imagePending');}
    await waitFor(client,'all loaded image controls have reachable 44 pixel targets',imageFits);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-image.png'));
    await imageClick('Bild entfernen');await auditMenu('image','Widget schließen');await openAuditWidget('image','Tafelbild');
    await waitFor(client,'removed image remains empty after complete reopening',`!document.querySelector(${q(imageRoot+' img')})&&document.querySelector(${q(imageRoot)}).textContent.includes('Noch kein Bild')`);
    // Add actual material files through the library UI, not through an injected app snapshot.
    await clickSidebar(client,'Materialbibliothek');
    await waitFor(client,'material library page has finished loading',`document.body.textContent.includes('Meine Materialbibliothek')&&Array.from(document.querySelectorAll('button')).some(b=>b.textContent.includes('Material hinzufügen')&&b.getClientRects().length)`);
    for(const [path,title] of [[imagePath,'Materialbild 1/2 und 1/4'],[corruptImagePath,'Beschädigtes Testbild']]){
      await clickButton(client,'Material hinzufügen');await waitFor(client,'material upload choice',`Array.from(document.querySelectorAll('button')).some(b=>b.textContent.includes('Datei hochladen'))`);await clickButton(client,'Datei hochladen');
      await waitFor(client,'material real file input is ready',`Boolean(document.querySelector('#file-upload'))`);
      const doc=await client.send('DOM.getDocument'),{nodeId}=await client.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'#file-upload'});
      await client.send('DOM.setFileInputFiles',{nodeId,files:[path]});
      await waitFor(client,'material file was actually read',`document.body.textContent.includes(${q(path.split('/').pop())})`);
      await setInputByLabel(client,'Titel *',title);await clickButton(client,'Speichern',true);
      await waitFor(client,'material file saved through real library form',`!document.querySelector('#file-upload')&&document.body.textContent.includes(${q(title)})`);
    }
    await clickSidebar(client,'Lehrercockpit');await waitFor(client,'cockpit page restored before image-source audit',`Boolean(document.querySelector('.klassio-widget-dock button[aria-label="Weitere Widgets hinzufügen"]')?.getClientRects().length)`);await openAuditWidget('image','Tafelbild');await auditWidgetMinimum('image');
    const imageSourceGear=()=>imagePhysicalClick(`document.querySelector('[data-widget-type="image"] button[aria-label$="Einstellungen öffnen"]')`);
    const imageSourceDialog=async label=>{await imageSourceGear();await imageTextClick(label,imageDialog('Tafelbild einstellen'));};
    await imagePhysicalClick(`Array.from(document.querySelectorAll(${q(imageRoot+' button')})).find(b=>b.textContent.includes('Materialbibliothek'))`);
    await imageTextClick('Materialbild 1/2 und 1/4',imageDialog('Tafelbild-Material auswählen'));
    await waitFor(client,'actual material PNG decoded and caption committed',`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200&&document.querySelector(${q(imageRoot+' img')})?.alt==='Materialbild 1/2 und 1/4'&&!document.querySelector('dialog[open]')`);
    await imageSourceDialog('Materialbibliothek');await imageTextClick('Beschädigtes Testbild',imageDialog('Tafelbild-Material auswählen'));
    await waitFor(client,'damaged material cannot replace working image',`document.querySelector(${q(imageDialog('Tafelbild-Material auswählen')+' [role="alert"]')})?.textContent.includes('bisherige Bild bleibt')&&document.querySelector(${q(imageRoot+' img')})?.alt==='Materialbild 1/2 und 1/4'`);
    await pressAuditKey('Escape');await waitFor(client,'nested material dialog returns focus to surviving gear',`!document.querySelector('dialog[open]')&&document.activeElement.matches('[data-widget-type="image"] button[aria-label$="Einstellungen öffnen"]')`);
    let acceptImageRemote=false;
    const imageConfirmations=[];
    client.on('Page.javascriptDialogOpening',event=>{if(event.type==='confirm'&&event.message.startsWith('Ein externes Bild lädt Daten')){imageConfirmations.push(acceptImageRemote);void client.send('Page.handleJavaScriptDialog',{accept:acceptImageRemote}).catch(()=>{});}});
    const imageNetworkRequests=[],pendingImages=[];
    const imageBodies={landscape:await fs.readFile(imagePath),portrait:await fs.readFile(portraitPath)};
    const fulfillImage=(requestId,body,status=200)=>client.send('Fetch.fulfillRequest',{requestId,responseCode:status,responseHeaders:[{name:'Content-Type',value:'image/png'},{name:'Cache-Control',value:'public, max-age=3600'}],body:body.toString('base64')});
    client.on('Fetch.requestPaused',event=>{
      if(!event.request.url.startsWith('https://klassio-image-fixture.invalid/'))return;
      imageNetworkRequests.push(event.request.url);
      if(event.request.url.includes('/slow'))pendingImages.push(event.requestId);
      else void fulfillImage(event.requestId,event.request.url.includes('/broken')?Buffer.from('Damaged PNG'):imageBodies.landscape).catch(()=>{});
    });
    await client.send('Fetch.enable',{patterns:[{urlPattern:'https://klassio-image-fixture.invalid/*',requestStage:'Request'}]});
    const waitForImageRequest=async()=>{for(let i=0;i<60;i++){if(pendingImages.length)return;await sleep(50);}console.error('Image source diagnostics',{requests:imageNetworkRequests,confirmations:imageConfirmations,ui:await evaluate(client,`(()=>{const d=document.querySelector(${q(imageDialog('Tafelbild-Webadresse'))});return {input:d?.querySelector('input')?.value,text:d?.innerText,focus:document.activeElement?.outerHTML};})()`)});throw Error('Actual delayed image request never arrived');};
    try{
      const applyImageAddress=async url=>{await setInputByLabel(client,'HTTPS-Bildadresse',url);await imageTextClick('Übernehmen',imageDialog('Tafelbild-Webadresse'));};
      await imageSourceDialog('Web-URL');await applyImageAddress('https://klassio-image-fixture.invalid/declined.png');
      await waitFor(client,'declined remote address keeps current image and editable dialog',`Boolean(document.querySelector(${q(imageDialog('Tafelbild-Webadresse'))}))&&document.querySelector(${q(imageRoot+' img')}).alt==='Materialbild 1/2 und 1/4'`);
      if(imageNetworkRequests.length)throw Error('Declined external image was still requested');
      acceptImageRemote=true;await applyImageAddress('https://klassio-image-fixture.invalid/broken.png');
      await waitFor(client,'unreadable HTTPS image leaves material intact',`document.querySelector(${q(imageDialog('Tafelbild-Webadresse')+' [role="alert"]')})?.textContent.includes('bisherige Bild bleibt')&&document.querySelector(${q(imageRoot+' img')}).alt==='Materialbild 1/2 und 1/4'`);
      await applyImageAddress('https://klassio-image-fixture.invalid/slow-cancel.png');await waitForImageRequest();await waitFor(client,'actual slow image request paused',`Boolean(document.querySelector(${q(imageDialog('Tafelbild-Webadresse')+' [role="status"]')}))`);
      await waitFor(client,'slow image is held by actual browser',`document.querySelector(${q(imageDialog('Tafelbild-Webadresse')+' [role="status"]')})?.textContent.includes('geprüft')`);
      await pressAuditKey('Escape');
      for(const id of pendingImages.splice(0))await fulfillImage(id,imageBodies.portrait).catch(()=>{});
      await sleep(250);if(await evaluate(client,`document.querySelector(${q(imageRoot+' img')}).alt`)!=='Materialbild 1/2 und 1/4')throw Error('Cancelled address replaced previous image');
      await imageSourceDialog('Web-URL');await applyImageAddress('https://klassio-image-fixture.invalid/slow-old.png');await waitForImageRequest();await waitFor(client,'source inspection is visibly pending',`Boolean(document.querySelector(${q(imageDialog('Tafelbild-Webadresse')+' [role="status"]')}))`);
      await applyImageAddress('https://klassio-image-fixture.invalid/landscape.png');
      await waitFor(client,'new valid HTTPS source replaces only after decoding with its own caption',`!document.querySelector('dialog[open]')&&document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200&&document.querySelector(${q(imageRoot+' img')})?.alt==='Web-Bild'`);
      for(const id of pendingImages.splice(0))await fulfillImage(id,imageBodies.portrait).catch(()=>{});
      await sleep(250);if(await evaluate(client,`document.querySelector(${q(imageRoot+' img')}).naturalWidth`)!==1200)throw Error('Old remote source replaced newer image');
      await imageClick('Bild 90° drehen');await imageClick('Bild vergrößern');
      for(const action of ['Minimieren','Widget schließen']){await auditMenu('image',action);await openAuditWidget('image','Tafelbild');await waitFor(client,'actual HTTPS image transforms survive '+action,`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200&&document.querySelector(${q(imageRoot)}).dataset.imageRotation==='90'&&document.querySelector(${q(imageRoot)}).dataset.imageScale==='1.25'&&document.querySelector(${q(imageRoot+' img')}).alt==='Web-Bild'`);}
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-image-sources.png'));
      await imageClick('Bild entfernen');
      console.log('✓ Image sources: real library PNG selection, damaged material preservation, caption Escape/focus, nested dialog fallback, declined URL makes no request, broken/slow/cancelled HTTPS preservation, latest source wins and web transforms survive full reopening.');
    }finally{await client.send('Fetch.disable');}
    // Real native input on both image stages; no injected widget settings.
    await imageUpload(imagePath);
    await waitFor(client,'local image ready for contact tests',`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===1200`);
    const panMouse=(type,p,typeName='mouse',button='left',buttons=1)=>client.send('Input.dispatchMouseEvent',{type,...p,pointerType:typeName,button,buttons,clickCount:1});
    const panPosition=(root,x,y)=>`document.querySelector(${q(root+' img')}).style.transform.includes(${q('translate('+x+'px, '+y+'px)')})`;
    const verifyPanContacts=async(root,label)=>{
      await imageClick('Bildzoom zurücksetzen',root);await imageClick('Bild vergrößern',root);await imageClick('Bild vergrößern',root);
      await waitFor(client,label+' zoom ready for direct manipulation',`document.querySelector(${q(imageRoot)}).dataset.imageScale==='1.5'&&getComputedStyle(document.querySelector(${q(root+' [data-image-stage]')})).touchAction==='none'`);
      const point=await evaluate(client,`(() => {const r=document.querySelector(${q(root+' [data-image-stage]')}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      await panMouse('mousePressed',point,'pen');await panMouse('mouseMoved',{x:point.x+20,y:point.y+10},'pen');await panMouse('mouseReleased',{x:point.x+20,y:point.y+10},'pen','left',0);
      await waitFor(client,label+' native pen pan uses screen coordinates',panPosition(root,20,10));
      const finger={...point,id:41};
      await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[finger]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...finger,x:finger.x+10,y:finger.y+15}]});await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await waitFor(client,label+' finger pan works after pen release',panPosition(root,30,25));
      await evaluate(client,`(() => {const s=document.querySelector(${q(root+' [data-image-stage]')});window.__panContacts=[];for(const type of ['pointerdown','pointerup'])s.addEventListener(type,e=>window.__panContacts.push({type,id:e.pointerId,trusted:e.isTrusted}),{capture:true});})()`);
      const first={...point,id:51},second={x:point.x+60,y:point.y+50,id:52};
      await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[first]});
      await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+15,y:first.y+10}]});
      await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{...first,x:first.x+15,y:first.y+10},second]});
      await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+15,y:first.y+10},{...second,x:second.x+30,y:second.y+20}]});
      await waitFor(client,label+' moving a second finger cannot move the image',panPosition(root,45,35));
      // The Chromium backend's partial end lists the contact to release.
      await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[{...second,x:second.x+30,y:second.y+20}]});
      await waitFor(client,label+' second contact really releases first',`(() => {const a=window.__panContacts,d=a.filter(e=>e.type==='pointerdown'),u=a.filter(e=>e.type==='pointerup');return d.length===2&&d[0].id!==d[1].id&&u.length===1&&u[0].id===d[1].id&&a.every(e=>e.trusted);})()`);
      await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+20,y:first.y+15}]});await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await waitFor(client,label+' first finger retains ownership after secondary release',panPosition(root,50,40));
      await evaluate(client,`document.querySelector(${q(root+' [data-image-stage]')}).addEventListener('gotpointercapture',e=>window.__panCapture=e.pointerId,{once:true});delete window.__panCapture`);
      await panMouse('mousePressed',point);await panMouse('mouseMoved',{x:point.x+10,y:point.y+5});
      await waitFor(client,label+' real pointer capture acquired',`Number.isInteger(window.__panCapture)`);
      await evaluate(client,`document.querySelector(${q(root+' [data-image-stage]')}).releasePointerCapture(window.__panCapture)`);
      await panMouse('mouseMoved',{x:point.x+30,y:point.y+20});await panMouse('mouseReleased',{x:point.x+30,y:point.y+20},'mouse','left',0);
      await waitFor(client,label+' capture loss saves last position and rejects later movement',panPosition(root,60,45));
      const cancelled={...point,id:61};
      await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[cancelled]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...cancelled,x:cancelled.x+10,y:cancelled.y+10}]});await client.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
      await waitFor(client,label+' cancelled contact keeps its last genuine position',panPosition(root,70,55));
      await panMouse('mousePressed',point);await panMouse('mouseReleased',{x:point.x+5,y:point.y+5},'mouse','left',0);
      await waitFor(client,label+' immediate release commits its final coordinates',panPosition(root,75,60));
      await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-image-pan-'+label+'.png'));
    };
    await verifyPanContacts(imageRoot,'window');
    // Right-button motion must not become a pan; dismiss its native menu before continuing.
    const noPanPoint=await evaluate(client,`(() => {const r=document.querySelector(${q(imageRoot+' [data-image-stage]')}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await panMouse('mousePressed',noPanPoint,'mouse','right',2);await panMouse('mouseMoved',{x:noPanPoint.x+20,y:noPanPoint.y+20},'mouse','right',2);await panMouse('mouseReleased',{x:noPanPoint.x+20,y:noPanPoint.y+20},'mouse','right',0);await pressAuditKey('Escape');
    await waitFor(client,'right mouse button does not shift the image',panPosition(imageRoot,75,60));
    for(const action of ['Minimieren','Widget schließen']){await auditMenu('image',action);await openAuditWidget('image','Tafelbild');await waitFor(client,'native panned image restores exact coordinates after '+action,panPosition(imageRoot,75,60));}
    await imageClick('Tafelbild-Vollbild öffnen');const panLightbox=imageDialog('Tafelbild-Vollbild');
    await verifyPanContacts(panLightbox,'lightbox');
    const heldPoint=await evaluate(client,`(() => {const r=document.querySelector(${q(panLightbox+' [data-image-stage]')}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,id:71};})()`);
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[heldPoint]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...heldPoint,x:heldPoint.x+10,y:heldPoint.y+5}]});
    await waitFor(client,'lightbox held gesture reaches last visible position',panPosition(panLightbox,85,65));await pressAuditKey('Escape');await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await waitFor(client,'closing lightbox commits held gesture to window',`!document.querySelector('dialog[open]')&&(${panPosition(imageRoot,85,65)})`);
    await auditMenu('image','Widget schließen');await openAuditWidget('image','Tafelbild');await waitFor(client,'held lightbox position survives complete widget reopening',panPosition(imageRoot,85,65));
    const replacedPoint=await evaluate(client,`(() => {const r=document.querySelector(${q(imageRoot+' [data-image-stage]')}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,id:81};})()`);
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[replacedPoint]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...replacedPoint,x:replacedPoint.x+5,y:replacedPoint.y+5}]});
    await imageClick('Bild vergrößern');await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await waitFor(client,'zoom during held contact preserves latest pan and ends old ownership',`document.querySelector(${q(imageRoot)}).dataset.imageScale==='1.75'&&(${panPosition(imageRoot,90,70)})`);
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[replacedPoint]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...replacedPoint,x:replacedPoint.x+5,y:replacedPoint.y+5}]});
    await imageClick('Bild 90° drehen');await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await waitFor(client,'rotation during held contact preserves latest pan and ignores late release',`document.querySelector(${q(imageRoot)}).dataset.imageRotation==='90'&&(${panPosition(imageRoot,95,75)})`);
    await auditMenu('image','Widget schließen');await openAuditWidget('image','Tafelbild');await waitFor(client,'held-contact transformations survive complete reopen',`document.querySelector(${q(imageRoot)}).dataset.imageScale==='1.75'&&document.querySelector(${q(imageRoot)}).dataset.imageRotation==='90'&&(${panPosition(imageRoot,95,75)})`);
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[replacedPoint]});await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...replacedPoint,x:replacedPoint.x+5,y:replacedPoint.y+5}]});
    await imageUpload(portraitPath);await waitFor(client,'new local source invalidates old active pan',`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===400&&document.querySelector(${q(imageRoot)}).dataset.imageScale==='1'&&(${panPosition(imageRoot,0,0)})`);await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await auditMenu('image','Widget schließen');await openAuditWidget('image','Tafelbild');await waitFor(client,'late contact release cannot overwrite replacement image position',`document.querySelector(${q(imageRoot+' img')})?.naturalWidth===400&&(${panPosition(imageRoot,0,0)})`);
    await imageClick('Bild entfernen');
    console.log('✓ Image contact boundaries: native pen/finger/multiple contacts, secondary release IDs, capture loss, cancellation, final release coordinates, right button, both stages, held lightbox close and replacement source; exact pan restoration without saved-state injection.');
    // Finish the isolation boundary: a reopened empty image window must not
    // cover the toolbar of the later board-sized drawing test.
    await auditMenu('image','Widget schließen');
    console.log('✓ Tafelbild: actual PNG upload and invalid/corrupt preservation, all rotations fitted, physical pan, zoom/caption/minimize/complete restore, native dialogs and focus, lightbox sizing, latest upload wins and durable removal.');

    const practiceFixture={"colors":[{"name":"Grün","recipe":["yellow","blue"],"hint":"Gelb und Blau ergeben im vereinfachten Malfarbenmodell Grün."},{"name":"Orange","recipe":["red","yellow"],"hint":"Rot und Gelb ergeben Orange."},{"name":"Violett","recipe":["red","blue"],"hint":"Rot und Blau ergeben Violett."},{"name":"Rosa","recipe":["red","white"],"hint":"Weiß hellt Rot zu Rosa auf."},{"name":"Hellgrün","recipe":["yellow","blue","white"],"hint":"Mische zuerst Grün aus Gelb und Blau. Weiß hellt es auf."}],"paintLabels":{"red":"Rot","yellow":"Gelb","blue":"Blau","white":"Weiß"},"clocks":[{"text":"Stelle drei Uhr ein.","hour":3,"minute":0},{"text":"Stelle halb fünf ein.","hour":4,"minute":30},{"text":"Stelle Viertel vor zwölf ein.","hour":11,"minute":45},{"text":"Stelle Viertel nach neun ein.","hour":9,"minute":15},{"text":"Stelle zehn nach zehn ein.","hour":10,"minute":10}],"weather":[{"id":"sun","label":"Sonne","emoji":"☀️","text":"Es ist sonnig und warm: 25 °C. Wähle aus diesen Dingen etwas für Kopf und Oberkörper.","required":["kappe","tshirt"],"optional":[],"explanation":"Leichte Kleidung und eine Kappe passen. Schatten und Sonnenschutz sind zusätzlich wichtig."},{"id":"rain","label":"Regen","emoji":"🌧️","text":"Es regnet bei 10 °C. Wähle aus diesen Dingen Schutz für Oberkörper und Füße.","required":["jacke","stiefel"],"optional":["schirm","tshirt"],"explanation":"Eine Regenjacke und geeignete Stiefel halten dich trocken. Ein Schirm ist bei Regen ohne Gewitter zusätzlich möglich."},{"id":"cloud","label":"Wolken","emoji":"☁️","text":"Es ist bewölkt und kühl: 12 °C. Wähle zwei Schichten für den Oberkörper.","required":["jacke","tshirt"],"optional":[],"explanation":"T-Shirt und Jacke sind zwei Schichten. Wolken allein sagen nicht, wie kalt es ist: Achte auch auf Temperatur und Wind."},{"id":"snow","label":"Schnee","emoji":"❄️","text":"Es schneit bei 0 °C. Wähle aus diesen Dingen etwas für Kopf, Hände, Oberkörper und Füße.","required":["winterjacke","stiefel","handschuhe","haube"],"optional":["tshirt"],"explanation":"Winterjacke, Mütze, Handschuhe und geeignete Stiefel wärmen. Darunter gehören passende weitere Kleidungsschichten."},{"id":"tempest","label":"Gewitter","emoji":"🌩️","text":"Du hörst Donner. Was ist jetzt wichtig?","required":["shelter"],"optional":[],"explanation":"Geh mit einer erwachsenen Person sofort in ein festes Gebäude. Ein Regenschirm, ein Baum oder eine offene Hütte schützen nicht vor Blitzschlag."}],"items":[{"id":"kappe","label":"Sonnenkappe","emoji":"🧢"},{"id":"tshirt","label":"T-Shirt","emoji":"👕"},{"id":"jacke","label":"Regenjacke","emoji":"🧥"},{"id":"winterjacke","label":"Winterjacke","emoji":"🧥"},{"id":"stiefel","label":"Stiefel","emoji":"🥾"},{"id":"handschuhe","label":"Handschuhe","emoji":"🧤"},{"id":"schirm","label":"Regenschirm","emoji":"☂️"},{"id":"haube","label":"Wollmütze","emoji":"🧶"}],"puzzles":[{"name":"Sehr leicht: Herz ❤️","size":2,"rows":4,"presets":[[0,1],[1,1],[1,1],[0,1]]},{"name":"Leicht: Tannenbaum 🌲","size":2,"rows":5,"presets":[[0,4],[0,4],[1,4],[1,4],[0,6]]},{"name":"Leicht: Schmetterling 🦋","size":2,"rows":4,"presets":[[1,0],[1,3],[0,3],[1,0]]},{"name":"Mittel: Bunte Krone 👑","size":3,"rows":6,"presets":[[0,2,0],[3,3,0],[0,3,4],[0,2,4],[5,0,0],[5,0,2]]},{"name":"Knifflig: Rakete 🚀","size":3,"rows":6,"presets":[[0,0,1],[0,1,2],[0,2,2],[0,2,6],[3,3,6],[1,0,0]]},{"name":"Sehr knifflig: Bunte Spinne 🕷️","size":4,"rows":8,"presets":[[6,5,0,0],[0,6,5,0],[6,0,0,5],[5,6,4,0],[0,4,6,5],[1,0,6,0],[0,1,0,6],[6,1,0,0]]},{"name":"Fortgeschritten: Turm 🏰","size":4,"rows":6,"presets":[[0,2,0,6],[0,2,1,6],[0,3,2,2],[0,3,2,6],[4,4,2,6],[4,4,4,4]]},{"name":"Fortgeschritten: Maske 🎭","size":5,"rows":7,"presets":[[5,0,5,0,0],[5,5,5,2,0],[0,5,6,2,2],[0,5,5,6,2],[0,0,5,5,5],[0,0,0,5,5],[0,0,0,0,5]]},{"name":"Profi: Mandala 🌺","size":5,"rows":8,"presets":[[3,0,0,0,3],[0,3,0,3,0],[0,0,5,0,0],[0,5,1,5,0],[3,0,1,0,3],[0,3,4,3,0],[0,4,4,4,0],[4,0,4,0,4]]},{"name":"Meister: Phönix 🦅","size":6,"rows":8,"presets":[[0,0,0,0,1,1],[0,0,0,1,1,3],[0,0,1,1,3,3],[1,1,1,3,3,0],[1,1,3,3,0,0],[0,1,3,0,0,0],[0,0,3,4,0,0],[0,0,0,4,4,0]]},{"name":"Meister: Pixel-Alien 👾","size":6,"rows":9,"presets":[[0,0,2,2,0,0],[0,2,2,2,2,0],[2,2,6,2,2,2],[2,2,2,2,2,2],[2,0,2,2,0,2],[0,2,2,2,2,0],[0,0,2,2,0,0],[0,2,0,0,2,0],[2,0,0,0,0,2]]},{"name":"Großmeister: Diamant 💎","size":6,"rows":10,"presets":[[0,0,0,0,0,2],[0,0,0,0,2,2],[0,0,0,2,2,5],[0,0,2,2,5,5],[0,2,2,5,5,2],[2,2,5,5,2,0],[2,5,5,2,0,0],[5,5,2,0,0,0],[5,2,0,0,0,0],[2,0,0,0,0,0]]},{"name":"Ultra-Knifflig: Labyrinth 🕸️","size":7,"rows":10,"presets":[[6,6,6,6,6,6,6],[6,0,0,0,0,0,0],[6,0,6,6,6,6,6],[6,0,6,0,0,0,6],[6,0,6,0,6,0,6],[6,0,6,0,6,0,6],[6,0,0,0,6,0,6],[6,6,6,6,6,0,6],[0,0,0,0,0,0,6],[6,6,6,6,6,6,6]]},{"name":"Extrem: Yin Yang ☯️","size":6,"rows":10,"presets":[[0,0,6,6,6,6],[0,6,6,6,6,6],[6,6,6,0,0,6],[6,6,6,0,0,6],[6,6,6,6,6,6],[0,0,0,0,0,0],[0,0,0,6,6,0],[0,0,0,6,6,0],[0,0,0,0,0,0],[0,0,0,0,0,0]]},{"name":"Große Herausforderung: Mega-Mosaik 🌌","size":8,"rows":11,"presets":[[1,2,3,4,5,6,1,2],[2,3,4,5,6,1,2,3],[3,4,5,6,1,2,3,4],[4,5,0,0,0,0,4,5],[5,6,0,3,3,0,5,6],[6,1,0,3,3,0,6,1],[1,2,0,0,0,0,1,2],[2,3,4,5,6,1,2,3],[3,4,5,6,1,2,3,4],[4,5,6,1,2,3,4,5],[5,6,1,2,3,4,5,6]]}],"riddles":[{"category":"Scherzfragen","q":"Was hat einen Hals, aber keinen Kopf?","a":"Eine Flasche","hint":"Du kannst Wasser hineingießen.","emoji":"🧴"},{"category":"Tiere","q":"Wer trägt sein Haus auf dem Rücken und kriecht langsam?","a":"Eine Schnecke","hint":"Das Haus ist ein spiraliges Gehäuse.","emoji":"🐌"},{"category":"Tiere","q":"Ich habe lange Ohren, weiches Fell und hüpfe. Wer bin ich?","a":"Ein Hase","hint":"Mein Name beginnt mit H.","emoji":"🐰"},{"category":"Tiere","q":"Ich bin ein kleines Nagetier mit langem Schwanz. Wer bin ich?","a":"Eine Maus","hint":"Mein Name beginnt mit M.","emoji":"🐭"},{"category":"Schule","q":"Ich habe Blätter, aber bin kein Baum. In mir stehen Geschichten. Was bin ich?","a":"Ein Buch","hint":"Du kannst darin lesen.","emoji":"📚"},{"category":"Schule","q":"Ich mache Bleistiftspuren weg und werde dabei kleiner. Was bin ich?","a":"Ein Radiergummi","hint":"Du reibst mich über das Papier.","emoji":"✏️"},{"category":"Schule","q":"In meinem Bauch wohnen deine Stifte. Was bin ich?","a":"Ein Federmäppchen","hint":"Du findest mich in der Schultasche.","emoji":"🎒"},{"category":"Natur","q":"Ich falle als Tropfen aus Wolken und mache den Boden nass. Was bin ich?","a":"Regen","hint":"Pflanzen brauchen das Wasser.","emoji":"🌧️"},{"category":"Natur","q":"Ich bin ein Stern und wärme die Erde. Wer bin ich?","a":"Die Sonne","hint":"Du siehst mich am Tag am Himmel.","emoji":"☀️"},{"category":"Natur","q":"Ich falle im Winter als kleine Eiskristalle aus Wolken. Was bin ich?","a":"Schnee","hint":"Aus mir kannst du einen Schneemann bauen.","emoji":"❄️"},{"category":"Scherzfragen","q":"Welcher Kopf kann nicht denken und wächst im Garten?","a":"Ein Kohlkopf","hint":"Du kannst ihn essen.","emoji":"🥬"},{"category":"Scherzfragen","q":"Was wird nasser, je mehr du dich damit abtrocknest?","a":"Ein Handtuch","hint":"Du benutzt es nach dem Waschen.","emoji":"🧼"}]};
    const practiceRoot=type=>'[data-widget-type="'+type+'"] [data-practice-root]';
    const practiceFits=root=>`(() => {const el=document.querySelector(${q(root)});if(!el)return false;const r=el.getBoundingClientRect();return el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1&&Array.from(el.querySelectorAll('button,input,select')).every(b=>{const t=b.getBoundingClientRect();return t.width>=44&&t.height>=44&&t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1&&(b.disabled||b.contains(document.elementFromPoint(t.x+t.width/2,t.y+t.height/2)));});})()`;
    const practiceScreen=async type=>{try{await waitFor(client,type+' native learning controls fit',practiceFits(practiceRoot(type)));}catch(error){console.error('Learning control geometry',await evaluate(client,`(() => {const el=document.querySelector(${q(practiceRoot(type))}),r=el.getBoundingClientRect();return {root:{width:r.width,height:r.height,scrollWidth:el.scrollWidth,clientWidth:el.clientWidth,scrollHeight:el.scrollHeight,clientHeight:el.clientHeight},controls:Array.from(el.querySelectorAll('button,input,select')).map(b=>{const t=b.getBoundingClientRect(),hit=document.elementFromPoint(t.x+t.width/2,t.y+t.height/2);return {label:b.getAttribute('aria-label')||b.innerText,width:t.width,height:t.height,inside:t.left>=r.left-1&&t.right<=r.right+1&&t.top>=r.top-1&&t.bottom<=r.bottom+1,hit:b.disabled||b.contains(hit),cover:hit?.tagName};})};})()`));throw error;}await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'.png'));};
    const practiceRestore=async(type,label,search=label)=>{
      const root=practiceRoot(type),snapshot=await evaluate(client,`({text:document.querySelector(${q(root)}).innerText,inputs:Array.from(document.querySelectorAll(${q(root+' input')})).map(i=>i.value),pressed:Array.from(document.querySelectorAll(${q(root+' [aria-pressed]')})).map(b=>b.getAttribute('aria-pressed')),colors:Array.from(document.querySelectorAll(${q(root+' [data-color]')})).map(c=>c.dataset.color)})`);
      for(const action of ['Minimieren','Widget schließen']){await auditMenu(type,action);await openAuditWidget(type,search,label);await waitFor(client,type+' exact lesson content survives '+action,`JSON.stringify(({text:document.querySelector(${q(root)}).innerText,inputs:Array.from(document.querySelectorAll(${q(root+' input')})).map(i=>i.value),pressed:Array.from(document.querySelectorAll(${q(root+' [aria-pressed]')})).map(b=>b.getAttribute('aria-pressed')),colors:Array.from(document.querySelectorAll(${q(root+' [data-color]')})).map(c=>c.dataset.color)}))===${q(JSON.stringify(snapshot))}`);await practiceScreen(type);}
    };
    const practiceSelect=async(root,label,value)=>{await evaluate(client,`(() => {const el=document.querySelector(${q(root+' select[aria-label="'+label+'"]')});el.value=${q(String(value))};el.dispatchEvent(new Event('change',{bubbles:true}));})()`);await waitFor(client,'practice selection '+label,`document.querySelector(${q(root+' select[aria-label="'+label+'"]')}).value===${q(String(value))}`);};

    // Actual weather entry: controlled provider responses, no real location or invented live data.
    await evaluate(client,`(() => {
      window.__weather={fetch:window.fetch,geo:navigator.geolocation.getCurrentPosition,code:0,temperature:12.4,fail:false,bad:false,locationCalls:0};
      const f=window.__weather,reply=data=>Promise.resolve(new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}}));
      navigator.geolocation.getCurrentPosition=(success,error)=>{f.locationCalls++;f.geoSuccess=success;f.geoError=error;};
      window.fetch=(url,options)=>{
        const u=String(url);if(!u.includes('open-meteo.com'))return f.fetch(url,options);
        if(f.fail)return Promise.reject(new TypeError('Fixture unavailable'));
        if(u.includes('/v1/search')){
          const name=new URL(u).searchParams.get('name');
          if(name==='Langsam')return new Promise(resolve=>f.slow=()=>resolve(new Response(JSON.stringify({results:[{name:'Langsam',latitude:48,longitude:16}]}),{status:200})));
          return reply({results:name==='Unbekannt'?[]:[{name,latitude:name==='Rankweil'?47.27:47.24,longitude:9.6}]});
        }
        return reply({current:{temperature_2m:f.bad?null:f.temperature,weather_code:f.code}});
      };
    })()`);
    try {
      await openAuditWidget('weather','Aktueller Wetterbericht');await auditWidgetMinimum('weather');const weatherRoot=practiceRoot('weather'),weatherState=`document.querySelector(${q(weatherRoot)})`;
      await waitFor(client,'initial weather place and actual fetch timestamp',`${weatherState}.dataset.weatherStatus==='loaded'&&${weatherState}.dataset.weatherPlace==='Wien'&&Boolean(${weatherState}.querySelector('time'))`);
      if(await evaluate(client,'window.__weather.locationCalls')!==0)throw Error('Automatic weather location request');
      const weatherCases=[[0,'Sonnig'],[1,'Überwiegend klar'],[2,'Teilweise bewölkt'],[3,'Bedeckt'],[45,'Nebel'],[48,'Nebel'],[51,'Nieselregen'],[53,'Nieselregen'],[55,'Nieselregen'],[56,'Gefrierender Nieselregen'],[57,'Gefrierender Nieselregen'],[61,'Regen'],[63,'Regen'],[65,'Regen'],[66,'Gefrierender Regen'],[67,'Gefrierender Regen'],[71,'Schnee'],[73,'Schnee'],[75,'Schnee'],[77,'Schnee'],[80,'Regen'],[81,'Regen'],[82,'Regen'],[85,'Schnee'],[86,'Schnee'],[95,'Gewitter'],[96,'Gewitter'],[97,'Gewitter'],[99,'Gewitter']];
      for(const [code,label] of weatherCases){await evaluate(client,`window.__weather.code=${code}`);await natureClick(weatherRoot,'Erneut laden');await waitFor(client,'actual weather code '+code+' is '+label,`${weatherState}.dataset.weatherStatus==='loaded'&&${weatherState}.querySelector('[data-weather-condition]').textContent===${q(label)}`);}
      await evaluate(client,'window.__weather.code=0;window.__weather.temperature=-3.7');await setInputByLabel(client,'Wetterort','Feldkirch');await clickSelector(client,weatherRoot+' [aria-label="Wetter suchen"]');
      await waitFor(client,'weather search commits location and negative temperature',`${weatherState}.dataset.weatherPlace==='Feldkirch'&&${weatherState}.querySelector('[data-weather-temperature]').textContent==='-4 °C'`);await practiceScreen('weather');
      await setInputByLabel(client,'Wetterort','Unbekannt');await clickSelector(client,weatherRoot+' [aria-label="Wetter suchen"]');await waitFor(client,'unknown weather place preserves actual prior data',`${weatherState}.dataset.weatherStatus==='error'&&${weatherState}.dataset.weatherPlace==='Feldkirch'&&${weatherState}.textContent.includes('Ort nicht gefunden')&&${weatherState}.textContent.includes('Letzter gespeicherter Stand')`);
      await setInputByLabel(client,'Wetterort','Langsam');await clickSelector(client,weatherRoot+' [aria-label="Wetter suchen"]');await waitFor(client,'slow weather search actually pending','typeof window.__weather.slow===\'function\'');
      await setInputByLabel(client,'Wetterort','Rankweil');await clickSelector(client,weatherRoot+' [aria-label="Wetter suchen"]');await waitFor(client,'newer weather search wins',`${weatherState}.dataset.weatherStatus==='loaded'&&${weatherState}.dataset.weatherPlace==='Rankweil'`);await evaluate(client,'window.__weather.slow()');await sleep(250);
      if(await evaluate(client,`${weatherState}.dataset.weatherPlace`)!=='Rankweil')throw Error('Late weather overwrote newer search');
      await evaluate(client,'window.__weather.bad=true');await natureClick(weatherRoot,'Erneut laden');await waitFor(client,'malformed weather preserves real measurement',`${weatherState}.dataset.weatherStatus==='error'&&${weatherState}.textContent.includes('ungültige Daten')&&${weatherState}.querySelector('[data-weather-temperature]').textContent==='-4 °C'`);
      await evaluate(client,'window.__weather.bad=false;window.__weather.fail=true');await client.send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});await natureClick(weatherRoot,'Erneut laden');await waitFor(client,'offline weather is explicitly stale',`${weatherState}.dataset.weatherStatus==='offline'&&${weatherState}.textContent.includes('Letzter gespeicherter Stand')`);
      await setInputByLabel(client,'Wetterort','Entwurf bleibt');
      for(const action of ['Minimieren','Widget schließen']){await auditMenu('weather',action);await openAuditWidget('weather','Aktueller Wetterbericht');await waitFor(client,'weather real place temperature and draft survive '+action,`${weatherState}.dataset.weatherStatus==='offline'&&${weatherState}.dataset.weatherPlace==='Rankweil'&&${weatherState}.querySelector('input').value==='Entwurf bleibt'&&${weatherState}.querySelector('[data-weather-temperature]').textContent==='-4 °C'`);await practiceScreen('weather');}
      await client.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});await evaluate(client,'window.__weather.fail=false');await natureClick(weatherRoot,'Erneut laden');await waitFor(client,'weather recovers online',`${weatherState}.dataset.weatherStatus==='loaded'`);
      await natureClick(weatherRoot,'Mein Standort');await waitFor(client,'location request requires explicit action','window.__weather.locationCalls===1');await evaluate(client,'window.__weather.geoError({code:1})');await waitFor(client,'denied location preserves deliberately selected place',`${weatherState}.dataset.weatherStatus==='error'&&${weatherState}.dataset.weatherPlace==='Rankweil'&&${weatherState}.textContent.includes('Standortzugriff nicht möglich')`);
      await natureClick(weatherRoot,'Mein Standort');await setInputByLabel(client,'Wetterort','Feldkirch');await clickSelector(client,weatherRoot+' [aria-label="Wetter suchen"]');await waitFor(client,'weather search supersedes pending location',`${weatherState}.dataset.weatherPlace==='Feldkirch'&&${weatherState}.dataset.weatherStatus==='loaded'`);await evaluate(client,'window.__weather.geoSuccess({coords:{latitude:48,longitude:16}})');await sleep(250);
      if(await evaluate(client,`${weatherState}.dataset.weatherPlace`)!=='Feldkirch')throw Error('Late geolocation overwrote typed location');
      await practiceScreen('weather');await auditMenu('weather','Widget schließen');
      console.log('✓ Independent weather entry: all WMO codes, real search, negative temperatures, missing/malformed/offline data, latest request wins, explicit/denied/late location, native targets and complete restore.');
    } finally {
      await client.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});await evaluate(client,'window.fetch=window.__weather.fetch;navigator.geolocation.getCurrentPosition=window.__weather.geo;delete window.__weather');
    }

    await openAuditWidget('colormixer','Kunst Farbmischung');await auditWidgetMinimum('colormixer');
    const paintRoot=practiceRoot('colormixer');
    for(let i=0;i<practiceFixture.colors.length;i++){
      await waitFor(client,'displayed paint target',`document.querySelector(${q(paintRoot+' h3')}).textContent.includes(${q(practiceFixture.colors[i].name)})`);
      if(i===0){await natureClick(paintRoot,'Rot');await natureClick(paintRoot,'Mischen & prüfen');await waitFor(client,'wrong paint feedback',`document.querySelector(${q(paintRoot+' [role="status"]')}).textContent.startsWith('Noch nicht.')`);await natureClick(paintRoot,'Leeren');}
      for(const p of practiceFixture.colors[i].recipe)await natureClick(paintRoot,practiceFixture.paintLabels[p]);
      await natureClick(paintRoot,'Mischen & prüfen');await waitFor(client,'actual matching paint answer',`document.querySelector(${q(paintRoot+' [role="status"]')}).textContent.startsWith('Richtig!')`);
      await practiceScreen('colormixer');
      await natureClick(paintRoot,'Mischen & prüfen');await waitFor(client,'paint cannot farm the same solved task',`document.querySelector(${q(paintRoot)}).textContent.includes(${q((i+1)+' gelöst')})`);
      if(i===0){await natureClick(paintRoot,'Tipp zeigen');await practiceRestore('colormixer','Kunst Farbmischung');}
      await natureClick(paintRoot,'Nächste Aufgabe');
    }
    await auditMenu('colormixer','Widget schließen');

    await openAuditWidget('clocksync','Uhrzeit-Macher');await auditWidgetMinimum('clocksync');
    const clockPracticeRoot=practiceRoot('clocksync');
    for(let i=0;i<practiceFixture.clocks.length;i++){
      const task=practiceFixture.clocks[i];
      await clickSelector(client,clockPracticeRoot+' [aria-label="'+task.hour+' Uhr einstellen"]');
      await clickSelector(client,clockPracticeRoot+' [aria-label="'+task.minute+' Minuten einstellen"]');
      await waitFor(client,'real clock solution '+i,`document.querySelector(${q(clockPracticeRoot+' [role="status"]')}).textContent.includes('Richtig eingestellt!')`);
      const angle=(task.hour%12)*30+task.minute*0.5;
      await waitFor(client,'hour hand moves between numbers',`document.querySelector(${q(clockPracticeRoot+' [data-clock-hand="hour"]')}).getAttribute('transform')===${q('rotate('+angle+' 50 50)')}`);
      if(i===1){await natureClick(clockPracticeRoot,'Digitalhilfe zeigen');await practiceRestore('clocksync','Uhrzeit-Macher');}
      await practiceScreen('clocksync');await natureClick(clockPracticeRoot,'Nächste Uhr');
    }
    await clickSelector(client,clockPracticeRoot+' [aria-label="11 Uhr einstellen"]');await clickSelector(client,clockPracticeRoot+' [aria-label="55 Minuten einstellen"]');await natureClick(clockPracticeRoot,'Minute +5');await natureClick(clockPracticeRoot,'Digitalhilfe zeigen');
    await waitFor(client,'clock minute carry reaches twelve',`document.querySelector(${q(clockPracticeRoot)}).textContent.includes('Eingestellt: 12:00')`);
    await natureClick(clockPracticeRoot,'Minute −5');await waitFor(client,'clock reverse carry restores eleven fifty-five',`document.querySelector(${q(clockPracticeRoot)}).textContent.includes('Eingestellt: 11:55')`);
    await auditMenu('clocksync','Widget schließen');

    await openAuditWidget('kidweather','Wetterfrosch Station');await auditWidgetMinimum('kidweather');
    const clothingRoot=practiceRoot('kidweather');
    const clothingButton=id=>practiceFixture.items.find(x=>x.id===id);
    for(let i=0;i<practiceFixture.weather.length;i++){
      const task=practiceFixture.weather[i];
      if(task.id==='tempest'){
        await natureClick(clothingRoot,'☂️ Den Schirm aufspannen');await natureClick(clothingRoot,'Auswahl prüfen');await waitFor(client,'umbrella never marked safe in thunderstorm',`document.querySelector(${q(clothingRoot+' [role="status"]')}).textContent.includes('schützen nicht vor Blitzschlag')&&!document.querySelector(${q(clothingRoot+' [role="status"]')}).textContent.startsWith('Passend!')`);
        await natureClick(clothingRoot,'🏠 In ein festes Gebäude gehen');
      }else{await natureClick(clothingRoot,'Auswahl prüfen');await waitFor(client,'missing weather clothing explains the error',`document.querySelector(${q(clothingRoot+' [role="status"]')}).textContent.includes('Es fehlt:')`);for(const id of task.required){const item=clothingButton(id);await natureClick(clothingRoot,item.emoji+' '+item.label);}}
      await natureClick(clothingRoot,'Auswahl prüfen');await waitFor(client,'weather choice is factually correct '+task.id,`document.querySelector(${q(clothingRoot+' [role="status"]')}).textContent.startsWith('Passend!')`);
      await practiceScreen('kidweather');if(i===1||i===4)await practiceRestore('kidweather','Wetterfrosch Station');
      await natureClick(clothingRoot,'Nächstes Wetter');
    }
    await auditMenu('kidweather','Widget schließen');

    await openAuditWidget('shadowshapes','Symmetrie-Spiel');await auditWidgetMinimum('shadowshapes');
    const mirrorRoot=practiceRoot('shadowshapes');
    for(let puzzleIndex=0;puzzleIndex<practiceFixture.puzzles.length;puzzleIndex++){
      const puzzle=practiceFixture.puzzles[puzzleIndex];await practiceSelect(mirrorRoot,'Symmetrie-Motiv',puzzleIndex);
      const modes=puzzleIndex===0?['classic','swap','rotate']:['classic'];
      for(const mode of modes){await practiceSelect(mirrorRoot,'Symmetrie-Modus',mode);
        await natureClick(mirrorRoot,'Motiv prüfen');await waitFor(client,'incorrect symmetry is detected',`document.querySelector(${q(mirrorRoot+' [role="status"]')}).textContent.startsWith('Noch nicht.')`);
        const swap=[0,2,1,4,3,6,5];
        for(let page=0;page<Math.ceil(puzzle.rows/3);page++){
          const observed=await evaluate(client,`Array.from(document.querySelectorAll(${q(mirrorRoot+' [data-symmetry-left]')})).map(c=>({key:c.dataset.symmetryLeft,value:Number(c.dataset.color)}))`);
          if(observed.some(c=>{const [r,col]=c.key.split('-').map(Number);return c.value!==puzzle.presets[r][col];}))throw Error('Displayed symmetry template disagrees with fixture');
          for(let r=page*3;r<Math.min(page*3+3,puzzle.rows);r++)for(let c=0;c<puzzle.size;c++){
            const value=mode==='rotate'?puzzle.presets[puzzle.rows-1-r][puzzle.size-1-c]:puzzle.presets[r][puzzle.size-1-c],expected=mode==='swap'?swap[value]:value;
            if(!expected)continue;
            await natureClick(mirrorRoot,['Radierer','Rot','Blau','Gold','Grün','Pink','Schwarz'][expected]);
            await clickSelector(client,mirrorRoot+' [data-symmetry-cell="'+r+'-'+c+'"]');
          }
          await practiceScreen('shadowshapes');if(page===0&&puzzleIndex===0)await practiceRestore('shadowshapes','Symmetrie-Spiel');
          if(page<Math.ceil(puzzle.rows/3)-1)await natureClick(mirrorRoot,'Nächste Zeilen');
        }
        await natureClick(mirrorRoot,'Motiv prüfen');await waitFor(client,'complete symmetry solution '+puzzleIndex+' '+mode,`document.querySelector(${q(mirrorRoot+' [role="status"]')}).textContent.startsWith('Richtig!')`);
      }
    }
    await practiceRestore('shadowshapes','Symmetrie-Spiel');await auditMenu('shadowshapes','Widget schließen');

    await openAuditWidget('riddle','Scherz- & Logikrätsel');await auditWidgetMinimum('riddle');
    const riddlePracticeRoot=practiceRoot('riddle');
    for(const [category,label] of [['Tiere','🐾 Tiere'],['Schule','🎒 Schule'],['Natur','🌲 Natur'],['Scherzfragen','😜 Witze']]){
      await natureClick(riddlePracticeRoot,label);
      const questions=practiceFixture.riddles.filter(r=>r.category===category);
      for(let i=0;i<questions.length;i++){
        const question=await evaluate(client,`document.querySelector(${q(riddlePracticeRoot+' h3')}).textContent`),fixture=questions.find(r=>question.includes(r.q));if(!fixture)throw Error('Unexpected local riddle '+question);
        await natureClick(riddlePracticeRoot,'Tipp anzeigen 🔎');await practiceScreen('riddle');
        await natureClick(riddlePracticeRoot,'Lösung zeigen 💡');await waitFor(client,'riddle solution is correct',`document.querySelector(${q(riddlePracticeRoot)}).textContent.includes(${q(fixture.a)})`);
        await practiceScreen('riddle');
        await clickSelector(client,riddlePracticeRoot+' button[title="Neues Rätsel erfinden"]');
        await waitFor(client,'new category riddle changes immediately',`document.querySelector(${q(riddlePracticeRoot+' h3')}).textContent!==${q(question)}`);
      }
    }
    await setInputByLabel(client,'Eigenes Rätsel-Thema','Mein eigenes Thema');await natureClick(riddlePracticeRoot,'Tipp anzeigen 🔎');await practiceRestore('riddle','Scherz- & Logikrätsel');await auditMenu('riddle','Widget schließen');
    console.log('✓ Content block: five paint recipes, minute carry and actual clock hands, weather temperature/clothing and storm shelter, all fifteen symmetry motifs and three transformations, every local riddle category, native controls and exact restore.');

    // Mathematics content audit: solve actual visible clues, not persisted solutions.
    const mathEqAnswer=async root=>{const text=await evaluate(client,`document.querySelector(${q(root+' [data-math-equation]')}).textContent`);const m=text.match(/(\d+)\s*([+−×÷])\s*(\d+)/);if(!m)throw Error('Unrecognized duel equation '+text);const a=Number(m[1]),b=Number(m[3]);return m[2]==='+'?a+b:m[2]==='−'?a-b:m[2]==='×'?a*b:a/b;};
    await openAuditWidget('mathduel','Mathe-Duell');await auditWidgetMinimum('mathduel');
    const duelRoot=practiceRoot('mathduel');
    // Reproduce the original 4:3 -> 4:4 dead-end, then finish with the actual winner.
    for(const player of [0,0,0,0,1,1,1,1,1]){
      const answer=await mathEqAnswer(duelRoot),target=duelRoot+' [data-team="'+player+'"][data-math-choice="'+answer+'"]';
      if(player===0&&await evaluate(client,`document.querySelector(${q(duelRoot+' [data-team-score="0"]')}).textContent.includes(': 0 Punkte')`)){
        const wrong=await evaluate(client,`Array.from(document.querySelectorAll(${q(duelRoot+' [data-team="0"][data-math-choice]')})).map(b=>Number(b.dataset.mathChoice)).find(n=>n!==${answer})`);
        await clickSelector(client,duelRoot+' [data-team="0"][data-math-choice="'+wrong+'"]');await waitFor(client,'duel wrong answer gives actual feedback',`document.querySelector(${q(duelRoot+' [role="status"]')}).textContent.includes('noch nicht')`);
      }
      await clickSelector(client,target);await practiceScreen('mathduel');
      const winner=await evaluate(client,`document.querySelector(${q(duelRoot+' [role="status"]')}).textContent.includes('gewinnt')`);
      if(winner)break;
      await practiceRestore('mathduel','Mathe-Duell');await natureClick(duelRoot,'Nächste Duellaufgabe');
    }
    await waitFor(client,'4:3 duel continues through 4:4 to Team 2 winning',`document.querySelector(${q(duelRoot+' [role="status"]')}).textContent.includes('Team 2 gewinnt')`);await practiceRestore('mathduel','Mathe-Duell');
    for(const level of ['easy','medium','hard'])for(const op of ['+','−','×','÷']){
      await practiceSelect(duelRoot,'Duell-Schwierigkeit',level);await practiceSelect(duelRoot,'Duell-Rechenart',op);const answer=await mathEqAnswer(duelRoot);
      if(!Number.isInteger(answer)||answer<0)throw Error('Invalid duel answer');await clickSelector(client,duelRoot+' [data-team="0"][data-math-choice="'+answer+'"]');await waitFor(client,'duel actual operation '+level+' '+op,`document.querySelector(${q(duelRoot+' [data-team-score="0"]')}).textContent.includes(': 1 Punkte')`);await practiceScreen('mathduel');
    }
    await auditMenu('mathduel','Widget schließen');

    await openAuditWidget('mathpyramid','Mathe-Pyramide');await auditWidgetMinimum('mathpyramid');const pyramidRoot=practiceRoot('mathpyramid');
    for(const level of ['Einfach','Mittel','Schwer'])for(const range of [10,20,100,1000]){
      await natureClick(pyramidRoot,level);await natureClick(pyramidRoot,'ZR '+range);
      await natureClick(pyramidRoot,'Pyramide prüfen');await waitFor(client,'pyramid missing stones are explained',`document.querySelector(${q(pyramidRoot+' [role="status"]')}).textContent.includes('Es fehlen noch')`);
      await natureClick(pyramidRoot,'Denk-Tipp');await practiceScreen('mathpyramid');
      const observed=await evaluate(client,`Array.from(document.querySelectorAll(${q(pyramidRoot+' [data-pyramid-index]')})).map(el=>({index:Number(el.dataset.pyramidIndex),given:el.dataset.given==='true',value:el.value,label:el.getAttribute('aria-label')}))`);
      const solution=observed.map(v=>v.given?Number(v.value):null),relations=[[0,1,2],[1,3,4],[2,4,5]];
      for(let pass=0;pass<6;pass++)for(const [top,left,right]of relations){if(solution[top]===null&&solution[left]!==null&&solution[right]!==null)solution[top]=solution[left]+solution[right];if(solution[left]===null&&solution[top]!==null&&solution[right]!==null)solution[left]=solution[top]-solution[right];if(solution[right]===null&&solution[top]!==null&&solution[left]!==null)solution[right]=solution[top]-solution[left];}
      if(solution.some(n=>n===null||!Number.isInteger(n)||n<0||n>range))throw Error('Pyramid clues are not uniquely solvable in the selected range');
      const editable=observed.filter(v=>!v.given);for(const v of editable)await setInputByLabel(client,v.label,String(solution[v.index]+1));
      await natureClick(pyramidRoot,'Pyramide prüfen');await waitFor(client,'pyramid incorrect arithmetic is detected',`document.querySelector(${q(pyramidRoot+' [role="status"]')}).textContent.includes('noch nicht')`);
      for(const v of editable)await setInputByLabel(client,v.label,String(solution[v.index]));
      await natureClick(pyramidRoot,'Pyramide prüfen');await waitFor(client,'pyramid solved from independent visible clues',`document.querySelector(${q(pyramidRoot+' [role="status"]')}).textContent.includes('Alles richtig')`);await practiceScreen('mathpyramid');
      if(range===10)await practiceRestore('mathpyramid','Mathe-Pyramide');
    }
    await practiceRestore('mathpyramid','Mathe-Pyramide');await auditMenu('mathpyramid','Widget schließen');

    await openAuditWidget('mathbalancer','Gewichte-Waage');await auditWidgetMinimum('mathbalancer');const balanceRoot=practiceRoot('mathbalancer');
    for(let i=0;i<8;i++){
      const weights=await evaluate(client,`({left:Number(document.querySelector(${q(balanceRoot+' [data-balance-equation]')}).dataset.left),known:Number(document.querySelector(${q(balanceRoot+' [data-balance-equation]')}).dataset.known)})`),answer=weights.left-weights.known;
      const choices=await evaluate(client,`Array.from(document.querySelectorAll(${q(balanceRoot+' [data-math-choice]')})).map(b=>Number(b.dataset.mathChoice))`);if(!choices.includes(answer)||new Set(choices).size!==8)throw Error('Scale correct answer is missing or choices repeat');
      await clickSelector(client,balanceRoot+' [data-math-choice="'+choices.find(n=>n!==answer)+'"]');await waitFor(client,'wrong scale selection explains imbalance',`/Zu schwer|Noch zu leicht/.test(document.querySelector(${q(balanceRoot+' [role="status"]')}).textContent)`);
      await natureClick(balanceRoot,'Tipp anzeigen');await practiceScreen('mathbalancer');if(i===0)await practiceRestore('mathbalancer','Gewichte-Waage');
      await clickSelector(client,balanceRoot+' [data-math-choice="'+answer+'"]');await waitFor(client,'scale solved by independently calculated difference',`document.querySelector(${q(balanceRoot+' [role="status"]')}).textContent.includes('Perfekt ausgewogen')`);await practiceScreen('mathbalancer');
      if(i===0)await practiceRestore('mathbalancer','Gewichte-Waage');await natureClick(balanceRoot,'Nächste Waage');
    }
    await auditMenu('mathbalancer','Widget schließen');
    console.log('✓ Math block: active mathcards/mathchain studio restore and editable feedback, duel 4:3 -> 4:4 -> true winner and all levels/operations, all pyramid clue patterns/ranges, eight actual balance equations and exact persisted choices.');

    // The catalog's legacy fraction entries use the active shared visualizer.
    for(const [type,search] of [['fractions','Bruch-Visualisierer · Vergleich'],['fractioncake','Bruch-Kuchen'],['fractiongrid','Bruch-Raster']]){
      await openAuditWidget(type,search);await auditWidgetMinimum(type);const root=practiceRoot(type);
      const before=await evaluate(client,`document.querySelector(${q(root)}).dataset.fractionPrimary`);
      const increase=await evaluate(client,`Array.from(document.querySelectorAll(${q(root+' button')})).find(b=>b.getAttribute('aria-label')?.endsWith('Zähler erhöhen'))?.getAttribute('aria-label')`);
      if(!increase)throw Error('Missing fraction numerator control');
      await clickSelector(client,root+' [aria-label="'+increase+'"]');
      const changed=await evaluate(client,`document.querySelector(${q(root)}).dataset.fractionPrimary`);
      if(before===changed)throw Error('Fraction control did not change the actual fraction');
      await practiceRestore(type,search);
      await waitFor(client,type+' preserves edited canonical fraction',`document.querySelector(${q(root)}).dataset.fractionPrimary===${q(changed)}`);
      await auditMenu(type,'Widget schließen');await openAuditWidget(type,search);
      await waitFor(client,type+' close restores the actual fraction',`document.querySelector(${q(root)}).dataset.fractionPrimary===${q(changed)}`);
      await practiceScreen(type);await auditMenu(type,'Widget schließen');
    }
    await openAuditWidget('moneycalc','Taschengeld-Zähler');await auditWidgetMinimum('moneycalc');const moneyRoot=practiceRoot('moneycalc');
    await clickSelector(client,moneyRoot+' [aria-label="20 c hinzufügen"]');await clickSelector(client,moneyRoot+' [aria-label="10 c hinzufügen"]');
    await waitFor(client,'money counts actual coins exactly',`Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTotal)===.3`);
    await practiceRestore('moneycalc','Taschengeld-Zähler');
    await waitFor(client,'money count survives reopening',`Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTotal)===.3`);
    await natureClick(moneyRoot,'Passend zahlen');
    for(const level of ['Einfach','Mittel','Schwer']){
    await natureClick(moneyRoot,level);
    await clickSelector(client,moneyRoot+' [aria-label="1 c hinzufügen"]');await natureClick(moneyRoot,'Betrag prüfen');
    await waitFor(client,'underpayment is explained '+level,`document.querySelector(${q(moneyRoot)}).textContent.includes('Es fehlen noch')`);
    await practiceRestore('moneycalc','Taschengeld-Zähler');
    await clickSelector(client,moneyRoot+' [aria-label="1 c entfernen"]');
    // All levels have a target at most 100 euros; 100 euros plus one cent is too much.
    await clickSelector(client,moneyRoot+' [aria-label="100 € hinzufügen"]');await clickSelector(client,moneyRoot+' [aria-label="1 c hinzufügen"]');await natureClick(moneyRoot,'Betrag prüfen');
    await waitFor(client,'overpayment is explained '+level,`document.querySelector(${q(moneyRoot)}).textContent.includes('zu viel aufgelegt')`);
    await practiceRestore('moneycalc','Taschengeld-Zähler');
    await clickSelector(client,moneyRoot+' [aria-label="100 € entfernen"]');await clickSelector(client,moneyRoot+' [aria-label="1 c entfernen"]');
    await waitFor(client,'removing wrong money returns to zero '+level,`Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTotal)===0`);
    const cents=Math.round(100*await evaluate(client,`Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTarget)`));
    let remaining=cents;
    for(const [value,label]of [[10000,'100 €'],[5000,'50 €'],[2000,'20 €'],[1000,'10 €'],[500,'5 €'],[200,'2 €'],[100,'1 €'],[50,'50 c'],[20,'20 c'],[10,'10 c'],[5,'5 c'],[2,'2 c'],[1,'1 c']]){
      while(remaining>=value){await clickSelector(client,moneyRoot+' [aria-label="'+label+' hinzufügen"]');remaining-=value;}
    }
    await natureClick(moneyRoot,'Betrag prüfen');
    await waitFor(client,'independently composed money reaches the target',`document.querySelector(${q(moneyRoot)}).textContent.includes('Genau richtig')`);
    await practiceRestore('moneycalc','Taschengeld-Zähler');
    await waitFor(client,'money preserves exact target amount and success',`Math.round(100*Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTarget))===${cents}&&Math.round(100*Number(document.querySelector(${q(moneyRoot)}).dataset.moneyTotal))===${cents}&&document.querySelector(${q(moneyRoot)}).textContent.includes('Genau richtig')`);
    }
    await practiceScreen('moneycalc');await auditMenu('moneycalc','Widget schließen');

    // Geometry/estimation block: inspect rendered shapes, rays and individual jar items.
    await openAuditWidget('geometry','Geometrie-Muster');await auditWidgetMinimum('geometry');const geometryRoot=practiceRoot('geometry');
    await waitFor(client,'third-grade geometry opens in shape comparison mode',`document.querySelector(${q(geometryRoot)}).dataset.geometryMode==='compare'`);
    await natureClick(geometryRoot,'Muster bauen');
    await waitFor(client,'teacher selects the pattern workspace',`document.querySelector(${q(geometryRoot)}).dataset.geometryMode==='pattern'`);
    await natureClick(geometryRoot,'Alles löschen');
    for(const [shape,color] of [['Kreis','Rot'],['Quadrat','Gelb'],['Rechteck','Grün'],['Dreieck','Blau']]){
      await natureClick(geometryRoot,shape);await clickSelector(client,geometryRoot+' [aria-label="'+color+'"]');
      await setInputByLabel(client,'Formgröße','76');await setInputByLabel(client,'Drehwinkel','330');await natureClick(geometryRoot,'Form mittig setzen');
    }
    await waitFor(client,'four distinct geometric placements',`document.querySelector(${q(geometryRoot)}).dataset.geometryCount==='4'`);
    await natureClick(geometryRoot,'Letzte zurück');await waitFor(client,'geometry undo removes only the last shape',`document.querySelector(${q(geometryRoot)}).dataset.geometryCount==='3'`);
    await practiceRestore('geometry','Geometrie-Muster');
    await natureClick(geometryRoot,'2D ↔ 3D');
    for(const [shape,solid,properties] of [['Kreis','Kugel','eine gekrümmte Oberfläche'],['Quadrat','Würfel','12 Kanten'],['Rechteck','Quader','12 Kanten'],['Dreieck','Dreiecksprisma','9 Kanten']]){
      await natureClick(geometryRoot,shape);await practiceScreen('geometry');
      await waitFor(client,'geometry properties match '+shape,`document.querySelector(${q(geometryRoot)}).textContent.includes(${q(solid)})&&document.querySelector(${q(geometryRoot)}).textContent.includes(${q(properties)})`);
    }
    const prismBefore=await evaluate(client,`document.querySelector(${q(geometryRoot+' svg[aria-label="Dreiecksprisma"]')}).innerHTML`);
    await setInputByLabel(client,'3D-Körper drehen','-35');
    await waitFor(client,'triangular prism really rotates without changing topology',`document.querySelector(${q(geometryRoot+' svg[aria-label="Dreiecksprisma"]')}).innerHTML!==${q(prismBefore)}&&document.querySelectorAll(${q(geometryRoot+' svg[aria-label="Dreiecksprisma"] line')}).length===9`);
    await practiceRestore('geometry','Geometrie-Muster');await auditMenu('geometry','Widget schließen');

    await openAuditWidget('shapepuzzle','Formen-Entdecker');await auditWidgetMinimum('shapepuzzle');const shapeRoot=practiceRoot('shapepuzzle');
    for(const [sides,vertices,edges,faces] of [[3,4,6,4],[4,8,12,6],[5,10,15,7],[6,12,18,8]]){
      await waitFor(client,'next actual polygon',`document.querySelector(${q(shapeRoot)}).dataset.shapeSides===${q(String(sides))}`);
      await clickSelector(client,shapeRoot+' [aria-label="Ecke 1"]');await clickSelector(client,shapeRoot+' [aria-label="Seite 1"]');
      if(sides===3)await practiceRestore('shapepuzzle','Formen-Entdecker');
      await clickSelector(client,shapeRoot+' [aria-label="'+(sides===3?4:3)+' Ecken antworten"]');
      await waitFor(client,'wrong corner count remains editable',`document.querySelector(${q(shapeRoot+' [role="status"]')}).textContent.includes('stimmt noch nicht')`);
      await clickSelector(client,shapeRoot+' [aria-label="'+sides+' Ecken antworten"]');
      await waitFor(client,'correct polygon count',`document.querySelector(${q(shapeRoot+' [role="status"]')}).textContent.includes('Richtig!')`);await practiceScreen('shapepuzzle');
      if(sides===3)await practiceRestore('shapepuzzle','Formen-Entdecker');
      await natureClick(shapeRoot,'3D Körper');
      await waitFor(client,'actual solid edges and vertices match Euler topology',`document.querySelectorAll(${q(shapeRoot+' [data-solid-edge]')}).length===${edges}&&document.querySelectorAll(${q(shapeRoot+' [data-solid-vertex]')}).length===${vertices}&&document.querySelector(${q(shapeRoot)}).textContent.includes(${q(faces+' Flächen')})`);
      await setInputByLabel(client,'Körper drehen','-45');await practiceScreen('shapepuzzle');if(sides===3)await practiceRestore('shapepuzzle','Formen-Entdecker');await natureClick(shapeRoot,'Nächste Form');
    }
    await auditMenu('shapepuzzle','Widget schließen');

    await openAuditWidget('angledetective','Winkel-Detektiv');await auditWidgetMinimum('angledetective');const angleRoot=practiceRoot('angledetective');
    for(const level of ['Grundwinkel','Gemischt','10°-Schritte']){
      await natureClick(angleRoot,level);
      const target=await evaluate(client,`(() => {const ray=document.querySelector(${q(angleRoot+' svg line[stroke="#3b82f6"]')});return Math.round(Math.atan2(50-Number(ray.getAttribute('y2')),50-Number(ray.getAttribute('x2')))*180/Math.PI);})()`);
      const wrong=target<=90?180:0;
      await setInputByLabel(client,'Geschätzten Winkel einstellen',String(wrong));await natureClick(angleRoot,'Schätzung prüfen');await practiceScreen('angledetective');
      await waitFor(client,'wrong angular estimate shows independently measured deviation',`document.querySelector(${q(angleRoot)}).textContent.includes(${q(Math.abs(wrong-target)+'°')})`);
      await practiceRestore('angledetective','Winkel-Detektiv');
      await setInputByLabel(client,'Geschätzten Winkel einstellen',String(target));
      await waitFor(client,'editing angular estimate clears stale solution',`document.querySelector(${q(angleRoot)}).textContent.includes('Schätzung geändert.')&&!document.querySelector(${q(angleRoot)}).textContent.includes('Ziel:')`);
      await natureClick(angleRoot,'Schätzung prüfen');
      await waitFor(client,'exact independently measured angle succeeds',`document.querySelector(${q(angleRoot)}).textContent.includes(${q('Sehr genau: '+target+'°')})`);
      await practiceRestore('angledetective','Winkel-Detektiv');await natureClick(angleRoot,'Nächster Winkel');
    }
    await auditMenu('angledetective','Widget schließen');

    await openAuditWidget('estimationjar','Schätz-Glas');await auditWidgetMinimum('estimationjar');const jarRoot=practiceRoot('estimationjar');
    for(const [level,min,max,step] of [['10–25',10,25,1],['25–60',25,60,5],['60–120',60,120,5]]){
      await natureClick(jarRoot,level);
      for(const content of ['beads','marbles','stars','cookies','gummybears','coins']){
        await practiceSelect(jarRoot,'Glas-Inhalt',content);
        const count=await evaluate(client,`document.querySelectorAll(${q(jarRoot+' [data-jar-item]')}).length`);
        if(count<min||count>max)throw Error('Jar quantity outside selected range');
        await waitFor(client,'estimate starts independently of hidden amount',`Number(document.querySelector(${q(jarRoot+' input')}).value)===${Math.round((min+max)/2/step)*step}`);
        const wrong=count===min?max:min;await setInputByLabel(client,'Menge schätzen',String(wrong));await natureClick(jarRoot,'Schätzung prüfen');
        await waitFor(client,'jar independently counted amount is revealed',`document.querySelector(${q(jarRoot)}).textContent.includes(${q('Es sind '+count)})||document.querySelector(${q(jarRoot)}).textContent.includes(${q('Sehr gut geschätzt: '+count)})`);
        await practiceScreen('estimationjar');
        if(content==='beads')await practiceRestore('estimationjar','Schätz-Glas');
        await setInputByLabel(client,'Menge schätzen',String(count));await natureClick(jarRoot,'Schätzung prüfen');
        await waitFor(client,'each exact quantity is selectable including nonmultiples of five',`document.querySelector(${q(jarRoot)}).textContent.includes(${q('Exakt getroffen: '+count)})`);
      }
      await practiceRestore('estimationjar','Schätz-Glas');await natureClick(jarRoot,'Neues Glas');
    }
    await auditMenu('estimationjar','Widget schließen');

    await openAuditWidget('divrobot','Teilbarkeits-Roboter');await auditWidgetMinimum('divrobot');const robotRoot=practiceRoot('divrobot');
    for(const level of ['Leicht','Mittel','Schwer'])for(const rule of [2,3,4,5,6,8,9,10]){
      await natureClick(robotRoot,level);await clickSelector(client,robotRoot+' [aria-label="Teilbarkeit durch '+rule+'"]');
      await natureClick(robotRoot,'Neu füllen');
      const numbers=await evaluate(client,`Array.from(document.querySelectorAll(${q(robotRoot+' [data-div-number]')})).map(b=>Number(b.dataset.divNumber))`),fitting=numbers.filter(n=>n%rule===0),wrong=numbers.find(n=>n%rule!==0);
      if(new Set(numbers).size!==6||fitting.length!==3)throw Error('Robot round lacks balanced unique choices');
      await clickSelector(client,robotRoot+' [data-div-number="'+wrong+'"]');await practiceScreen('divrobot');
      await waitFor(client,'nondivisible choice consumed once',`document.querySelector(${q(robotRoot+' [data-div-number="'+wrong+'"]')}).disabled&&document.querySelector(${q(robotRoot)}).textContent.includes('mit Rest')`);
      if(rule===2)await practiceRestore('divrobot','Teilbarkeits-Roboter');
      for(const n of fitting)await clickSelector(client,robotRoot+' [data-div-number="'+n+'"]');
      await waitFor(client,'all three actual divisible numbers finish the round',`document.querySelector(${q(robotRoot)}).textContent.includes('Alle passenden Zahlen gefunden!')&&Number(document.querySelector(${q(robotRoot)}).dataset.divScore)>=30`);
      await practiceScreen('divrobot');if(rule===2)await practiceRestore('divrobot','Teilbarkeits-Roboter');
    }
    await auditMenu('divrobot','Widget schließen');

    // Interaction/clock block: real feedback, physical geometry and exact completed-state restoration.
    await openAuditWidget('challenge','Klassen-Challenge');await auditWidgetMinimum('challenge');const challengeRoot=practiceRoot('challenge');
    for(let i=1;i<=6;i++){
      await waitFor(client,'six distinct class missions '+i,`document.querySelector(${q(challengeRoot)}).textContent.includes(${q('Mission '+i)})`);
      await natureClick(challengeRoot,'Klasse geschafft! 💪');
      await waitFor(client,'mission completion locks the award',`Array.from(document.querySelectorAll(${q(challengeRoot+' button')})).some(b=>b.disabled&&b.textContent.includes('Erledigt!'))`);
      if(i===1)await practiceRestore('challenge','Klassen-Challenge');
      await natureClick(challengeRoot,'🎲 Neu');
    }
    await practiceScreen('challenge');await auditMenu('challenge','Widget schließen');

    await openAuditWidget('secretagent','Klassen-Kryptograph');await auditWidgetMinimum('secretagent');const agentRoot=practiceRoot('secretagent');
    await setInputByLabel(client,'Geheimtext','Zebra ÄÖ!');await setInputByLabel(client,'Cäsar-Schlüssel','3');
    await waitFor(client,'Caesar wraps Z and preserves punctuation/umlauts',`document.querySelector(${q(agentRoot+' [aria-label="Verschlüsselter Text"]')}).textContent==='Cheud ÄÖ!'`);
    await natureClick(agentRoot,'Anleitung ❓');await practiceScreen('secretagent');await practiceRestore('secretagent','Klassen-Kryptograph');
    await natureClick(agentRoot,'Neuer Tresor');
    for(let guess=1;guess<=10;guess++){
      await setInputByLabel(client,'Tresorzahl',String(guess));await natureClick(agentRoot,'Drehen & Testen');
      if(await evaluate(client,`document.querySelector(${q(agentRoot)}).textContent.includes('Schloss geknackt')`))break;
      await waitFor(client,'wrong safe guess guides upwards',`document.querySelector(${q(agentRoot)}).textContent.includes('Höher drehen')`);
    }
    await waitFor(client,'safe solved through public hints',`document.querySelector(${q(agentRoot)}).textContent.includes('Schloss geknackt')`);
    await practiceRestore('secretagent','Klassen-Kryptograph');await auditMenu('secretagent','Widget schließen');

    await openAuditWidget('weightscale','Waagen-Schätzer');await auditWidgetMinimum('weightscale');const scaleRoot=practiceRoot('weightscale');
    await waitFor(client,'heavier left pan hangs lower',`Number(document.querySelector(${q(scaleRoot+' svg g')}).getAttribute('transform').split('(')[1].split(' ')[0])<0`);
    await natureClick(scaleRoot,'Rätsel 🕵️');
    for(const [label,weight] of [['🍏 Apfel',150],['📚 Buch',400],['🏆 Pokal',750],['💎 Diamant',50],['🎒 Schulranzen',1200],['🐱 Kätzchen',2000]]){
      await natureClick(scaleRoot,label);await natureClick(scaleRoot,'+500g');
      if(weight<500){await waitFor(client,'heavier right pan hangs lower',`Number(document.querySelector(${q(scaleRoot+' svg g')}).getAttribute('transform').split('(')[1].split(' ')[0])>0`);await natureClick(scaleRoot,'−500g');}
      else await natureClick(scaleRoot,'Leeren 🗑️');
      let remaining=weight;for(const amount of [500,100,50,10])while(remaining>=amount){await natureClick(scaleRoot,'+'+amount+'g');remaining-=amount;}
      await waitFor(client,'mystery is really balanced '+label,`document.querySelector(${q(scaleRoot)}).dataset.rightWeight===${q(String(weight))}&&document.querySelector(${q(scaleRoot)}).textContent.includes('Perfekt ausbalanciert')&&document.querySelector(${q(scaleRoot+' svg g')}).getAttribute('transform')==='rotate(0 50 25)'`);
      if(weight===150)await practiceRestore('weightscale','Waagen-Schätzer');await practiceScreen('weightscale');
    }
    await auditMenu('weightscale','Widget schließen');

    await openAuditWidget('reflexgame','Blitz-Reaktions-Trainer');await auditWidgetMinimum('reflexgame');const reflexRoot=practiceRoot('reflexgame');
    await natureClick(reflexRoot,'Start Duell ⏱️');await clickSelector(client,reflexRoot+' [aria-label="Team Links drücken"]');
    await waitFor(client,'early real tap cancels the round',`document.querySelector(${q(reflexRoot)}).textContent.includes('Links: Fehlstart!')`);
    await sleep(5200);await waitFor(client,'cancelled timer cannot resurrect the signal',`!document.querySelector(${q(reflexRoot)}).textContent.includes('JETZT DRÜCKEN')`);
    await practiceRestore('reflexgame','Blitz-Reaktions-Trainer');await natureClick(reflexRoot,'Start Duell ⏱️');
    await waitFor(client,'real reaction timer signals',`document.querySelector(${q(reflexRoot)}).textContent.includes('JETZT DRÜCKEN')`);
    await evaluate(client,`document.querySelector(${q(reflexRoot)}).focus()`);await pressAuditKey('l','KeyL');
    await waitFor(client,'advertised keyboard actually wins the duel',`document.querySelector(${q(reflexRoot)}).textContent.includes('Team RECHTS gewinnt!')`);
    await clickSelector(client,reflexRoot+' [aria-label="Team Links drücken"]');await waitFor(client,'later tap cannot replace the winner',`document.querySelector(${q(reflexRoot)}).textContent.includes('Team RECHTS gewinnt!')`);
    await practiceRestore('reflexgame','Blitz-Reaktions-Trainer');await natureClick(reflexRoot,'Nochmal');
    await auditMenu('reflexgame','Widget schließen');await openAuditWidget('reflexgame','Blitz-Reaktions-Trainer');
    await waitFor(client,'closing a running round explicitly interrupts it',`document.querySelector(${q(reflexRoot)}).textContent.includes('Runde unterbrochen')`);
    await sleep(5200);await waitFor(client,'closed timer cannot return on remount',`!document.querySelector(${q(reflexRoot)}).textContent.includes('JETZT DRÜCKEN')`);
    await practiceScreen('reflexgame');await auditMenu('reflexgame','Widget schließen');

    await openAuditWidget('clockpuzzle','Uhren-Lern-Trainer');await auditWidgetMinimum('clockpuzzle');const clockPuzzleRoot=practiceRoot('clockpuzzle');
    const readPuzzleClock=()=>evaluate(client,`(() => {const svg=document.querySelector(${q(clockPuzzleRoot+' svg')});const degrees=color=>Number(svg.querySelector('line[stroke="'+color+'"]').getAttribute('transform').split('(')[1].split(' ')[0]);const m=Math.round(degrees('#ea580c')/6);const h=Math.round((degrees('#1e293b')-m*0.5)/30)||12;return {h,m,text:String(h).padStart(2,'0')+':'+String(m).padStart(2,'0')};})()`);
    for(const level of ['Volle Stunden','Halbe Stunden','Viertelstunden']){
      await natureClick(clockPuzzleRoot,level);await sleep(100);
      const target=await readPuzzleClock();const choices=await evaluate(client,`Array.from(document.querySelectorAll(${q(clockPuzzleRoot+' button')})).map(b=>b.textContent.trim()).filter(s=>/^\\d\\d:\\d\\d Uhr$/.test(s))`);
      if(choices.length!==4||new Set(choices).size!==4||!choices.includes(target.text+' Uhr'))throw new Error('Clock choices do not match its independently decoded hands');
      await natureClick(clockPuzzleRoot,choices.find(c=>c!==target.text+' Uhr'));await waitFor(client,'wrong clock reading explains the hands',`(document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('passt noch nicht')||document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('Die Minuten stimmen.'))`);
      await natureClick(clockPuzzleRoot,target.text+' Uhr');await waitFor(client,'independent clock reading correct',`document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('Richtig –')`);
      await practiceRestore('clockpuzzle','Uhren-Lern-Trainer');
      await natureClick(clockPuzzleRoot,'Uhr einstellen');await sleep(100);
      const goal=await evaluate(client,`document.querySelector(${q(clockPuzzleRoot)}).textContent.match(/Ziel: (\\d\\d):(\\d\\d)/).slice(1).map(Number)`);
      for(let h=12;h!==(goal[0]||12);h=h%12+1)await clickSelector(client,clockPuzzleRoot+' [aria-label="Stundenzeiger vor"]');
      const step=level==='Volle Stunden'?60:level==='Halbe Stunden'?30:15;for(let m=0;m<goal[1];m+=step)await clickSelector(client,clockPuzzleRoot+' [aria-label="Minutenzeiger vor"]');
      const setClock=await readPuzzleClock();if(setClock.h!==goal[0]||setClock.m!==goal[1])throw new Error('Clock controls and real hands disagree');
      await natureClick(clockPuzzleRoot,'Uhr prüfen');await waitFor(client,'clock setting solved',`document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('Richtig eingestellt.')`);
      await practiceRestore('clockpuzzle','Uhren-Lern-Trainer');await clickSelector(client,clockPuzzleRoot+' [aria-label="Stundenzeiger vor"]');
      await waitFor(client,'editing clears stale success',`!document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('Richtig eingestellt.')`);await natureClick(clockPuzzleRoot,'Uhr ablesen');
    }
    await practiceScreen('clockpuzzle');
    // One regular clock-learning entry; every tool retains its own existing snapshot.
    const clockStudioRoot='[data-widget-type="clockpuzzle"] [data-clock-learning-studio]';
    const clockStudioFits=async()=>{
      const result=await evaluate(client,`(() => {const root=document.querySelector(${q(clockStudioRoot)}),outer=root.getBoundingClientRect(),dialog=root.querySelector('[role="dialog"]')||root.querySelector('[data-clock-learning-panel="words"] [class*="absolute inset-0"]'),scope=dialog||root;return Array.from(scope.querySelectorAll('button')).filter(b=>b.getClientRects().length).map(b=>{const r=b.getBoundingClientRect(),points=[[r.left+8,r.top+8],[r.right-8,r.top+8],[r.left+8,r.bottom-8],[r.right-8,r.bottom-8],[r.left+r.width/2,r.top+r.height/2]],hits=points.map(([x,y])=>document.elementFromPoint(x,y));return {label:b.getAttribute('aria-label')||b.textContent.trim(),width:r.width,height:r.height,bottom:r.bottom,rootBottom:outer.bottom,cover:hits.map(h=>h?.getAttribute('aria-label')||h?.tagName),ok:r.width>=43&&r.height>=43&&r.top>=outer.top&&r.bottom<=outer.bottom+1&&(b.disabled||hits.every(hit=>hit===b||b.contains(hit)))};}).filter(r=>!r.ok);})()`);
      if(result.length)throw Error('Clock-learning controls clipped, overlapped or too small: '+JSON.stringify(result));
    };
    const clockStudioChoose=async tool=>{
      await clockStudioFits();
      await clickSelector(client,clockStudioRoot+' [data-clock-learning-mode="'+tool+'"]');
      await waitFor(client,'clock learning shows '+tool,`document.querySelector(${q(clockStudioRoot)}).dataset.clockLearningTool===${q(tool)}`);
      await clockStudioFits();
    };
    const clockSavedAnswer=await readPuzzleClock();await natureClick(clockPuzzleRoot,clockSavedAnswer.text+' Uhr');
    await waitFor(client,'trainer has a checked answer before tool switching',`document.querySelector(${q(clockPuzzleRoot)}).textContent.includes('Richtig –')`);
    const clockTrainerSnapshot=await evaluate(client,`document.querySelector(${q(clockPuzzleRoot)}).innerText`);
    const clockTrainerHands=await readPuzzleClock();
    await clockStudioChoose('spoken');
    await clickSelector(client,clockPuzzleRoot+' [aria-label="3 Uhr einstellen"]');
    await clickSelector(client,clockPuzzleRoot+' [aria-label="0 Minuten einstellen"]');
    await natureClick(clockPuzzleRoot,'Nächste Uhr');
    await clickSelector(client,clockPuzzleRoot+' [aria-label="4 Uhr einstellen"]');
    await clickSelector(client,clockPuzzleRoot+' [aria-label="30 Minuten einstellen"]');
    await natureClick(clockPuzzleRoot,'Digitalhilfe zeigen');
    await waitFor(client,'spoken half five really uses 4:30 and correct hands',`(() => {const r=document.querySelector(${q(clockPuzzleRoot)});return r.textContent.includes('Richtig eingestellt!')&&r.textContent.includes('Ziel: 04:30')&&r.querySelector('[data-clock-hand="hour"]').getAttribute('transform')==='rotate(135 50 50)'&&r.querySelector('[data-clock-hand="minute"]').getAttribute('transform')==='rotate(180 50 50)';})()`);
    await clockStudioFits();
    const clockSpokenSnapshot=await evaluate(client,`document.querySelector(${q(clockPuzzleRoot)}).innerText`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-clock-learning-spoken.png'));
    await clockStudioChoose('words');await clickSelector(client,'[data-widget-type="clockpuzzle"] button[aria-label$="Einstellungen öffnen"]');
    await natureClick(clockStudioRoot,'💡 Üben');
    await setInputByLabel(client,'Stunde','23');await setInputByLabel(client,'Minute','55');
    await clockStudioFits();
    await waitFor(client,'combined word settings stay opaque',`(() => {const p=document.querySelector(${q(clockStudioRoot+' [data-clock-learning-panel="words"] [class*="absolute inset-0"]')});return p&&getComputedStyle(p).backgroundColor==='rgb(255, 255, 255)';})()`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-clock-learning-settings.png'));
    await natureClick(clockStudioRoot,'Fertig');
    await waitFor(client,'combined word clock shows midnight boundary correctly',`document.querySelector(${q(clockStudioRoot)}).textContent.includes('23:55')&&document.querySelector(${q(clockStudioRoot)}).textContent.includes('Fünf vor 12')`);
    await clockStudioFits();await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-clock-learning-words.png'));
    for(const action of ['Minimieren','Widget schließen']){
      await auditMenu('clockpuzzle',action);await openAuditWidget('clockpuzzle','Uhren-Lern-Trainer');
      await waitFor(client,'selected word exercise survives '+action,`document.querySelector(${q(clockStudioRoot)}).dataset.clockLearningTool==='words'&&document.querySelector(${q(clockStudioRoot)}).textContent.includes('23:55')`);
      await clockStudioChoose('trainer');
      await waitFor(client,'trainer answer survives '+action,`document.querySelector(${q(clockPuzzleRoot)}).innerText===${q(clockTrainerSnapshot)}`);
      if(JSON.stringify(await readPuzzleClock())!==JSON.stringify(clockTrainerHands))throw Error('Clock-learning switch changes saved trainer hands');
      await clockStudioChoose('spoken');await waitFor(client,'spoken answer survives '+action,`document.querySelector(${q(clockPuzzleRoot)}).innerText===${q(clockSpokenSnapshot)}`);
      await clockStudioChoose('words');
    }
    await reloadAndUnlock(client);
    await client.send('Emulation.setDeviceMetricsOverride',{width:1366,height:768,deviceScaleFactor:1,mobile:false});
    await clickSidebar(client,'Lehrercockpit');
    // Archive tools intentionally do not appear on the regular teaching board after reload.
    // Reopen the existing tool through the archive, then verify its exact saved exercises.
    await openAuditWidget('clockpuzzle','Uhren-Lern-Trainer');
    await waitFor(client,'restored clock-learning frame has settled inside the viewport',`(() => {const el=document.querySelector('[data-widget-type="clockpuzzle"]');if(!el)return false;const r=el.getBoundingClientRect();return innerWidth===1366&&innerHeight===768&&r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1;})()`);
    await waitFor(client,'clock-learning selected exercise and time survive encrypted reload',`document.querySelector(${q(clockStudioRoot)}).dataset.clockLearningTool==='words'&&document.querySelector(${q(clockStudioRoot)}).textContent.includes('23:55')`);
    await clockStudioChoose('spoken');await waitFor(client,'clock-learning spoken task survives encrypted reload',`document.querySelector(${q(clockPuzzleRoot)}).innerText===${q(clockSpokenSnapshot)}`);
    await clockStudioChoose('trainer');await waitFor(client,'clock-learning trainer task survives encrypted reload',`document.querySelector(${q(clockPuzzleRoot)}).innerText===${q(clockTrainerSnapshot)}`);
    await clickSelector(client,'[data-widget-type="clockpuzzle"] button[aria-label$="Einstellungen öffnen"]');await clockStudioFits();
    await natureClick(clockStudioRoot,'Fertig');await clockStudioFits();
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-clock-learning-trainer.png'));
    const clockSidebarWasOpen=await evaluate(client,`Boolean(document.querySelector('[data-cockpit-student-toggle][aria-expanded="true"]'))`);
    if(clockSidebarWasOpen)await clickSelector(client,'[data-cockpit-student-toggle]');
    await client.send('Emulation.setDeviceMetricsOverride',{width:820,height:900,deviceScaleFactor:1,mobile:false});await sleep(250);
    await waitFor(client,'clock-learning window fits tablet viewport',`(() => {const r=document.querySelector('[data-widget-type="clockpuzzle"]').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1;})()`);
    for(const tool of ['trainer','spoken','words'])await clockStudioChoose(tool);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-clock-learning-tablet.png'));
    await clockStudioChoose('trainer');
    await client.send('Emulation.setDeviceMetricsOverride',{width:1366,height:768,deviceScaleFactor:1,mobile:false});await sleep(250);
    if(clockSidebarWasOpen)await clickSelector(client,'[aria-label="Schülerliste einblenden"]');

    await auditMenu('clockpuzzle','Widget schließen');
    console.log('✓ Clock learning: three real tools, independent solved states and word-time settings, native hit targets, opaque settings, minimize/close/reopen and encrypted reload.');
    console.log('✓ Interaction/clock: six missions, Caesar wrap and ten-code safe, six balanced mysteries with physical beam direction/removal, reaction false start/keyboard/result, all clock levels and both modes; native controls and exact close/remount.');

    // Wellbeing: actual votes, measured quantities and full tooth-surface timer.
    await openAuditWidget('moodmeter','Stimmungsmesser');await auditWidgetMinimum('moodmeter');const moodRoot=practiceRoot('moodmeter');
    await waitFor(client,'mood starts with no fabricated votes',`document.querySelector(${q(moodRoot)}).textContent.includes('0 abgegebene Stimmen')`);
    for(const label of ['Fröhlich','Zufrieden','Müde','Unsicher','Wütend'])await clickSelector(client,moodRoot+' [aria-label="Stimme: '+label+'"]');
    await natureClick(moodRoot,'Letzte Stimme zurücknehmen');await practiceRestore('moodmeter','Stimmungsmesser');
    await waitFor(client,'four real votes survive remount',`document.querySelector(${q(moodRoot)}).textContent.includes('4 abgegebene Stimmen')`);
    await natureClick(moodRoot,'Leeren');await natureClick(moodRoot,'Abbrechen');await natureClick(moodRoot,'Leeren');await natureClick(moodRoot,'Ja, leeren');await practiceScreen('moodmeter');await auditMenu('moodmeter','Widget schließen');
    await openAuditWidget('watertracker','Wasserbedarf-Tracker');await auditWidgetMinimum('watertracker');const hydrationRoot=practiceRoot('watertracker');
    await practiceSelect(hydrationRoot,'Glasgröße','250');await natureClick(hydrationRoot,'+ 1 Glas');await natureClick(hydrationRoot,'+ 1 Glas');await natureClick(hydrationRoot,'+ 1 Glas');
    await waitFor(client,'three 250ml glasses equal 0.75 litres',`document.querySelector(${q(hydrationRoot)}).textContent.includes('0,75 Liter')`);await practiceRestore('watertracker','Wasserbedarf-Tracker');
    await natureClick(hydrationRoot,'− 1 Glas');await waitFor(client,'one glass correction equals 0.5 litres',`document.querySelector(${q(hydrationRoot)}).textContent.includes('0,50 Liter')`);await practiceScreen('watertracker');await natureClick(hydrationRoot,'Leeren');await natureClick(hydrationRoot,'Ja, leeren');await auditMenu('watertracker','Widget schließen');
    await openAuditWidget('emotions','Gefühls-Barometer');await auditWidgetMinimum('emotions');const emotionsRoot=practiceRoot('emotions');
    await waitFor(client,'no feeling is preselected',`document.querySelector(${q(emotionsRoot)}).textContent.includes('Noch kein Gefühl ausgewählt')`);
    for(const label of ['Wütend','Voller Energie','Zufrieden','Nachdenklich','Müde']){await clickSelector(client,emotionsRoot+' [aria-label="Gefühl: '+label+'"]');await waitFor(client,'feeling selection '+label,`Array.from(document.querySelectorAll(${q(emotionsRoot+' button')})).some(b=>b.textContent.includes(${q(label)})&&b.getAttribute('aria-pressed')==='true')`);}
    await practiceRestore('emotions','Gefühls-Barometer');await practiceScreen('emotions');await natureClick(emotionsRoot,'Auswahl löschen');await auditMenu('emotions','Widget schließen');
    await openAuditWidget('toothbrush','Zahnputz-Station');await auditWidgetMinimum('toothbrush');const brushRoot=practiceRoot('toothbrush');
    await natureClick(brushRoot,'Zähneputzen starten');await waitFor(client,'brushing clock advances',`Number(document.querySelector(${q(brushRoot)}).dataset.brushElapsed)>0`);await natureClick(brushRoot,'Pause');await practiceRestore('toothbrush','Zahnputz-Station');
    await waitFor(client,'restored brushing waits for explicit continue',`document.querySelector(${q(brushRoot)}).dataset.brushRunning==='false'&&Number(document.querySelector(${q(brushRoot)}).dataset.brushElapsed)>0`);
    await natureClick(brushRoot,'Zurücksetzen');
    // Advance the monotonic clock, rather than mutating component state or its answer.
    await evaluate(client,`window.__wellbeingNow=performance.now.bind(performance);window.__wellbeingOffset=0;performance.now=()=>window.__wellbeingNow()+window.__wellbeingOffset`);
    await natureClick(brushRoot,'Zähneputzen starten');
    for(const [offset,label] of [[40000,'Außenseiten'],[80000,'Innenseiten']]){await evaluate(client,'window.__wellbeingOffset='+offset);await waitFor(client,'brushing surface '+label,`document.querySelector(${q(brushRoot+' [aria-current="step"]')}).textContent.includes(${q(label)})`);}
    await evaluate(client,'window.__wellbeingOffset=120000');await waitFor(client,'all 120 seconds are tooth brushing with correct finish',`document.querySelector(${q(brushRoot)}).textContent.includes('Zahnpasta ausspucken, nicht mit Wasser nachspülen')&&document.querySelector(${q(brushRoot)}).dataset.brushElapsed==='120'`);
    await evaluate(client,'performance.now=window.__wellbeingNow');await practiceRestore('toothbrush','Zahnputz-Station');await practiceScreen('toothbrush');await auditMenu('toothbrush','Widget schließen');
    await openAuditWidget('breathing','Atempause');await auditWidgetMinimum('breathing');if(await evaluate(client,`Boolean(document.querySelector('${breath} [aria-label="Ton ausschalten"]'))`))await clickSelector(client,breath+' [aria-label="Ton ausschalten"]');if(await evaluate(client,`Boolean(document.querySelector('${breath} [aria-label="Atempause zurücksetzen"]'))`))await clickSelector(client,breath+' [aria-label="Atempause zurücksetzen"]');await clickSelector(client,breath+' [aria-label="Atemmuster 4-4 (Sanft)"]');await clickSelector(client,breath+' [id^="breathing-toggle-btn-"]');await waitFor(client,'breathing time advances before complete close',`Number(${breathState}.dataset.breathingElapsed)>0`);await clickSelector(client,breath+' [id^="breathing-toggle-btn-"]');const savedBreathing=await evaluate(client,`${breathState}.dataset.breathingElapsed`);await practiceRestore('breathing','Atempause');await waitFor(client,'breathing complete close restores clock paused',`${breathState}.dataset.breathingElapsed===${q(savedBreathing)}&&${breathState}.dataset.breathingRunning==='false'`);await auditMenu('breathing','Widget schließen');
    console.log('✓ Wellbeing: empty genuine votes/undo/reset, exact hydration units, voluntary feelings, 120s tooth surfaces and completion, explicit paused close/remount.');

    // Classroom routines: use actual controls, persisted drafts and fair round semantics.
    const routineRoot = type => '[data-widget-type="'+type+'"] [data-practice-root]';
    const routineGear = async type => clickSelector(client,'[data-widget-type="'+type+'"] button[aria-label$="Einstellungen öffnen"]');
    await openAuditWidget('dailyquotes','Morgen-Mottos');await auditWidgetMinimum('dailyquotes');const mottoRoot=routineRoot('dailyquotes');
    const firstMotto=await evaluate(client,`document.querySelector(${q(mottoRoot)}).innerText`);
    await natureClick(mottoRoot,'Nächstes Motto');await waitFor(client,'next motto is genuinely different',`document.querySelector(${q(mottoRoot)}).innerText!==${q(firstMotto)}`);
    await practiceRestore('dailyquotes','Morgen-Mottos');await routineGear('dailyquotes');await natureClick(mottoRoot,'Eigenes Motto');
    await setInputByLabel(client,'Kurzer Titel','🌱 Unser Versuch');await setInputByLabel(client,'Motto-Satz','Wir probieren einen kleinen Schritt und helfen einander.');
    await natureClick(mottoRoot,'Fertig');await auditMenu('dailyquotes','Widget schließen');await openAuditWidget('dailyquotes','Morgen-Mottos');await routineGear('dailyquotes');await natureClick(mottoRoot,'Eigenes Motto');
    await waitFor(client,'unapplied custom motto draft survives full close',`document.querySelector(${q(mottoRoot+' textarea')}).value==='Wir probieren einen kleinen Schritt und helfen einander.'`);
    await natureClick(mottoRoot,'Eigenes Motto anzeigen');await natureClick(mottoRoot,'Fertig');await practiceRestore('dailyquotes','Morgen-Mottos');await practiceScreen('dailyquotes');await auditMenu('dailyquotes','Widget schließen');

    await openAuditWidget('phases','Unterrichtsphasen');await auditWidgetMinimum('phases');const phaseRoot=routineRoot('phases');
    await natureClick(phaseRoot,'Nächste Phase');await waitFor(client,'actual phase advances to Erarbeitung',`document.querySelector(${q(phaseRoot)}).getAttribute('aria-label').includes('Erarbeitung')`);await practiceRestore('phases','Unterrichtsphasen');
    await routineGear('phases');await clickSelector(client,phaseRoot+' button[aria-label="Phase 2 bearbeiten"]');await setInputByLabel(client,'Phasenname bearbeiten','Gemeinsam entdecken');await pressAuditKey('Enter');
    await clickSelector(client,phaseRoot+' [aria-label="Phasen-Einstellungen schließen"]');await waitFor(client,'edited phase is actually active',`document.querySelector(${q(phaseRoot)}).textContent.includes('Gemeinsam entdecken')`);await practiceRestore('phases','Unterrichtsphasen');
    await routineGear('phases');await natureClick(phaseRoot,'Phase');await setInputByLabel(client,'Neue Phase','Stationenlernen');await natureClick(phaseRoot,'Hinzufügen');await clickSelector(client,phaseRoot+' [aria-label="Phasen-Einstellungen schließen"]');
    await waitFor(client,'new phase is selected at end',`document.querySelector(${q(phaseRoot)}).getAttribute('aria-label').includes('Stationenlernen')`);
    await routineGear('phases');await clickSelector(client,phaseRoot+' [aria-label="Phase 4 löschen"]');await clickSelector(client,phaseRoot+' [aria-label="Phasen-Einstellungen schließen"]');await waitFor(client,'deleting active last phase selects Sicherung',`document.querySelector(${q(phaseRoot)}).getAttribute('aria-label').includes('Sicherung')`);await practiceScreen('phases');await auditMenu('phases','Widget schließen');

    await openAuditWidget('tischcheck','Tisch-Check');await auditWidgetMinimum('tischcheck');const tableRoot=routineRoot('tischcheck');
    if(await evaluate(client,`document.querySelector(${q(tableRoot)}).textContent.includes('Material wählen')`))await natureClick(tableRoot,'Material wählen');
    await natureClick(tableRoot,'🥪 Jause / Pause');await natureClick(tableRoot,'Anzeigen');
    await clickSelector(client,tableRoot+' button[aria-label="Material Jause / Frühstück"]');await practiceRestore('tischcheck','Tisch-Check');
    await natureClick(tableRoot,'Material wählen');await natureClick(tableRoot,'Eigene');await setInputByLabel(client,'Eigener Gegenstand','Forscherheft');
    await practiceRestore('tischcheck','Tisch-Check');await natureClick(tableRoot,'Hinzufügen');await natureClick(tableRoot,'Anzeigen');
    await clickSelector(client,tableRoot+' button[aria-label="Material Forscherheft"]');await practiceRestore('tischcheck','Tisch-Check');
    await natureClick(tableRoot,'Material wählen');await natureClick(tableRoot,'Eigene');await clickSelector(client,tableRoot+' [aria-label="Forscherheft löschen"]');await natureClick(tableRoot,'Abbrechen');
    await waitFor(client,'cancelled removal preserves saved material and its ready hook',`document.querySelector(${q(tableRoot+' button[aria-label="Material Forscherheft"]')}).getAttribute('aria-pressed')==='true'`);
    await clickSelector(client,tableRoot+' [aria-label="Haken zurücksetzen"]');await waitFor(client,'reset hooks preserves every selected material',`document.querySelectorAll(${q(tableRoot+' button[aria-label^="Material "]')}).length===3&&Array.from(document.querySelectorAll(${q(tableRoot+' button[aria-pressed]')})).every(b=>b.getAttribute('aria-pressed')==='false')`);await practiceScreen('tischcheck');await auditMenu('tischcheck','Widget schließen');

    await openAuditWidget('faircall','Fair-Call');await auditWidgetMinimum('faircall');const fairRoot=routineRoot('faircall');
    await clickSelector(client,fairRoot+' [aria-label="Neue Runde"]');await evaluate(client,'document.body.tabIndex=-1;document.body.focus()');await pressAuditKey(' ','Space');await sleep(800);
    await waitFor(client,'Space elsewhere cannot call a child',`document.querySelector(${q(fairRoot)}).dataset.fairCalled==='0'`);
    await clickSelector(client,fairRoot+' [aria-label="Nächstes Kind aufrufen"]');await waitFor(client,'one genuine fair draw commits',`document.querySelector(${q(fairRoot)}).dataset.fairCalled==='1'`);await practiceRestore('faircall','Fair-Call');
    await clickSelector(client,fairRoot+' [aria-label="Letzte Auswahl zurück"]');await waitFor(client,'fair undo returns child to pool',`document.querySelector(${q(fairRoot)}).dataset.fairCalled==='0'`);
    await clickSelector(client,fairRoot+' [aria-label="Nächstes Kind aufrufen"]');await auditMenu('faircall','Widget schließen');await sleep(800);await openAuditWidget('faircall','Fair-Call');await waitFor(client,'closing animation cannot commit a stale fair draw',`document.querySelector(${q(fairRoot)}).dataset.fairCalled==='0'`);
    await clickSelector(client,fairRoot+' [aria-label="Nächstes Kind aufrufen"]');await waitFor(client,'fresh draw after cancellation works',`document.querySelector(${q(fairRoot)}).dataset.fairCalled==='1'`);
    await clickSelector(client,fairRoot+' [aria-label="Runden-Übersicht"]');
    while(await evaluate(client,`Array.from(document.querySelectorAll(${q(fairRoot+' [role="dialog"] button')})).some(b=>b.textContent.trim()==='Pausieren')`))await natureClick(fairRoot+' [role="dialog"]','Pausieren');
    await clickSelector(client,fairRoot+' [aria-label="Runden-Übersicht schließen"]');await waitFor(client,'paused classmates do not produce false completion',`!document.querySelector(${q(fairRoot)}).textContent.includes('Alle waren einmal dran!')&&document.querySelector(${q(fairRoot+' [aria-label="Nächstes Kind aufrufen"]')}).disabled`);
    await clickSelector(client,fairRoot+' [aria-label="Neue Runde"]');await practiceScreen('faircall');await auditMenu('faircall','Widget schließen');

    await openTeachingWidgetPicker();
    await clickButton(client, 'Kernwidgets');
    await setInputByLabel(client, 'Widget suchen', 'Glücksrad');
    await waitFor(client, 'random variants are one integrated entry', `document.querySelectorAll('[data-testid^="cockpit-core-group-"]').length===1 && !document.querySelector('[data-testid="cockpit-core-group-groups"] [data-widget-card-action="variants"]')`);
    await clickSelector(client, '[data-testid="cockpit-core-group-groups"] [data-widget-card-action="primary"]');
    const selectionRoot = '[data-widget-type="randomname"]';
    const selectionPanel = mode => `${selectionRoot} [data-random-selection-panel="${mode}"]`;
    const selectRandomMode = async mode => {
      await waitFor(client, 'selection animation finishes before switching', `document.querySelector('${selectionRoot} [data-random-selection-studio]')?.getAttribute('aria-busy')==='false'`);
      await clickSelector(client, `${selectionRoot} [data-random-selection-mode="${mode}"]`);
      await waitFor(client, 'selection mode selected: '+mode, `document.querySelector('${selectionRoot} [data-random-selection-mode="${mode}"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${selectionPanel(mode)}')?.getClientRects().length>0`);
    };
    const assertSelectionControls = async (mode, label) => {
      await sleep(250);
      await waitFor(client, label+' controls are reachable above the dock', `(() => {
        const buttons=Array.from(document.querySelectorAll('${selectionPanel(mode)} button')).filter(button=>button.getClientRects().length);
        return buttons.length>=3 && buttons.every(button=>{const r=button.getBoundingClientRect(),top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return r.left>=0 && r.right<=innerWidth+1 && r.top>=0 && r.bottom<=innerHeight+1 && (top===button || button.contains(top));});
      })()`);
    };
    await selectRandomMode('names');
    await natureClick(selectionPanel('names'), 'Kind auswählen');
    await waitFor(client, 'studio name selection commits', `document.querySelector('${selectionPanel('names')} [data-practice-root]').dataset.randomDrawn==='1'`);
    const studioName = await evaluate(client, `document.querySelector('${selectionPanel('names')} [data-practice-root]').dataset.randomCurrent`);
    await selectRandomMode('wheel');
    await clickSelector(client, `${selectionRoot} button[aria-label$="Einstellungen öffnen"]`);
    await waitFor(client, 'shared gear opens active wheel settings', `Boolean(document.querySelector('${selectionPanel('wheel')} [role="dialog"]'))`);
    await natureClick(selectionPanel('wheel'), 'Fertig');
    await clickSelector(client, `${selectionPanel('wheel')} [aria-label="Glücksrad drehen"]`);
    await waitFor(client, 'mode switches lock during a wheel spin', `Array.from(document.querySelectorAll('${selectionRoot} [data-random-selection-mode]')).every(button=>button.disabled)`);
    await waitFor(client, 'studio wheel finishes genuine draw', `Boolean(document.querySelector('${selectionPanel('wheel')} [title="Klicken für nochmal drehen"]'))`, 30000);
    const studioWinner = await evaluate(client, `document.querySelector('${selectionPanel('wheel')} [title="Klicken für nochmal drehen"]').textContent`);
    await selectRandomMode('fair');
    await clickSelector(client, `${selectionPanel('fair')} [aria-label="Nächstes Kind aufrufen"]`);
    await waitFor(client, 'studio fair round commits once', `document.querySelector('${selectionPanel('fair')} [data-practice-root]').dataset.fairCalled==='1'`);
    await assertSelectionControls('fair', 'Fair round');
    const studioFair = await evaluate(client, `document.querySelector('${selectionPanel('fair')} [data-practice-root]').dataset.fairCurrent`);
    await clickSelector(client, `${selectionRoot} button[aria-label$="Einstellungen öffnen"]`);
    await waitFor(client, 'fair gear shows opaque active settings', `getComputedStyle(document.querySelector('[aria-label="Faire-Runde-Einstellungen"]')).backgroundColor==='rgb(255, 255, 255)'`);
    await clickSelector(client, '[aria-label="Faire-Runde-Einstellungen schließen"]');
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-random-studio-fair.png'));
    await selectRandomMode('wheel');
    await waitFor(client, 'wheel result survives mode changes', `document.querySelector('${selectionPanel('wheel')} [title="Klicken für nochmal drehen"]').textContent===${q(studioWinner)}`);
    await selectRandomMode('names');
    await waitFor(client, 'name history survives mode changes', `document.querySelector('${selectionPanel('names')} [data-practice-root]').dataset.randomCurrent===${q(studioName)}`);
    await selectRandomMode('fair');
    await auditMenu('randomname', 'Minimieren');
    await openAuditWidget('randomname', 'Zufallsauswahl');
    await waitFor(client, 'selected mode and fair round survive minimize', `document.querySelector('${selectionRoot} [data-random-selection-mode="fair"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('${selectionPanel('fair')} [data-practice-root]').dataset.fairCurrent===${q(studioFair)}`);
    await selectRandomMode('names');
    await assertSelectionControls('names', 'Name draw');
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-random-studio-names.png'));
    const selectionSidebarWasOpen = await evaluate(client, `Boolean(document.querySelector('[data-cockpit-student-toggle][aria-expanded="true"]'))`);
    if (selectionSidebarWasOpen) await clickSelector(client, '[data-cockpit-student-toggle]');
    await client.send('Emulation.setDeviceMetricsOverride', {width:820,height:900,deviceScaleFactor:1,mobile:false});
    await sleep(250);
    await waitFor(client, 'random mode controls fit tablet', `Array.from(document.querySelectorAll('${selectionRoot} [data-random-selection-mode]')).every(button=>{const r=button.getBoundingClientRect(),top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return r.height>=44 && r.width>=44 && (top===button || button.contains(top));})`);
    await assertSelectionControls('names', 'Tablet name draw');
    await saveScreenshot(client, SCREENSHOT_PATH.replace(/\.png$/, '-random-studio-tablet.png'));
    await client.send('Emulation.setDeviceMetricsOverride', {width:1366,height:768,deviceScaleFactor:1,mobile:false});
    await sleep(250);

    if (selectionSidebarWasOpen) await clickSelector(client, '[aria-label="Schülerliste einblenden"]');
    await auditMenu('randomname', 'Widget schließen');
    await openAuditWidget('randomname','Zufallsauswahl');const randomRoot=routineRoot('randomname');
    await natureClick(randomRoot,'Kind auswählen');await waitFor(client,'actual random selection commits once',`document.querySelector(${q(randomRoot)}).dataset.randomDrawn==='1'`);
    await clickSelector(client,randomRoot+' [aria-label="Letzte Ziehung zurücknehmen"]');await waitFor(client,'random undo returns to zero',`document.querySelector(${q(randomRoot)}).dataset.randomDrawn==='0'`);
    await clickSelector(client,randomRoot+' [aria-label="Kinder für diese Unterrichtsphase auswählen"]');await waitFor(client,'random selector is a real accessible modal',`Boolean(document.querySelector('[role="dialog"][aria-label="Kinder für die Zufallsauswahl auswählen"]'))`);await pressAuditKey('Escape');
    await auditMenu('randomname','Widget schließen');await openAuditWidget('randomname','Zufallsauswahl');await waitFor(client,'explicit session-only random history clears on closing',`document.querySelector(${q(randomRoot)}).dataset.randomDrawn==='0'`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-randomname.png'));await auditMenu('randomname','Widget schließen');
    console.log('✓ Classroom routines: motto rotation/custom draft, actual phase transitions/edit/add/delete, material draft/ready/cancel/reset, Fair-Call undo/unmount/keyboard/pauses, session-only random draw/undo/selector.');

    // Music block: observe actual Web Audio oscillators rather than reading hidden answer state.
    await evaluate(client,`(() => {window.__musicOscillators=[];window.__musicContexts=[];const Native=window.AudioContext;window.AudioContext=new Proxy(Native,{construct(Target,args){const ctx=new Target(...args);window.__musicContexts.push(ctx);const create=ctx.createOscillator.bind(ctx);ctx.createOscillator=()=>{const osc=create(),start=osc.start.bind(osc),set=osc.frequency.setValueAtTime.bind(osc.frequency);let planned=null;osc.frequency.setValueAtTime=(value,...args)=>{planned=value;return set(value,...args);};osc.start=(...args)=>{window.__musicOscillators.push({freq:planned??osc.frequency.value,time:performance.now()});return start(...args);};return osc;};return ctx;}});})()`);
    const musicFrequencies=()=>evaluate(client,'window.__musicOscillators.map(n=>n.freq)');
    const musicClear=()=>evaluate(client,'window.__musicOscillators=[]');
    const musicClosed=async()=>{await sleep(1500);await waitFor(client,'music releases every audio context after closing',`window.__musicContexts.every(ctx=>ctx.state==='closed')`);};

    // Three independent catalogue entries share the same maths component.
    const numbersTypeSigned=async(root,label,value)=>{const selector=root+' [aria-label="'+label+'"]';await evaluate(client,`document.querySelector(${q(selector)}).scrollIntoView({block:'center',inline:'center'})`);await waitFor(client,label+' is unobstructed before native click',`(() => {const input=document.querySelector(${q(selector)});const r=input.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===input;})()`);const point=await evaluate(client,`(() => {const r=document.querySelector(${q(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});await waitFor(client,label+' receives keyboard focus',`document.activeElement===document.querySelector(${q(selector)})`);await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65,commands:['selectAll']});await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65});await waitFor(client,label+' selects the previous value before replacement',`(() => {const i=document.querySelector(${q(selector)});return i.selectionStart===0&&i.selectionEnd===i.value.length;})()`);for(let i=0;i<value.length;i++){await client.send('Input.insertText',{text:value[i]});await waitFor(client,label+' retains typed signed prefix '+value.slice(0,i+1),`document.querySelector(${q(selector)}).value===${q(value.slice(0,i+1))}`);}};
    const numbersGear=async type=>{await clickSelector(client,'[data-widget-type="'+type+'"] .cockpit-widget-settings-trigger');await waitFor(client,type+' native maths configuration opens',`Boolean(document.querySelector('dialog[open][aria-label="Zahlenraum einstellen"]'))`);};
    const numbersChoose=async(type,mode,range)=>{await numbersGear(type);await clickSelector(client,'dialog[open] #zahlenraum-mode-'+mode+'-btn');await clickSelector(client,'dialog[open] #zahlenraum-range-'+range+'-btn');await pressAuditKey('Escape');await waitFor(client,type+' maths dialog restores gear focus',`!document.querySelector('dialog[open]')&&document.activeElement?.matches(${q('[data-widget-type="'+type+'"] .cockpit-widget-settings-trigger')})`);};
    for(const [type,search,label,initialMode] of [['zahlenraum','zahlenraum','Zahlenraum-Studio','quantity'],['anschauung','anschauung','Zahlenraum-Studio','quantity'],['numberline','Zahlenstrahl','Zahlenstrahl','numberline']]){
      await openAuditWidget(type,search,label);await auditWidgetMinimum(type);const root=practiceRoot(type);
      await waitFor(client,type+' starts its own migrated mode',`document.querySelector(${q(root)}).dataset.zahlenraumMode===${q(initialMode)}`);
      if(type!=='numberline'){
        await numbersChoose(type,'quantity','100');await setInputByLabel(client,'Menge eingeben','47');
        await clickSelector(client,root+' #zahlenraum-toggle-split-btn');await setInputByLabel(client,'Ersten Teil der Zerlegung einstellen','40');
        await waitFor(client,type+' hundred grid has 47 actual dots and 40 + 7 split',`document.querySelectorAll(${q(root+' [data-grid-filled="true"]')}).length===47&&document.querySelectorAll(${q(root+' [data-grid-color="primary"]')}).length===40&&document.querySelectorAll(${q(root+' [data-grid-color="secondary"]')}).length===7&&document.querySelector(${q(root+' #zahlenraum-split-panel')}).textContent.includes('47 = 40 + 7')`);await practiceScreen(type);await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'-hundred.png'));
        await numbersChoose(type,'quantity','10');await waitFor(client,type+' smaller range has no negative split',`document.querySelector(${q(root+' #zahlenraum-split-panel')}).textContent.includes('10 = 10 + 0')`);
        await setInputByLabel(client,'Menge eingeben','7');await setInputByLabel(client,'Ersten Teil der Zerlegung einstellen','4');
        if(await evaluate(client,`document.querySelector(${q(root+' #zahlenraum-toggle-style-btn')}).getAttribute('aria-pressed')!=='true'`))await clickSelector(client,root+' #zahlenraum-toggle-style-btn');
        await waitFor(client,type+' seven in the grass has four bottom and three top dots',`document.querySelectorAll(${q(root+' [data-grid-filled="true"]')}).length===7&&document.querySelectorAll(${q(root+' [data-grid-color="primary"]')}).length===4&&document.querySelectorAll(${q(root+' [data-grid-color="secondary"]')}).length===3&&document.querySelector(${q(root+' #dot-1')}).getBoundingClientRect().top>document.querySelector(${q(root+' #dot-2')}).getBoundingClientRect().top`);
        await practiceRestore(type,label,search);await practiceScreen(type);
      }
      await numbersChoose(type,'numberline','100');await setInputByLabel(client,'Hauptmarker eingeben','23');
      await natureClick(root,'+10');await setInputByLabel(client,'Eigene Sprungweite','4');await clickSelector(client,root+' [aria-label="Eigenen Rechensprung hinzufügen"]');await natureClick(root,'-5');
      await waitFor(client,type+' visible genuine jumps calculate 23 to 33 to 37 to 32',`JSON.stringify(Array.from(document.querySelectorAll(${q(root+' g[id^="jump-arc-"] text')})).map(t=>t.textContent))===${q(JSON.stringify(['+10','+4','-5']))}`);
      for(const value of [10,40,60,80,90]){
        const point=await evaluate(client,`(() => {const svg=document.querySelector(${q(root+' svg[viewBox="0 0 1000 200"]')}),p=svg.createSVGPoint();p.x=40+${value}/100*920;p.y=75;const a=p.matrixTransform(svg.getScreenCTM());return {x:a.x,y:a.y};})()`);
        await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});
      }
      await waitFor(client,type+' SVG clicks select exact six visible markers at native window size',`JSON.stringify(Array.from(document.querySelectorAll(${q(root+' [data-number-marker]')})).map(m=>Number(m.dataset.numberMarker)))===${q(JSON.stringify([23,10,40,60,80,90]))}`);
      await clickSelector(client,root+' [aria-label="Marker 1 verdecken"]');await waitFor(client,type+' hide changes the actual main pin to question mark',`document.querySelector(${q(root+' #marker-pin-m1 text')}).textContent==='?'`);await practiceScreen(type);await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+type+'-six-markers.png'));await practiceRestore(type,label,search);
      await clickSelector(client,root+' [aria-label="Marker 1 aufdecken"]');await clickSelector(client,root+' [aria-label="Alle Rechensprünge löschen"]');
      for(let n=6;n>1;n--)await clickSelector(client,root+' [aria-label="Marker '+n+' entfernen"]');
      await numbersChoose(type,'numberline','custom');await setInputByLabel(client,'Zahlenstrahl von','200');await setInputByLabel(client,'Zahlenstrahl bis','300');await natureClick(root,'Bereich anwenden');await setInputByLabel(client,'Hauptmarker eingeben','245');await natureClick(root,'+10');
      await waitFor(client,type+' custom range really renders 200 to 300 with marker 245',`document.querySelector(${q(root+' #tick-200 text')}).textContent==='200'&&document.querySelector(${q(root+' #tick-300 text')}).textContent==='300'&&document.querySelector(${q(root+' #marker-pin-m1 text')}).textContent==='245'`);await practiceRestore(type,label,search);
      await numbersTypeSigned(root,'Zahlenstrahl von','-50');await setInputByLabel(client,'Zahlenstrahl bis','0');await natureClick(root,'Bereich anwenden');await numbersTypeSigned(root,'Hauptmarker eingeben','-25');
      await waitFor(client,type+' negative custom line accepts zero as upper bound',`document.querySelector(${q(root+' #tick-0 text')}).textContent==='0'&&document.querySelector(${q(root+' #marker-pin-m1 text')}).textContent==='-25'&&document.querySelectorAll(${q(root+' g[id^="jump-arc-"]')}).length===0`);await numbersTypeSigned(root,'Eigene Sprungweite','-5');await clickSelector(client,root+' [aria-label="Eigenen Rechensprung hinzufügen"]');await waitFor(client,type+' typed negative custom jump produces the actual minus five arc',`document.querySelector(${q(root+' g[id^="jump-arc-"] text')}).textContent==='-5'`);await practiceScreen(type);await practiceRestore(type,label,search);await auditMenu(type,'Widget schließen');
    }

    // The separately selectable ambient legacy entry changes an already running synthesis graph.
    await openAuditWidget('soundmachine','Klang-Maschine');await auditWidgetMinimum('soundmachine');const ambientRoot=practiceRoot('soundmachine');
    for(const label of ['Regen','Wind','Kaminfeuer','Waldvögel','Waldbach']){
      const active=await evaluate(client,`document.querySelector(${q(ambientRoot+' [aria-label="'+label+' deaktivieren"]')})!==null`);
      if(active)await clickSelector(client,ambientRoot+' [aria-label="'+label+' deaktivieren"]');
    }
    await musicClear();await natureClick(ambientRoot,'Klänge starten');const ambientContexts=await evaluate(client,'window.__musicContexts.length');await musicClear();
    await evaluate(client,'window.__ambientRandom=Math.random;Math.random=()=>0');
    try{
      await clickSelector(client,ambientRoot+' [aria-label="Kaminfeuer aktivieren"]');
      await waitFor(client,'newly enabled live fire generates actual crackle oscillators without restart',`window.__musicOscillators.some(o=>o.freq>=2000)&&window.__musicContexts.length===${ambientContexts}`);await clickSelector(client,ambientRoot+' [aria-label="Kaminfeuer deaktivieren"]');await musicClear();await sleep(900);
      if((await musicFrequencies()).length)throw Error('Disabled live fire still schedules crackles');
      await clickSelector(client,ambientRoot+' [aria-label="Waldvögel aktivieren"]');await waitFor(client,'newly enabled birds actually chirp on existing graph',`window.__musicOscillators.some(o=>o.freq>=1700)&&window.__musicContexts.length===${ambientContexts}`);
      await setInputByLabel(client,'Master-Lautstärke','35');await setInputByLabel(client,'Lautstärke Waldvögel','45');await clickSelector(client,ambientRoot+' [aria-label="Klangdauer 5m"]');await waitFor(client,'ambient mixer exposes both complete rows without clipping',`(() => {const m=document.querySelector(${q(ambientRoot+' [data-calm-mixer]')});return m.scrollHeight<=m.clientHeight+1&&m.scrollWidth<=m.clientWidth+1;})()`);await practiceScreen('soundmachine');
      await auditMenu('soundmachine','Minimieren');await openAuditWidget('soundmachine','Klang-Maschine');await waitFor(client,'ambient minimize keeps its actual running graph and selected volumes',`document.querySelector(${q(ambientRoot)}).dataset.calmPlaying==='true'&&window.__musicContexts.length===${ambientContexts}&&document.querySelector(${q(ambientRoot+' [aria-label="Master-Lautstärke"]')}).value==='35'&&document.querySelector(${q(ambientRoot+' [aria-label="Lautstärke Waldvögel"]')}).value==='45'`);
      await evaluate(client,'window.__ambientNow=performance.now.bind(performance);performance.now=()=>window.__ambientNow()+300001');await waitFor(client,'ambient deadline expires and really closes its audio context',`document.querySelector(${q(ambientRoot)}).dataset.calmPlaying==='false'&&window.__musicContexts.every(c=>c.state==='closed')`);await evaluate(client,'performance.now=window.__ambientNow');
      await auditMenu('soundmachine','Widget schließen');await openAuditWidget('soundmachine','Klang-Maschine');await waitFor(client,'ambient complete reopening preserves configuration and stays stopped',`document.querySelector(${q(ambientRoot)}).dataset.calmPlaying==='false'&&document.querySelector(${q(ambientRoot+' [aria-label="Klangdauer 5m"]')}).getAttribute('aria-pressed')==='true'&&document.querySelector(${q(ambientRoot+' [aria-label="Lautstärke Waldvögel"]')}).value==='45'`);await practiceScreen('soundmachine');await natureClick(ambientRoot,'Klänge starten');await auditMenu('soundmachine','Widget schließen');await musicClosed();
    }finally{await evaluate(client,'Math.random=window.__ambientRandom;if(window.__ambientNow)performance.now=window.__ambientNow');}
    console.log('✓ Numberspace/legacy block: canonical word workshop with complete close, three actual maths entries, 47=40+7 and clamped smaller ranges, grass orientation, 23+10+4−5, six physically selected SVG markers, hidden labels, custom positive/negative intervals including upper zero, live fire/bird synthesis and timer close on the ambient entry.');


    // Classroom tools: real UI, synthetic audio input, and exact lesson restoration.
    await openAuditWidget('noisescales','Lautstärke-Skala');await auditWidgetMinimum('noisescales');const noiseScaleRoot=practiceRoot('noisescales');
    for(const [i,label,id] of [[0,'Stille','stille'],[1,'Flüstern','fluestern'],[2,'Partnerlautstärke','partner'],[3,'Gespräch','gespraech'],[4,'Präsentation','praesentation']]){
      await clickSelector(client,noiseScaleRoot+' [aria-label="Stufe '+i+': '+label+'"]');
      await waitFor(client,'actual chosen voice level '+id,`document.querySelector(${q(noiseScaleRoot)}).dataset.noiseStage===${q(id)}`);await practiceScreen('noisescales');
    }
    await practiceRestore('noisescales','Lautstärke-Skala');await auditMenu('noisescales','Widget schließen');
    await openAuditWidget('drawing','Zeichenfeld');const drawingRoot=practiceRoot('drawing');await practiceScreen('drawing');await auditMenu('drawing','In Fenstermodus wechseln');await auditWidgetMinimum('drawing');
    await clickSelector(client,drawingRoot+' [aria-label="Farbe Rot"]');
    // Immediately close, before the former 350ms debounce could flush.
    await auditMenu('drawing','Widget schließen');await openAuditWidget('drawing','Zeichenfeld');
    await waitFor(client,'drawing colour commits before close',`document.querySelector(${q(drawingRoot)}).dataset.drawingColor==='#dc2626'`);
    const drawStroke=async()=>{const r=await evaluate(client,`(() => {const r=document.querySelector(${q(drawingRoot+' canvas')}).getBoundingClientRect();return {x:r.x+70,y:r.y+70};})()`);await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...r,button:'left',clickCount:1});await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:r.x+120,y:r.y+60,buttons:1,button:'left'});await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:r.x+120,y:r.y+60,button:'left',clickCount:1});};
    await drawStroke();await waitFor(client,'real pointer stroke stored',`document.querySelector(${q(drawingRoot)}).textContent.includes('1 Strich')`);
    const drawingPixelsExpression=`(() => {const c=document.querySelector(${q(drawingRoot+' canvas')}),data=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let red=0;for(let i=0;i<data.length;i+=4)if(data[i]>100&&data[i]>data[i+1]*1.5&&data[i]>data[i+2]*1.5)red++;return red;})()`;
    await waitFor(client,'real canvas paints the selected red stroke',`(${drawingPixelsExpression})>=50`);
    await practiceRestore('drawing','Zeichenfeld');await waitFor(client,'reopened canvas paints its actual saved red stroke',`(${drawingPixelsExpression})>=50`);
    await clickSelector(client,drawingRoot+' [aria-label="Rückgängig"]');await practiceRestore('drawing','Zeichenfeld');await clickSelector(client,drawingRoot+' [aria-label="Wiederholen"]');
    await waitFor(client,'restored redo history returns stroke',`document.querySelector(${q(drawingRoot)}).textContent.includes('1 Strich')`);
    await clickSelector(client,drawingRoot+' [aria-label="Alles leeren"]');await natureClick(drawingRoot,'Leeren!');await practiceRestore('drawing','Zeichenfeld');
    // Native CDP contacts exercise ownership; no synthetic DOM pointer events or saved-state injection.
    const drawingPoint=await evaluate(client,`(() => {const r=document.querySelector(${q(drawingRoot+' canvas')}).getBoundingClientRect();return {x:r.x+90,y:r.y+90};})()`);
    const drawingCountExpression=`document.querySelector(${q(drawingRoot)}).querySelector('canvas').parentElement.parentElement.textContent`;
    const assertDrawingCount=async(count,label)=>waitFor(client,label,`${drawingCountExpression}.includes(${q(String(count)+' Strich')})`);
    const drawingMouse=async(type,x,y,pointerType='mouse',button='left',buttons=1)=>client.send('Input.dispatchMouseEvent',{type,x,y,pointerType,button,buttons,clickCount:1});
    await drawingMouse('mousePressed',drawingPoint.x,drawingPoint.y,'pen');
    await drawingMouse('mouseMoved',drawingPoint.x+100,drawingPoint.y,'pen');
    await drawingMouse('mouseReleased',drawingPoint.x+100,drawingPoint.y,'pen','left',0);
    await assertDrawingCount(1,'native pen stroke commits once');
    const finger={x:drawingPoint.x,y:drawingPoint.y+40,id:11};
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[finger]});
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...finger,x:finger.x+100}]});
    await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await assertDrawingCount(2,'finger drawing works immediately after pen release');
    await evaluate(client,`(() => {const canvas=document.querySelector(${q(drawingRoot+' canvas')});window.__drawingContacts=[];for(const type of ['pointerdown','pointerup','pointercancel'])canvas.addEventListener(type,e=>window.__drawingContacts.push({type,id:e.pointerId,trusted:e.isTrusted}),{capture:true});})()`);
    const first={x:drawingPoint.x,y:drawingPoint.y+80,id:21},second={x:drawingPoint.x+180,y:drawingPoint.y+120,id:22};
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[first]});
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+30}]});
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{...first,x:first.x+30},second]});
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+60},{...second,x:second.x+30}]});
    await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[{...second,x:second.x+30}]});
    await waitFor(client,'native secondary release actually belongs to the second contact',`(() => {const a=window.__drawingContacts,down=a.filter(e=>e.type==='pointerdown'),up=a.filter(e=>e.type==='pointerup');return down.length===2&&down[0].id!==down[1].id&&up.length===1&&up[0].id===down[1].id&&a.every(e=>e.trusted);})()`);
    await assertDrawingCount(2,'second finger release cannot finish the first finger stroke');
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...first,x:first.x+100}]});
    await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await assertDrawingCount(3,'first contact survives a second finger and commits once');
    await practiceRestore('drawing','Zeichenfeld');
    await drawingMouse('mousePressed',drawingPoint.x,drawingPoint.y,'mouse','right',2);
    await drawingMouse('mouseReleased',drawingPoint.x+30,drawingPoint.y,'mouse','right',0);
    await assertDrawingCount(3,'right mouse button cannot create a drawing stroke');
    await pressAuditKey('Escape');
    // Force genuine capture loss while the physical contact remains down.
    await evaluate(client,`document.querySelector(${q(drawingRoot+' canvas')}).addEventListener('gotpointercapture',e=>window.__drawingCapture=e.pointerId,{once:true})`);
    await drawingMouse('mousePressed',drawingPoint.x,drawingPoint.y);
    await drawingMouse('mouseMoved',drawingPoint.x+60,drawingPoint.y);
    await waitFor(client,'native capture has been acquired',`Number.isInteger(window.__drawingCapture)`);
    await evaluate(client,`document.querySelector(${q(drawingRoot+' canvas')}).releasePointerCapture(window.__drawingCapture)`);
    await drawingMouse('mouseMoved',drawingPoint.x+80,drawingPoint.y);
    await assertDrawingCount(4,'capture loss preserves the partial stroke and ends ownership');
    await drawingMouse('mouseReleased',drawingPoint.x+80,drawingPoint.y,'mouse','left',0);
    await assertDrawingCount(4,'release after capture loss does not duplicate the stroke');
    const cancelled={x:drawingPoint.x,y:drawingPoint.y+160,id:31};
    await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[cancelled]});
    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...cancelled,x:cancelled.x+60}]});
    await client.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
    await assertDrawingCount(5,'touch cancellation preserves the partial stroke once');
    await drawStroke();await assertDrawingCount(6,'drawing remains usable after touch cancellation');
    await practiceRestore('drawing','Zeichenfeld');
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-drawing-pointers.png'));
    await clickSelector(client,drawingRoot+' [aria-label="Alles leeren"]');await natureClick(drawingRoot,'Leeren!');await practiceRestore('drawing','Zeichenfeld');await auditMenu('drawing','Widget schließen');

    // Keep real AudioContexts/MediaStream tracks; feed deterministic analyser samples.
    await evaluate(client,`(() => {window.__toolsAudio={Base:window.AudioContext,getUserMedia:navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices),mode:'active',requests:0,stopped:0,closed:0};const f=window.__toolsAudio;window.AudioContext=function(...args){const ctx=new f.Base(...args),create=ctx.createAnalyser.bind(ctx),resume=ctx.resume.bind(ctx),close=ctx.close.bind(ctx);let waitResume=f.mode==='resume',proto=Object.getPrototypeOf(ctx),state;while(proto&&!state){state=Object.getOwnPropertyDescriptor(proto,'state')?.get;proto=Object.getPrototypeOf(proto);}Object.defineProperty(ctx,'state',{get:()=>waitResume?'suspended':state.call(ctx)});ctx.resume=()=>waitResume?new Promise(resolve=>f.resumeResolve=()=>{waitResume=false;resolve();}):resume();ctx.createAnalyser=()=>{const a=create();a.getByteFrequencyData=data=>data.fill(25);return a;};ctx.close=()=>{f.closed++;return close();};return ctx;};navigator.mediaDevices.getUserMedia=async()=>{f.requests++;if(f.mode==='denied')throw new DOMException('blocked','NotAllowedError');if(f.mode==='pending')await new Promise(resolve=>f.resolve=resolve);const c=new f.Base(),d=c.createMediaStreamDestination();f.producers=(f.producers||[]).concat(c);for(const t of d.stream.getTracks()){const stop=t.stop.bind(t);t.stop=()=>{if(t.readyState!=='ended')f.stopped++;stop();};}return d.stream;};})()`);
    await openAuditWidget('noisemeter','Lautstärkemesser');await auditWidgetMinimum('noisemeter');const meterRoot=practiceRoot('noisemeter');
    await natureClick(meterRoot,'Messung starten');await waitFor(client,'meter actually active',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='active'`);
    await routineGear('noisemeter');await natureClick(meterRoot,'Niedrig');await natureClick(meterRoot,'Fertig');await sleep(600);const lowVolume=await evaluate(client,`Number(document.querySelector(${q(meterRoot)}).dataset.noiseVolume)`);
    await routineGear('noisemeter');await natureClick(meterRoot,'Hoch');await natureClick(meterRoot,'Fertig');await sleep(600);const highVolume=await evaluate(client,`Number(document.querySelector(${q(meterRoot)}).dataset.noiseVolume)`);
    if(highVolume<=lowVolume||await evaluate(client,'window.__toolsAudio.requests')!==1)throw Error('Sensitivity change did not affect the running meter without another microphone request');
    await natureClick(meterRoot,'Stoppen');await waitFor(client,'meter stop releases real track',`window.__toolsAudio.stopped===1&&window.__toolsAudio.closed===1`);
    await practiceRestore('noisemeter','Lautstärkemesser');await evaluate(client,"window.__toolsAudio.mode='denied'");await natureClick(meterRoot,'Messung starten');await waitFor(client,'denied microphone has understandable state',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='denied'`);await practiceScreen('noisemeter');
    await auditMenu('noisemeter','Widget schließen');await openAuditWidget('noisemeter','Lautstärkemesser');await evaluate(client,"window.__toolsAudio.mode='pending'");await natureClick(meterRoot,'Messung starten');await natureClick(meterRoot,'Abbrechen');await evaluate(client,'window.__toolsAudio.resolve()');await waitFor(client,'cancelled permission releases late track and stays idle',`window.__toolsAudio.stopped===2&&document.querySelector(${q(meterRoot)}).dataset.noisePermission==='idle'`);
    await evaluate(client,"window.__toolsAudio.mode='resume'");await natureClick(meterRoot,'Messung starten');await waitFor(client,'audio start awaits its own resume',`typeof window.__toolsAudio.resumeResolve==='function'`);await natureClick(meterRoot,'Abbrechen');
    await evaluate(client,"window.__toolsAudio.mode='active'");await natureClick(meterRoot,'Messung starten');await waitFor(client,'new measurement starts while old resume is pending',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='active'`);await evaluate(client,'window.__toolsAudio.resumeResolve()');await sleep(250);
    await waitFor(client,'late old resume cannot remove current measurement',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='active'&&window.__toolsAudio.stopped===3`);await auditMenu('noisemeter','Widget schließen');await waitFor(client,'close still releases new stream after old resume',`window.__toolsAudio.stopped===4`);
    // The canonical entry owns all three views and stops microphone use on exit.
    await openAuditWidget('trafficlight','Lautstärke & Arbeitsampel','Status-Ampel');
    await auditWidgetMinimum('trafficlight');
    const lampToolsRoot='[data-widget-type="trafficlight"] [data-traffic-tools]';
    const integratedMeter=lampToolsRoot+' [data-practice-root="noisemeter"]';
    const trafficControlsFit=async()=>{
      const result=await evaluate(client,`(() => {const root=document.querySelector(${q(lampToolsRoot)}),outer=root.getBoundingClientRect();return Array.from(root.querySelectorAll('button')).filter(b=>b.getClientRects().length).map(b=>{const r=b.getBoundingClientRect(),points=[[r.left+6,r.top+6],[r.right-6,r.top+6],[r.left+6,r.bottom-6],[r.right-6,r.bottom-6],[r.left+r.width/2,r.top+r.height/2]];return {label:b.getAttribute('aria-label')||b.textContent.trim(),ok:r.width>=43&&r.height>=43&&r.top>=outer.top&&r.bottom<=outer.bottom+1&&points.every(([x,y])=>{const hit=document.elementFromPoint(x,y);return hit===b||b.contains(hit);})};}).filter(r=>!r.ok);})()`);
      if(result.length)throw Error('Traffic tools controls clipped, overlapped or too small: '+JSON.stringify(result));
    };
    const trafficView=async label=>{
      await trafficControlsFit();
      const point=await evaluate(client,`(() => {const b=Array.from(document.querySelectorAll(${q(lampToolsRoot+' nav button')})).find(b=>b.textContent.trim()===${q(label)}),r=b.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
      await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
      await client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
      await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});await sleep(100);
      await trafficControlsFit();
    };
    await trafficView('Lautstärke');
    await clickSelector(client,lampToolsRoot+' [aria-label="Stufe 2: Partnerlautstärke"]');
    await trafficView('Arbeitsampel');
    await trafficView('Lautstärke');
    await waitFor(client,'voice rule survives view switches',`document.querySelector(${q(lampToolsRoot+' [data-practice-root="noisescales"]')}).dataset.noiseStage==='partner'`);
    await trafficView('Live-Pegel');
    await waitFor(client,'integrated meter stays idle on entry',`document.querySelector(${q(integratedMeter)}).dataset.noisePermission==='idle'&&window.__toolsAudio.requests===5`);
    await routineGear('trafficlight');await natureClick(lampToolsRoot,'Hoch');await natureClick(lampToolsRoot,'Fertig');
    await natureClick(integratedMeter,'Messung starten');
    await waitFor(client,'integrated meter starts explicitly with persisted sensitivity',`document.querySelector(${q(integratedMeter)}).dataset.noisePermission==='active'&&document.querySelector(${q(integratedMeter)}).dataset.noiseSensitivity==='high'`);
    await trafficView('Arbeitsampel');await waitFor(client,'leaving live view stops its track',`window.__toolsAudio.stopped===5`);
    await trafficView('Live-Pegel');await waitFor(client,'returning never restarts microphone',`document.querySelector(${q(integratedMeter)}).dataset.noisePermission==='idle'&&window.__toolsAudio.requests===6`);
    await natureClick(integratedMeter,'Messung starten');await auditMenu('trafficlight','Minimieren');
    await waitFor(client,'minimize stops integrated microphone',`window.__toolsAudio.stopped===6`);
    await openAuditWidget('trafficlight','Lautstärke & Arbeitsampel','Status-Ampel');
    await waitFor(client,'restored live view stays idle',`document.querySelector(${q(lampToolsRoot)}).dataset.trafficView==='pegel'&&document.querySelector(${q(integratedMeter)}).dataset.noisePermission==='idle'`);
    await evaluate(client,"window.__toolsAudio.mode='pending'");await natureClick(integratedMeter,'Messung starten');await trafficView('Lautstärke');await evaluate(client,'window.__toolsAudio.resolve()');
    await waitFor(client,'view exit releases late microphone permission',`window.__toolsAudio.stopped===7&&!document.querySelector(${q(integratedMeter)})`);
    await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-traffic-tools-scale.png'));
    await auditMenu('trafficlight','Widget schließen');await openAuditWidget('trafficlight','Lautstärke & Arbeitsampel','Status-Ampel');
    await waitFor(client,'complete reopening restores selected view and rule',`document.querySelector(${q(lampToolsRoot)}).dataset.trafficView==='vorgabe'&&document.querySelector(${q(lampToolsRoot+' [data-practice-root="noisescales"]')}).dataset.noiseStage==='partner'`);
    await trafficView('Live-Pegel');await routineGear('trafficlight');
    await waitFor(client,'sensitivity survives complete reopening',`document.querySelector(${q(integratedMeter)}).dataset.noiseSensitivity==='high'`);
    await waitFor(client,'noise settings remain opaque with readable explanation',`(() => {const panel=document.querySelector(${q(lampToolsRoot+' [aria-label="Lautstärke-Einstellungen"]')}),text=panel.querySelector('p'),ctx=document.createElement('canvas').getContext('2d');const pixel=color=>{ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return Array.from(ctx.getImageData(0,0,1,1).data);};const lum=p=>p.slice(0,3).map(v=>{v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;}).reduce((sum,v,i)=>sum+v*[0.2126,0.7152,0.0722][i],0);const bg=pixel(getComputedStyle(panel).backgroundColor),a=lum(bg),b=lum(pixel(getComputedStyle(text).color));return bg[3]===255&&(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)>=4.5;})()`);
    await trafficControlsFit();await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-traffic-tools-settings.png'));await natureClick(lampToolsRoot,'Fertig');
    await trafficView('Arbeitsampel');await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-traffic-tools-lamp.png'));await auditMenu('trafficlight','Widget schließen');
    console.log('✓ Canonical traffic tools: persisted views and voice rule, header sensitivity, explicit microphone start, track cleanup on view exit/minimize and late permission, complete close/reopen.');
    const legacyMeterBefore=await evaluate(client,'({requests:window.__toolsAudio.requests,stopped:window.__toolsAudio.stopped})');
    await evaluate(client,"window.__toolsAudio.mode='active'");
    await openAuditWidget('noisemeter','Lautstärkemesser');
    await natureClick(meterRoot,'Messung starten');
    await waitFor(client,'legacy meter starts explicitly before minimizing',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='active'`);
    await auditMenu('noisemeter','Minimieren');
    await waitFor(client,'legacy minimized meter releases microphone track',`window.__toolsAudio.stopped===${legacyMeterBefore.stopped+1}`);
    await openAuditWidget('noisemeter','Lautstärkemesser');
    await waitFor(client,'legacy meter restore never restarts microphone',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='idle'&&window.__toolsAudio.requests===${legacyMeterBefore.requests+1}`);
    await evaluate(client,"window.__toolsAudio.mode='pending'");await natureClick(meterRoot,'Messung starten');
    await auditMenu('noisemeter','Minimieren');await evaluate(client,'window.__toolsAudio.resolve()');
    await waitFor(client,'legacy minimizing also releases late permission',`window.__toolsAudio.stopped===${legacyMeterBefore.stopped+2}`);
    await openAuditWidget('noisemeter','Lautstärkemesser');
    await waitFor(client,'legacy restored pending meter stays idle',`document.querySelector(${q(meterRoot)}).dataset.noisePermission==='idle'`);
    await auditMenu('noisemeter','Widget schließen');
    console.log('✓ Legacy saved noise meter releases active and pending microphone access when minimized and stays idle on restore.');
    await evaluate(client,`(() => {const f=window.__toolsAudio;navigator.mediaDevices.getUserMedia=f.getUserMedia;window.AudioContext=f.Base;for(const c of f.producers)c.close();delete window.__toolsAudio;})()`);

    // Verify both actual catalog entries; a shared renderer is not entry coverage.
    for(const [quizType,quizSearch] of [['riddle','Scherz- & Logikrätsel'],['aiquiz','KI Lern-Quiz']]) {
    await openAuditWidget(quizType,quizSearch);await auditWidgetMinimum(quizType);if(quizType==='riddle')await natureClick('[data-widget-type="riddle"]','Quiz');const quizRoot='[data-widget-type="'+quizType+'"] [data-practice-root="aiquiz"]';
    await clickSelector(client,quizRoot+' [aria-label="Antwort B: Giraffe"]');await waitFor(client,'quiz wrong answer discloses actual elephant solution',`document.querySelector(${q(quizRoot)}).textContent.includes('Die richtige Antwort ist: Elefant.')`);
    await auditMenu(quizType,'Widget schließen');await openAuditWidget(quizType,quizSearch);await waitFor(client,'quiz answer survives close',`document.querySelector(${q(quizRoot)}).textContent.includes('Die richtige Antwort ist: Elefant.')`);
    await natureClick(quizRoot,'Noch einmal lösen');await clickSelector(client,quizRoot+' [aria-label="Antwort A: Elefant"]');await waitFor(client,'quiz correct answer',`document.querySelector(${q(quizRoot)}).textContent.includes('Richtig gelöst!')`);
    await natureClick(quizRoot,'Thema & Niveau');await setInputByLabel(client,'Eigenes Quiz-Thema','Lebensraum Wald');await natureClick(quizRoot,'Schwer');
    await auditMenu(quizType,'Widget schließen');await openAuditWidget(quizType,quizSearch);await waitFor(client,'quiz topic draft survives close',`document.querySelector(${q(quizRoot+' input')}).value==='Lebensraum Wald'`);
    await waitFor(client,'quiz controls fit with combined navigation',practiceFits(quizRoot));
    // Exercise the real request UI with a controlled server response, without a paid AI call.
    await evaluate(client,`(() => {window.__toolsFetch=window.fetch;window.fetch=(url,options)=>String(url)==='/api/ai'?new Promise(resolve=>window.__quizResolve=()=>resolve(new Response(JSON.stringify({text:JSON.stringify({t:'Wald',q:'Welcher Baum trägt Eicheln?',o:['Buche','Eiche','Fichte','Ahorn'],a:1})}),{status:200,headers:{'Content-Type':'application/json'}}))):window.__toolsFetch(url,options);})()`);
    await natureClick(quizRoot,'Neue KI-Frage');await natureClick(quizRoot,'Abbrechen');await evaluate(client,'window.__quizResolve()');await natureClick(quizRoot,'Zur Frage');await waitFor(client,'cancelled AI result cannot overwrite question or answer',`document.querySelector(${q(quizRoot)}).textContent.includes('Richtig gelöst!')&&document.querySelector(${q(quizRoot)}).textContent.includes('landlebende')`);
    await natureClick(quizRoot,'Neue KI-Frage');await evaluate(client,'window.__quizResolve()');await waitFor(client,'validated AI question appears via real request',`document.querySelector(${q(quizRoot)}).textContent.includes('Welcher Baum trägt Eicheln?')`);await clickSelector(client,quizRoot+' [aria-label="Antwort B: Eiche"]');await waitFor(client,'new answer position correctly graded',`document.querySelector(${q(quizRoot)}).textContent.includes('Richtig gelöst!')`);
    await evaluate(client,`window.fetch=(url,options)=>String(url)==='/api/ai'?Promise.resolve(new Response(JSON.stringify({text:'invalid'}),{status:200})):window.__toolsFetch(url,options)`);await natureClick(quizRoot,'Neue KI-Frage');await waitFor(client,'invalid AI output retains prior solved question',`document.querySelector(${q(quizRoot)}).textContent.includes('bisherige Frage und Antwort bleiben')&&document.querySelector(${q(quizRoot)}).textContent.includes('Eicheln')&&document.querySelector(${q(quizRoot)}).textContent.includes('Richtig gelöst!')`);
    await waitFor(client,'quiz answer and error controls fit',practiceFits(quizRoot));await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+quizType+'-quiz.png'));
    const longQuiz={t:'Lange Inhalte',q:('Welche Aussage passt zu einem Baum im Lebensraum Wald? Begründe deine Wahl mit den sichtbaren Merkmalen. ').repeat(6).slice(0,500),o:['Die Eiche','Die Buche','Die Fichte','Der Ahorn'].map(v=>(v+' hat Merkmale, die wir im Wald gemeinsam genau betrachten und besprechen. ').repeat(3).slice(0,170).trim()),a:0};
    await evaluate(client,`window.fetch=(url,options)=>String(url)==='/api/ai'?Promise.resolve(new Response(JSON.stringify({text:JSON.stringify(${JSON.stringify(longQuiz)})}),{status:200})):window.__toolsFetch(url,options)`);await natureClick(quizRoot,'Neue KI-Frage');await waitFor(client,'long validated quiz actually loaded',`document.querySelector(${q(quizRoot)}).textContent.includes('Lange Inhalte')`);await waitFor(client,'long quiz keeps every answer reachable',practiceFits(quizRoot));
    await clickSelector(client,quizRoot+' [aria-label="Quizfrage vollständig lesen"]');await waitFor(client,'full quiz question reader contains every character',`document.querySelector('dialog[open] [data-widget-full-text]')?.textContent===${q(longQuiz.q)}`);await pressAuditKey('Escape','Escape');await waitFor(client,'quiz reader restores question focus',`!document.querySelector('dialog[open]')&&document.activeElement?.getAttribute('aria-label')==='Quizfrage vollständig lesen'`);
    await clickSelector(client,quizRoot+' [aria-label="Antwort A vollständig lesen"]');await waitFor(client,'long quiz answer is fully readable',`document.querySelector('dialog[open] [data-widget-full-text]')?.textContent===${q(longQuiz.o[0])}`);await pressAuditKey('Escape','Escape');await clickSelector(client,quizRoot+' button[aria-label='+JSON.stringify('Antwort A: '+longQuiz.o[0])+']');await waitFor(client,'long answer remains selectable after reading',`document.querySelector(${q(quizRoot)}).textContent.includes('Richtig gelöst!')`);await waitFor(client,'solved long quiz still fits',practiceFits(quizRoot));await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-'+quizType+'-quiz-long.png'));
    await evaluate(client,'window.fetch=window.__toolsFetch;delete window.__toolsFetch;delete window.__quizResolve');await auditMenu(quizType,'Widget schließen');

    console.log('✓ Independent quiz entry '+quizType+': wrong/correct answer, complete close, draft, cancel, invalid response, long reader and native hit targets.');
    }

    await openAuditWidget('pet','Klassenmaskottchen');const mascotRoot='[data-widget-type="pet"] [data-practice-root="pet"]';
    await clickSelector(client,mascotRoot+' .class-mascot-character');await waitFor(client,'mascot reacts to real tap',`document.querySelector(${q(mascotRoot)}).dataset.mascotReaction==='true'`);await sleep(850);
    await waitFor(client,'mascot temporary tap expires',`document.querySelector(${q(mascotRoot)}).dataset.mascotReaction==='false'`);
    const mascotPosition=()=>evaluate(client,`(() => {const e=document.querySelector('[data-widget-type="pet"]');return {left:e.style.left,top:e.style.top};})()`);
    await evaluate(client,`document.querySelector(${q(mascotRoot+' .class-mascot-character')}).focus()`);const beforeMascot=await mascotPosition();await pressAuditKey('ArrowRight','ArrowRight');await waitFor(client,'mascot advertised arrow movement works',`document.querySelector('[data-widget-type="pet"]').style.left!==${q(beforeMascot.left)}`);const afterMascot=await mascotPosition();
    await clickSelector(client,'[aria-label="Klassenmaskottchen ausblenden"]');await waitFor(client,'mascot dock actually hides the character',`!document.querySelector(${q(mascotRoot)})?.getClientRects().length`);await clickSelector(client,'[aria-label="Klassenmaskottchen einblenden"]');await waitFor(client,'mascot position survives close without temporary reaction',`document.querySelector('[data-widget-type="pet"]').style.left===${q(afterMascot.left)}&&document.querySelector(${q(mascotRoot)}).dataset.mascotReaction==='false'`);await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-widget-pet.png'));await clickSelector(client,'[aria-label="Klassenmaskottchen ausblenden"]');
    console.log('✓ Classroom tools: five voice stages, real red canvas stroke/undo/redo/clear/reopen, sensitivity changes on running audio graph, denied/cancelled/closed microphone cleanup, persisted quiz answers and drafts, cancelled/invalid AI isolation, mascot tap/keyboard/position restoration. Audio input and AI output are deterministic fixtures; real hardware remains separate.');

    await openAuditWidget('soundmemory','Klang-Memory');await auditWidgetMinimum('soundmemory');const memoryRoot=practiceRoot('soundmemory');
    for(const count of [4,6,8,12,16]){
      await natureClick(memoryRoot,count+' Karten');await natureClick(memoryRoot,'Mischen 🔁');const heard=new Map();
      for(let i=1;i<=count;i++){
        await musicClear();await clickSelector(client,memoryRoot+' [aria-label="Klangkarte '+i+'"]');
        const pitches=await musicFrequencies();if(!pitches.length)throw new Error('Memory card produced no actual oscillator');heard.set(i,Math.min(...pitches));
        if(await evaluate(client,`document.querySelector(${q(memoryRoot)}).textContent.includes('Tonhöhen sind verschieden')`)){
          if(count===4&&i===2)await practiceRestore('soundmemory','Klang-Memory');await natureClick(memoryRoot,'Weiter');
        }
      }
      const pairs=new Map();for(const [card,freq] of heard){if(!pairs.has(freq))pairs.set(freq,[]);pairs.get(freq).push(card);}
      if(pairs.size!==count/2||[...pairs.values()].some(pair=>pair.length!==2))throw new Error('Actual heard memory pitches do not form exact pairs');
      for(const pair of pairs.values())for(const i of pair)if(!await evaluate(client,`document.querySelector(${q(memoryRoot+' [aria-label="Klangkarte '+i+'"]')}).disabled`))await clickSelector(client,memoryRoot+' [aria-label="Klangkarte '+i+'"]');
      await waitFor(client,'all actual memory pairs solved '+count,`document.querySelector(${q(memoryRoot)}).textContent.includes('Alle Klangpaare gefunden!')&&document.querySelectorAll(${q(memoryRoot+' [data-memory-card]:disabled')}).length===${count}`);
      await practiceScreen('soundmemory');if(count===16)await practiceRestore('soundmemory','Klang-Memory');
    }
    for(const value of ['xylophone','piano','flute','guitar','retro']){await practiceSelect(memoryRoot,'Memory-Klangfarbe',value);await natureClick(memoryRoot,'Mischen 🔁');await musicClear();await clickSelector(client,memoryRoot+' [aria-label="Klangkarte 1"]');if(!(await musicFrequencies()).length)throw new Error('Memory timbre did not play '+value);}
    await practiceRestore('soundmemory','Klang-Memory');await auditMenu('soundmemory','Widget schließen');await musicClosed();

    await openAuditWidget('rhythm','Rhythmus-Klopfer');await auditWidgetMinimum('rhythm');const rhythmRoot=practiceRoot('rhythm');
    await natureClick(rhythmRoot,'Walzer');await natureClick(rhythmRoot,'2 Takte');await waitFor(client,'two three-quarter bars contain six quarter beats',`document.querySelectorAll(${q(rhythmRoot+' [data-rhythm-step]')}).length===6`);
    await natureClick(rhythmRoot,'Grundmuster');await waitFor(client,'two four-quarter bars contain eight quarter beats',`document.querySelectorAll(${q(rhythmRoot+' [data-rhythm-step]')}).length===8`);await practiceScreen('rhythm');
    await natureClick(rhythmRoot,'1 Takt');await setInputByLabel(client,'Rhythmustempo','55');
    const rhythmStartAndTap=async twice=>evaluate(client,`new Promise(resolve=>{const root=document.querySelector(${q(rhythmRoot)});Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='Rhythmus starten').click();const tap=()=>{if(Array.from(root.querySelectorAll('button')).some(b=>b.textContent==='Rhythmus stoppen')){const button=Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='Mitklopfen');button.click();${twice?'button.click();':''}resolve(true);}else requestAnimationFrame(tap);};requestAnimationFrame(tap);})`);
    await rhythmStartAndTap(true);await waitFor(client,'one beat cannot farm multiple rhythm hits',`document.querySelector(${q(rhythmRoot)}).textContent.includes('Dieser Schlag zählt schon')&&document.querySelector(${q(rhythmRoot)}).textContent.includes('1 Treffer in Folge')`);
    await natureClick(rhythmRoot,'Rhythmus stoppen');await practiceRestore('rhythm','Rhythmus-Klopfer');
    await natureClick(rhythmRoot,'Grundmuster');for(let i=0;i<3;i++)await clickSelector(client,rhythmRoot+' [data-rhythm-step="0"]');
    await rhythmStartAndTap(false);await waitFor(client,'a genuine pause rejects a tap',`document.querySelector(${q(rhythmRoot)}).textContent.includes('Das war eine Pause')`);await natureClick(rhythmRoot,'Rhythmus stoppen');await practiceScreen('rhythm');await auditMenu('rhythm','Widget schließen');await musicClosed();

    await openAuditWidget('tonetrainer','Tonleiter-Entdecker');await auditWidgetMinimum('tonetrainer');const toneRoot=practiceRoot('tonetrainer');
    const toneLabels=['C','D','E','F','G','A','H','C₂'],toneFreqs=[261.63,293.66,329.63,349.23,392,440,493.88,523.25];
    for(const value of ['xylophon','glockenspiel','klavier']){await practiceSelect(toneRoot,'Tontrainer-Klangfarbe',value);for(let i=0;i<8;i++){await musicClear();await clickSelector(client,toneRoot+' [aria-label="Ton '+toneLabels[i]+' spielen, Taste '+(i+1)+'"]');const pitches=await musicFrequencies();if(!pitches.some(f=>Math.abs(f-toneFreqs[i])<0.1))throw new Error('Displayed tone and audible fundamental disagree '+value+' '+toneLabels[i]);}}
    await practiceSelect(toneRoot,'Tontrainer-Klangfarbe','xylophon');await musicClear();await natureClick(toneRoot,'Tonleiter anhören');await waitFor(client,'actual octave scale completes',`document.querySelector(${q(toneRoot)}).textContent.includes('bilden zusammen eine Oktave')`);const scale=await musicFrequencies();if(scale.length!==8||scale.some((f,i)=>Math.abs(f-toneFreqs[i])>=0.1))throw new Error('Audible octave scale has incorrect frequencies');
    await natureClick(toneRoot,'Nachspielen');for(const length of [3,4,6]){
      await natureClick(toneRoot,length+' Töne');await musicClear();await natureClick(toneRoot,'Neue Folge');await waitFor(client,'actual auditory sequence finishes',`document.querySelector(${q(toneRoot)}).textContent.includes('Jetzt du:')`);const sequence=(await musicFrequencies()).map(f=>toneFreqs.findIndex(n=>Math.abs(n-f)<0.1));if(sequence.length!==length||sequence.includes(-1))throw new Error('Invalid auditory sequence');
      await clickSelector(client,toneRoot+' [aria-label="Ton '+toneLabels[(sequence[0]+1)%8]+' spielen, Taste '+((sequence[0]+1)%8+1)+'"]');await waitFor(client,'wrong auditory answer resets progress',`document.querySelector(${q(toneRoot)}).textContent.includes('Das war ein anderer Ton')`);
      for(const index of sequence)await clickSelector(client,toneRoot+' [aria-label="Ton '+toneLabels[index]+' spielen, Taste '+(index+1)+'"]');await waitFor(client,'actual auditory sequence correctly replayed',`document.querySelector(${q(toneRoot)}).textContent.includes('Richtig nachgespielt.')`);await sleep(350);if(length===6)await practiceRestore('tonetrainer','Tonleiter-Entdecker');
    }
    await natureClick(toneRoot,'Lied lernen');for(const label of ['🦆 Alle meine Entchen','🔔 Bruder Jakob','🌲 Kuckuck']){
      await natureClick(toneRoot,label);for(let i=0;i<20;i++){const target=await evaluate(client,`document.querySelector(${q(toneRoot)}).textContent.match(/Ziel: (C₂|[CDEFGAH])/)[1]`);const index=toneLabels.indexOf(target);await clickSelector(client,toneRoot+' [aria-label="Ton '+target+' spielen, Taste '+(index+1)+'"]');if(await evaluate(client,`document.querySelector(${q(toneRoot)}).textContent.includes('Ausschnitt von')`))break;}
      await waitFor(client,'guided melody excerpt finishes '+label,`document.querySelector(${q(toneRoot)}).textContent.includes('Ausschnitt von')`);await sleep(350);await practiceRestore('tonetrainer','Tonleiter-Entdecker');
    }
    await natureClick(toneRoot,'Freispiel');await musicClear();
    await evaluate(client,`(() => {window.__toneKeyEvents=[];window.__toneKeyObserver=e=>window.__toneKeyEvents.push({key:e.key,trusted:e.isTrusted,repeat:e.repeat,modifiers:!!(e.altKey||e.ctrlKey||e.metaKey),within:!!document.querySelector(${q(toneRoot)})?.contains(e.target)});window.addEventListener('keydown',window.__toneKeyObserver,true);document.querySelector(${q(toneRoot)}).focus();})()`);
    await waitFor(client,'tone keyboard has focus in ready freeplay',`document.activeElement===document.querySelector(${q(toneRoot)})&&document.querySelector(${q(toneRoot+' [role="tab"][aria-selected="true"]')}).textContent.trim()==='Freispiel'&&!document.querySelector(${q(toneRoot+' [aria-label="Ton C₂ spielen, Taste 8"]')}).disabled`);
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'8',code:'Digit8',windowsVirtualKeyCode:56,modifiers:0,autoRepeat:false});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'8',code:'Digit8',windowsVirtualKeyCode:56,modifiers:0});
    try {
      await waitFor(client,'native advertised tone key reaches its own scope',`window.__toneKeyEvents.some(e=>e.trusted&&e.key==='8'&&e.within&&!e.repeat&&!e.modifiers)`);
      await waitFor(client,'scoped advertised tone keyboard works',`window.__musicOscillators.some(n=>Math.abs(n.freq-523.25)<0.1)`);
    } catch(error) {
      throw new Error(String(error)+' · '+JSON.stringify(await evaluate(client,`({events:window.__toneKeyEvents,frequencies:window.__musicOscillators.map(n=>n.freq),focus:document.activeElement?.getAttribute('aria-label'),freeplay:document.querySelector(${q(toneRoot+' [role="tab"][aria-selected="true"]')})?.textContent})`)));
    }
    await practiceScreen('tonetrainer');await auditMenu('tonetrainer','Widget schließen');await musicClear();
    await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'1',code:'Digit1',windowsVirtualKeyCode:49,modifiers:0,autoRepeat:false});
    await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'1',code:'Digit1',windowsVirtualKeyCode:49,modifiers:0});
    await waitFor(client,'closed tone trainer receives no scoped native keyboard event',`window.__toneKeyEvents.some(e=>e.trusted&&e.key==='1'&&!e.within&&!e.modifiers)`);
    if((await musicFrequencies()).length)throw new Error('Closed tone trainer still handles global keyboard');
    await evaluate(client,'window.removeEventListener("keydown",window.__toneKeyObserver,true);delete window.__toneKeyObserver;');await musicClosed();


    await openAuditWidget('animalvoice','Roboter-Sounds');await auditWidgetMinimum('animalvoice');const robotMusicRoot=practiceRoot('animalvoice');
    await setInputByLabel(client,'Roboter-Tonhöhe','150');await setInputByLabel(client,'Roboter-Resonanz','15');
    for(const label of ['Computer 👾','Laser 🛸','Gelenk ⚙️','Booster 🚀','Warnung 🚨','Robo-Form 🤖']){await natureClick(robotMusicRoot,label);await musicClear();await clickSelector(client,robotMusicRoot+' [aria-label="Roboter-Sound abspielen"]');if(!(await musicFrequencies()).length)throw new Error('Robot program produced no oscillator');await sleep(700);await practiceScreen('animalvoice');}
    await setInputByLabel(client,'Roboter-Tonhöhe','1800');await setInputByLabel(client,'Roboter-Resonanz','1');await practiceRestore('animalvoice','Roboter-Sounds');await auditMenu('animalvoice','Widget schließen');await musicClosed();

    await openAuditWidget('guitartuner','Gitarren-Stimmgerät');await auditWidgetMinimum('guitartuner');const guitarRoot=practiceRoot('guitartuner');
    for(const [label,freq] of [['6. Saite: Tiefes E',82.41],['5. Saite: A',110],['4. Saite: D',146.83],['3. Saite: G',196],['2. Saite: H',246.94],['1. Saite: Hohes E',329.63]]){await musicClear();await clickSelector(client,guitarRoot+' [aria-label="'+label+'"]');if(!(await musicFrequencies()).some(f=>Math.abs(f-freq)<0.1))throw new Error('Guitar string reference is incorrect '+label);await natureClick(guitarRoot,'Referenzton stoppen');}
    await natureClick(guitarRoot,'Automatische Saite: an');await practiceRestore('guitartuner','Gitarren-Stimmgerät');
    // A real Web Audio signal feeds the real analyser; hardware permission itself remains a separate check.
    await evaluate(client,`(() => {window.__musicOriginalGetMedia=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);navigator.mediaDevices.getUserMedia=async()=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),gain=ctx.createGain(),dest=ctx.createMediaStreamDestination();osc.frequency.value=329.63;gain.gain.value=0.25;osc.connect(gain).connect(dest);osc.start();window.__musicInput={ctx,osc,gain,stream:dest.stream};return dest.stream;};})()`);
    await natureClick(guitarRoot,'Automatische Saite: aus');await natureClick(guitarRoot,'Mikrofon starten');await waitFor(client,'actual analyser recognizes synthetic E4',`document.querySelector(${q(guitarRoot)}).textContent.includes('Gut gestimmt.')&&document.querySelector(${q(guitarRoot)}).textContent.includes('329.')`);
    await evaluate(client,'window.__musicInput.osc.frequency.value=329.63*Math.pow(2,-30/1200)');await waitFor(client,'actual analyser detects flat E4',`document.querySelector(${q(guitarRoot)}).textContent.includes('Zu tief')`);
    await evaluate(client,'window.__musicInput.osc.frequency.value=329.63*Math.pow(2,30/1200)');await waitFor(client,'actual analyser detects sharp E4',`document.querySelector(${q(guitarRoot)}).textContent.includes('Zu hoch')`);
    await evaluate(client,'window.__musicInput.gain.gain.value=0');await waitFor(client,'silence cannot pretend perfect tuning',`document.querySelector(${q(guitarRoot)}).textContent.includes('Kein stabiler Ton erkannt')&&!document.querySelector(${q(guitarRoot)}).textContent.includes('Gut gestimmt.')`);await natureClick(guitarRoot,'Mikrofon stoppen');await waitFor(client,'microphone stop releases its tracks',`window.__musicInput.stream.getTracks().every(t=>t.readyState==='ended')`);await evaluate(client,'window.__musicInput.ctx.close()');
    await evaluate(client,`navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('Denied','NotAllowedError')}`);await natureClick(guitarRoot,'Mikrofon starten');await waitFor(client,'denied microphone keeps reference tones available',`document.querySelector(${q(guitarRoot)}).textContent.includes('Berechtigung wurde verweigert')`);await natureClick(guitarRoot,'Referenzton abspielen');await natureClick(guitarRoot,'Referenzton stoppen');await evaluate(client,'navigator.mediaDevices.getUserMedia=window.__musicOriginalGetMedia');await practiceScreen('guitartuner');await auditMenu('guitartuner','Widget schließen');await musicClosed();

    await openAuditWidget('sounds','Musik & Klänge');await auditWidgetMinimum('sounds');
    for(const mode of ['rhythm','tonetrainer']){await evaluate(client,`(() => {const select=document.querySelector('[data-widget-type="sounds"] [aria-label="Musik & Klänge: Bereich auswählen"]');select.value=${q(mode)};select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await waitFor(client,'music studio mounts selected '+mode,`document.querySelector('[data-widget-type="sounds"] [aria-label="Musik & Klänge: Bereich auswählen"]')?.value===${q(mode)} && Boolean(document.querySelector(${q(practiceRoot('sounds'))}))`);
      await practiceScreen('sounds');}
    await auditMenu('sounds','Widget schließen');await musicClosed();
    console.log('✓ Music block: all memory sizes solved by real oscillator pitches; real rhythm/rest/duplicate rules; eight pitches/three timbres, octave, three hearing lengths and three melody excerpts; six robot programs and six guitar strings, real analyser flat/sharp/silence plus denied mic; native frames, full close/restoration and no leaked contexts.');

    // Class behavior uses the pupil scale: 1 is positive and must be above 5.
    await clickSelector(client, '[aria-label="Cockpit-Einstellungen"]');
    const publicBehaviorOption='[aria-label="Verhalten der Kinder öffentlich in der Schülerliste anzeigen"]';
    await waitFor(client, 'public behavior option is visible', `Boolean(document.querySelector(${q(publicBehaviorOption)}))`);
    if(!await evaluate(client, `document.querySelector(${q(publicBehaviorOption)}).checked`))await clickSelector(client,publicBehaviorOption);
    await clickSelector(client, '[aria-label="Cockpit-Einstellungen"]');
    const behaviorButton='[aria-label="Öffentliche Schülerliste und Pluspunkte"] button[aria-label^="Verhalten von"]';
    await waitFor(client,'public behavior controls available',`Boolean(document.querySelector(${q(behaviorButton)}))`);
    const behaviorChild=await evaluate(client,`document.querySelector(${q(behaviorButton)}).getAttribute('aria-label').match(/^Verhalten von (.+):/)[1]`);
    await waitFor(client,'synthetic behavior starts at neutral',`document.querySelector(${q(behaviorButton)}).getAttribute('aria-label').includes(': OK;')`);
    for(const stageLabel of ['Achtung','Stopp','Super','Gut','OK','Achtung']){
      await clickSelector(client,behaviorButton);
      await waitFor(client,'actual behavior stage '+stageLabel,`document.querySelector(${q(behaviorButton)}).getAttribute('aria-label').includes(${q(': '+stageLabel+';')})`);
    }
    await openPage(client, 'Klasse');
    await waitFor(client, 'class overview visible', `Boolean(document.querySelector('[data-class-hub] h1'))`);
    for (const width of [360, 820, 1360]) {
      await client.send('Emulation.setDeviceMetricsOverride', {width, height:1000, deviceScaleFactor:1, mobile:false});
      await sleep(350);
      const layout = await evaluate(client, `(() => {const hub=document.querySelector('[data-class-hub]');const cards=Array.from(hub.querySelectorAll('section button'));return {overflow:document.documentElement.scrollWidth>innerWidth+3,cardCount:cards.length,smallTarget:cards.some(card=>card.getBoundingClientRect().height<44),heading:hub.querySelector('h1').textContent.trim()};})()`);
      if(layout.overflow || layout.smallTarget || layout.cardCount < 6 || !layout.heading) throw new Error('Class overview layout failed at '+width+': '+JSON.stringify(layout));
    }
    await clickButton(client,'Klassendossier');
    await waitFor(client,'class dossier opens',`Boolean(document.querySelector('[data-class-dossier]'))`);
    await clickSelector(client,'[data-class-period="today"]');
    // Existing neutral daily record plus real changes 4,5,1,2,3,4: 22/7 = 3.1, not 2.9.
    await waitFor(client,'class dossier preserves actual stage numbering',`Array.from(document.querySelectorAll('[data-class-student-table] tbody tr')).some(row=>row.firstElementChild.textContent.startsWith(${q(behaviorChild)}) && row.children[5].textContent.trim()==='3,1 / 5')`);
    await waitFor(client,'positive class share still counts the first two stages',`document.querySelector('[aria-label="Klassendossier Kennzahlen"]').textContent.includes('18 Einträge · 11 % positiv')`);
    for(const width of [360,820,1360]){
      await client.send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await evaluate(client,`document.querySelector('[data-class-chart="behavior"]').scrollIntoView({block:'center'})`);
      await waitFor(client,'class behavior labels or honest sparse state at '+width,`(() => {
        const root=document.querySelector('[data-class-chart="behavior"]');
        if (!root) return false;
        const sparse=root.querySelector('[data-class-sparse-chart="behavior"]');
        if (sparse) return root.textContent.includes('1 = sehr positiv') && /Nur \\d+ erfasste Zeitabschnitte|Noch keine Verhaltenseinträge/.test(sparse.textContent);
        const ticks=Array.from(root.querySelectorAll('.recharts-cartesian-axis-tick-value'));
        const good=ticks.find(t=>t.textContent.trim()==='1'),poor=ticks.find(t=>t.textContent.trim()==='5');
        return Boolean(good&&poor&&good.getBoundingClientRect().top<poor.getBoundingClientRect().top&&root.textContent.includes('1 = sehr positiv'));
      })()`);
      await saveScreenshot(client,SCREENSHOT_PATH.replace('.png','-class-behavior-'+width+'.png'));
    }
    await clickButton(client,'Zur Klassenübersicht',true);
    await waitFor(client,'class overview returns after behavior check',`Boolean(document.querySelector('[data-class-hub] h1'))`);
    await saveScreenshot(client);
    await evaluate(client, `document.querySelector('[data-class-hub] header button').click()`);
    await waitFor(client, 'class attendance shortcut opens attendance', `Array.from(document.querySelectorAll('button[aria-current="page"]')).some(button=>button.textContent.includes('Anwesenheit'))`);
    console.log('✓ Class overview: responsive layout, usable card targets and attendance shortcut at 360/820/1360px.');
    await openPage(client, 'Heute');
    await waitFor(client, 'daily overview visible', `Boolean(document.querySelector('[data-dashboard-overview] h1'))`);
    for (const width of [360, 820, 1360]) {
      await client.send('Emulation.setDeviceMetricsOverride', {width, height:1000, deviceScaleFactor:1, mobile:false});
      await sleep(350);
      const layout = await evaluate(client, `(() => {const hub=document.querySelector('[data-dashboard-overview]');const header=hub.querySelector('header');return {overflow:document.documentElement.scrollWidth>innerWidth+3,heading:hub.querySelector('h1').textContent.trim(),hasDayLabel:/Heute|Morgen|Vorschau/.test(header.textContent),smallTarget:Array.from(header.querySelectorAll('button')).filter(button=>button.getBoundingClientRect().width>0 && getComputedStyle(button).display!=='none').some(button=>button.getBoundingClientRect().height<44)};})()`);
      if(layout.overflow || layout.smallTarget || !layout.heading || !layout.hasDayLabel) throw new Error('Daily overview layout failed at '+width+': '+JSON.stringify(layout));
      await saveScreenshot(client);
    }
    console.log('✓ Daily overview: responsive layout, clear day label and usable header targets at 360/820/1360px.');
    for (const [page, selector, key] of [
      ['Leistungen', '[data-performance-hub]', 'performance'],
      ['Notenmappe', '[data-gradebook]', 'gradebook'],
    ]) {
      await client.send('Emulation.setDeviceMetricsOverride', {width:1360,height:1000,deviceScaleFactor:1,mobile:false});
      await openPage(client, page);
      await waitFor(client, page+' visible', `Boolean(document.querySelector('${selector} h1'))`);
      for (const width of [390,820,1360]) {
        await client.send('Emulation.setDeviceMetricsOverride', {width,height:1000,deviceScaleFactor:1,mobile:false});
        await sleep(350);
        if(key === 'gradebook' && width === 390) {
          await evaluate(client, `Array.from(document.querySelectorAll('[data-gradebook-header] button')).find(b=>b.textContent.trim()==='Mehr').click()`);
          await sleep(200);
          const available = await evaluate(client, `(() => {
            const menu=document.querySelector('#gradebook-tools-menu[role="dialog"][aria-modal="true"]');
            return Boolean(menu && ['Notenrechner','Gewichtung','Auswertungen','Leistungsfeedback'].every(label=>
              Array.from(menu.querySelectorAll('button')).some(b=>b.textContent.trim().endsWith(label)&&b.getBoundingClientRect().width>0)));
          })()`);
          if(!available) throw new Error('Gradebook mobile tools missing.');
          await client.send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape'});
          await client.send('Input.dispatchKeyEvent', {type:'keyUp', key:'Escape', code:'Escape'});
          await waitFor(client, 'gradebook tool menu fully closes before layout measurement', `!document.querySelector('#gradebook-tools-menu')`);
        }
        const layout = await evaluate(client, `(() => {const node=document.querySelector('${selector}');return {overflow:document.documentElement.scrollWidth>innerWidth+3,heading:node.querySelector('h1')?.textContent.trim(),smallTargets:Array.from(node.querySelectorAll('${key === 'gradebook' ? '[data-gradebook-header] button, [data-gradebook-actions] button' : 'section button'}')).filter(b=>b.getBoundingClientRect().width>0&&b.getBoundingClientRect().height<43).map(b=>b.textContent.trim())};})()`);
        if(layout.overflow || !layout.heading || layout.smallTargets.length) throw new Error(page+' layout at '+width+': '+JSON.stringify(layout));
        if (key === 'gradebook' && width === 390) {
          const pinnedWidth = await evaluate(client, `(() => {const cells=document.querySelector('.gradebook-table thead tr')?.children;return cells ? cells[0].getBoundingClientRect().width+cells[1].getBoundingClientRect().width : 0;})()`);
          if (!pinnedWidth || pinnedWidth > 180) throw new Error('Mobile gradebook pinned columns obscure editable scores: '+pinnedWidth);
        }
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-'+key+'-'+width+'.png'));
      }
      if(key === 'gradebook') {
        const openGradebookTool = async label => {
          await clickSelector(client, '[data-gradebook-header] button[aria-controls="gradebook-tools-menu"]');
          await waitFor(client, 'gradebook tool available: '+label, `Array.from(document.querySelectorAll('#gradebook-tools-menu button')).some(b=>b.textContent.trim().endsWith(${q(label)})&&b.getBoundingClientRect().width>0)`);
          await evaluate(client, `Array.from(document.querySelectorAll('#gradebook-tools-menu button')).find(b=>b.textContent.trim().endsWith(${q(label)})).click()`);
          await waitFor(client, 'gradebook tool finishes closing: '+label, `!document.querySelector('#gradebook-tools-menu')`);
        };
        const clickGradebookOption = async selector => {
          if (!await evaluate(client, `document.querySelector(${q(selector)})?.closest('details')?.open`)) {
            const summaryLabel = await evaluate(client, `document.querySelector(${q(selector)})?.closest('details')?.querySelector('summary')?.getAttribute('aria-label')`);
            if (!summaryLabel) throw new Error('Gradebook option summary missing: '+selector);
            await clickSelector(client, 'summary[aria-label='+q(summaryLabel)+']');
          }
          await clickSelector(client, selector);
        };
        await client.send('Emulation.setDeviceMetricsOverride', {width:1360,height:1000,deviceScaleFactor:1,mobile:false});
        await openGradebookTool('Notenübersicht');
        await waitFor(client, 'embedded grade overview', `Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Zur Notenmappe')`);
        await clickButton(client,'Zur Notenmappe');
        await waitFor(client, 'back to gradebook subject', `Boolean(document.querySelector('#gradebook-active-subject'))`);
        await openGradebookTool('Erweiterte Ansicht');
        await evaluate(client, `(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await openGradebookTool('Gewichtung');
        await waitFor(client, 'weight preview appears without touching stored grades', `Boolean(document.querySelector('[data-weight-distribution-preview] [role="img"]'))`);
        const mathWeightDraft = await evaluate(client, `(() => {
          const inputs=Array.from(document.querySelectorAll('input[data-weight-subject="Mathematik"][data-weight-key]'));
          const target=inputs.find(input => Number(input.value) > 5);
          const sum=inputs.reduce((total,input) => total+Number(input.value||0),0);
          return target ? {label:target.getAttribute('aria-label'),previous:Number(target.value),sum} : null;
        })()`);
        if (!mathWeightDraft || mathWeightDraft.sum !== 100) throw new Error('Weighting fixture must start at exactly 100%: '+JSON.stringify(mathWeightDraft));
        await setInputByLabel(client, mathWeightDraft.label, String(mathWeightDraft.previous - 5));
        await waitFor(client, 'editing a weight creates an unsaved draft', `document.querySelector('[data-weight-unsaved-drafts]')?.textContent.includes('Mathematik') && Array.from(document.querySelectorAll('button')).some(button=>button.getAttribute('aria-label')?.includes('Fehlende 5 Prozentpunkte zu'))`);
        await clickButton(client, 'Speichern', true);
        await waitFor(client, 'invalid 95 percent draft stays open with inline guidance', `document.querySelector('[data-weight-save-issue]')?.textContent.includes('95 % statt 100 %') && document.querySelector('#weight-subject')?.value==='Mathematik'`);
        await evaluate(client, `(() => {
          const button=Array.from(document.querySelectorAll('button')).find(button=>button.getAttribute('aria-label') === 'Fehlende 5 Prozentpunkte zu ' + ${q(mathWeightDraft.label.split(' in Mathematik gewichten')[0])} + ' in Mathematik hinzufügen');
          if (!button) throw Error('Missing explicit 5% remainder control for originally edited category.');
          button.click();
        })()`);
        await waitFor(client, 'rest action restores exactly 100 percent without modifying other categories', `(() => {
          const selected=Array.from(document.querySelectorAll('input[data-weight-subject="Mathematik"][data-weight-key]')).find(input=>input.getAttribute('aria-label')===${q(mathWeightDraft.label)});
          const sum=Array.from(document.querySelectorAll('input[data-weight-subject="Mathematik"][data-weight-key]')).reduce((total,input)=>total+Number(input.value||0),0);
          return selected?.value===${q(String(mathWeightDraft.previous))} && sum===100 && !document.querySelector('[data-weight-save-issue]');
        })()`);
        console.log('✓ Weight editor: visual distribution, unsaved draft, inline 95% error and chosen +5% remainder restore 100%.');
        await clickButton(client, 'Punkte');
        await waitFor(client, 'point percentage option available', `Boolean(Array.from(document.querySelectorAll('label')).find(l=>l.textContent.includes('Prozentwerte bei Punkten anzeigen'))?.querySelector('input[type=checkbox]'))`);
        await clickButton(client, 'Speichern', true);
        for(const [typ,points,max] of [['sa','18','24'],['lzk','7','20']]) {
          const inputLabel=await evaluate(client,`document.querySelector('input[data-col="${typ}-0"]').getAttribute('aria-label')`);
          await numbersTypeSigned('[data-gradebook]',inputLabel,points);
          await pressAuditKey('Enter');
          const headerSelector=typ==='sa'?'button[aria-label*=\"Schularbeiten 1\"]':'button[aria-label*=\"Lernzielkontrollen 1\"]';
          await clickSelector(client, headerSelector+'[aria-label*="Spaltenoptionen"]');
          await waitFor(client, 'assessment column options dialog', `Boolean(document.querySelector('#assessment-item-modal-content'))`);
          await setInputByLabel(client, 'Maximal erreichbare Punkte', max);
          // This test deliberately changes a shared denominator with existing
          // points. Handle the native confirm via CDP, not window.confirm mocking.
          client.approveExpectedGradebookMaxPoints = true;
          try {
            await clickSelector(client, '#btn-save-assessment-modal');
          } finally {
            client.approveExpectedGradebookMaxPoints = false;
          }
        }
        if (client.approvedGradebookMaxPointsCount === 0) {
          throw new Error('Expected gradebook warning was never shown before changing saved point denominators.');
        }
        const percentageFor=typ=>`document.querySelector('input[data-col="${typ}-0"]')?.closest('td')?.querySelector('[data-points-percent]')?.textContent.trim()`;
        await waitFor(client, 'SA and LZK calculate against their own maximum', percentageFor('sa')+` === '75 %' && `+percentageFor('lzk')+` === '35 %'`);
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-points-percent.png'));
        await openGradebookTool('Gewichtung');
        await evaluate(client, `Array.from(document.querySelectorAll('label')).find(l=>l.textContent.includes('Prozentwerte bei Punkten anzeigen')).querySelector('input').click()`);
        await clickButton(client, 'Speichern', true);
        await waitFor(client, 'percentage labels can be hidden', `!document.querySelector('[data-points-percent]')`);
        if(await evaluate(client, `document.querySelector('input[data-col="sa-0"]').value`) !== '18') throw new Error('Display setting changed stored points.');
        await reloadAndUnlock(client);
        await openPage(client,'Notenmappe');
        await waitFor(client, 'gradebook after reload', `Boolean(document.querySelector('#gradebook-active-subject'))`);
        await evaluate(client, `(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client, 'hidden percentage preference persisted', `document.querySelector('input[data-col="sa-0"]')?.value === '18' && !document.querySelector('[data-points-percent]')`);
        await openGradebookTool('Gewichtung');
        await evaluate(client, `Array.from(document.querySelectorAll('label')).find(l=>l.textContent.includes('Prozentwerte bei Punkten anzeigen')).querySelector('input').click()`);
        await clickButton(client, 'Speichern', true);
        await waitFor(client, 'percentages return without reentering points', percentageFor('sa')+` === '75 %' && `+percentageFor('lzk')+` === '35 %'`);
        console.log('✓ Points: SA/LZK percentages, different maxima, hide/show and encrypted reload preserve points.');
        await clickButton(client, 'Mitarbeit', true);
        await waitFor(client, 'participation journal overview', `Boolean(document.querySelector('[aria-label="Zeitraum der Mitarbeit"]')) && Boolean(document.querySelector('input[data-quick-entry="mitarbeit"]'))`);
        const firstParticipation = await evaluate(client, `(() => {const input=document.querySelector('input[data-quick-entry="mitarbeit"]');return {label:input.getAttribute('aria-label'),value:Number(input.value||0)};})()`);
        await evaluate(client, `document.querySelector('button[aria-label$=" erhöhen"]').click()`);
        await waitFor(client, 'gradebook plus updates journal and total', `Number(document.querySelector('input[data-quick-entry="mitarbeit"]').value) === ${firstParticipation.value+1}`);
        await evaluate(client, `(() => {const s=document.querySelector('[aria-label="Zeitraum der Mitarbeit"]');s.value='week';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client, 'direct gradebook plus appears in weekly chart', `document.querySelector('[data-participation-period-total]')?.textContent === '1 Fachpunkte'`);
        await evaluate(client, `document.querySelector('button[aria-label$=" verringern"]').click()`);
        await waitFor(client, 'gradebook minus corrects journal and total', `Number(document.querySelector('input[data-quick-entry="mitarbeit"]').value) === ${firstParticipation.value} && document.querySelector('[data-participation-period-total]')?.textContent === '0 Fachpunkte'`);
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/, '-participation-period.png'));
        await reloadAndUnlock(client);
        await openPage(client,'Notenmappe');
        await waitFor(client, 'gradebook restored for participation', `Boolean(document.querySelector('#gradebook-active-subject'))`);
        await evaluate(client, `(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await clickButton(client, 'Mitarbeit', true);
        await waitFor(client, 'participation counter survives encrypted reload', `Number(document.querySelector('input[data-quick-entry="mitarbeit"]')?.value || 0) === ${firstParticipation.value} && Boolean(document.querySelector('[data-participation-period-total]'))`);
        // Temporary text edits must not mutate the saved counter or its journal.
        const participationField='[data-gradebook] input[aria-label='+q(firstParticipation.label)+']';
        const participationValue=`Number(document.querySelector(${q(participationField)}).value||0)`;
        const participationTotal=`Number(document.querySelector('[data-participation-period-total]').textContent.split(' ')[0])`;
        const selectParticipationPeriod=async period=>{await evaluate(client,`(() => {const s=document.querySelector('[aria-label="Zeitraum der Mitarbeit"]');s.value=${q(period)};s.dispatchEvent(new Event('change',{bubbles:true}));})()`);await waitFor(client,'participation period '+period,`document.querySelector('[aria-label="Zeitraum der Mitarbeit"]').value===${q(period)}`);};
        const leaveParticipationField=async()=>{await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});await waitFor(client,'native Tab really leaves participation editor',`document.activeElement!==document.querySelector(${q(participationField)})`);};
        const baselinePeriods={};
        for(const period of ['all','week','month','semester']){await selectParticipationPeriod(period);baselinePeriods[period]=await evaluate(client,participationTotal);}
        await selectParticipationPeriod('all');
        await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'12');
        await waitFor(client,'typed whole participation draft leaves saved chart untouched',`${participationValue}===12&&${participationTotal}===${baselinePeriods.all}`);
        await pressAuditKey('Enter');
        await waitFor(client,'Enter commits only final participation total and advances one row',`${participationValue}===12&&${participationTotal}===${baselinePeriods.all+12-firstParticipation.value}&&document.activeElement?.dataset.studentIndex==='1'`);
        await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'3');await pressAuditKey('Escape');
        await waitFor(client,'Escape discards participation draft without changing original awards',`${participationValue}===12&&${participationTotal}===${baselinePeriods.all+12-firstParticipation.value}`);
        // Clear using the actual keyboard; an empty field is a draft, never an implicit reset.
        await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'12');
        await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65,commands:['selectAll']});await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65});
        await client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});await client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
        await waitFor(client,'empty participation draft keeps saved chart and grade',`document.querySelector(${q(participationField)}).value===''&&${participationTotal}===${baselinePeriods.all+12-firstParticipation.value}`);
        await leaveParticipationField();await waitFor(client,'empty blur restores saved participation total',`${participationValue}===12`);
        for(const invalid of ['-1','1.5','12abc','9007199254740992']){
          await numbersTypeSigned('[data-gradebook]',firstParticipation.label,invalid);await pressAuditKey('Enter');
          await waitFor(client,'invalid participation edit rejected '+invalid,`document.querySelector(${q(participationField)}).getAttribute('aria-invalid')==='true'&&document.activeElement===document.querySelector(${q(participationField)})&&${participationTotal}===${baselinePeriods.all+12-firstParticipation.value}`);
          await pressAuditKey('Escape');await waitFor(client,'invalid participation draft discarded',`${participationValue}===12&&!document.querySelector(${q(participationField)}).hasAttribute('aria-invalid')`);
        }
        await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'15');
        await waitFor(client,'multi-digit replacement remains a draft until blur',`${participationTotal}===${baselinePeriods.all+12-firstParticipation.value}`);
        await leaveParticipationField();await waitFor(client,'blur commits final participation difference',`${participationValue}===15&&${participationTotal}===${baselinePeriods.all+15-firstParticipation.value}`);
        for(const period of ['week','month','semester','all']){await selectParticipationPeriod(period);await waitFor(client,'final participation edit appears in '+period,`${participationTotal}===${baselinePeriods[period]+15-firstParticipation.value}`);}
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-participation-draft.png'));
        // A context change with an input still focused must not move its draft to another subject.
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Deutsch';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client,'German counter available before subject isolation check',`document.querySelector('#gradebook-active-subject').value==='Deutsch'&&Boolean(document.querySelector(${q(participationField)}))`);
        const germanBefore=await evaluate(client,participationValue);
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client,'math counter restored before focused draft',`${participationValue}===15`);await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'19');
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Deutsch';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client,'subject switch discards old input instead of changing German',`document.querySelector('#gradebook-active-subject').value==='Deutsch'&&${participationValue}===${germanBefore}`);
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await waitFor(client,'uncommitted subject draft did not alter saved math points',`${participationValue}===15`);
        await numbersTypeSigned('[data-gradebook]',firstParticipation.label,'0');await pressAuditKey('Enter');
        await waitFor(client,'explicit zero deliberately resets participation counter',`${participationValue}===0`);
        await reloadAndUnlock(client);await openPage(client,'Notenmappe');
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);await clickButton(client,'Mitarbeit',true);
        await waitFor(client,'committed zero survives encrypted reload',`${participationValue}===0`);
        console.log('✓ Participation drafts: native typing, Enter/blur commits, row navigation, empty/Escape cancellation, invalid/unsafe input rejection, all four periods, focused subject isolation and explicit zero survive encrypted reload.');
        console.log('✓ Direct gradebook participation plus/minus updates weekly chart and survives encrypted reload.');
        for (const typ of ['lzk', 'wp', 'sa']) {
          if (typ === 'wp') {
            await clickButton(client, 'LZK', true);
            await waitFor(client, 'LZK filter hides other assessment categories', `(() => {const fields=Array.from(document.querySelectorAll('[data-gradebook] input[data-col]')).filter(i=>i.getBoundingClientRect().width>0&&/^(sa|lzk|wp|aufgaben)-/.test(i.dataset.col));return fields.length>0&&fields.every(i=>i.dataset.col.startsWith('lzk-'));})()`);
          }
          if (typ === 'sa') await clickButton(client,'Mitarbeit',true);
          await clickButton(client,'Bewertung hinzufügen',true);
          await waitFor(client,'whole-class assessment menu from current view',`Boolean(document.querySelector('#gradebook-add-assessment-menu'))`);
          const creationLabel = typ === 'lzk' ? 'Lernzielkontrolle für die Klasse anlegen' : (typ === 'sa' ? 'Schularbeit' : 'Wochenplan')+' für die Klasse anlegen';
          await clickSelector(client,'#gradebook-add-assessment-menu button[aria-label='+q(creationLabel)+']');
          await waitFor(client,'new '+typ+' metadata dialog',`Boolean(document.querySelector('#assessment-item-modal-content'))`);
          await waitFor(client,'assessment selection transition closes before metadata entry',`!document.querySelector('#gradebook-add-assessment-menu')`);
          const title='Schnelleingabe '+typ;
          await setInputByLabel(client,'Bezeichnung / Titel',title);
          if (typ === 'lzk') await setInputByLabel(client,'Teilbereich in Mathematik','Längen');
          await setInputByLabel(client,'Maximal erreichbare Punkte','20');
          await clickSelector(client,'#btn-save-assessment-modal');
          await waitFor(client,'assessment dialogs close before native entry',`!document.querySelector('#assessment-item-modal-content')&&!document.querySelector('#gradebook-add-assessment-menu')`);
          await waitFor(client,'new '+typ+' column focuses first pupil',`document.activeElement?.dataset.col?.startsWith(${q(typ+'-')})&&Boolean(document.querySelector('[data-column-entry-status]'))`);
          const col=await evaluate(client,`document.activeElement.dataset.col`);
          await waitFor(client,'focused entry explicitly explains the hidden categories',`document.querySelector('[data-column-entry-status]').textContent.includes('Einzeleingabe')&&document.querySelector('[aria-label="Bewertungen filtern"] button[aria-pressed="true"]')===null`);
          await clickButton(client,'Zur Gesamtübersicht',true);
          await waitFor(client,'overview restores both LZK and weekly plan slots',`!document.querySelector('[data-column-entry-status]')&&Boolean(document.querySelector('[aria-label="Bewertungen filtern"] button[aria-pressed="true"]'))`);
          const beforeFullscreen = await evaluate(client,`JSON.stringify(Array.from(document.querySelectorAll('[data-gradebook] input[data-col]')).map(input=>[input.getAttribute('aria-label'),input.value]))`);
          await clickSelector(client,'button[aria-label="Notenmappe im Vollbild öffnen"]');
          await waitFor(client,'fullscreen workspace covers the viewport',`(() => {const r=document.querySelector('[data-gradebook-fullscreen="true"]')?.getBoundingClientRect();return r&&Math.abs(r.left)<2&&Math.abs(r.top)<2&&Math.abs(r.width-innerWidth)<2&&Math.abs(r.height-innerHeight)<2;})()`);
          await clickSelector(client,'button[aria-label="Vollbild beenden"]');
          await waitFor(client,'exiting fullscreen preserves assessment input values',`document.querySelector('[data-gradebook-fullscreen="false"]')&&JSON.stringify(Array.from(document.querySelectorAll('[data-gradebook] input[data-col]')).map(input=>[input.getAttribute('aria-label'),input.value]))===${q(beforeFullscreen)}`);
          await clickSelector(client,'button[aria-label='+q('Bewertungen für '+title+' eintragen')+']');
          const focusedColumns = await evaluate(client, `(() => {const table=document.querySelector('.gradebook-table');const visibleCells=row=>Array.from(row?.children||[]).filter(cell=>cell.getBoundingClientRect().width>0).length;return {header:visibleCells(table?.tHead?.rows[0]),body:visibleCells(table?.tBodies[0]?.rows[0]),footer:visibleCells(table?.tFoot?.rows[0])};})()`);
          if(focusedColumns.header!==focusedColumns.body||focusedColumns.header!==focusedColumns.footer)throw new Error('Focused assessment columns do not align: '+JSON.stringify(focusedColumns));

          const labels=await evaluate(client,`Array.from(document.querySelectorAll('input[data-col='+JSON.stringify(${q(col)})+']')).map(i=>i.getAttribute('aria-label'))`);
          if(labels.length<2)throw new Error('Quick entry requires two fixture pupils.');
          const field=i=>'input[aria-label='+q(labels[i])+']';
          const columnCoverageSelector = 'button[aria-label='+q('Bewertungen für '+title+' eintragen')+']';
          const coverageReadExpression = `(() => {
            const text = document.querySelector(${q(columnCoverageSelector)})?.closest('th')?.querySelector('[data-gradebook-column-coverage]')?.textContent?.trim() || '';
            const parts = text.split(' ')[0].split('/');
            return parts.length === 2 ? {entered:Number(parts[0]),expected:Number(parts[1])} : null;
          })()`;
          const readColumnCoverage = () => evaluate(client, coverageReadExpression);
          const coverageMatches = (entered, expected) => `(() => {const c=${coverageReadExpression};return !!c && c.entered === ${entered} && c.expected === ${expected};})()`;
          const beforeColumnCoverage = await readColumnCoverage();
          if (!beforeColumnCoverage || beforeColumnCoverage.expected < 2) throw new Error('Missing or invalid column coverage before entry: '+JSON.stringify(beforeColumnCoverage));
          const initiallyMissing = value => value == null || ['', 'e', 'f', 'x', '-'].includes(String(value).trim().toLowerCase());
          const firstWasMissing = initiallyMissing(await evaluate(client, `document.querySelector(${q(field(0))})?.value`));
          const secondWasMissing = initiallyMissing(await evaluate(client, `document.querySelector(${q(field(1))})?.value`));
          await numbersTypeSigned('[data-gradebook]',labels[0],'12');await pressAuditKey('Enter');
          const afterFirstEntry = beforeColumnCoverage.entered + (firstWasMissing ? 1 : 0);
          await waitFor(client,'quick '+typ+' first score updates correct column coverage', coverageMatches(afterFirstEntry, beforeColumnCoverage.expected));
          await waitFor(client,'native Enter commits '+typ+' without debounce and moves one row',`document.activeElement===document.querySelector(${q(field(1))})&&document.querySelector(${q(field(0))}).closest('td').querySelector('[data-points-percent]')?.textContent.trim()==='60 %'`);
          await numbersTypeSigned('[data-gradebook]',labels[1],'0');await pressAuditKey('Enter');
          const afterSecondEntry = afterFirstEntry + (secondWasMissing ? 1 : 0);
          await waitFor(client,'quick '+typ+' zero points updates correct column coverage', coverageMatches(afterSecondEntry, beforeColumnCoverage.expected));
          await waitFor(client,'quick '+typ+' progress counts recorded zero',`document.querySelector('[data-column-entry-status]').textContent.includes('2/')&&document.querySelector(${q(field(1))}).closest('td').querySelector('[data-points-percent]')?.textContent.trim()==='0 %'`);
          await numbersTypeSigned('[data-gradebook]',labels[0],'21');await pressAuditKey('Enter');
          await waitFor(client,'invalid '+typ+' keeps focus and saved value',`document.activeElement===document.querySelector(${q(field(0))})&&document.activeElement.getAttribute('aria-invalid')==='true'&&document.querySelector(${q(field(0))}).closest('td').querySelector('[data-points-percent]')?.textContent.trim()==='60 %'`);
          await pressAuditKey('Escape');await waitFor(client,'Escape restores '+typ+' saved value',`document.querySelector(${q(field(0))}).value==='12'`);
          await reloadAndUnlock(client);await openPage(client,'Notenmappe');
          await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
          await clickSelector(client,'button[aria-label='+q('Bewertungen für '+title+' eintragen')+']');
          await waitFor(client,'quick '+typ+' values and metadata survive encrypted reload',`document.querySelector(${q(field(0))}).value==='12'&&document.querySelector(${q(field(1))}).value==='0'&&document.querySelector('[data-column-entry-status]').textContent.includes(${q(title)})`);
          if (typ === 'lzk') {
            const idx = Number(col.split('-')[1]);
            const participation = field(0) + ' ~ details input[type="checkbox"]';
            // The alphabetically second demo pupil has SPF and is excluded by
            // the preserved default. Explicitly include this real zero-point
            // participant before expecting a class mean of zero.
            const zeroAverageChoice = await evaluate(client,`document.querySelector(${q(field(1))}).closest('tr').querySelector('input[aria-label$="im Klassenschnitt mitzählen"]').getAttribute('aria-label')`);
            const zeroChoice = 'input[aria-label='+q(zeroAverageChoice)+']';
            if (!await evaluate(client,`document.querySelector(${q(zeroChoice)}).checked`)) await clickGradebookOption(zeroChoice);
            await waitFor(client,'SPF zero-point child can be included without changing own score',`document.querySelector(${q(zeroChoice)}).checked&&document.querySelector(${q(field(1))}).value==='0'`);
            await waitFor(client,'new LZK area survives encrypted reload',`document.querySelector('[data-gradebook]').textContent.includes('Längen')`);
            await clickGradebookOption(participation);
            await waitFor(client,'non-participation disables exempt input and keeps the other real zero',`document.querySelector(${q(field(0))}).disabled&&document.querySelector(${q(field(0))}).value===''&&document.querySelector(${q(field(1))}).value==='0'`);
            await waitFor(client,'LZK exemption reduces the expected and recorded score count', coverageMatches(afterSecondEntry - 1, beforeColumnCoverage.expected - 1));
            await waitFor(client,'non-participation is distinct from open assessments',`document.querySelector('[data-column-entry-status]').textContent.includes('1 nehmen nicht teil')`);
            await waitFor(client,'class mean retains the included SPF zero-point result',`document.querySelector('[data-lzk-class-average="'+${idx}+'"]')?.textContent.trim()==='0.0P'`);
            await reloadAndUnlock(client); await openPage(client,'Notenmappe');
            await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
            await clickSelector(client,'button[aria-label='+q('Bewertungen für '+title+' eintragen')+']');
            await waitFor(client,'LZK exemption survives encrypted reload',`document.querySelector(${q(field(0))})?.disabled`);
            // The excluded field is disabled, and the next child already has a
            // valid zero. Quick entry resumes at the first missing result.
            const firstBlank = `Array.from(document.querySelectorAll('[data-gradebook-column-entry] input[data-col]:not(:disabled)')).find(input => input.dataset.col === ${q(col)} && input.getClientRects().length > 0 && input.value.trim() === '')`;
            await waitFor(client,'quick entry starts at the first unfilled participating child',`(() => { const target = ${firstBlank}; return !!target && document.activeElement === target; })()`);
            await waitFor(client,'SPF class-average choice survives encrypted reload',`document.querySelector(${q(zeroChoice)}).checked&&document.querySelector(${q(field(1))}).value==='0'`);
            await clickGradebookOption(participation);
            await waitFor(client,'restoring participation restores full column coverage', coverageMatches(afterSecondEntry, beforeColumnCoverage.expected));
            await waitFor(client,'restoring participation recovers saved score',`!document.querySelector(${q(field(0))}).disabled&&document.querySelector(${q(field(0))}).value==='12'`);
            const averageChoice = await evaluate(client,`document.querySelector(${q(field(0))}).closest('tr').querySelector('input[aria-label$="im Klassenschnitt mitzählen"]').getAttribute('aria-label')`);
            await clickGradebookOption('input[aria-label='+q(averageChoice)+']');
            await waitFor(client,'per-child exclusion affects only class mean',`document.querySelector('[data-lzk-class-average="'+${idx}+'"]')?.textContent.trim()==='0.0P'&&document.querySelector(${q(field(0))}).value==='12'`);
            await reloadAndUnlock(client); await openPage(client,'Notenmappe');
            await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
            await waitFor(client,'per-child class-average setting is restored',`document.querySelector('input[aria-label='+${q(q(averageChoice))}+']')?.checked===false`);
            await clickGradebookOption('input[aria-label='+q(averageChoice)+']');
            const name = labels[0].split(' für ')[1];
            await openPupil(client,name.split(' '));
            const dossierArea = async label => {
              await waitFor(client,'dossier area controls ready for '+label,`Boolean(document.querySelector('[aria-label="Schülerdossier-Hauptbereiche"]'))`);
              await evaluate(client,`(() => {const button=Array.from(document.querySelectorAll('[aria-label="Schülerdossier-Hauptbereiche"] button')).find(b=>b.querySelector('span')?.textContent.trim()===${q(label)});if(!button)throw Error('Missing dossier area '+${q(label)});button.click();})()`);
              await waitFor(client,'dossier area selected: '+label,`document.querySelector('[aria-label="Schülerdossier-Hauptbereiche"] [aria-selected="true"] span')?.textContent.trim()===${q(label)}`);
            };
            await dossierArea('Leistungen');
            await waitFor(client,'dossier groups LZK by subject and area with own result',`Array.from(document.querySelectorAll('[data-lzk-area-results]')).some(section=>section.textContent.includes('Mathematik · Längen')&&section.textContent.includes('12/20 P')&&section.textContent.includes(${q(title)}))`);
            await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-lzk-area-dossier.png'));
            await dossierArea('Mehr');
            await waitFor(client,'dossier portfolio entry ready',`Boolean(document.querySelector('[aria-label="Weitere Dossierbereiche"]'))`);
            await evaluate(client,`(() => {const button=Array.from(document.querySelectorAll('[aria-label="Weitere Dossierbereiche"] button')).find(b=>b.querySelector('span.block')?.textContent.trim()==='Portfolio');if(!button)throw Error('Missing dossier portfolio entry');button.click();})()`);
            await waitFor(client,'portfolio uses the same LZK area and own result',`document.body.textContent.includes('E-Portfolio & Timeline')&&Array.from(document.querySelectorAll('[data-lzk-area-results]')).some(section=>section.textContent.includes('Mathematik · Längen')&&section.textContent.includes('12/20 P')&&section.textContent.includes(${q(title)}))`);
            await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-lzk-area-portfolio.png'));
            await openPage(client,'Notenmappe');
            await waitFor(client,'gradebook is mounted after returning from portfolio',`Boolean(document.querySelector('#gradebook-active-subject'))&&Boolean(document.querySelector('[data-gradebook]'))`);
            await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
            await waitFor(client,'restored LZK column is ready after changing subject',`Boolean(document.querySelector('button[aria-label='+${q(q('Bewertungen für '+title+' eintragen'))}+']'))`);
            await clickSelector(client,'button[aria-label='+q('Bewertungen für '+title+' eintragen')+']');
          }
          await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-quick-'+typ+'.png'));
          await clickButton(client,'Alle Bewertungen anzeigen',true);
          await waitFor(client,'quick '+typ+' leaves original assessment values intact',`document.querySelector('input[data-col="sa-0"]').value==='18'&&document.querySelector('input[data-col="lzk-0"]').value==='7'&&!document.querySelector('[data-column-entry-status]')`);
        }
        console.log('✓ Quick LZK/WP/SA: native immediate Enter, next visible pupil, invalid input, Escape, recorded zero, metadata and encrypted restoration.');
        // Manual entry follows the subject scale, including a recorded zero.
        client.on('Page.javascriptDialogOpening', event => {
          if (event.type === 'confirm' && (event.message.startsWith('Hinweis: Im Fach') || event.message === 'Mitarbeitbewertung löschen?'))
            void client.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        });
        await openGradebookTool('Gewichtung');
        await clickButton(client, 'Manuelle Bewertung', true);
        await clickButton(client, 'Speichern', true);
        await clickButton(client, 'Mitarbeit', true);
        const manualLabel=await evaluate(client, `document.querySelector('input[aria-label^="Manuelle Mitarbeit für"]')?.getAttribute('aria-label')`);
        if(!manualLabel)throw new Error('Manual points field missing.');
        const manualField='input[aria-label='+q(manualLabel)+']';
        const manualRow=`document.querySelector(${q(manualField)}).closest('tr')`;
        await numbersTypeSigned('[data-gradebook]',manualLabel,'10');
        await waitFor(client,'manual points show units and configured maximum',`${manualRow}.querySelector('td:last-child').textContent.trim()==='10 Pkt'&&${manualRow}.textContent.includes('/ 20 Pkt')`);
        await numbersTypeSigned('[data-gradebook]',manualLabel,'0');
        await waitFor(client,'manual zero remains visible and removable',`${manualRow}.querySelector('td:last-child').textContent.trim()==='0 Pkt'&&Boolean(${manualRow}.querySelector('button[aria-label$=" löschen"]'))`);
        await reloadAndUnlock(client);await openPage(client,'Notenmappe');
        await evaluate(client,`(() => {const s=document.querySelector('#gradebook-active-subject');s.value='Mathematik';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);await clickButton(client,'Mitarbeit',true);
        await waitFor(client,'manual zero survives encrypted reload',`document.querySelector(${q(manualField)}).value==='0'&&${manualRow}.querySelector('td:last-child').textContent.trim()==='0 Pkt'`);
        await openGradebookTool('Gewichtung');
        const previousRejectedModes = client.protectedModeAlertCount;
        client.approveExpectedProtectedModeAlert = true;
        try {
          await clickButton(client,'Prozent');
        } finally {
          client.approveExpectedProtectedModeAlert = false;
        }
        if (client.protectedModeAlertCount !== previousRejectedModes + 1) {
          throw new Error('Changing point mode with saved assessments did not show the expected protection warning.');
        }
        await clickButton(client,'Speichern',true);await clickButton(client,'Mitarbeit',true);
        await waitFor(client,'protected assessment mode remains points and the saved zero survives',
          `document.querySelector(${q(manualField)}).value==='0'&&${manualRow}.querySelector('td:last-child').textContent.trim()==='0 Pkt'`);
        await saveScreenshot(client,SCREENSHOT_PATH.replace(/\.png$/,'-manual-participation.png'));
        await clickSelector(client,`button[aria-label=${q(manualLabel+' löschen')}]`);
        await waitFor(client,'manual deletion preserves missing-value distinction',`document.querySelector(${q(manualField)}).value===''&&${manualRow}.querySelector('td:last-child').textContent.trim()==='–'`);
        await openGradebookTool('Gewichtung');await clickButton(client,'Punkte');await clickButton(client,'Fixe Punkte',true);await clickButton(client,'Speichern',true);
        console.log('✓ Manual points preserve zero across encrypted reload, unsafe mode changes are rejected, and deletion is explicit.');


      }
      console.log('✓ '+page+': responsive controls and mobile tool access at 390/820/1360px.');
    }


  } catch (error) {
    await saveScreenshot(client).catch(() => {});
    throw error;
  } finally { client.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
