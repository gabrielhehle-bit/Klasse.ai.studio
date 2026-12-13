import fs from 'node:fs/promises';

const BASE_URL = process.env.KLASSIO_E2E_BASE_URL || 'http://localhost:3100';
const DEBUG_URL = process.env.KLASSIO_CHROME_DEBUG_URL || 'http://127.0.0.1:9242';
const ACCESS_CODE = process.env.KLASSIO_E2E_ACCESS_CODE || 'ci-planning-access-code-2026';
const VAULT_PASSWORD = process.env.KLASSIO_E2E_VAULT_PASSWORD || 'Klassio-Planning-E2E-2026!';
const SCREENSHOT_PATH = process.env.KLASSIO_E2E_SCREENSHOT || '/tmp/klassio-mobile-attendance-e2e.png';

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
  await evaluate(client, 'Array.from(document.querySelectorAll("button")).find(button=>button.textContent.includes("Heute nicht mehr anzeigen"))?.click()');
  if (await evaluate(client, 'Boolean(document.querySelector("#klassio-mobile-quick-mode")) && innerWidth < 768')) {
    const sheet = label === 'Anwesenheit & Befinden' ? 'entry' : 'more';
    await evaluate(client, 'document.querySelector(' + q('#klassio-mobile-quick-mode .kqm-nav-button[data-kind="' + sheet + '"]') + ')?.click()');
    await waitFor(client, 'mobile action ' + label, 'Array.from(document.querySelectorAll("#klassio-mobile-quick-mode .kqm-action")).some(button=>getComputedStyle(button).visibility!=="hidden"&&button.querySelector("strong")?.textContent===' + q(label) + ')');
    await evaluate(client, 'Array.from(document.querySelectorAll("#klassio-mobile-quick-mode .kqm-action")).find(button=>getComputedStyle(button).visibility!=="hidden"&&button.querySelector("strong")?.textContent===' + q(label) + ')?.click()');
    await waitFor(client, 'mobile page ' + label, 'Array.from(document.querySelectorAll("button[aria-current=page]")).some(button=>button.textContent.trim()===' + q(label) + ')');
    return;
  }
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

async function saveScreenshot(client) {
  const screenshot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await fs.writeFile(SCREENSHOT_PATH, Buffer.from(screenshot.data, 'base64'));
}


