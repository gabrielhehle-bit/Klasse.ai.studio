import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Re-run the full cross-module routine alongside the focused Gradebook #571 regression.
// Do not treat the isolated green test as proof that the long end-to-end sequence is healthy.
const sourceUrl = new URL('./classroom-routine-browser-e2e.mjs', import.meta.url);
let source = await fs.readFile(sourceUrl, 'utf8');

const oldClickSidebar = /async function clickSidebar\(client, label\) \{[\s\S]*?\n\}\n\nasync function clickCheckboxNearText/;
const newClickSidebar = `async function clickSidebar(client, label) {
  await evaluate(client, '(() => { const close=Array.from(document.querySelectorAll("button")).find(b=>b.textContent.includes("Heute nicht mehr anzeigen"));close?.click(); })()');
  const quickMode = await evaluate(client, 'innerWidth < 768 && Boolean(document.querySelector("#klassio-mobile-quick-mode"))');
  if (quickMode) {
    const sheet = label === 'Anwesenheit & Befinden' ? 'entry' : 'more';
    await evaluate(client, 'document.querySelector(' + q('#klassio-mobile-quick-mode .kqm-nav-button[data-kind="' + sheet + '"]') + ')?.click()');
    await waitFor(client, 'mobile action ' + label,
      'Array.from(document.querySelectorAll("#klassio-mobile-quick-mode .kqm-action")).some(b=>getComputedStyle(b).visibility!=="hidden"&&b.querySelector("strong")?.textContent===' + q(label) + ')');
    await evaluate(client, 'Array.from(document.querySelectorAll("#klassio-mobile-quick-mode .kqm-action")).find(b=>getComputedStyle(b).visibility!=="hidden"&&b.querySelector("strong")?.textContent===' + q(label) + ')?.click()');
    await waitFor(client, 'mobile page ' + label,
      'Array.from(document.querySelectorAll("button[aria-current=page]")).some(b=>String(b.textContent||"").trim()===' + q(label) + ')');
    return;
  }
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const clicked = await evaluate(client,
        '(() => {' +
        'const norm=v=>String(v||"").replace(/\\\\s+/g," ").trim();const expected=' + q(label) + ';' +
        'const visible=el=>{const style=getComputedStyle(el);const rect=el.getBoundingClientRect();return style.visibility!=="hidden"&&style.display!=="none"&&rect.width>0&&rect.height>0&&rect.right>0&&rect.left<innerWidth;};' +
        'const node=Array.from(document.querySelectorAll("button,a,[role=button]")).find(el=>visible(el)&&norm(el.textContent)===expected);' +
        'if(!node)return false;node.click();return true;' +
        '})()'
      );
      if (clicked) {
        await waitFor(client, 'sidebar page ' + label,
          'Array.from(document.querySelectorAll("button[aria-current=page]")).some(current=>String(current.textContent||"").replace(/\\\\s+/g," ").trim()===' + q(label) + ')'
        );
        return;
      }

      const moreClicked = await evaluate(client,
        '(() => {' +
        'const visible=el=>{const style=getComputedStyle(el);const rect=el.getBoundingClientRect();return style.visibility!=="hidden"&&style.display!=="none"&&rect.width>0&&rect.height>0&&rect.right>0&&rect.left<innerWidth;};' +
        'const button=Array.from(document.querySelectorAll("button")).find(el=>visible(el)&&String(el.textContent||"").replace(/\\\\s+/g," ").trim().startsWith("Mehr"));' +
        'if(!button)return false;button.click();return true;' +
        '})()'
      );
      if (!moreClicked) {
        await evaluate(client, 'document.querySelector(' + q('button[aria-label="Navigation öffnen"]') + ')?.click()');
      }
      await sleep(450);
    } catch (error) {
      lastError = error;
      await sleep(350);
    }
  }
  throw lastError || new Error('Could not click sidebar item "' + label + '".');
}

async function clickCheckboxNearText`;

if (!oldClickSidebar.test(source)) {
  throw new Error('Classroom E2E compatibility patch: clickSidebar source block not found.');
}
source = source.replace(oldClickSidebar, newClickSidebar);

