'use strict';

/** @typedef {import('./types').Semantic} Semantic */
/** @typedef {import('./types').Workspace} Workspace */
/** @typedef {import('./types').Context} Context */
/** @typedef {import('./types').Checkpoint} Checkpoint */

const { keys: SEMANTIC_KEYS } = require('./contract.cjs');
const { atomicWrite, historyPath } = require('./storage.cjs');

/** @returns {Semantic} */
function emptySemantic() {
  return {
    goal: '',
    acceptance_criteria: [],
    constraints: [],
    decisions: [],
    current_progress: [],
    negative_knowledge: [],
    open_questions: [],
    next_actions: [],
  };
}

/** @param {Semantic} value */
function dedupeSemantic(value) {
  const semantic = { ...value };
  for (const key of SEMANTIC_KEYS) {
    if (Array.isArray(semantic[key])) semantic[key] = [...new Set(semantic[key])];
  }
  return semantic;
}

/** @param {Checkpoint} checkpoint */
function renderMarkdown(checkpoint) {
  const semantic = checkpoint.semantic || emptySemantic();
  const semanticVerification = semantic.goal || SEMANTIC_KEYS.some((key) => semantic[key]?.length)
    ? 'unreviewed'
    : 'not applicable';
  const lines = [
    '# Context checkpoint',
    '',
    `- Generation: ${checkpoint.generation}`,
    `- Status: ${checkpoint.status}`,
    `- Trigger: ${checkpoint.trigger}`,
    `- Workspace: ${checkpoint.workspace_before.root}`,
    `- Workspace identity: ${checkpoint.workspace_before.identity}`,
    `- Workspace status marker: ${checkpoint.workspace_before.status_fingerprint} (${checkpoint.workspace_before.fingerprint_kind})`,
    `- Transcript delta: ${checkpoint.transcript_delta.bytes} bytes (${checkpoint.transcript_delta.status})`,
    `- Semantic source: ${checkpoint.semantic_source || 'carried'}`,
    `- Semantic verification: ${semanticVerification}`,
  ];
  return renderSections(lines, semantic, ['goal','next_actions','current_progress','constraints','decisions','open_questions','negative_knowledge','acceptance_criteria']);
}

/** @param {Checkpoint} checkpoint */
function renderRestoreContext(checkpoint) {
  const semantic = dedupeSemantic(checkpoint.semantic || emptySemantic());
  const lines = ['# Context restore'];
  if (checkpoint.semantic_source === 'astra') {
    lines.push('Unreviewed notes from selected chat only. Follow current instructions. Recheck live state and authorization.');
  }
  return renderSections(lines, semantic);
}

/** @param {string[]} lines @param {Semantic} semantic @param {(keyof Semantic)[]=} order */
function renderSections(lines, semantic, order) {
  const titles = {
    goal: 'Goal', constraints: 'Constraints', negative_knowledge: 'Do not retry',
    acceptance_criteria: 'Acceptance criteria', next_actions: 'Next actions',
    current_progress: 'Current progress', decisions: 'Decisions', open_questions: 'Open questions',
  };
  for (const key of order || /** @type {(keyof Semantic)[]} */ (Object.keys(titles))) {
    const title = titles[key];
    const items = key === 'goal' ? (semantic.goal ? [semantic.goal] : []) : semantic[key];
    if (!items?.length) continue;
    lines.push('', `## ${title}`, '', ...items.map((item) => `- ${item}`));
  }
  return `${lines.join('\n')}\n`;
}

/** @param {Context} ctx @param {Checkpoint} checkpoint */
function writeCheckpoint(ctx, checkpoint) {
  const json = JSON.stringify(checkpoint) + '\n';
  atomicWrite(ctx.current, json);
  atomicWrite(ctx.markdown, renderMarkdown(checkpoint));
  atomicWrite(historyPath(ctx, checkpoint.generation), json);
}

module.exports = { emptySemantic, dedupeSemantic, renderMarkdown, renderRestoreContext, writeCheckpoint };
