'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {schema, keys} = require('../hooks/contract.cjs');
const root = path.resolve(__dirname, '..');
const repo = path.resolve(root, '../..');
const load = p => fs.readFileSync(path.join(root,p),'utf8');
const skill = load('skills/context-checkpoint/SKILL.md');
const policy = load('skills/context-checkpoint/agents/openai.yaml');
const plugin = JSON.parse(load('.codex-plugin/plugin.json'));
assert.equal(typeof plugin.version, 'string');
assert.match(plugin.version, /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/);
for (const dir of ['', 'integrations/context-mode/']) {
  const pkg = JSON.parse(load(dir+'package.json'));
  const lock = JSON.parse(load(dir+'package-lock.json'));
  for (const entry of [pkg, lock, lock.packages['']]) {
    assert.equal(entry.version, plugin.version, (dir || 'plugin')+' version mismatch');
  }
}
// The MCP client must take its version from the checked adapter package.
const adapter = load('integrations/context-mode/evidence.mjs');
assert.match(adapter, /import manifest from ['"]\.\/package\.json['"]/);
assert.match(adapter, /new Client\(\{[^}]*\bversion:\s*manifest\.version\b/);
assert.ok(/^---\r?\nname: context-checkpoint\r?\ndescription: .+\r?\n---/u.test(skill));
assert.match(policy,/allow_implicit_invocation: false/);
assert.ok(plugin.interface.defaultPrompt[0].includes('$'+plugin.name));
assert.deepEqual([...schema.required].sort(),Object.keys(schema.properties).sort());
assert.equal(keys.length,7);
for (const k of keys.filter(k=>k!=='next_actions')) assert.equal(schema.properties[k].$ref,'#/$defs/items');
assert.equal(schema.additionalProperties,false);
for (const dir of ['hooks','scripts','bench','tests','integrations/context-mode']) {
  for (const file of fs.readdirSync(path.join(root,dir)).filter(f=>/\.[cm]js$/.test(f))) {
    const r=spawnSync(process.execPath,['--check',path.join(root,dir,file)],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
  }
}
const list = spawnSync('git',['ls-files','-z'],{cwd:repo,encoding:'utf8'});
assert.equal(list.status,0);
for (const file of list.stdout.split('\0').filter(Boolean)) {
  if (/(^|\/)(AGENTS(\.override)?|CLAUDE|GEMINI|SKILL|copilot-instructions)\.md$/i.test(file)) {
    assert.equal(file,'plugins/context-checkpoint/skills/context-checkpoint/SKILL.md','add a regression check instead of a new instruction file');
  }
}
assert.ok(Buffer.byteLength(policy)<=100, 'keep only explicit invocation policy');
assert.ok(!plugin.interface.longDescription);
assert.ok(!fs.existsSync(path.join(root,'examples/codex-config.toml')));
assert.match(skill,/refresh --schema/);
assert.doesNotMatch(skill,/SIDECAR_|semantic_generation|max(?:imum)? \d+|\d+ characters|ctx_index/);
for(const lang of ['README.md','README.zh-CN.md']) {
  const text=fs.readFileSync(path.join(repo,lang),'utf8');
  assert.doesNotMatch(text,/examples\/codex-config\.toml/);
}
assert.ok(Buffer.byteLength(skill.replace(/\r\n/g,'\n')) <= 256,'Agent entry exceeds the measured minimal variant');
const runner=path.join(root,'hooks/context-checkpoint.cjs');
const r=spawnSync(process.execPath,[runner,'refresh','--schema'],{encoding:'utf8'});
assert.equal(r.status,0,r.stderr);
assert.deepEqual(JSON.parse(r.stdout).schema,schema);
assert.equal(path.resolve(root,'skills/context-checkpoint','../../hooks/context-checkpoint.cjs'),runner);
for (const p of list.stdout.split('\0').filter(Boolean)) {
  if (/^(?:\.github\/instructions\/|\.cursor\/rules\/)|\/(?:prompts|instructions)\/.*\.md$|(?:^|\/)\.cursorrules$/i.test(p))
    assert.fail('Unexpected agent prose: '+p);
}
