'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { parseChange, decide } = require('./policy.cjs');
const { evidence } = require('./astra.cjs');

function open(ctx) {
  const { DatabaseSync } = require('node:sqlite');
  const file = path.join(ctx.sessionDir,'events.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, digest TEXT, name TEXT, body TEXT, anchor TEXT)');
  return db;
}

function record(ctx,value,anchor) {
  const event = parseChange(value);
  const db = open(ctx);
  try {
    const body = JSON.stringify(event);
    const digest = createHash('sha256').update(body).digest('hex');
    const last = db.prepare('SELECT id,digest,anchor FROM events WHERE name=? ORDER BY id DESC LIMIT 1').get(event.kind);
    if (last?.digest === digest && JSON.parse(last.anchor).source_identity.ino === anchor.source_identity.ino && JSON.parse(last.anchor).source_identity.birthtime_ms === anchor.source_identity.birthtime_ms && JSON.parse(last.anchor).offset <= anchor.offset) {
      return {id:last.id, duplicate:true};
    }
    const result = db.prepare('INSERT INTO events (digest,name,body,anchor) VALUES(?,?,?,?)')
      .run(digest,event.kind,body,JSON.stringify(anchor));
    return {id:result.lastInsertRowid, duplicate:false};
  } finally { db.close(); }
}

function history(ctx,delta,valid) {
  if (!fs.existsSync(path.join(ctx.sessionDir,'events.sqlite'))) return [];
  const db = open(ctx);
  try {
    const stat = fs.statSync(delta.path);
    const changes = [];
    const query = db.prepare('SELECT id,body,anchor FROM events WHERE name != ? ORDER BY id DESC');
    for (const row of query.iterate('poll')) {
      const anchor = JSON.parse(row.anchor);
      if (anchor.offset > delta.end_offset || !valid(delta.path, stat, anchor)) continue;
      changes.push({id:row.id, project:path.basename(ctx.workspace.root), ...parseChange(JSON.parse(row.body))});
    }
    return changes.reverse();
  } finally { db.close(); }
}

function plan(ctx,checkpoint,meta,valid) {
  const delta = checkpoint.transcript_delta;
  const changes = history(ctx,delta,valid);
  const cursor = checkpoint.event_cursor || 0;
  const pending = changes.filter(e=>e.id>cursor);
  const fresh = evidence(delta.path,delta.start_offset,delta.end_offset);
  const users = fresh.records.filter(r=>r.role==='user').map(r=>r.text);
  const completed = meta.completed_generations || 0;
  const age = completed+1-(checkpoint.last_note_at || 0);
  const retry = checkpoint.retry;
  const unseen = retry ? pending.filter(e=>e.id>retry.cursor) : pending;
  const signal = decide(completed,age,unseen,users);
  const urgent = signal==='change' || signal==='correction';
  const reason = retry && !urgent
    ? (completed+1 >= retry.after ? 'retry' : null)
    : signal || (checkpoint.pending_signal && age>=3 ? 'age' : null);
  const revision = changes.findLast(e=>['version','correction'].includes(e.kind))?.id || 0;
  const relevant = changes.filter(e=>e.id>=revision || e.kind==='constraint');
  const constraints = relevant.filter(e=>e.kind==='constraint').slice(-8);
  const selected = [...new Set([...constraints,...relevant.slice(-12)])].sort((a,b)=>a.id-b.id);
  return {reason, cursor:changes.at(-1)?.id || cursor, changes:selected,
    pending:checkpoint.pending_signal || users.some(s=>!/^\s*(进度|状态|继续|progress|status|continue)[?？\s]*$/i.test(s)) || pending.length>0,
    corrected:retry?.corrected || reason==='correction' || pending.some(e=>['correction','version','goal'].includes(e.kind))};
}

module.exports={record,history,plan};