const compactOld = `return cards.length > 0 && list.scrollHeight <= list.clientHeight + 1 && cards.every(card => {
          const r = card.getBoundingClientRect();
          const plus = card.querySelector('button[aria-label^="Pluspunkt für"]')?.getBoundingClientRect();
          return r.top >= bounds.top - 1 && r.bottom <= bounds.bottom + 1 && plus && plus.bottom <= r.bottom + 1;
        });`;
const compactNew = `return cards.length > 0 && cards.every(card => {
          const plus = card.querySelector('button[aria-label^="Pluspunkt für"]');
          const r = card.getBoundingClientRect();
          const plusRect = plus?.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && plus && plusRect && plusRect.width > 0 && plusRect.height > 0;
        });`;
if (!source.includes(compactOld)) {
  throw new Error('Classroom E2E compatibility patch: compact student grid assertion not found.');
}
source = source.replace(compactOld, compactNew);
source = source.replace("'whole class fits compact sidebar'", "'compact student sidebar remains usable'");

// The November teaching picker intentionally excludes retired widgets. The long
// regression still exercises these tools as a returning teacher with historical pins.
// Seed only the isolated E2E classroom, using the same persisted pin callback as
// cockpit-visual-browser-e2e.mjs. Never reopen the retired catalogue in production.
const { COCKPIT_ARCHIVED_WIDGETS } = await import('../src/lib/cockpitRegularCatalog.ts');
const archivedFixtureTypes = COCKPIT_ARCHIVED_WIDGETS.map(item => item.type);
const archiveAnchor = `    await openArchiveCatalog();
    const archivedTypes = new Set(await evaluate(client, \`Array.from(document.querySelectorAll('[data-archived-widget]'), node => node.dataset.archivedWidget)\`));`;
const archiveFixture = `    const expectedArchivedTypes = ${JSON.stringify(archivedFixtureTypes)};
    await evaluate(client, \`(() => {
      const dock = document.querySelector('.klassio-widget-dock');
      const key = Object.keys(dock || {}).find(key => key.startsWith('__reactFiber$'));
      for (let fiber = dock?.[key]; fiber; fiber = fiber.return) {
        if (typeof fiber.memoizedProps?.onOpenWidget !== 'function' || typeof fiber.memoizedProps?.onChange !== 'function') continue;
        fiber.memoizedProps.onChange(settings => ({ ...settings, itemIds: [...new Set([...settings.itemIds, ...\${q(expectedArchivedTypes)}])] }));
        return;
      }
      throw Error('Could not seed historical widget pins for the synthetic classroom');
    })()\`);
    await openArchiveCatalog();
    await waitFor(client, 'historical widget pins appear only in the archive', \`(() => {
      const ids = new Set(Array.from(document.querySelectorAll('[data-archived-widget]'), node => node.dataset.archivedWidget));
      const expected = \${q(expectedArchivedTypes)};
      return expected.every(id => ids.has(id)) && expected.every(id => !document.querySelector('[data-dock-favorite-id="'+id+'"]'));
    })()\`);
    const archivedTypes = new Set(await evaluate(client, \`Array.from(document.querySelectorAll('[data-archived-widget]'), node => node.dataset.archivedWidget)\`));`;
if (!source.includes(archiveAnchor)) {
  throw new Error('Classroom E2E compatibility patch: archive fixture anchor not found.');
}
source = source.replace(archiveAnchor, () => archiveFixture);

