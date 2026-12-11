// Local visual acceptance only. Never use this launcher for deployment.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');
process.chdir(root);
if (!fs.existsSync(path.join(root, 'dist', 'server.cjs'))) {
  console.error('Bitte zuerst den Build erstellen: bun run build');
  process.exit(1);
}
// Do not load an existing production .env or inherited integration secrets.
if (['.env','.env.local','.env.production','.env.production.local'].some(file => fs.existsSync(path.join(root,file)))) {
  console.error('Vorschau nur in einem frischen, separaten Ordner ohne .env starten.');
  process.exit(1);
}
for (const key of Object.keys(process.env)) {
  if (/^(KLASSIO_|LEHRERAPP_|SMTP_|MICROSOFT_|CANVA_|GEMINI_|GOOGLE_|VITE_|OPENAI_)/i.test(key)) delete process.env[key];
}
const port = 43127;
const url = 'http://127.0.0.1:' + port;
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'klassio-preview-'));
const code = crypto.randomBytes(12).toString('hex');
Object.assign(process.env, {
  NODE_ENV: 'production',
  IS_TEST_RUNNER: 'true', // prevent the bundled module from listening on all interfaces
  APP_URL: url,
  PORT: String(port),
  SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
  LEHRERAPP_ACCESS_TEAM: code,
  KLASSIO_DATA_DIR: data,
  KLASSIO_AI_EXTERNAL_ENABLED: 'false',
});
(async () => {
  const {createApp} = require(path.join(root,'dist','server.cjs'));
  const app = await createApp();
  const server = app.listen(port, '127.0.0.1', () => {
    console.log('KLASSIO Vorschau: ' + url);
    console.log('Lokaler Test-Zugangscode: ' + code);
    console.log('Nur Beispieldaten verwenden. Keine echten Kinderdaten oder Backups importieren.');
    console.log('Schliessen mit Strg+C. Serverdaten werden pro Start neu angelegt.');
  });
  server.on('error', error => { console.error('Vorschau nicht gestartet:', error.message); process.exitCode = 1; });
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
})().catch(error => {console.error(error.message);process.exitCode=1;});
