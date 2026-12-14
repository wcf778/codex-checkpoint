'use strict';
const schema = require('../schemas/event.schema.json');
/** @typedef {Record<keyof typeof schema.properties,string>} Change */
/** @param {unknown} value @returns {Change} */
function parseChange(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('event object required');
  const data = /** @type {Record<string,unknown>} */ (value);
  if (Object.keys(data).some(k=>!Object.hasOwn(schema.properties,k))) throw Error('unknown event key');
  for (const [name,rule] of Object.entries(schema.properties)) {
    const text = data[name];
    if (typeof text !== 'string' || /[\r\n\0\u2028\u2029]/u.test(text) ||
       ('enum' in rule ? !rule.enum.includes(text) : Array.from(text).length>rule.maxLength) ||
       (['fact','version'].includes(name) && !text.trim())) throw Error('invalid event '+name);
  }
  if (data.status==='verified' && !String(data.evidence).trim()) throw Error('verified events require evidence');
  if (data.kind==='decision' && !String(data.reason).trim()) throw Error('decision requires reason');
  return /** @type {Change} */ (Object.fromEntries(schema.required.map(k=>[k,data[k]])));
}

/** @param {string} text */
function isCorrection(text) {
  return /纠正|改为|撤销|不再|禁止|必须|仅限|冻结|换版|更正|不要|改用|切换?到|以.+为准/.test(text) ||
    /\b(?:instead|must|freeze|supersedes?|correction|switch to|replace .+ with)\b|^\s*(?:please\s+)?correct\s+(?:the|my|this|that)\b/i.test(text);
}

/** @param {number} completed @param {number} age @param {Change[]} events @param {string[]} users */
function decide(completed,age,events,users) {
  if (!completed) return 'first';
  const intent = users.filter(s=>s.trim() && !/^(?:进度|状态|继续|status|progress|continue)[？?。！!\s]*$/i.test(s.trim()));
  if (intent.some(isCorrection)) return 'correction';
  if (events.some(e=>['goal','constraint','correction','version','freeze','decision','validation'].includes(e.kind))) return 'change';
  if (age>=2 && events.some(e=>['phase','failure'].includes(e.kind))) return 'phase';
  if (age>=3 && (intent.length || events.some(e=>e.kind!=='poll'))) return 'age';
  return null;
}
module.exports = { parseChange, decide, schema };
