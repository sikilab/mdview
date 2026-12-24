// Rebuild the dependency graph instead of shipping Mermaid's prebuilt, stale embedded libraries.
// Use .js chunks and Chromium 100 syntax for the contributor's VS Code 1.70 goal.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'media', 'mermaid');
fs.rmSync(dir, { recursive: true, force: true });
esbuild.build({
  absWorkingDir: root,
  stdin: { contents: 'export { default } from "mermaid"; export { default as purify } from "dompurify";', resolveDir: root },
  bundle: true, splitting: true, format: 'esm', platform: 'browser', target: 'chrome100',
  minify: true, legalComments: 'external', outdir: dir, entryNames: 'entry', chunkNames: 'chunk-[hash]',
  metafile: true,
}).then(result => {
  const inputs = Object.keys(result.metafile.inputs);
  if (!inputs.some(x => x.includes('node_modules/dompurify/')) || !inputs.some(x => x.includes('node_modules/katex/'))) throw new Error('Missing audited dependencies');
  fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({ mermaid: JSON.parse(fs.readFileSync(path.join(root, 'node_modules/mermaid/package.json'))).version, dompurify: JSON.parse(fs.readFileSync(path.join(root, 'node_modules/dompurify/package.json'))).version, katex: JSON.parse(fs.readFileSync(path.join(root, 'node_modules/katex/package.json'))).version }, null, 2));
}).catch(err => { console.error(err); process.exitCode = 1; });
