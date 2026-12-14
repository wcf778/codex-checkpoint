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
  db.exec(`CREATE INDEX IF NOT EXISTS events_kind ON events(name, id);
           CREATE INDEX IF NOT EXISTS events_changes ON events(id) WHERE name <> 'poll'`);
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

// Read newest first. The explicit events command may exhaust this iterator.
// The planner stops once its refresh window is full or a revision supersedes older work.
function* rows(ctx, delta, valid, after, through = Number.MAX_SAFE_INTEGER, constraintsOnly = false) {
  if (after >= through || !fs.existsSync(path.join(ctx.sessionDir,'events.sqlite'))) return;
  const db = open(ctx);
  try {
    const stat = fs.statSync(delta.path);
    const filter = constraintsOnly ? "name = 'constraint'" : "name <> 'poll'";
    const query = db.prepare(`SELECT id,body,anchor FROM events
      WHERE ${filter} AND id > ? AND id <= ? ORDER BY id DESC`);
    for (const row of query.iterate(after,through)) {
      const anchor = JSON.parse(row.anchor);
      if (anchor.offset > delta.end_offset || !valid(delta.path,stat,anchor)) continue;
      yield {id:row.id, ...parseChange(JSON.parse(row.body))};
    }
  } finally { db.close(); }
}

function history(ctx,delta,valid) {
  // A checkout basename is a local display label, not the task's project identity.
  const project = path.basename(ctx.workspace.root);
  return Array.from(rows(ctx,delta,valid,0), event => ({...event,project})).reverse();
}

function refreshWindow(ctx,delta,valid,pending,cursor) {
  // Equivalent to the newest 12 relevant records plus the newest 8 constraints.
  // A revision excludes older decisions, but earlier constraints still apply.
  const selected = [];
  let constraints = 0;
  function* recent() {
    yield* pending;
    yield* rows(ctx,delta,valid,0,cursor);
  }
  for (const event of recent()) {
    selected.push(event);
    if (event.kind==='constraint') constraints++;
    if (selected.length===12 || ['version','correction'].includes(event.kind)) break;
  }
  if (selected.length && (selected.length<12 || constraints<8)) {
    const before = selected.at(-1).id - 1;
    for (const event of rows(ctx,delta,valid,0,before,true)) {
      selected.push(event);
      constraints++;
      if (selected.length>=12 && constraints>=8) break;
    }
  }
  return selected.reverse();
}

function plan(ctx,checkpoint,meta,valid) {
  const delta = checkpoint.transcript_delta;
  const cursor = checkpoint.event_cursor || 0;
  const pending = Array.from(rows(ctx,delta,valid,cursor));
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
  const changes = reason ? refreshWindow(ctx,delta,valid,pending,cursor) : [];
  return {reason, cursor:pending[0]?.id || cursor, changes,
    pending:checkpoint.pending_signal || users.some(s=>!/^\s*(进度|状态|继续|progress|status|continue)[?？\s]*$/i.test(s)) || pending.length>0,
    corrected:retry?.corrected || reason==='correction' || pending.some(e=>['correction','version','goal'].includes(e.kind))};
}

module.exports={record,history,plan};
