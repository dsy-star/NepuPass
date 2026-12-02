/* Run with: node web/ui-next/check-ui-next.js */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = __dirname;
const required = ['index.html', 'ui-next.css', 'ui-next-adapter.js', 'ui-next.js', 'README.md'];
for (const file of required) {
  if (!fs.existsSync(path.join(root, file))) throw new Error(`missing ${file}`);
}

for (const file of ['ui-next-adapter.js', 'ui-next.js']) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  new vm.Script(source, { filename: file });
}

const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
for (const asset of ['ui-next.css', 'ui-next-adapter.js', 'ui-next.js']) {
  if (!html.includes(asset)) throw new Error(`index.html does not load ${asset}`);
}
if (html.includes('../index.html') || html.includes('app.js') || html.includes('native.js')) {
  throw new Error('parallel entry must not load legacy runtime files');
}

const legacy = ['../index.html', '../app.js', '../app.css', '../native.js'];
for (const file of legacy) {
  if (!fs.existsSync(path.resolve(root, file))) throw new Error(`legacy file missing: ${file}`);
}

console.log('ui-next checks passed');
