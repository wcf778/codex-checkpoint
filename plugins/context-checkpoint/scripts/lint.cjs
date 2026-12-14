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