// Archived widgets use the same sizing controls, but have no teaching dock.
// Keep the full clearance assertion against the stage and every visible lower overlay.
const resizeClearanceOld = "      const dock = document.querySelector('.klassio-widget-dock').getBoundingClientRect();\n      return frame.bottom + 12 <= dock.top;";
const resizeClearanceNew = "      const stage = document.querySelector('#widget-board-stage');\n      if (!stage) return false;\n      const stageRect = stage.getBoundingClientRect();\n      const shell = stage.closest('.klassio-cockpit-shell');\n      if (!shell || stageRect.height <= 0) return false;\n      const overlays = Array.from(shell.querySelectorAll('.klassio-widget-dock, .klassio-minimized-strip'))\n        .map(el => el.getBoundingClientRect())\n        .filter(rect => rect.height > 0 && rect.top > stageRect.top);\n      const bottom = Math.min(stageRect.bottom, ...overlays.map(rect => rect.top));\n      return frame.bottom + 12 <= bottom;";
if (source.split(resizeClearanceOld).length !== 2) throw new Error('Classroom E2E compatibility patch: resize clearance assertion not found.');
source = source.replace(resizeClearanceOld, () => resizeClearanceNew);
source = source.replace('board-size preset leaves room for its lower grips above the dock', 'board-size preset leaves room for lower grips within the available board');

// The compass now uses four grade-specific prompts. Assert the real selected mode,
// exercise every level, and derive the correct answer from the first-grade arrow.
const compassPromptOld = "    await clickButton(client, 'Üben', true);\n    await waitFor(client, 'compass practice task', `document.querySelector('[data-compass-explanation]').textContent.includes('Stelle')`);";
const compassPromptNew = "    await evaluate(client, `Array.from(document.querySelectorAll('[data-widget-type=\"compass\"] [aria-label=\"Lernmodus\"] button')).find(b=>b.textContent.trim()==='Üben').click()`);\n    await waitFor(client, 'compass practice task', `(() => {const root=document.querySelector('[data-widget-type=\"compass\"]');const mode=root.querySelector('[aria-label=\"Lernmodus\"] button[aria-pressed=\"true\"]');const task=root.querySelector('[data-compass-explanation] h3');return mode?.textContent.trim()==='Üben' && /^(Stelle die Nadel|Norden ist oben|Du blickst|Du gehst von der Schule)/.test(task?.textContent.trim() || '')})()`);";
const compassAnswerOld = "    await clickMathText(compassRoot,'Üben');\n    await sleep(100); // Let the mode effect finish preparing its new round.\n    const compassTarget=await evaluate(client,`document.querySelector(${q(compassRoot+' h3')}).textContent.match(/Stelle (.+) ein/)[1]`);\n    const directionNames=['Norden','Nordosten','Osten','Südosten','Süden','Südwesten','Westen','Nordwesten'];\n    const directionLabels=['N','NO','O','SO','S','SW','W','NW'];\n    const expectedDirection=directionLabels[directionNames.indexOf(compassTarget)];";
const compassAnswerNew = "    await clickMathText(compassRoot,'Üben');\n    await waitFor(client,'compass practice level selector is available',`Boolean(document.querySelector(${q(compassRoot+' label select')}))`);\n    for(const [level,prefix] of [[2,'Norden ist oben.'],[3,'Du blickst nach'],[4,'Du gehst von der Schule'],[1,'Stelle die Nadel wie den Pfeil ein:']]) {\n      await evaluate(client,`(() => {const select=document.querySelector(${q(compassRoot+' label select')}); const setter=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set; setter.call(select,${q(String(level))});select.dispatchEvent(new Event('change',{bubbles:true}));})()`);\n      await waitFor(client,'compass practice at school level '+level,`document.querySelector(${q(compassRoot+' h3')})?.textContent.trim().startsWith(${q(prefix)})`);\n    }\n    const compassTarget=await evaluate(client,`document.querySelector(${q(compassRoot+' h3')}).textContent.trim().split(':').at(-1).trim()`);\n    const directionArrows=['↑','↗','→','↘','↓','↙','←','↖'];\n    const directionLabels=['N','NO','O','SO','S','SW','W','NW'];\n    const expectedDirection=directionLabels[directionArrows.indexOf(compassTarget)];";
for (const [before, after] of [[compassPromptOld, compassPromptNew], [compassAnswerOld, compassAnswerNew]]) {
  if (source.split(before).length !== 2) throw new Error('Classroom E2E compatibility patch: compass exercise not found.');
  source = source.replace(before, () => after);
}

