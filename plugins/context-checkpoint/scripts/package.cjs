'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { minify } = require('terser');

const source = path.resolve(__dirname, '..');
const repo = path.resolve(source, '../..');
const plugin = require('../.codex-plugin/plugin.json');
const target = path.resolve(process.argv[2] || 'work/context-checkpoint-' + plugin.version);
const marketplace = '.agents/plugins/marketplace.json';
const entry = JSON.parse(fs.readFileSync(path.join(repo, marketplace), 'utf8')).plugins
  .find(item => item.name === plugin.name);
const root = path.join(target, 'plugins', plugin.name);
const files = [
  '.codex-plugin/plugin.json', 'package.json',
  'hooks/hooks.json', 'hooks/context-checkpoint.cmd', 'hooks/context-checkpoint.cjs',
  'hooks/maintenance.cjs', 'hooks/settings.cjs', 'hooks/storage.cjs', 'hooks/workspace.cjs', 'hooks/transcript.cjs', 'hooks/format.cjs',
  'hooks/recovery.cjs', 'hooks/cli.cjs', 'hooks/sidecar.cjs', 'hooks/summarizer.cjs',
  'hooks/astra.cjs', 'hooks/summary.txt', 'hooks/contract.cjs', 'hooks/journal.cjs', 'hooks/policy.cjs',
  'schemas/semantic-checkpoint.schema.json', 'schemas/event.schema.json',
  'skills/context-checkpoint/SKILL.md', 'skills/context-checkpoint/agents/openai.yaml',
  'integrations/context-mode/evidence.mjs', 'integrations/context-mode/package.json',
  'integrations/context-mode/package-lock.json',
];

async function build() {
  assert.equal(path.resolve(repo, entry.source.path), source);
  assert.equal(require('../package.json').version, plugin.version);
  assert.equal(require('../integrations/context-mode/package.json').version, plugin.version);
  // A fresh directory prevents local caches and stale files from entering the archive.
  fs.mkdirSync(path.dirname(target), {recursive:true});
  fs.mkdirSync(target);
  for (const name of [marketplace, 'LICENSE', 'SECURITY.md']) {
    const out = path.join(target, name);
    fs.mkdirSync(path.dirname(out), {recursive:true});
    fs.copyFileSync(path.join(repo, name), out);
  }
  let bytes = 0;
  for (const name of files) {
    const dest = path.join(root, name);
    fs.mkdirSync(path.dirname(dest), {recursive:true});
    let data = fs.readFileSync(path.join(source, name), 'utf8');
    if (/\.[mc]js$/.test(name)) {
      const result = await minify(data, {
        module: name.endsWith('.mjs'), toplevel: true, ecma: 2022,
        compress: { passes: 2 }, mangle: true,
      });
      assert.ok(result.code);
      data = result.code + '\n';
    } else if (name.endsWith('.json') && name !== 'hooks/hooks.json') {
      const value = JSON.parse(data);
      if (name.endsWith('package.json')) {
        delete value.scripts;
        delete value.devDependencies;
      }
      data = JSON.stringify(value) + '\n';
    }
    fs.writeFileSync(dest, data);
    bytes += Buffer.byteLength(data);
  }
  // The unmodified 0.6.0 plugin directory contained 282,873 bytes.
  assert.ok(bytes * 2 <= 282873, 'Runtime package exceeds half of the 0.6.0 baseline');
  console.log(JSON.stringify({version:plugin.version, files:files.length, bytes, target}));
}

build().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
