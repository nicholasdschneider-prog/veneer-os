import type Database from 'better-sqlite3';
import type { HudCallView, HudCardHit, HudNotes, HudSegment } from './contract.js';

export interface HudCallRow {
  id: string; user_id: number; project_id: string; contact_id: string | null; to_name: string; to_phone: string;
  disclosure: HudCallView['disclosure']; transcribe: number; state: HudCallView['state']; end_reason: string | null; transcription: HudCallView['transcription'];
  parent_sid: string | null; child_sid: string | null; stream_token_hash: string | null; stream_token_expires_ms: number | null;
  created_ms: number; connected_ms: number | null; ended_ms: number | null;
  notes_state: HudCallView['notesState']; notes_path: string | null; notes_json: string | null; notes_conversation_id: string | null; notes_error: string | null;
}

export const hudCall = (db: Database.Database, id: string) => db.prepare('SELECT * FROM hud_calls WHERE id=?').get(id) as HudCallRow | undefined;

export function hudCallView(db: Database.Database, row: HudCallRow): HudCallView {
  const project = db.prepare('SELECT name FROM projects WHERE id=?').get(row.project_id) as { name: string } | undefined;
  return {
    id: row.id, projectId: row.project_id, projectName: project?.name ?? '', contactId: row.contact_id, toName: row.to_name, toPhone: row.to_phone,
    disclosure: row.disclosure, transcribe: row.transcribe === 1, state: row.state, endReason: row.end_reason, transcription: row.transcription,
    createdMs: row.created_ms, connectedMs: row.connected_ms, endedMs: row.ended_ms,
    notesState: row.notes_state, notesPath: row.notes_path, notes: row.notes_json ? (JSON.parse(row.notes_json) as HudNotes) : null, notesError: row.notes_error,
  };
}

export const hudSegments = (db: Database.Database, callId: string, after = 0) =>
  db.prepare('SELECT seq,speaker,start_ms AS startMs,end_ms AS endMs,text FROM hud_call_segments WHERE call_id=? AND seq>? ORDER BY seq').all(callId, after) as HudSegment[];
export const hudCardHits = (db: Database.Database, callId: string) =>
  db.prepare('SELECT seq,card_id AS cardId,term,at_ms AS atMs FROM hud_card_hits WHERE call_id=? ORDER BY seq').all(callId) as HudCardHit[];
