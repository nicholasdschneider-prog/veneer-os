import { z } from 'zod';

/** Nick's Personal Live Stage (docs/live-stage.md). web/src/lib/stageTypes.ts mirrors the view types. */

export interface StageImage {
  /** As James or the document gave it: an https URL, or a path in the project's out folder. */
  url: string;
  /** What the browser loads: the https URL, or /api/stage/asset/... ; null when the file is missing or not allowed. */
  src: string | null;
  caption: string | null;
  supplier: string | null;
  price: string | null;
}
export interface StageTable { columns: string[]; rows: string[][] }
export interface StageDocument {
  /** Tab label, e.g. "Spec" or "factory-shortlist". */
  name: string;
  /** Absolute path of the file it came from; null for spec_markdown James sent. */
  path: string | null;
  markdown: string;
  /** Prefix for images inside the markdown: append encodeURIComponent(src). Null when the thread has no project folder. */
  image_base: string | null;
}
export interface StageBrief {
  thread_id: string;
  title: string;
  workspace: string | null;
  folder: string | null;
  status: string | null;
  open_decision: string | null;
  images: StageImage[];
  table: StageTable | null;
  /** Inline markdown, one catch or open question each. */
  catches: string[];
  documents: StageDocument[];
  auto_load_from_thread: boolean;
  updated_at: string;
}
export type StageLayout = 'auto' | 'bullets' | 'side-by-side' | 'image' | 'quote' | 'table';
/** A focused card: only what James sent for it, nothing from the thread. */
export interface StageFocus {
  thread_id: string;
  title: string | null;
  /** Where this card is in a series, e.g. "2 of 6". */
  section_label: string | null;
  status: string | null;
  open_decision: string | null;
  layout?: StageLayout;
  table?: StageTable | null;
  /** Presentation markdown, including normalized HTML. */
  body: string | null;
  images: StageImage[];
  updated_at: string;
}
export interface StageView {
  ok: true;
  /** Rises on every change. */
  revision: number;
  updated_at: string | null;
  live_activity: { text: string; at: string } | null;
  /** Always null on the stage. Full research has a separate endpoint. */
  brief: null;
  /** Set while a focused card is up: it is then everything the page gets. */
  focus: StageFocus | null;
}
export interface BriefView { ok: true; brief: StageBrief }

/** WebSocket frame on /ws, sent to the owner's sockets only. It carries no content; the page reads GET /api/stage again. */
export interface StageFrame { kind: 'stage_updated'; revision: number; thread_id: string | null }

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) => text(max).nullable().optional();
const cell = z.union([z.string().max(2_000), z.number(), z.boolean(), z.null()]);

/** POST /api/james/stage. An omitted field keeps its value; null clears a presentation field. */
export const StageUpdateBody = z.object({
  /** Required the first time and to switch projects; omitted, the update applies to the project on the stage. */
  thread_id: z.string().trim().min(8).max(100).optional(),
  title: optionalText(200),
  status: optionalText(1_000),
  open_decision: optionalText(1_000),
  live_activity: optionalText(300),
  /** full also writes project brief fields. The TV always gets a presentation. */
  view: z.enum(['focus', 'full']).optional(),
  layout: z.enum(['auto', 'bullets', 'side-by-side', 'image', 'quote', 'table']).nullable().optional(),
  format: z.enum(['markdown', 'html']).optional(),
  html: optionalText(20_000),
  body: optionalText(20_000),
  section_label: optionalText(60),
  images: z.array(z.object({
    url: z.string().trim().min(1).max(4_096),
    caption: optionalText(300),
    supplier: optionalText(200),
    price: optionalText(100),
  }).strict()).max(60).nullable().optional(),
  table: z.object({
    columns: z.array(text(200).min(1)).min(1).max(12),
    /** Each row is a list of cells in column order, or an object keyed by column name. */
    rows: z.array(z.union([z.array(cell).max(12), z.record(z.string(), cell)])).max(100),
  }).strict().nullable().optional(),
  catches: z.array(text(1_000).min(1)).max(40).nullable().optional(),
  spec_markdown: z.string().max(200_000).nullable().optional(),
  /** True (the default for a new brief) fills every field James has not set from the thread, its files and its decisions. */
  auto_load_from_thread: z.boolean().optional(),
}).strict();
export type StageUpdate = z.infer<typeof StageUpdateBody>;
