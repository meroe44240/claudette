/**
 * Transcriptions Google Meet des RDV (toutes les heures).
 *
 * Pour chaque RDV d'agenda déjà synchronisé (entretien candidat, RDV client, présentation),
 * terminé depuis 15 min :
 *  1. document attaché à l'événement par Google (« Notes by Gemini », « Notes par Gemini »,
 *     « Transcript »…), lu avec le jeton de la personne, puis des autres membres invités ;
 *  2. sinon, document du Drive de la personne créé pendant la réunion ou dans les 3 h,
 *     dont le titre reprend celui de l'événement (Google range chaque réunion dans
 *     un dossier à son nom, à la racine du Drive, plus dans « Meet Recordings »).
 * Trouvé : une activité TRANSCRIPT (source GOOGLE_DOCS) sur le même candidat ou client,
 * avec un court résumé puis le texte complet, et le RDV passe en transcriptStatus FOUND.
 * Rien au bout de 24 h : le RDV passe en transcriptStatus NONE (« sans transcription »).
 *
 * Pas de doublon : une seule transcription par événement Google (googleEventId) et par
 * document (googleDocId), même si le RDV est dans plusieurs agendas.
 *
 * Les réunions Humanup Notes (note_calls) restées sans transcript 24 h après leur fin
 * passent en UNRECORDED (« sans transcription »).
 */

import prisma from '../../lib/db.js';
import { RDV_KINDS, meetingKindOf, meetingEnd } from '../meetings/meeting-kind.js';

const WAIT_AFTER_END_MS = 15 * 60 * 1000;
export const GIVE_UP_MS = 24 * 3600 * 1000;
const DEFAULT_LOOKBACK_MS = 7 * 86400 * 1000;
const DRIVE_WINDOW_BEFORE_MS = 30 * 60 * 1000;
const DRIVE_WINDOW_AFTER_MS = 3 * 3600 * 1000;
const MAX_TEXT = 150_000;
const PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000';
const INTERNAL_DOMAINS = ['humanup.io'];
const GOOGLE_DOC = 'application/vnd.google-apps.document';

type Meta = Record<string, any>;

interface MeetingRow {
  id: string;
  userId: string | null;
  entiteType: string | null;
  entiteId: string | null;
  createdAt: Date;
  metadata: unknown;
}

export interface FoundDoc {
  id: string;
  title: string;
  kind: 'transcript' | 'gemini_notes';
  via: 'event_attachment' | 'drive_search';
  readerUserId: string;
}

export interface MeetTranscriptReport {
  dryRun: boolean;
  checked: number;
  found: Array<{ eventId: string; summary: string; docTitle: string; via: string; userIds: string[] }>;
  none: Array<{ eventId: string; summary: string; reason: string; userIds: string[] }>;
  waiting: number;
  alreadyLinked: number;
  noteCallsClosed: number;
  errors: string[];
}

// ─── Titres ──────────────────────────────────────────

/** Titres que Google donne aux notes Gemini et aux transcriptions Meet (FR / EN). */
const DOC_TITLE = /(notes?\s+(by|par|de|from)\s+gemini|transcript|transcription)/i;

export function docKindOf(title: string): 'transcript' | 'gemini_notes' | null {
  if (!DOC_TITLE.test(title)) return null;
  return /gemini/i.test(title) ? 'gemini_notes' : 'transcript';
}

export const normaliseTitle = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Réunion sans titre : Google nomme le document « Réunion commencée à … » / « Meeting started at … ». */
const UNTITLED = /^(reunion commencee a|meeting started at)\b/;

/**
 * Le document du Drive correspond-il à l'événement ? Son titre commence par le titre
 * de l'événement (Google écrit « <titre> - AAAA/MM/JJ HH:MM fuseau - Notes … »).
 * Un document « Réunion commencée à … » n'est retenu que si son dossier porte le code Meet
 * de la réunion (Google le nomme « abc-defg-hij - AAAA/MM/JJ HH:MM fuseau »).
 */