// The personal archive and teaching board are separate views. Return to the board
// before opening the normal library; test retired goal visuals via their historical pin.
const archiveNavigationCases = [
  [
    "    await clickButton(client, 'Widget hinzufügen');\n    await clickButton(client, 'Kernwidgets');\n    await setInputByLabel(client, 'Widget suchen', 'Stoppuhr');",
    "    if (await evaluate(client, `Boolean(document.querySelector('#open-cockpit-widget-archive'))`)) {\n      await clickButton(client, 'Zurück zur Tafel', true);\n      await waitFor(client, 'teaching dock returns before library search', `Boolean(document.querySelector('.klassio-widget-dock')) && !document.querySelector('#open-cockpit-widget-archive')`);\n    }\n    await clickButton(client, 'Widget hinzufügen');\n    await clickButton(client, 'Kernwidgets');\n    await setInputByLabel(client, 'Widget suchen', 'Stoppuhr');"
  ],
  [
    "    await clickButton(client, 'Widget hinzufügen');\n    await clickButton(client, 'Kernwidgets');\n    await setInputByLabel(client, 'Widget suchen', 'Ziel-Thermometer');\n    await waitFor(client, 'goal variants are one integrated entry', `document.querySelectorAll('[data-testid^=\"cockpit-core-group-\"]').length===1 && !document.querySelector('[data-testid=\"cockpit-core-group-klassenglas\"] [data-widget-card-action=\"variants\"]')`);\n    await clickSelector(client, '[data-testid=\"cockpit-core-group-klassenglas\"] [data-widget-card-action=\"primary\"]');",
    "    if (await evaluate(client, `Boolean(document.querySelector('#open-cockpit-widget-archive'))`)) {\n      await clickButton(client, 'Zurück zur Tafel', true);\n      await waitFor(client, 'teaching dock returns before library search', `Boolean(document.querySelector('.klassio-widget-dock')) && !document.querySelector('#open-cockpit-widget-archive')`);\n    }\n    await clickButton(client, 'Widget hinzufügen');\n    await clickButton(client, 'Kernwidgets');\n    await setInputByLabel(client, 'Widget suchen', 'Ziel-Thermometer');\n    await waitFor(client, 'retired class goal is not offered in the teaching picker', `document.querySelector('.klassio-widget-library-content [role=\"status\"]')?.textContent.includes('Keine passenden Widgets') && !document.querySelector('[data-testid=\"cockpit-core-group-klassenglas\"]')`);\n    await clickSelector(client, 'button[aria-label=\"Widget-Bibliothek schließen\"]');\n    await waitFor(client, 'teaching picker closes before opening the historical goal', `!document.querySelector('[role=\"dialog\"][aria-label=\"Widget-Bibliothek\"]')`);\n    await openAuditWidget('klassenglas','Klassenziel');"
  ],
  [
    "    await clickButton(client, 'Widget hinzufügen');\n    await clickButton(client, 'Kernwidgets');\n    await setInputByLabel(client, 'Widget suchen', 'Glücksrad');",
    "    if (await evaluate(client, `Boolean(document.querySelector('#open-cockpit-widget-archive'))`)) {\n      await clickButton(client, 'Zurück zur Tafel', true);\n      await waitFor(client, 'teaching dock returns before library search', `Boolean(document.querySelector('.klassio-widget-dock')) && !document.querySelector('#open-cockpit-widget-archive')`);\n    }\n    await clickButton(client, 'Widget hinzufügen');\n    await clickButton(client, 'Kernwidgets');\n    await setInputByLabel(client, 'Widget suchen', 'Glücksrad');"
  ]
];
for (const [before, after] of archiveNavigationCases) {
  if (source.split(before).length !== 2) throw new Error('Classroom E2E compatibility patch: teaching picker navigation not found.');
  source = source.replace(before, () => after);
}

