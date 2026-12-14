'use strict';
const schema = require('../schemas/semantic-checkpoint.schema.json');
/** @typedef {Exclude<keyof typeof schema.properties,'goal'>} Section */
/** @typedef {{goal:string} & Record<Section,string[]>} Semantic */
const keys = /** @type {Section[]} */ (schema.required.filter(k => k !== 'goal'));
const total = 2000;

/** @param {unknown} text @param {string} label @param {number} limit @returns {asserts text is string} */
function line(text, label, limit) {
  if (typeof text !== 'string' || !/\S/.test(text)) throw new Error(label + ' must be non-empty and contain a non-whitespace character');
  if (/[\r\n\u2028\u2029\0]/.test(text)) throw new Error(label + ' must be single-line');
  if (Array.from(text).length > limit) throw new Error(label + ' exceeds ' + limit + ' characters');
}

/** @param {unknown} input @returns {Semantic} */
function validateSemantic(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('semantic checkpoint must be an object');
  const obj = /** @type {Record<string,unknown>} */ (input);
  const extra = Object.keys(obj).filter(k => !schema.required.includes(k));
  if (extra.length) throw new Error('unsupported semantic keys: ' + extra.join(', '));
  line(obj.goal, 'goal', schema.properties.goal.maxLength);
  const result = /** @type {Semantic} */ ({goal:obj.goal});
  let count = Array.from(obj.goal).length;
  for (const key of keys) {
    const arr = obj[key];
    const rule = key === 'next_actions' ? schema.properties.next_actions : schema.$defs.items;
    if ('minItems' in rule && typeof rule.minItems === 'number' && (!Array.isArray(arr) || arr.length < rule.minItems)) {
      throw new Error(key + ' must be an array with at least ' + rule.minItems + ' item');
    }
    if (!Array.isArray(arr) || arr.length > rule.maxItems) throw new Error(key + ' must be an array with at most ' + rule.maxItems + ' items');
    for (const item of arr) line(item, key + ' items', rule.items.maxLength);
    result[key] = [...new Set(arr)];
    for (const item of result[key]) count += Array.from(item).length;
  }
  if (count > total) throw new Error('semantic payload exceeds ' + total + ' characters');
  return result;
}
module.exports = { keys, schema, total, validateSemantic };
