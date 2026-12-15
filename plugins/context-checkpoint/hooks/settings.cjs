'use strict';

/** @typedef {import('./types').Profile} Profile */
/** @typedef {import('./types').Env} Env */
/** @typedef {import('./types').HookInput} HookInput */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { executableOnPath } = require('./storage.cjs');

const DEFAULT_MODEL = 'gpt-6.3-astra';
const DEFAULT_TIMEOUT = 90000;
const fields = new Set(['mode','roots','every','strategy','fallback','model','summaryModel','timeoutMs']);

function sqlite() {
  try {
    const { DatabaseSync, StatementSync } = require('node:sqlite');
    if (typeof DatabaseSync === 'function' && typeof StatementSync?.prototype.iterate === 'function') return DatabaseSync;
  } catch {}
  throw Error('Adaptive summaries and record/events require node:sqlite. Use Node.js 24.15+ with SQLite or set strategy to fixed.');
}

/** @param {Env} env */
function configPath(env) {
  return path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'context-checkpoint.json');
}

/** @param {Env} env */
function configuration(env) {
  const file = configPath(env);
  if (!fs.existsSync(file)) return;
  let config;
  try { config = JSON.parse(fs.readFileSync(file,'utf8')); }
  catch { throw Error('invalid context-checkpoint.json: expected a readable JSON object'); }
  return validateConfig(config);
}

/** @param {{mode:string,roots:string[],every:number,strategy?:string,fallback?:string,model?:string,summaryModel?:string,timeoutMs?:number}} config */
function validateConfig(config) {
  /** @param {string} reason */
  const invalid = (reason) => new Error('invalid context-checkpoint.json: '+reason);
  if (config?.mode !== 'astra') throw invalid('mode must be astra');
  for (const key of Object.keys(config)) if (!fields.has(key)) throw invalid('unknown field '+key);
  if (!Array.isArray(config.roots) || !config.roots.length ||
      !config.roots.every(r => typeof r==='string' && path.isAbsolute(r) && !r.includes('\0'))) {
    throw invalid('roots must contain absolute project paths');
  }
  if (!Number.isSafeInteger(config.every) || config.every<1) throw invalid('every must be a positive integer');
  if (config.strategy!==undefined && !['fixed','adaptive'].includes(config.strategy)) throw invalid('strategy must be fixed or adaptive');
  if (config.fallback!==undefined && config.fallback!=='local') throw invalid('fallback must be local or omitted');
  if (config.model!==undefined && config.summaryModel!==undefined && config.model!==config.summaryModel) {
    throw invalid('model and summaryModel disagree');
  }
  const model = config.model===undefined ? config.summaryModel : config.model;
  if (model!==undefined && (typeof model!=='string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(model))) {
    throw invalid('invalid model ID (1-64 characters, start with a letter or digit, then letters, digits, . _ : -)');
  }
  // The host stops PreCompact after 180 s. Reserve time to commit local state.
  if (config.timeoutMs!==undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs<1 || config.timeoutMs>150000)) {
    throw invalid('timeoutMs must be an integer from 1 to 150000');
  }
  return {...config,summaryModel:model};
}

// Only the user-level configuration can opt a workspace into paid work.
/** @param {Partial<HookInput>} input @param {Env} env @returns {Profile|null|undefined} */
function profile(input, env, cli = false) {
  const config = configuration(env);
  if (!config) return undefined;
  if (input.agent_id || !input.cwd || (!cli && (!input.session_id || !input.transcript_path))) return null;
  const cwd = fs.realpathSync(input.cwd);
  if (!config.roots.some(root => {
    if (!fs.existsSync(root)) return false;
    const rel = path.relative(fs.realpathSync(root), cwd);
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  })) return config.fallback==='local' ? {localOnly:true} : null;
  /** @type {Profile} */
  const settings = {every:config.every};
  if (config.summaryModel) settings.summaryModel = config.summaryModel;
  if (config.timeoutMs) settings.timeoutMs = config.timeoutMs;
  if (config.strategy==='adaptive') {
    sqlite();
    settings.adaptive = true;
  }
  return settings;
}

/** @param {Env} env */
function doctor(env) {
  const errors = [];
  const node = process.versions.node;
  if (Number(node.split('.')[0])<18) errors.push('Install Node.js 18 or newer');
  let sqliteAvailable = false;
  try { sqlite(); sqliteAvailable=true; } catch {}
  const nodeOnPath = Boolean(executableOnPath('node',env));
  if (!nodeOnPath) errors.push('Add node to PATH for command hooks');
  const codex = env.CONTEXT_CHECKPOINT_CODEX_BIN || executableOnPath('codex',env);
  let hasCodex = false;
  if (codex) {
    try {
      fs.accessSync(codex, fs.constants.X_OK);
      hasCodex = fs.statSync(codex).isFile();
    } catch {}
  }
  let scope = 'invalid';
  try {
    const config = configuration(env);
    const active = profile({cwd:process.cwd()},env,true);
    scope = !config ? 'default' : !active ? 'excluded' : active.localOnly ? 'local' : active.adaptive ? 'adaptive' : 'fixed';
    if (config?.strategy==='adaptive' && !sqliteAvailable) sqlite();
    if (config && !hasCodex) errors.push('Add codex to PATH for automatic summaries');
    if (config?.roots.some(root=>!fs.statSync(root,{throwIfNoEntry:false})?.isDirectory())) errors.push('Check missing or non-directory roots');
  } catch (error) { errors.push(error instanceof Error ? error.message : 'configuration error'); }
  const hooks = /** @type {const} */ (['PreCompact','PostCompact','SessionStart','UserPromptSubmit']);
  try {
    const manifest = require('./hooks.json').hooks;
    if (!hooks.every(name=>manifest[name]?.[0]?.hooks?.[0]?.command)) errors.push('Missing hook command');
  } catch { errors.push('Cannot load hooks.json'); }
  return {ok:!errors.length,node,nodeOnPath,codex:hasCodex,sqlite:sqliteAvailable,
    pluginRoot:Boolean(env.PLUGIN_ROOT),pluginData:Boolean(env.PLUGIN_DATA),scope,errors};
}

module.exports = { profile, doctor, sqlite, configPath, validateConfig, DEFAULT_MODEL, DEFAULT_TIMEOUT };