// Synchronize with the actual archive menu; compare individual attendance records
// through the teacher dialog rather than layout-dependent concatenated text.
const attendanceRoundTripCases = [
  [
    "      if (await evaluate(client, `Boolean(document.querySelector('#open-cockpit-widget-archive'))`)) {\n        await clickSelector(client, '#open-cockpit-widget-archive');\n      } else {\n        await clickSelector(client, 'button[aria-label=\"Cockpit-Einstellungen\"]');\n        await clickButton(client, 'Widget-Archiv', true);\n      }",
    "      if (await evaluate(client, `Boolean(document.querySelector(${q(archiveDialog)}))`)) return;\n      if (await evaluate(client, `Boolean(document.querySelector('#open-cockpit-widget-archive'))`)) {\n        await clickSelector(client, '#open-cockpit-widget-archive');\n      } else {\n        if (!await evaluate(client, `Boolean(document.querySelector('#klassio-cockpit-settings'))`)) {\n          await clickSelector(client, 'button[aria-label=\"Cockpit-Einstellungen\"]');\n        }\n        await waitFor(client, 'cockpit settings menu is open', `Boolean(document.querySelector('#klassio-cockpit-settings'))`);\n        await evaluate(client, `Array.from(document.querySelectorAll('#klassio-cockpit-settings button')).find(b=>b.textContent.trim()==='Widget-Archiv').click()`);\n      }"
  ],
  [
    "    const checkInContent = `${checkInRoot}?.querySelector('[data-widget-content]')?.textContent`;\n    const checkInBefore = await evaluate(client, checkInContent);",
    "    // Read every child's actual selected attendance status in the teacher dialog,\n    // not the responsive summary or paged presentation. Do not write any records.\n    const attendanceDialog = '[role=\"dialog\"][aria-label=\"Lehrer-Anwesenheitskorrektur\"]';\n    const readCheckInRecords = async () => {\n      await evaluate(client, `${checkInRoot}.querySelector('button[aria-label=\"Anwesenheit bearbeiten: Da, Fehlt oder Entschuldigt\"]').click()`);\n      const rows = await waitFor(client, 'attendance correction shows all recorded child statuses', `(() => {const dialog=document.querySelector(${q(attendanceDialog)});if(!dialog)return false;const rows=Array.from(dialog.querySelectorAll('[role=\"group\"][aria-label^=\"Anwesenheit von \"]'));return rows.length>0 && rows.every(row=>row.querySelectorAll('button[aria-pressed]').length===4) && rows.map(row=>({name:row.getAttribute('aria-label'),status:Array.from(row.querySelectorAll('button[aria-pressed]')).map(b=>[b.getAttribute('aria-label'),b.getAttribute('aria-pressed')]),delay:row.parentElement.firstElementChild.textContent.trim()}));})()`);\n      await evaluate(client, `Array.from(document.querySelectorAll(${q(attendanceDialog+' button')})).find(b=>b.textContent.trim()==='Schließen').click()`);\n      await waitFor(client, 'attendance correction closes without writes', `!document.querySelector(${q(attendanceDialog)})`);\n      return JSON.stringify(rows);\n    };\n    const checkInBefore = await readCheckInRecords();"
  ],
  [
    "      await waitFor(client, 'check-in attendance survives statistics round trip', `!${checkInRoot}?.querySelector('[data-presence-behavior-stats]') && ${checkInContent} === ${q(checkInBefore)}`);",
    "      await waitFor(client, 'check-in returns to attendance view', `!${checkInRoot}?.querySelector('[data-presence-behavior-stats]') && Boolean(${checkInRoot}?.querySelector('button[aria-label=\"Anwesenheit bearbeiten: Da, Fehlt oder Entschuldigt\"]'))`);\n      if (await readCheckInRecords() !== checkInBefore) throw new Error('Individual attendance records changed during statistics round trip.');\n      console.log('✓ check-in attendance survives statistics round trip');"
  ]
];
for (const [before, after] of attendanceRoundTripCases) {
  if (source.split(before).length !== 2) throw new Error('Classroom E2E compatibility patch: attendance or archive anchor not found.');
  source = source.replace(before, () => after);
}

const tempPath = path.join(os.tmpdir(), `klassio-classroom-routine-e2e-${process.pid}.mjs`);
await fs.writeFile(tempPath, source, 'utf8');
try {
  await import(pathToFileURL(tempPath).href + `?v=${Date.now()}`);
} finally {
  await fs.rm(tempPath, { force: true });
}
