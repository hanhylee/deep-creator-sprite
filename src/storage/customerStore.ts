import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { AuthContext } from "../auth/tenants.ts";

/**
 * Durable-Object-Style Per-Tenant Isolated SQLite Storage.
 *
 * Each authenticated customer gets their own physically separate SQLite WAL database:
 *   data/tenants/<customerId>/state.sqlite (0600 permissions)
 * and their own isolated Pinecone namespace:
 *   cust:<customerId>
 *
 * Deterministic Privacy Guarantee:
 * Every CustomerStore instance requires a verified AuthContext and can ONLY open
 * that single customer's SQLite file. Customer B's data is never even mapped into
 * memory during Customer A's request.
 */

export type QuoteStatus =
  | "draft"
  | "proposed"
  | "countered"
  | "accepted"
  | "declined";

export type DeliverableStatus =
  | "pitched"
  | "brief_locked"
  | "producing"
  | "in_review"
  | "revision_requested"
  | "approved";

export const QUOTE_TRANSITIONS: Record<QuoteStatus, QuoteStatus[]> = {
  draft: ["proposed", "declined"],
  proposed: ["countered", "accepted", "declined"],
  countered: ["proposed", "accepted", "declined"],
  accepted: [],
  declined: ["proposed"],
};

export const DELIVERABLE_TRANSITIONS: Record<DeliverableStatus, DeliverableStatus[]> = {
  pitched: ["brief_locked"],
  brief_locked: ["producing"],
  producing: ["in_review", "brief_locked"],
  in_review: ["revision_requested", "approved"],
  revision_requested: ["producing", "brief_locked"],
  approved: [],
};

export const THREAD_TRANSITIONS: Record<"open" | "resolved", Array<"open" | "resolved">> = {
  open: ["resolved"],
  resolved: ["open"],
};

export interface TenantBrandProfile {
  customerId: string;
  brandName: string;
  brandUrl: string;
  productSummary: string;
  targetAudience: string;
  toneNotes: string;
  ndaLevel: "standard" | "strict_confidential";
  updatedAt: string;
}

export interface TenantThread {
  id: string;
  title: string;
  topicKind: "collab" | "negotiation" | "creative" | "social" | "general";
  status: "open" | "resolved";
  summary: string;
  createdAt: string;
  updatedAt: string;
}

export interface TenantMessage {
  id: string;
  threadId: string;
  role: "user" | "assistant";
  content: string;
  toolTraces: Array<{ name: string; summary: string }>;
  cards: Array<{ type: string; data: Record<string, unknown> }>;
  createdAt: string;
}

export interface TalkingPoint {
  id: string;
  category:
    | "verified_fact"
    | "hook_angle"
    | "red_line"
    | "commitment"
    | "open_question"
    | "visual_receipt";
  content: string;
  sourceThreadId: string;
  confidence: "confirmed" | "proposed";
  createdAt: string;
}

export interface ContractorQuote {
  id: string;
  threadId: string;
  title: string;
  deliverablesSummary: string;
  baseRateUsd: number;
  usageRightsUsd: number;
  rawFootageUsd: number;
  totalUsd: number;
  usageRightsTerm: string;
  revisionsIncluded: number;
  turnaroundHours: number;
  status: QuoteStatus;
  notes: string;
  updatedAt: string;
}

export interface TenantDeliverable {
  id: string;
  threadId: string;
  episodeSlug: string;
  title: string;
  status: DeliverableStatus;
  brollUrl: string;
  outfit: string;
  jobId?: string;
  durationSec?: number;
  lufs?: number;
  truePeak?: number;
  revisionNotes: string;
  updatedAt: string;
}

export interface InteractionLogEntry {
  id: string;
  threadId: string;
  eventType:
    | "message_received"
    | "reply_sent"
    | "talking_points_extracted"
    | "quote_updated"
    | "deliverable_updated"
    | "exa_research"
    | "pinecone_memory_sync";
  summary: string;
  createdAt: string;
}

function getTenantsRoot(): string {
  const dataRoot = path.resolve(
    process.env.DATA_ROOT || path.join(process.cwd(), "data"),
  );
  return path.join(dataRoot, "tenants");
}