async function main() {
  const client = await createClient();
  try {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 360, height: 780, deviceScaleFactor: 1, mobile: true,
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
    await waitFor(client, 'phone navigation toggle',
      'Boolean(document.querySelector("button[aria-label=\\\"Navigation öffnen\\\"]"))', 15000);
    const menuOpened = await evaluate(client,
      '(() => {const b=document.querySelector("button[aria-label=\\\"Navigation öffnen\\\"]");if(!b)return false;b.click();return true;})()');
    if (!menuOpened) throw new Error('Phone navigation is not accessible.');
    await clickSidebar(client, 'Anwesenheit & Befinden');
    await waitFor(client, 'attendance ready',
      'Array.from(document.querySelectorAll("h1")).some(h=>String(h.textContent||"").trim()==="Anwesenheit")', 30000);
    await waitFor(client, 'visible quick-mode autosave wording matches real sync state', `(() => {
      const visible = document.querySelector('[data-testid="mobile-quick-sync-label"]')?.textContent?.trim();
      const source = document.querySelector('[data-testid="mobile-save-state"]')?.textContent?.trim();
      return Boolean(visible && source && visible === source);
    })()`);
    // Read a single DOM snapshot after the observer's microtask. Assert every
    // observed save-state transition, rather than only a coincidentally stable label.
    const saveTransitions = await evaluate(client, `(async () => {
      const source = document.querySelector('[data-testid="mobile-save-state"]');
      const quick = document.querySelector('[data-testid="mobile-quick-sync-label"]');
      if (!source || !quick) return {missing:true};
      const samples = [];
      const sample = () => samples.push({source:source.textContent.trim(),quick:quick.textContent.trim()});
      const observer = new MutationObserver(() => queueMicrotask(sample));
      observer.observe(source,{subtree:true,characterData:true,childList:true});
      sample();
      await new Promise(resolve=>setTimeout(resolve,300));
      observer.disconnect();
      return {samples};
    })()`);
    if (saveTransitions.missing || saveTransitions.samples.some(s=>!s.source||s.source!==s.quick)) {
      throw new Error('Phone quick-header must mirror every observed real save state: '+JSON.stringify(saveTransitions));
    }
    const mobileSave = await evaluate(client, `(() => {
      const label = document.querySelector('[data-testid="mobile-quick-sync-label"]');
      const source = document.querySelector('[data-testid="mobile-save-state"]');
      const button = label?.closest('button');
      const bounds = button?.getBoundingClientRect();
      return { label: label?.textContent?.trim(), source: source?.textContent?.trim(),
        height: bounds?.height, right: bounds?.right, width: bounds?.width };
    })()`);
    if (!mobileSave.label || mobileSave.label !== mobileSave.source ||
        mobileSave.height < 44 || mobileSave.width < 44 || mobileSave.right > 361) {
      throw new Error('Phone quick-header autosave must show the real state with a touch target: ' + JSON.stringify(mobileSave));
    }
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
    if (result.phone !== 360 || result.docWidth > 365) throw new Error('Phone layout overflows the viewport.');
    if (!result.header || result.header.width > 360 || result.header.height > 260) throw new Error('Attendance header is oversized on the phone.');
    if (!result.rowCount || !result.hasOpenFilter) throw new Error('Student actions or open-only filter are missing.');
    if (!result.filter || !result.confirm || result.filter.height < 40 || result.confirm.height < 40) {
      throw new Error('Phone attendance filter and confirmation are not accessible touch targets.');
    }
    const atlasControls = await evaluate(client, `(() => {
      const root=document.querySelector('[data-atlas-attendance]');
      const row=root?.querySelector('[data-attendance-student]');
      const controls=[...row?.querySelectorAll('button')||[]].filter(b=>
        ['da','fehlt'].includes(b.textContent.trim()) || /Fehlstunden|Verspätung eintragen|Notiz oder Grund eintragen/.test(b.getAttribute('aria-label')||''));
      return Boolean(root && controls.length===5 && controls.every(b=>b.getBoundingClientRect().height>=43.5));
    })()`);
    if(!atlasControls)throw new Error('Atlas attendance controls must retain 44px touch height.');
    console.log('PASS Atlas attendance touch controls');
    const topButtons = result.topbarVisible.filter(x => !x.label.includes('Navigation'));
    if (topButtons.some(x => x.r && x.r.right > 363)) throw new Error('Phone toolbar action is clipped.');
    await saveScreenshot(client);

    // The phone intentionally omits the teaching cockpit. Verify that the
    // mascot is nonetheless configurable from the mobile More sheet.
    await evaluate(client, `document.querySelector('#klassio-mobile-quick-mode .kqm-nav-button[data-kind="more"]')?.click()`);
    await waitFor(client, 'phone More menu contains a mascot shortcut',
      `Array.from(document.querySelectorAll('#klassio-mobile-quick-mode .kqm-sheet[data-sheet="more"] .kqm-action')).some(button=>button.querySelector('strong')?.textContent==='Klassenmaskottchen')`);
    await evaluate(client, `Array.from(document.querySelectorAll('#klassio-mobile-quick-mode .kqm-sheet[data-sheet="more"] .kqm-action')).find(button=>button.querySelector('strong')?.textContent==='Klassenmaskottchen')?.click()`);
    try {
      await waitFor(client, 'phone opens the real class mascot picker in display settings',
        `Boolean(document.querySelector('[data-mobile-mascot-settings] button[aria-label="Katze Mimi auswählen"]'))`, 30000);
    } catch (error) {
      const debug = await evaluate(client, `({
        path:location.pathname,
        title:document.title,
        headings:Array.from(document.querySelectorAll('h1,h2,h3')).map(x=>x.textContent?.trim()).slice(0,16),
        mobileSettings:!!document.querySelector('[data-mobile-mascot-settings]'),
        helpSettings:!!document.querySelector('button[aria-label="Einfachmodus umschalten"]'),
        activeNav:Array.from(document.querySelectorAll('[data-menu-id][aria-current="page"]')).map(x=>x.dataset.menuId),
        storedCategory:sessionStorage.getItem('klassio-settings-category'),
        currentCategory:sessionStorage.getItem('klassio-current-settings-category')
      })`);
      console.error('MOBILE_MASCOT_ROUTE_DIAGNOSTIC', JSON.stringify(debug));
      throw error;
    }

    // On 360px phones the native settings section picker replaces the hidden
    // desktop tabs. The deep link must select "Darstellung" in that visible picker.
    await waitFor(client, 'mobile settings picker shows the deep-linked display section', `(() => {
      const picker = document.querySelector('[data-testid="settings-mobile-section-picker"] select#klassio-settings-mobile-category');
      if (!picker || picker.value !== 'display') return false;
      const rect = picker.getBoundingClientRect();
      return rect.width >= 44 && rect.height >= 44 && rect.left >= -2 && rect.right <= innerWidth + 2;
    })()`, 15000);
    console.log('PASS Phone save indicator and deep-linked settings tab are visible without horizontal page overflow');

    const mobileMascotGeometry = await evaluate(client, `(() => {
      const panel = document.querySelector('[data-mobile-mascot-settings]');
      const rect = panel.getBoundingClientRect();
      const buttons = Array.from(panel.querySelectorAll('button'));
      return {
        width: innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        panelLeft: rect.left, panelRight: rect.right,
        options: buttons.length,
        touchTargets: buttons.every(button => {
          const box = button.getBoundingClientRect();
          return box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= innerWidth + 1;
        }),
      };
    })()`);
    if (mobileMascotGeometry.documentWidth > 364 || mobileMascotGeometry.panelLeft < 0 ||
        mobileMascotGeometry.panelRight > 361 || mobileMascotGeometry.options !== 4 ||
        !mobileMascotGeometry.touchTargets) {
      throw new Error('Phone mascot picker overflows or has unreachable controls: ' + JSON.stringify(mobileMascotGeometry));
    }
    await evaluate(client, `document.querySelector('[data-mobile-mascot-settings] button[aria-label="Katze Mimi auswählen"]').click()`);
    await waitFor(client, 'Mimi is selected in the phone settings',
      `document.querySelector('[data-mobile-mascot-settings] button[aria-label="Katze Mimi auswählen"]')?.getAttribute('aria-pressed')==='true'`);
    await evaluate(client, `document.querySelector('#klassio-mobile-quick-mode .kqm-nav-button[data-kind="today"]').click()`);
    await waitFor(client, 'phone can leave mascot settings', `!document.querySelector('[data-mobile-mascot-settings]')`);
    await evaluate(client, `document.querySelector('#klassio-mobile-quick-mode .kqm-nav-button[data-kind="more"]').click()`);
    await evaluate(client, `Array.from(document.querySelectorAll('#klassio-mobile-quick-mode .kqm-sheet[data-sheet="more"] .kqm-action')).find(button=>button.querySelector('strong')?.textContent==='Klassenmaskottchen').click()`);
    await waitFor(client, 'Mimi selection survives leaving and returning',
      `document.querySelector('[data-mobile-mascot-settings] button[aria-label="Katze Mimi auswählen"]')?.getAttribute('aria-pressed')==='true'`);
    await evaluate(client, `document.querySelector('button[aria-label="Zurück zur Übersicht"]').click()`);
    await waitFor(client, 'settings search is tappable on a phone', `(() => {
      const search = document.querySelector('#settings-search');
      if (!search) return false;
      const rect = search.getBoundingClientRect();
      return rect.height >= 43.5 && rect.left >= 0 && rect.right <= innerWidth + 1;
    })()`);
    await evaluate(client, `(() => {
      const search = document.querySelector('#settings-search');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'schriftgrosse');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(client, 'settings search finds display with unaccented German input', `(() => {
      const cards = document.querySelectorAll('[data-settings-destination]');
      return cards.length === 1 && cards[0].dataset.settingsDestination === 'display';
    })()`);
    await evaluate(client, `document.querySelector('[data-settings-destination="display"]').click()`);
    await waitFor(client, 'settings search result opens the actual display section', `document.querySelector('#klassio-settings-mobile-category')?.value === 'display' && Boolean(document.querySelector('[data-mobile-mascot-settings]'))`);
    await saveScreenshot(client);
    console.log('KLASSIO mobile attendance and mascot settings browser paths passed.');

  } finally { client.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
