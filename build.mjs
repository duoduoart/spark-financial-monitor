import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';

const assetFiles = [
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/dashboard.css', 'dashboard.css', 'text/css; charset=utf-8'],
  ['/dashboard.js', 'dashboard.js', 'text/javascript; charset=utf-8'],
];
const assets = Object.fromEntries(await Promise.all(assetFiles.map(async ([url, path, type]) => [
  url, {type, body: await readFile(new URL('public/' + path, import.meta.url), 'utf8')},
])));
const sourceFiles = ['model.mjs', 'sources.mjs', 'worker.mjs'];
const parts = await Promise.all(sourceFiles.map((file) => readFile(new URL('src/' + file, import.meta.url), 'utf8')));
await mkdir(new URL('dist/server/', import.meta.url), {recursive: true});
await mkdir(new URL('dist/.openai/', import.meta.url), {recursive: true});
await writeFile(new URL('dist/server/index.js', import.meta.url), 'const assets = ' + JSON.stringify(assets) + ';\n' + parts.join('\n\n'));
await copyFile(new URL('.openai/hosting.json', import.meta.url), new URL('dist/.openai/hosting.json', import.meta.url));
