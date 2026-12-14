export type Semantic = ReturnType<typeof import('./contract.cjs').validateSemantic>
export type Workspace = ReturnType<typeof import('./workspace.cjs').workspaceSnapshot>
export type Identity = ReturnType<typeof import('./transcript.cjs').transcriptIdentity>
export type Change = ReturnType<typeof import('./policy.cjs').parseChange> & {id:number}
export type Spawn = typeof import('node:child_process').spawnSync
export interface Profile {
  every?:number
  adaptive?:boolean
  localOnly?:boolean
  summaryModel?:string
  timeoutMs?:number
}
export interface Env extends Partial<Record<
  'PLUGIN_DATA'|'PLUGIN_ROOT'|'CODEX_HOME'|'CODEX_THREAD_ID'|'PATH'|'Path'|'PATHEXT'|
  'SystemRoot'|'WINDIR'|'COMSPEC'|'HOME'|'USERPROFILE'|'APPDATA'|'LOCALAPPDATA'|'TEMP'|'TMP'|'TMPDIR'|
  'LANG'|'LC_ALL'|'HOMEDRIVE'|'HOMEPATH'|
  'CONTEXT_CHECKPOINT_DATA_DIR'|'CONTEXT_CHECKPOINT_HOOK_ACTIVE'|'CONTEXT_CHECKPOINT_CODEX_BIN'|
  'CONTEXT_CHECKPOINT_MAX_DELTA_BYTES'|'CONTEXT_CHECKPOINT_RETENTION_GENERATIONS'|
  'CONTEXT_CHECKPOINT_SIDECAR_MODEL'|'CONTEXT_CHECKPOINT_SIDECAR_EVERY'|
  'CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES'|'CONTEXT_CHECKPOINT_SIDECAR_TIMEOUT_MS',string>> {
  astraProfile?:Profile
}
export interface HookInput {
  session_id:string
  agent_id?:string|null
  cwd:string
  transcript_path:string
  hook_event_name:string
  trigger?:string
  source?:string
  turn_id:string
  model?:string
}
export interface Context {
  workspace:Workspace
  base:string
  sessionDir:string
  current:string
  markdown:string
  meta:string
  lock:string
  history:string
  recovery:string
}
export interface HookContext extends Context {threadId:string;deltas:string}
export interface Anchor {path:string;offset:number;source_identity?:Identity;generation?:number}
export interface Coverage {path:string|null;end_offset:number;source_identity?:Identity}
export interface Delta extends Coverage {
  status:string
  bytes:number
  start_offset:number
  source_bytes?:number
  stored_bytes?:number
  semantic_gap?:boolean
  delta_path?:string|null
  sha256?:string|null
  mode?:string
}
export interface State {
  session_id:string
  generation:number
  semantic_generation:number
  completed_generations?:number
  pending_turn_id?:string|null
  manual_semantic_anchor?:Anchor
  cursor?:Anchor
  last_recovery_delivery?:{generation:number;status:string}
}
export interface Summary {
  status:string
  error?:string
  semantic?:Semantic
  reason?:string
  duration_ms?:number
  usage?:unknown
}
export interface Checkpoint {
  schema_version?:number
  created_at?:string
  completed_at?:string
  completion_source?:string
  model?:string|null
  session_id:string
  agent_id?:string|null
  generation:number
  semantic_generation:number
  thread_id:string
  turn_id?:string
  trigger?:string
  workspace_before:Workspace
  transcript_delta:Delta
  semantic:Semantic
  semantic_transcript?:Coverage|null
  semantic_snapshot?:Coverage
  postcompact_transcript?:Coverage|null
  semantic_source:string
  sidecar?:Summary
  status:string
  recovery_state?:string
  event_cursor?:number
  last_note_at?:number
  pending_signal?:boolean
  retry?:{cursor:number;after:number;corrected:boolean}
}
export interface Delivery {hookSpecificOutput:{hookEventName:string;additionalContext:string}}
export interface Dependencies {
  spawnSync:Spawn
  runSidecar:typeof import('./sidecar.cjs').runSidecar
  emitHookOutput?:(payload:Delivery)=>void
}
export interface Request {
  checkpoint:Checkpoint
  ctx:HookContext
  env:Env
  deps:Dependencies
  meta:State
}
export interface ChatRequest {
  delta:Delta
  start:number
  previous:Semantic|null
  ctx:HookContext
  env:Env
  changes?:Change[]
  codex:string|null
  spawn:Spawn
  validate:typeof import('./contract.cjs').validateSemantic
}
export interface Projection {
  masked_data_urls:number
  masked_binary_payloads:number
  deduplicated_payloads:number
  large_payloads:Map<string,Set<string>>
}
export type Chunk = {generation:number;path:string;sha256:string}
export type Backlog = {complete:true;paths:string[];deltas:Chunk[];bytes:number;reset:boolean;reason?:never;generation?:never} |
  {complete:false;reason:string;generation:number}