export function pickDriveDoc(
  eventSummary: string,
  files: Array<{ id: string; name: string; folder?: string | null }>,
  meetCode?: string | null,
): { id: string; name: string } | null {
  const docs = files.filter((f) => docKindOf(f.name));
  const target = normaliseTitle(eventSummary);
  if (target.length >= 4) {
    const strong = docs.filter((f) => normaliseTitle(f.name).startsWith(target));
    if (strong.length) return preferTranscript(strong);
  }
  if (!meetCode) return null;
  const code = normaliseTitle(meetCode);
  const untitled = docs.filter((f) => UNTITLED.test(normaliseTitle(f.name)) && normaliseTitle(f.folder || '').includes(code));
  return untitled.length ? preferTranscript(untitled) : null;
}

/** La transcription complète passe avant les notes Gemini. */
function preferTranscript<T extends { name?: string; title?: string }>(list: T[]): T {
  return list.find((d) => docKindOf(d.name ?? d.title ?? '') === 'transcript') ?? list[0];
}

// ─── Google ──────────────────────────────────────────

async function gget(token: string, url: string): Promise<{ status: number; data: any }> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

const docIdFromUrl = (url: string) => url.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1] ?? null;

async function fromEventAttachment(token: string, eventId: string): Promise<{ id: string; title: string } | null> {
  const { status, data } = await gget(token, `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}?fields=attachments`);
  if (status !== 200) return null;
  const docs: Array<{ id: string; title: string }> = (data.attachments || [])
    .filter((a: any) => (a.mimeType ? a.mimeType === GOOGLE_DOC : /docs\.google\.com\/document/.test(a.fileUrl || '')) && docKindOf(a.title || ''))
    .map((a: any) => ({ id: a.fileId || docIdFromUrl(a.fileUrl || ''), title: String(a.title || '') }))
    .filter((d: any) => d.id);
  return docs.length ? preferTranscript(docs) : null;
}

async function fromDrive(token: string, summary: string, meetCode: string | null, start: Date, end: Date): Promise<{ id: string; title: string } | null> {
  const from = new Date(start.getTime() - DRIVE_WINDOW_BEFORE_MS).toISOString();
  const to = new Date(end.getTime() + DRIVE_WINDOW_AFTER_MS).toISOString();
  const q = `mimeType='${GOOGLE_DOC}' and trashed=false and createdTime >= '${from}' and createdTime <= '${to}'`
    + ` and (name contains 'Gemini' or name contains 'Transcript' or name contains 'Transcription')`;
  const params = new URLSearchParams({ q, fields: 'files(id,name,parents)', pageSize: '50', orderBy: 'createdTime' });
  const { status, data } = await gget(token, `https://www.googleapis.com/drive/v3/files?${params}`);
  if (status !== 200) return null;
  const files: Array<{ id: string; name: string; folder?: string | null; parents?: string[] }> = data.files || [];
  // Nom du dossier, utile seulement pour les réunions sans titre.
  for (const f of files) {
    if (!UNTITLED.test(normaliseTitle(f.name)) || !f.parents?.[0]) continue;
    const p = await gget(token, `https://www.googleapis.com/drive/v3/files/${f.parents[0]}?fields=name`);
    f.folder = p.status === 200 ? String(p.data.name || '') : null;
  }
  const doc = pickDriveDoc(summary, files, meetCode);
  return doc ? { id: doc.id, title: doc.name } : null;
}