const openDbs = new Map<string, Database>();

function validateCustomerId(customerId: string): string {
  if (!/^cust_[a-z0-9-]+_[a-f0-9]{8}$/.test(customerId)) {
    throw new Error(`Invalid customerId format: ${customerId}`);
  }
  return customerId;
}

export function getTenantDir(customerId: string): string {
  const safe = validateCustomerId(customerId);
  return path.join(getTenantsRoot(), safe);
}

export function getTenantMediaDir(customerId: string): string {
  return path.join(getTenantDir(customerId), "episodes");
}

export function getTenantPineconeNamespace(customerId: string): string {
  return `cust:${validateCustomerId(customerId)}`;
}

export class CustomerStore {
  public readonly customerId: string;
  public readonly pineconeNamespace: string;
  public readonly dbPath: string;
  private readonly db: Database;

  constructor(auth: AuthContext) {
    this.customerId = validateCustomerId(auth.customerId);
    this.pineconeNamespace = getTenantPineconeNamespace(this.customerId);
    const dir = getTenantDir(this.customerId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, "episodes"), { recursive: true, mode: 0o700 });
    this.dbPath = path.join(dir, "state.sqlite");

    let db = openDbs.get(this.dbPath);
    if (!db) {
      db = new Database(this.dbPath, { create: true });
      try {
        fs.chmodSync(this.dbPath, 0o600);
      } catch {}
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS brand_profile (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          brand_name TEXT NOT NULL,
          brand_url TEXT NOT NULL DEFAULT '',
          product_summary TEXT NOT NULL DEFAULT '',
          target_audience TEXT NOT NULL DEFAULT '',
          tone_notes TEXT NOT NULL DEFAULT '',
          nda_level TEXT NOT NULL DEFAULT 'standard',
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS threads (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          topic_kind TEXT NOT NULL DEFAULT 'collab',
          status TEXT NOT NULL DEFAULT 'open',
          summary TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          tool_traces_json TEXT NOT NULL DEFAULT '[]',
          cards_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS talking_points (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          content TEXT NOT NULL,
          source_thread_id TEXT NOT NULL DEFAULT '',
          confidence TEXT NOT NULL DEFAULT 'confirmed',
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quotes (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          title TEXT NOT NULL,
          deliverables_summary TEXT NOT NULL,
          base_rate_usd INTEGER NOT NULL,
          usage_rights_usd INTEGER NOT NULL DEFAULT 0,
          raw_footage_usd INTEGER NOT NULL DEFAULT 0,
          total_usd INTEGER NOT NULL,
          usage_rights_term TEXT NOT NULL,
          revisions_included INTEGER NOT NULL DEFAULT 1,
          turnaround_hours INTEGER NOT NULL DEFAULT 48,
          status TEXT NOT NULL DEFAULT 'proposed',
          notes TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS deliverables (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          episode_slug TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pitched',
          broll_url TEXT NOT NULL DEFAULT '',
          outfit TEXT NOT NULL DEFAULT '',
          job_id TEXT,
          duration_sec REAL,
          lufs REAL,
          true_peak REAL,
          revision_notes TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS interaction_log (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL DEFAULT '',
          event_type TEXT NOT NULL,
          summary TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      openDbs.set(this.dbPath, db);
    }
    this.db = db;

    // Seed brand_profile row if absent
    const exists = this.db.query("SELECT id FROM brand_profile WHERE id = 1").get();
    if (!exists) {
      this.db
        .query(
          "INSERT INTO brand_profile (id, brand_name, brand_url, updated_at) VALUES (1, ?, '', ?)",
        )
        .run(auth.brandName || "Partner Brand", new Date().toISOString());
    }
  }

  getBrandProfile(): TenantBrandProfile {
    const r = this.db
      .query(
        "SELECT brand_name, brand_url, product_summary, target_audience, tone_notes, nda_level, updated_at FROM brand_profile WHERE id = 1",
      )
      .get() as Record<string, string>;
    return {
      customerId: this.customerId,
      brandName: r.brand_name,
      brandUrl: r.brand_url,
      productSummary: r.product_summary,
      targetAudience: r.target_audience,
      toneNotes: r.tone_notes,
      ndaLevel:
        r.nda_level === "strict_confidential" ? "strict_confidential" : "standard",
      updatedAt: r.updated_at,
    };
  }

  updateBrandProfile(patch: Partial<Omit<TenantBrandProfile, "customerId" | "updatedAt">>): TenantBrandProfile {
    const cur = this.getBrandProfile();
    const now = new Date().toISOString();
    this.db
      .query(
        `UPDATE brand_profile
         SET brand_name = ?, brand_url = ?, product_summary = ?, target_audience = ?, tone_notes = ?, nda_level = ?, updated_at = ?
         WHERE id = 1`,
      )
      .run(
        patch.brandName ?? cur.brandName,
        patch.brandUrl ?? cur.brandUrl,
        patch.productSummary ?? cur.productSummary,
        patch.targetAudience ?? cur.targetAudience,
        patch.toneNotes ?? cur.toneNotes,
        patch.ndaLevel ?? cur.ndaLevel,
        now,
      );
    return this.getBrandProfile();
  }

  listThreads(): TenantThread[] {
    const rows = this.db
      .query(
        "SELECT id, title, topic_kind, status, summary, created_at, updated_at FROM threads ORDER BY updated_at DESC",
      )
      .all() as Array<Record<string, string>>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      topicKind: r.topic_kind as TenantThread["topicKind"],
      status: r.status as TenantThread["status"],
      summary: r.summary,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getThread(threadId: string): TenantThread | null {
    const r = this.db
      .query(
        "SELECT id, title, topic_kind, status, summary, created_at, updated_at FROM threads WHERE id = ?",
      )
      .get(threadId) as Record<string, string> | null;
    if (!r) return null;
    return {
      id: r.id,
      title: r.title,
      topicKind: r.topic_kind as TenantThread["topicKind"],
      status: r.status as TenantThread["status"],
      summary: r.summary,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  createThread(params: {
    title: string;
    topicKind?: TenantThread["topicKind"];
  }): TenantThread {
    const id = `thr_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    const kind = params.topicKind || "collab";
    this.db
      .query(
        "INSERT INTO threads (id, title, topic_kind, status, summary, created_at, updated_at) VALUES (?, ?, ?, 'open', '', ?, ?)",
      )
      .run(id, params.title.trim() || "New Thread", kind, now, now);
    return this.getThread(id)!;
  }

  updateThreadSummary(threadId: string, summary: string, title?: string): void {
    const now = new Date().toISOString();
    if (title) {
      this.db
        .query("UPDATE threads SET summary = ?, title = ?, updated_at = ? WHERE id = ?")
        .run(summary, title, now, threadId);
    } else {
      this.db
        .query("UPDATE threads SET summary = ?, updated_at = ? WHERE id = ?")
        .run(summary, now, threadId);
    }
  }

  transitionThreadStatus(threadId: string, nextStatus: "open" | "resolved"): TenantThread {
    const cur = this.getThread(threadId);
    if (!cur) throw new Error(`Thread not found: ${threadId}`);
    if (cur.status !== nextStatus && !THREAD_TRANSITIONS[cur.status].includes(nextStatus)) {
      throw new Error(`Illegal thread state transition: ${cur.status} -> ${nextStatus}`);
    }
    this.db
      .query("UPDATE threads SET status = ?, updated_at = ? WHERE id = ?")
      .run(nextStatus, new Date().toISOString(), threadId);
    return this.getThread(threadId)!;
  }

  deleteTalkingPoint(id: string): boolean {
    const res = this.db.query("DELETE FROM talking_points WHERE id = ?").run(id);
    return res.changes > 0;
  }

  getMessages(threadId: string, limit = 50): TenantMessage[] {
    const rows = this.db
      .query(
        "SELECT id, thread_id, role, content, tool_traces_json, cards_json, created_at FROM messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT ?",
      )
      .all(threadId, limit) as Array<Record<string, string>>;
    return rows.map((r) => ({
      id: r.id,
      threadId: r.thread_id,
      role: r.role as "user" | "assistant",
      content: r.content,
      toolTraces: JSON.parse(r.tool_traces_json || "[]"),
      cards: JSON.parse(r.cards_json || "[]"),
      createdAt: r.created_at,
    }));
  }

  appendMessage(params: {
    threadId: string;
    role: "user" | "assistant";
    content: string;
    toolTraces?: Array<{ name: string; summary: string }>;
    cards?: Array<{ type: string; data: Record<string, unknown> }>;
  }): TenantMessage {
    if (!this.getThread(params.threadId)) {
      throw new Error(`Thread not found in tenant store: ${params.threadId}`);
    }
    const id = `msg_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    this.db
      .query(
        "INSERT INTO messages (id, thread_id, role, content, tool_traces_json, cards_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        params.threadId,
        params.role,
        params.content,
        JSON.stringify(params.toolTraces ?? []),
        JSON.stringify(params.cards ?? []),
        now,
      );
    this.db
      .query("UPDATE threads SET updated_at = ? WHERE id = ?")
      .run(now, params.threadId);
    return {
      id,
      threadId: params.threadId,
      role: params.role,
      content: params.content,
      toolTraces: params.toolTraces ?? [],
      cards: params.cards ?? [],
      createdAt: now,
    };
  }

  listTalkingPoints(limit = 40): TalkingPoint[] {
    const rows = this.db
      .query(
        "SELECT id, category, content, source_thread_id, confidence, created_at FROM talking_points ORDER BY created_at DESC LIMIT ?",
      )
      .all(limit) as Array<Record<string, string>>;
    return rows.map((r) => ({
      id: r.id,
      category: r.category as TalkingPoint["category"],
      content: r.content,
      sourceThreadId: r.source_thread_id,
      confidence: r.confidence as TalkingPoint["confidence"],
      createdAt: r.created_at,
    }));
  }

  addTalkingPoints(
    points: Array<{
      category: TalkingPoint["category"];
      content: string;
      sourceThreadId: string;
      confidence?: "confirmed" | "proposed";
    }>,
  ): TalkingPoint[] {
    const existing = this.listTalkingPoints(100).map((p) =>
      p.content.toLowerCase().trim(),
    );
    const inserted: TalkingPoint[] = [];
    const now = new Date().toISOString();

    for (const pt of points) {
      const clean = pt.content.trim();
      if (!clean || existing.includes(clean.toLowerCase())) continue;
      const id = `tp_${crypto.randomBytes(5).toString("hex")}`;
      const conf = pt.confidence || "confirmed";
      this.db
        .query(
          "INSERT INTO talking_points (id, category, content, source_thread_id, confidence, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(id, pt.category, clean, pt.sourceThreadId, conf, now);
      existing.push(clean.toLowerCase());
      inserted.push({
        id,
        category: pt.category,
        content: clean,
        sourceThreadId: pt.sourceThreadId,
        confidence: conf,
        createdAt: now,
      });
    }
    return inserted;
  }

  listQuotes(): ContractorQuote[] {
    const rows = this.db
      .query("SELECT * FROM quotes ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      threadId: String(r.thread_id),
      title: String(r.title),
      deliverablesSummary: String(r.deliverables_summary),
      baseRateUsd: Number(r.base_rate_usd),
      usageRightsUsd: Number(r.usage_rights_usd),
      rawFootageUsd: Number(r.raw_footage_usd),
      totalUsd: Number(r.total_usd),
      usageRightsTerm: String(r.usage_rights_term),
      revisionsIncluded: Number(r.revisions_included),
      turnaroundHours: Number(r.turnaround_hours),
      status: String(r.status) as QuoteStatus,
      notes: String(r.notes),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertQuote(params: {
    id?: string;
    threadId: string;
    title: string;
    deliverablesSummary: string;
    baseRateUsd: number;
    usageRightsUsd?: number;
    rawFootageUsd?: number;
    usageRightsTerm?: string;
    revisionsIncluded?: number;
    turnaroundHours?: number;
    status?: QuoteStatus;
    notes?: string;
  }): ContractorQuote {
    const usage = params.usageRightsUsd ?? 0;
    const raw = params.rawFootageUsd ?? 0;
    const total = params.baseRateUsd + usage + raw;
    const now = new Date().toISOString();
    const id = params.id || `qt_${crypto.randomBytes(5).toString("hex")}`;
    const existing = this.listQuotes().find((q) => q.id === id);

    if (existing) {
      if (existing.status === "accepted") {
        throw new Error(
          `Quote ${id} is already accepted and locked — create a new addendum quote instead of modifying an accepted quote.`,
        );
      }
      const nextStatus = params.status ?? existing.status;
      if (
        nextStatus !== existing.status &&
        !QUOTE_TRANSITIONS[existing.status].includes(nextStatus)
      ) {
        throw new Error(
          `Illegal quote state transition: ${existing.status} -> ${nextStatus}`,
        );
      }
      this.db
        .query(
          `UPDATE quotes SET title=?, deliverables_summary=?, base_rate_usd=?, usage_rights_usd=?, raw_footage_usd=?, total_usd=?, usage_rights_term=?, revisions_included=?, turnaround_hours=?, status=?, notes=?, updated_at=? WHERE id=?`,
        )
        .run(
          params.title,
          params.deliverablesSummary,
          params.baseRateUsd,
          usage,
          raw,
          total,
          params.usageRightsTerm || existing.usageRightsTerm,
          params.revisionsIncluded ?? existing.revisionsIncluded,
          params.turnaroundHours ?? existing.turnaroundHours,
          nextStatus,
          params.notes ?? existing.notes,
          now,
          id,
        );
    } else {
      this.db
        .query(
          `INSERT INTO quotes (id, thread_id, title, deliverables_summary, base_rate_usd, usage_rights_usd, raw_footage_usd, total_usd, usage_rights_term, revisions_included, turnaround_hours, status, notes, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.threadId,
          params.title,
          params.deliverablesSummary,
          params.baseRateUsd,
          usage,
          raw,
          total,
          params.usageRightsTerm || "Organic only (30-day paid usage optional +$150)",
          params.revisionsIncluded ?? 1,
          params.turnaroundHours ?? 48,
          params.status || "proposed",
          params.notes || "",
          now,
        );
    }
    return this.listQuotes().find((q) => q.id === id)!;
  }

  transitionQuoteStatus(id: string, nextStatus: QuoteStatus, notes?: string): ContractorQuote {
    const existing = this.listQuotes().find((q) => q.id === id);
    if (!existing) throw new Error(`Quote not found: ${id}`);
    if (!QUOTE_TRANSITIONS[existing.status].includes(nextStatus)) {
      throw new Error(
        `Illegal quote state transition: ${existing.status} -> ${nextStatus}`,
      );
    }
    const now = new Date().toISOString();
    this.db
      .query("UPDATE quotes SET status = ?, notes = ?, updated_at = ? WHERE id = ?")
      .run(nextStatus, notes ?? existing.notes, now, id);
    this.logInteraction(existing.threadId, "quote_updated", `Quote ${id} -> ${nextStatus}`);
    return this.listQuotes().find((q) => q.id === id)!;
  }

  listDeliverables(): TenantDeliverable[] {
    const rows = this.db
      .query("SELECT * FROM deliverables ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      threadId: String(r.thread_id),
      episodeSlug: String(r.episode_slug),
      title: String(r.title),
      status: String(r.status) as DeliverableStatus,
      brollUrl: String(r.broll_url || ""),
      outfit: String(r.outfit || ""),
      jobId: r.job_id ? String(r.job_id) : undefined,
      durationSec: r.duration_sec !== null ? Number(r.duration_sec) : undefined,
      lufs: r.lufs !== null ? Number(r.lufs) : undefined,
      truePeak: r.true_peak !== null ? Number(r.true_peak) : undefined,
      revisionNotes: String(r.revision_notes || ""),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertDeliverable(params: {
    id?: string;
    threadId: string;
    episodeSlug: string;
    title: string;
    status?: DeliverableStatus;
    brollUrl?: string;
    outfit?: string;
    jobId?: string;
    durationSec?: number;
    lufs?: number;
    truePeak?: number;
    revisionNotes?: string;
  }): TenantDeliverable {
    const now = new Date().toISOString();
    const id = params.id || `del_${crypto.randomBytes(5).toString("hex")}`;
    const existing = this.listDeliverables().find((d) => d.id === id || d.episodeSlug === params.episodeSlug);
    if (existing) {
      const nextStatus = params.status ?? existing.status;
      if (
        nextStatus !== existing.status &&
        !DELIVERABLE_TRANSITIONS[existing.status].includes(nextStatus)
      ) {
        throw new Error(
          `Illegal deliverable state transition: ${existing.status} -> ${nextStatus}`,
        );
      }
      this.db
        .query(
          `UPDATE deliverables SET title=?, status=?, broll_url=?, outfit=?, job_id=?, duration_sec=?, lufs=?, true_peak=?, revision_notes=?, updated_at=? WHERE id=?`,
        )
        .run(
          params.title ?? existing.title,
          nextStatus,
          params.brollUrl ?? existing.brollUrl,
          params.outfit ?? existing.outfit,
          params.jobId ?? existing.jobId ?? null,
          params.durationSec ?? existing.durationSec ?? null,
          params.lufs ?? existing.lufs ?? null,
          params.truePeak ?? existing.truePeak ?? null,
          params.revisionNotes ?? existing.revisionNotes,
          now,
          existing.id,
        );
      return this.listDeliverables().find((d) => d.id === existing.id)!;
    }

    this.db
      .query(
        `INSERT INTO deliverables (id, thread_id, episode_slug, title, status, broll_url, outfit, job_id, duration_sec, lufs, true_peak, revision_notes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.threadId,
        params.episodeSlug,
        params.title,
        params.status || "pitched",
        params.brollUrl || "",
        params.outfit || "",
        params.jobId ?? null,
        params.durationSec ?? null,
        params.lufs ?? null,
        params.truePeak ?? null,
        params.revisionNotes || "",
        now,
      );
    return this.listDeliverables().find((d) => d.id === id)!;
  }

  transitionDeliverableStatus(
    id: string,
    nextStatus: DeliverableStatus,
    revisionNotes?: string,
  ): TenantDeliverable {
    const existing = this.listDeliverables().find((d) => d.id === id);
    if (!existing) throw new Error(`Deliverable not found: ${id}`);
    if (!DELIVERABLE_TRANSITIONS[existing.status].includes(nextStatus)) {
      throw new Error(
        `Illegal deliverable state transition: ${existing.status} -> ${nextStatus}`,
      );
    }
    const now = new Date().toISOString();
    this.db
      .query("UPDATE deliverables SET status = ?, revision_notes = ?, updated_at = ? WHERE id = ?")
      .run(nextStatus, revisionNotes ?? existing.revisionNotes, now, id);
    this.logInteraction(
      existing.threadId,
      "deliverable_updated",
      `Deliverable ${existing.episodeSlug} -> ${nextStatus}`,
    );
    return this.listDeliverables().find((d) => d.id === id)!;
  }

  logInteraction(
    threadId: string,
    eventType: InteractionLogEntry["eventType"],
    summary: string,
  ): InteractionLogEntry {
    const id = `log_${crypto.randomBytes(5).toString("hex")}`;
    const now = new Date().toISOString();
    this.db
      .query(
        "INSERT INTO interaction_log (id, thread_id, event_type, summary, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, threadId, eventType, summary, now);
    return { id, threadId, eventType, summary, createdAt: now };
  }

  listInteractions(limit = 40): InteractionLogEntry[] {
    const rows = this.db
      .query(
        "SELECT id, thread_id, event_type, summary, created_at FROM interaction_log ORDER BY created_at DESC LIMIT ?",
      )
      .all(limit) as Array<Record<string, string>>;
    return rows.map((r) => ({
      id: r.id,
      threadId: r.thread_id,
      eventType: r.event_type as InteractionLogEntry["eventType"],
      summary: r.summary,
      createdAt: r.created_at,
    }));
  }
}

export function openCustomerStore(auth: AuthContext): CustomerStore {
  return new CustomerStore(auth);
}
