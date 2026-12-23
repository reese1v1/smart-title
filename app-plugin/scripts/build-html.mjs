import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const template = fs.readFileSync(path.join(root, 'src', 'app.html'), 'utf8');
const bundleJs = fs.readFileSync(path.join(root, 'dist', 'ui.bundle.js'), 'utf8');

if (!template.includes('/*__APP_BUNDLE__*/')) {
  throw new Error('Missing /*__APP_BUNDLE__*/ placeholder in src/app.html');
}

const outDir = path.join(root, 'dist', 'server');
fs.mkdirSync(outDir, { recursive: true });
const finalHtml = template.replace('/*__APP_BUNDLE__*/', () => bundleJs.replace(/<\/script/gi, '<\\/script'));
fs.writeFileSync(path.join(outDir, 'app.html'), finalHtml, 'utf8');
console.log(`Built dist/server/app.html (${Math.round(finalHtml.length / 1024)} KB)`);