async function exportText(token: string, docId: string): Promise<string | null> {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${docId}/export?mimeType=text/plain`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  return (await res.text()).replace(/^﻿/, '').trim();
}

// ─── Résumé ──────────────────────────────────────────

async function summarise(userId: string, title: string, text: string): Promise<string | null> {
  try {
    const { callClaude } = await import('../../services/claudeAI.js');
    const res = await callClaude({
      feature: 'meet_transcript_summary',
      preferAnthropic: true,
      userId,
      systemPrompt: 'You summarise recruitment meeting transcripts for a recruiting firm (Humanup). '
        + 'Write 3 to 5 plain sentences in English: who met, about which role or need, what was said, agreed next steps. '
        + 'No headings, no bullet points, no opinion. Reply ONLY with JSON: {"summary":"..."}',
      userPrompt: `Meeting: ${title}\n\n${text.slice(0, 40_000)}`,
      maxTokens: 600,
      temperature: 0.1,
    });
    const s = typeof res.content?.summary === 'string' ? res.content.summary.trim() : '';
    return s || null;
  } catch (err) {
    console.warn('[MeetTranscripts] Résumé impossible :', err instanceof Error ? err.message.slice(0, 160) : err);
    return null;
  }
}

// ─── Synchro ─────────────────────────────────────────

const eventKey = (meta: Meta) => (meta.googleEventId ? String(meta.googleEventId) : meta.meetCode && meta.startTime ? `${meta.meetCode}|${meta.startTime}` : null);

/** Membres Humanup invités au RDV (pour lire le document avec leur accès). */
async function internalUserIds(meta: Meta): Promise<string[]> {
  const emails = (Array.isArray(meta.attendees) ? meta.attendees : [])
    .map((a: any) => String((typeof a === 'string' ? a : a?.email) || '').toLowerCase())
    .filter((e: string) => INTERNAL_DOMAINS.includes(e.split('@')[1] || ''));
  if (!emails.length) return [];
  const users = await prisma.user.findMany({ where: { email: { in: emails, mode: 'insensitive' }, status: 'ACTIVE' }, select: { id: true } });
  return users.map((u) => u.id);
}

async function existingTranscript(googleEventId: string | null, docId?: string) {
  const OR: any[] = [];
  if (googleEventId) OR.push({ metadata: { path: ['googleEventId'], equals: googleEventId } });
  if (docId) OR.push({ metadata: { path: ['googleDocId'], equals: docId } });
  if (!OR.length) return null;
  return prisma.activite.findFirst({ where: { type: 'TRANSCRIPT', source: 'GOOGLE_DOCS', OR }, select: { id: true, metadata: true } });
}

async function markMeetings(rows: MeetingRow[], patch: Meta): Promise<void> {
  for (const r of rows) {
    const fresh = await prisma.activite.findUnique({ where: { id: r.id }, select: { metadata: true } });
    await prisma.activite.update({ where: { id: r.id }, data: { metadata: { ...((fresh?.metadata as Meta) || {}), ...patch } } });
  }
}

/** retryNone : relit aussi les RDV déjà marqués « sans transcription » (après une reconnexion Google). */
export interface SyncOptions { since?: Date; until?: Date; dryRun?: boolean; retryNone?: boolean }

let running = false;

export async function syncMeetTranscripts(opts: SyncOptions = {}): Promise<MeetTranscriptReport> {
  const report: MeetTranscriptReport = { dryRun: !!opts.dryRun, checked: 0, found: [], none: [], waiting: 0, alreadyLinked: 0, noteCallsClosed: 0, errors: [] };
  if (running) {
    report.errors.push('already running');
    return report;
  }
  running = true;
  try {
    await runSync(opts, report);
    report.noteCallsClosed = await closeUntranscribedNoteCalls(!!opts.dryRun);
  } finally {
    running = false;
  }
  return report;
}

async function runSync(opts: SyncOptions, report: MeetTranscriptReport): Promise<void> {
  const now = Date.now();
  const since = opts.since ?? new Date(now - DEFAULT_LOOKBACK_MS);
  const until = Math.min(opts.until?.getTime() ?? now, now - WAIT_AFTER_END_MS);

  const rows: MeetingRow[] = await prisma.activite.findMany({
    where: { type: 'MEETING', source: 'CALENDAR', createdAt: { gte: new Date(since.getTime() - 60 * 86400 * 1000) } },
    select: { id: true, userId: true, entiteType: true, entiteId: true, createdAt: true, metadata: true },
    orderBy: { createdAt: 'asc' },
  });

  const groups = new Map<string, MeetingRow[]>();
  for (const r of rows) {
    const meta = (r.metadata as Meta) || {};
    if (!RDV_KINDS.includes(meetingKindOf(r)) || meta.rdvStatut === 'ANNULE' || !r.userId) continue;
    if (meta.transcriptStatus === 'FOUND' || (meta.transcriptStatus === 'NONE' && !opts.retryNone)) continue;
    const start = meta.startTime ? new Date(meta.startTime) : null;
    const end = meetingEnd(r);
    if (!start || !end || start.getTime() < since.getTime() || end.getTime() > until) continue;
    const key = eventKey(meta);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) || []), r]);
  }

  const { getGoogleAccessToken } = await import('../integrations/google-auth.service.js');
  const tokens = new Map<string, string | null>();
  const tokenOf = async (userId: string) => {
    if (!tokens.has(userId)) tokens.set(userId, await getGoogleAccessToken(userId).catch(() => null));
    return tokens.get(userId) ?? null;
  };

  for (const [key, group] of groups) {
    report.checked++;
    try {
      await handleMeeting(key, group, tokenOf, report, !!opts.dryRun);
    } catch (err) {
      report.errors.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function handleMeeting(
  key: string,
  group: MeetingRow[],
  tokenOf: (userId: string) => Promise<string | null>,
  report: MeetTranscriptReport,
  dryRun: boolean,
): Promise<void> {
  const primary = group.find((g) => g.entiteId && g.entiteId !== PLACEHOLDER_ID) ?? group[0];
  const meta = (primary.metadata as Meta) || {};
  const googleEventId: string | null = meta.googleEventId ?? null;
  const summary = String(meta.summary || '');
  const start = new Date(meta.startTime);
  const end = meetingEnd(primary)!;
  const userIds = [...new Set(group.map((g) => g.userId!))];

  // Déjà rattachée (autre agenda, passage précédent) : on relie les RDV restants.
  const already = await existingTranscript(googleEventId);
  if (already) {
    report.alreadyLinked++;
    if (!dryRun) await markMeetings(group, { transcriptStatus: 'FOUND', transcriptActiviteId: already.id, googleDocId: (already.metadata as Meta)?.googleDocId });
    return;
  }

  // Lecteurs : les membres dont c'est l'agenda, puis les autres membres invités.
  const readers = [...userIds, ...(await internalUserIds(meta)).filter((id) => !userIds.includes(id))];
  let found: FoundDoc | null = null;
  let anyToken = false;
  for (const uid of readers) {
    const token = await tokenOf(uid);
    if (!token) continue;
    anyToken = true;
    const att = googleEventId ? await fromEventAttachment(token, googleEventId) : null;
    if (att) { found = { ...att, kind: docKindOf(att.title)!, via: 'event_attachment', readerUserId: uid }; break; }
  }
  if (!found) {
    for (const uid of readers) {
      const token = await tokenOf(uid);
      if (!token) continue;
      const doc = await fromDrive(token, summary, meta.meetCode ?? null, start, end);
      if (doc) { found = { ...doc, kind: docKindOf(doc.title)!, via: 'drive_search', readerUserId: uid }; break; }
    }
  }

  if (!found) {
    if (Date.now() - end.getTime() < GIVE_UP_MS) { report.waiting++; return; }
    const reason = anyToken ? 'no_document' : 'google_not_connected';
    report.none.push({ eventId: key, summary, reason, userIds });
    if (!dryRun) await markMeetings(group, { transcriptStatus: 'NONE', transcriptCheck: { at: new Date().toISOString(), reason } });
    return;
  }

  // Même document déjà rattaché à un autre événement (doublon d'agenda) : on relie.
  const sameDoc = await existingTranscript(null, found.id);
  if (sameDoc) {
    report.alreadyLinked++;
    if (!dryRun) await markMeetings(group, { transcriptStatus: 'FOUND', transcriptActiviteId: sameDoc.id, googleDocId: found.id });
    return;
  }

  report.found.push({ eventId: key, summary, docTitle: found.title, via: found.via, userIds });
  if (dryRun) return;

  const text = await exportText((await tokenOf(found.readerUserId))!, found.id);
  if (!text) {
    report.errors.push(`${key}: document ${found.id} illisible`);
    report.found.pop();
    return;
  }
  const resume = await summarise(primary.userId!, summary || found.title, text);
  const participants = (Array.isArray(meta.attendees) ? meta.attendees : []).map((a: any) =>
    typeof a === 'string' ? { email: a } : { email: a?.email, name: a?.name ?? a?.displayName ?? null, role: a?.role ?? null },
  );
  const contenu = `${resume ? `${resume}\n\n` : ''}--- ${found.kind === 'transcript' ? 'Transcript' : 'Gemini notes'} ---\n${text}`.slice(0, MAX_TEXT);
  const hasEntity = primary.entiteId && primary.entiteId !== PLACEHOLDER_ID;

  const created = await prisma.activite.create({
    data: {
      type: 'TRANSCRIPT',
      source: 'GOOGLE_DOCS',
      ...(hasEntity ? { entiteType: primary.entiteType as any, entiteId: primary.entiteId } : {}),
      userId: primary.userId,
      titre: found.title.slice(0, 255),
      contenu,
      metadata: {
        googleEventId,
        googleDocId: found.id,
        docUrl: `https://docs.google.com/document/d/${found.id}/edit`,
        docKind: found.kind,
        foundVia: found.via,
        meetCode: meta.meetCode ?? null,
        meetingStart: start.toISOString(),
        meetingEnd: end.toISOString(),
        meetingTitle: summary,
        meetingKind: meetingKindOf(primary),
        meetingActiviteIds: group.map((g) => g.id),
        participants,
        summary: resume,
        summaryPending: !resume,
        textTruncated: contenu.length >= MAX_TEXT,
      },
    },
  });
  await markMeetings(group, { transcriptStatus: 'FOUND', transcriptActiviteId: created.id, googleDocId: found.id });
}

