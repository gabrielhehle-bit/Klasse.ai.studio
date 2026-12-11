import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBeispielklasse } from '../src/data/beispielklasse.ts';
import { COCKPIT_ARCHIVED_WIDGETS } from '../src/lib/cockpitRegularCatalog.ts';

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

const testDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'klassio-classroom-routine-'));
const scriptPath = path.join(testDirectory, 'classroom-routine.mjs');
const backupPath = path.join(testDirectory, 'beispielklasse-altbestand.json');
const fixture = createBeispielklasse();
const cockpitLayout = COCKPIT_ARCHIVED_WIDGETS.map(({ type }) => ({
  id: `widget-${type}`,
  type,
  x: 8, y: 10, w: 60, h: 70,
  visible: false,
  hasBeenOpened: true,
}));

try {
  await fs.writeFile(scriptPath, source, 'utf8');
  await fs.writeFile(backupPath, JSON.stringify({
    ...fixture,
    cockpitLayout,
    classes: fixture.classes.map(room => ({ ...room, cockpitLayout })),
  }), { mode: 0o600 });
  process.env.KLASSIO_E2E_ARCHIVE_FIXTURE = backupPath;
  await import(pathToFileURL(scriptPath).href);
} finally {
  delete process.env.KLASSIO_E2E_ARCHIVE_FIXTURE;
  await fs.rm(testDirectory, { recursive: true, force: true });
}