// ─── Humanup Notes ───────────────────────────────────

/** Réunions Notes jamais enregistrées (bot absent ou refusé), 24 h après leur fin : « sans transcription ». */
export async function closeUntranscribedNoteCalls(dryRun = false): Promise<number> {
  const where = {
    status: { in: ['SCHEDULED', 'JOINING'] },
    endAt: { lt: new Date(Date.now() - GIVE_UP_MS) },
  };
  if (dryRun) return prisma.noteCall.count({ where });
  const calls = await prisma.noteCall.findMany({ where, select: { id: true, error: true } });
  for (const c of calls) {
    await prisma.noteCall.update({
      where: { id: c.id },
      data: { status: 'UNRECORDED', recallBotId: null, error: `Sans transcription${c.error ? ` (${c.error.slice(0, 300)})` : ''}` },
    });
  }
  return calls.length;
}

/** Résumés manquants (IA indisponible au moment de l'import) : complétés aux passages suivants. */
export async function fillMissingSummaries(limit = 20): Promise<number> {
  const rows = await prisma.activite.findMany({
    where: { type: 'TRANSCRIPT', source: 'GOOGLE_DOCS', metadata: { path: ['summaryPending'], equals: true } },
    select: { id: true, userId: true, titre: true, contenu: true, metadata: true },
    take: limit,
  });
  let n = 0;
  for (const r of rows) {
    if (!r.userId || !r.contenu) continue;
    const resume = await summarise(r.userId, r.titre || '', r.contenu);
    if (!resume) break;
    await prisma.activite.update({
      where: { id: r.id },
      data: { contenu: `${resume}\n\n${r.contenu}`.slice(0, MAX_TEXT), metadata: { ...((r.metadata as Meta) || {}), summary: resume, summaryPending: false } },
    });
    n++;
  }
  return n;
}
