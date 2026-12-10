/**
 * Envois de CV par e-mail : détection, classement et comptage.
 *
 * Sources lues dans les e-mails ENVOYÉS du recruteur :
 *  - CV en pièce jointe (un envoi par CV joint) ;
 *  - lien vers un CV : profil anonyme Mini-Clay (« Son CV complet est ici »),
 *    ou profil présenté au client avec un lien (repéré par la synchro Gmail).
 * Un e-mail sans CV joint ni lien vers un CV ne compte pas.
 *
 * Chaque envoi est classé (voir cv-send.ts) : soumission client, push ou à confirmer,
 * et compte une fois par candidat (ou lien de CV) et par société. Le résultat, le candidat,
 * la société et le décompte sont enregistrés sur l'activité (metadata.cvSend).
 *
 * Deux temps : analyse (lecture seule, sert au mode test) puis écriture.
 */

import { Prisma } from '@prisma/client';
import prisma from '../../lib/db.js';
import { matchEmail } from './gmail.service.js';
import { isPersonalEmail } from './allo.service.js';
import {
  type CvSendResult, resultFromRecipient, bestResult, isCvAttachment, nameFromCvFilename,
  nameSplits, sameName, miniClayCvLinks, countKey,
} from './cv-send.js';

const PLACEHOLDER = '00000000-0000-0000-0000-000000000000';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const STAGE_ORDER = ['SOURCING', 'CONTACTE', 'ENTRETIEN_1', 'ENVOYE_CLIENT', 'ENTRETIEN_CLIENT', 'PROCESS', 'OFFRE', 'PLACE'];

// ─── Lecture Gmail ──────────────────────────────────

export interface SentMail {
  id: string;
  to: string[];
  toRaw: string[];
  subject: string;
  date: Date;
  attachments: string[];
  body: string;
}

const emailOf = (raw: string) => (raw.match(/<([^>]+)>/)?.[1] || raw).trim().toLowerCase().replace(/^'+|'+$/g, '');

function splitAddresses(header: string): string[] {
  // Les virgules à l'intérieur des guillemets (« "CUVILLIER, Maxence" ») ne séparent pas.
  return (header.match(/(?:"[^"]*"|[^,])+/g) || []).map((s) => s.trim()).filter(Boolean);
}

function readParts(part: any, acc: { files: string[]; plain: string[]; html: string[] }) {
  if (!part) return;
  if (part.filename && part.filename.trim()) acc.files.push(part.filename.trim());
  else if (part.body?.data) {
    const txt = Buffer.from(String(part.body.data), 'base64url').toString('utf-8');
    if (part.mimeType === 'text/plain') acc.plain.push(txt);
    else if (part.mimeType === 'text/html') acc.html.push(txt);
  }
  for (const p of part.parts || []) readParts(p, acc);
}

async function gmailJson(token: string, path: string): Promise<any> {
  const r = await fetch(`${GMAIL}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`Gmail ${r.status}`);
  return r.json();
}

/** E-mails envoyés correspondant à la recherche Gmail, lus en entier. */
export async function fetchSent(token: string, query: string, max = 200): Promise<SentMail[]> {
  const ids: string[] = [];
  let pageToken = '';
  do {
    const d = await gmailJson(token, `/messages?maxResults=100&q=${encodeURIComponent(query)}${pageToken ? `&pageToken=${pageToken}` : ''}`);
    ids.push(...(d.messages || []).map((m: any) => m.id));
    pageToken = d.nextPageToken || '';
  } while (pageToken && ids.length < max);

  const out: SentMail[] = [];
  for (let i = 0; i < ids.length; i += 8) {
    await Promise.all(ids.slice(i, i + 8).map(async (id) => {
      try {
        const d = await gmailJson(token, `/messages/${id}?format=full`);
        const h: Record<string, string> = {};
        for (const x of d.payload?.headers || []) h[x.name.toLowerCase()] = x.value;
        const acc = { files: [] as string[], plain: [] as string[], html: [] as string[] };
        readParts(d.payload, acc);
        const body = acc.plain.join('\n') || acc.html.join('\n').replace(/<a [^>]*href="([^"]+)"[^>]*>/gi, ' $1 ').replace(/<[^>]+>/g, ' ');
        const toRaw = splitAddresses(h['to'] || '');
        out.push({
          id,
          toRaw,
          to: toRaw.map(emailOf),
          subject: h['subject'] || '',
          date: d.internalDate ? new Date(Number(d.internalDate)) : new Date(h['date'] || Date.now()),
          attachments: acc.files.filter((f) => /\.(pdf|docx?|odt)$/i.test(f)),
          body,
        });
      } catch (e) {
        console.warn(`[CvSend] lecture ${id} impossible:`, e instanceof Error ? e.message : e);
      }
    }));
  }
  return out.sort((a, b) => a.date.getTime() - b.date.getTime());
}

// ─── Destinataires ──────────────────────────────────

interface Recipient {
  email: string;
  raw: string;
  domain: string;
  clientId: string | null;
  statut: string | null;
  entrepriseId: string | null;
  entrepriseNom: string | null;
  result: CvSendResult;
}

async function findEntrepriseByDomain(domain: string): Promise<{ id: string; nom: string } | null> {
  const base = domain.replace(/^www\./, '').toLowerCase();
  if (!base || base.split('.')[0].length < 3) return null;
  return prisma.entreprise.findFirst({
    where: { OR: [{ domaine: { contains: base, mode: 'insensitive' } }, { siteWeb: { contains: base, mode: 'insensitive' } }] },
    select: { id: true, nom: true },
  });
}

/** Destinataires professionnels externes (adresses perso et internes ignorées), avec leur classement. */
async function resolveRecipients(mail: SentMail): Promise<Recipient[]> {
  const out: Recipient[] = [];
  for (let i = 0; i < mail.to.length; i++) {
    const email = mail.to[i];
    if (!email || !email.includes('@') || email.endsWith('@humanup.io') || isPersonalEmail(email)) continue;
    const domain = email.split('@')[1].replace(/^www\./, '');
    const m = await matchEmail(email);
    if (m?.type === 'CLIENT') {
      const c = await prisma.client.findUnique({
        where: { id: m.id },
        select: { id: true, statutClient: true, entrepriseId: true, entreprise: { select: { nom: true } } },
      });
      if (c) {
        out.push({ email, raw: mail.toRaw[i] || email, domain, clientId: c.id, statut: c.statutClient, entrepriseId: c.entrepriseId, entrepriseNom: c.entreprise?.nom ?? null, result: resultFromRecipient(c.statutClient, true) });
        continue;
      }
    }
    if (m?.type === 'CANDIDAT') continue; // e-mail à un candidat : pas un envoi client
    const e = await findEntrepriseByDomain(domain);
    out.push({ email, raw: mail.toRaw[i] || email, domain, clientId: null, statut: null, entrepriseId: e?.id ?? null, entrepriseNom: e?.nom ?? null, result: resultFromRecipient(null, !!e) });
  }
  return out;
}

/** Destinataires regroupés par société (un envoi compte une fois par société). */
function groupBySociete(recips: Recipient[]): Array<{ societe: string; best: Recipient; result: CvSendResult }> {
  const groups = new Map<string, Recipient[]>();
  for (const r of recips) {
    const k = r.entrepriseId ?? r.domain;
    groups.set(k, [...(groups.get(k) || []), r]);
  }
  return Array.from(groups.entries()).map(([societe, rs]) => {
    const result = bestResult(rs.map((r) => r.result));
    return { societe, result, best: rs.find((r) => r.result === result) || rs[0] };
  });
}

// ─── Candidat ───────────────────────────────────────

type CandidatRef = { id: string; prenom: string | null; nom: string };

/** Candidats dont le prénom et le nom correspondent exactement au nom lu dans le fichier. */
async function findCandidatsByName(name: string, entrepriseId: string | null): Promise<CandidatRef[]> {
  const splits = nameSplits(name);
  if (!splits.length) return [];
  const tokens = Array.from(new Set(name.split(/\s+/).filter((t) => t.length >= 2)));
  const pool = await prisma.candidat.findMany({
    where: { OR: tokens.map((t) => ({ nom: { contains: t, mode: 'insensitive' as const } })) },
    select: { id: true, prenom: true, nom: true },
    take: 200,
  });
  const hits = pool.filter((c) => splits.some((s) => sameName(c.prenom, s.prenom) && sameName(c.nom, s.nom)));
  if (hits.length <= 1 || !entrepriseId) return hits;
  const linked = await prisma.candidature.findMany({
    where: { candidatId: { in: hits.map((c) => c.id) }, mandat: { entrepriseId } },
    select: { candidatId: true },
  });
  const ids = new Set(linked.map((l) => l.candidatId));
  const filtered = hits.filter((c) => ids.has(c.id));
  return filtered.length ? filtered : hits;
}

// ─── Analyse (lecture seule) ────────────────────────

export interface PlannedSend {
  messageId: string;
  key: string;            // clé d'idempotence (message + pièce ou lien)
  sentAt: Date;
  subject: string;
  via: 'attachment' | 'mini_clay' | 'link';
  result: CvSendResult;
  reason?: string;
  fileName?: string;
  cvLink?: string;
  candidateName?: string;
  candidat?: CandidatRef | null;
  createCandidat?: boolean;   // à créer depuis le CV joint
  recipient: Recipient;
  societe: string;            // entreprise ou domaine
  countKey: string;
  counted: boolean;
}

async function alreadyCounted(userKey: string, seenInRun: Set<string>): Promise<boolean> {
  if (seenInRun.has(userKey)) return true;
  const found = await prisma.activite.findFirst({
    where: {
      AND: [
        { metadata: { path: ['cvSend', 'countKey'], equals: userKey } },
        { metadata: { path: ['cvSend', 'counted'], equals: true } },
      ],
    },
    select: { id: true },
  });
  return !!found;
}

async function alreadyRecorded(key: string): Promise<boolean> {
  const f = await prisma.activite.findFirst({ where: { metadata: { path: ['cvSend', 'key'], equals: key } }, select: { id: true } });
  return !!f;
}

/** Envois de CV contenus dans un e-mail envoyé. Rien n'est écrit. */
export async function analyseMail(mail: SentMail, seenInRun = new Set<string>()): Promise<PlannedSend[]> {
  const cvFiles = mail.attachments.filter(isCvAttachment);
  const links = cvFiles.length ? [] : miniClayCvLinks(`${mail.body}`);
  if (!cvFiles.length && !links.length) return [];

  const recips = await resolveRecipients(mail);
  if (!recips.length) return [];
  const groups = groupBySociete(recips);
  const plans: PlannedSend[] = [];

  for (const g of groups) {
    const items = cvFiles.length
      ? cvFiles.map((f) => ({ fileName: f, cvLink: undefined as string | undefined }))
      : links.map((l) => ({ fileName: undefined as string | undefined, cvLink: l }));
    for (const it of items) {
      const key = `${mail.id}:${(it.fileName || it.cvLink || '').toLowerCase()}:${g.societe}`;
      if (await alreadyRecorded(key)) continue;
      let result = g.result;
      let reason: string | undefined;
      let candidat: CandidatRef | null = null;
      let createCandidat = false;
      let candidateName: string | undefined;

      if (it.fileName) {
        candidateName = nameFromCvFilename(it.fileName);
        const found = candidateName ? await findCandidatsByName(candidateName, g.best.entrepriseId) : [];
        if (found.length === 1) candidat = found[0];
        else if (found.length > 1) { result = 'TO_CONFIRM'; reason = `${found.length} candidates named "${candidateName}"`; }
        else if (/\.pdf$/i.test(it.fileName)) createCandidat = true;
        else { result = 'TO_CONFIRM'; reason = `candidate "${candidateName || it.fileName}" not found (CV not in PDF)`; }
      }

      const ck = countKey({ candidatId: candidat?.id, cvLink: it.cvLink, fileName: createCandidat ? candidateName || it.fileName : it.fileName, societe: g.societe });
      const counted = !(await alreadyCounted(ck, seenInRun));
      seenInRun.add(ck);
      plans.push({
        messageId: mail.id, key, sentAt: mail.date, subject: mail.subject,
        via: it.fileName ? 'attachment' : 'mini_clay',
        result, reason, fileName: it.fileName, cvLink: it.cvLink, candidateName, candidat, createCandidat,
        recipient: g.best, societe: g.societe, countKey: ck, counted,
      });
    }
  }
  return plans;
}

// ─── Écriture ───────────────────────────────────────

async function createCandidatFromAttachment(userId: string, messageId: string, fileName: string): Promise<CandidatRef | null> {
  const cv = await import('../candidats/cv-upload.service.js');
  const ai = await import('../ai/cv-parsing.service.js');
  const file = await cv.readCvSource(userId, { gmailMessageId: messageId, attachmentName: fileName });
  const parsed = await ai.parseCv(file.buffer, file.filename, userId);
  const p = parsed.candidate;
  // Fiche déjà là sous un autre nom de fichier : même e-mail, ou même prénom + nom.
  const existing = (p.email ? await prisma.candidat.findFirst({ where: { email: { equals: p.email, mode: 'insensitive' } }, select: { id: true, prenom: true, nom: true } }) : null)
    ?? (p.first_name && p.last_name
      ? (await prisma.candidat.findMany({ where: { nom: { equals: p.last_name, mode: 'insensitive' } }, select: { id: true, prenom: true, nom: true } }))
        .find((c) => sameName(c.prenom, p.first_name)) ?? null
      : null);
  if (existing) return existing;
  const created = await ai.createCandidatFromParsed(parsed, userId, 'gmail_cv');
  await cv.attachCv(created.id, userId, file);
  console.log(`[CvSend] fiche créée depuis le CV « ${fileName} » : ${created.prenom ?? ''} ${created.nom}`);
  return { id: created.id, prenom: created.prenom, nom: created.nom };
}

/** Société et contact du destinataire : société inconnue → créée avec le contact en prospect (CV joint uniquement). */
async function ensureTarget(userId: string, r: Recipient, allowCreate: boolean): Promise<{ entrepriseId: string | null; entrepriseNom: string | null; clientId: string | null }> {
  if (r.entrepriseId || !allowCreate) return { entrepriseId: r.entrepriseId, entrepriseNom: r.entrepriseNom, clientId: r.clientId };
  const nomSociete = r.domain.split('.')[0];
  let ent = await prisma.entreprise.findFirst({ where: { domaine: { equals: r.domain, mode: 'insensitive' } }, select: { id: true, nom: true } });
  if (!ent) {
    ent = await prisma.entreprise.create({
      data: { nom: nomSociete.charAt(0).toUpperCase() + nomSociete.slice(1), domaine: r.domain, siteWeb: `https://${r.domain}`, notes: 'Créée automatiquement depuis un envoi de CV' },
      select: { id: true, nom: true },
    });
  }
  let cli = await prisma.client.findFirst({ where: { email: { equals: r.email, mode: 'insensitive' } }, select: { id: true } });
  if (!cli) {
    const disp = r.raw.replace(/<[^>]+>/, '').replace(/["']/g, '').trim();
    const parts = disp && !disp.includes('@') ? disp.split(/\s+/) : [];
    cli = await prisma.client.create({
      data: {
        nom: parts.length >= 2 ? parts.slice(1).join(' ') : parts[0] || r.email.split('@')[0],
        prenom: parts.length >= 2 ? parts[0] : undefined,
        email: r.email, entrepriseId: ent.id, statutClient: 'LEAD', typeClient: 'OUTBOUND', createdById: userId,
        notes: 'Prospect créé automatiquement depuis un envoi de CV',
      },
      select: { id: true },
    });
  }
  return { entrepriseId: ent.id, entrepriseNom: ent.nom, clientId: cli.id };
}

async function moveToEnvoiClient(userId: string, candidatId: string, entrepriseId: string, sentAt: Date): Promise<string | null> {
  const existing = await prisma.candidature.findFirst({
    where: { candidatId, mandat: { entrepriseId } },
    select: { id: true, stage: true, mandatId: true },
  });
  let mandatId = existing?.mandatId ?? null;
  if (!mandatId) {
    const open = await prisma.mandat.findMany({ where: { entrepriseId, statut: { in: ['OUVERT', 'EN_COURS'] } }, select: { id: true } });
    if (open.length === 1) mandatId = open[0].id;
  }
  if (!mandatId) return null;
  let candidatureId = existing?.id ?? null;
  const target = STAGE_ORDER.indexOf('ENVOYE_CLIENT');
  if (!candidatureId) {
    const c = await prisma.candidature.create({ data: { candidatId, mandatId, stage: 'ENVOYE_CLIENT' as any, createdById: userId }, select: { id: true } });
    candidatureId = c.id;
    await prisma.stageHistory.create({ data: { candidatureId, fromStage: null, toStage: 'ENVOYE_CLIENT' as any, changedById: userId, changedAt: sentAt } as any });
  } else if (STAGE_ORDER.indexOf(existing!.stage) >= 0 && STAGE_ORDER.indexOf(existing!.stage) < target) {
    await prisma.candidature.update({ where: { id: candidatureId }, data: { stage: 'ENVOYE_CLIENT' as any } });
    await prisma.stageHistory.create({ data: { candidatureId, fromStage: existing!.stage as any, toStage: 'ENVOYE_CLIENT' as any, changedById: userId, changedAt: sentAt } as any });
  }
  await import('../presentations/presentation.service.js').then((m) => m.syncFromStage(candidatureId!, 'ENVOYE_CLIENT', userId, 'GMAIL'));
  return mandatId;
}

const RESULT_LABEL: Record<CvSendResult, string> = {
  CLIENT_SUBMISSION: 'Client submission',
  PUSH: 'Push',
  TO_CONFIRM: 'CV sent, to confirm',
};

/** Enregistre un envoi analysé : fiche candidat si besoin, étape, activité, tâche si à confirmer. */
export async function applySend(userId: string, p: PlannedSend): Promise<void> {
  let candidat = p.candidat ?? null;
  let result = p.result;
  let reason = p.reason;
  if (p.createCandidat && p.fileName) {
    try {
      candidat = await createCandidatFromAttachment(userId, p.messageId, p.fileName);
    } catch (e) {
      result = 'TO_CONFIRM';
      reason = `candidate "${p.candidateName || p.fileName}" not found and the CV could not be read`;
      console.warn(`[CvSend] fiche non créée (${p.fileName}):`, e instanceof Error ? e.message : e);
    }
  }
  // Fiche créée ou retrouvée depuis le CV : le décompte se fait sur le candidat.
  let counted = p.counted;
  let ck = p.countKey;
  if (candidat && p.createCandidat) {
    ck = countKey({ candidatId: candidat.id, societe: p.societe });
    if (counted) counted = !(await alreadyCounted(ck, new Set()));
  }
  const target = await ensureTarget(userId, p.recipient, p.via === 'attachment');

  let mandatId: string | null = null;
  if (result === 'CLIENT_SUBMISSION' && candidat && target.entrepriseId) {
    mandatId = await moveToEnvoiClient(userId, candidat.id, target.entrepriseId, p.sentAt);
  }

  const qui = candidat ? `${candidat.prenom ?? ''} ${candidat.nom}`.trim() : p.cvLink ? 'anonymous profile' : p.candidateName || p.fileName || 'profile';
  const ou = target.entrepriseNom || p.recipient.domain;
  const cvSend = {
    key: p.key,
    messageId: p.messageId,
    result,
    reason: reason ?? null,
    counted,
    countKey: ck,
    via: p.via,
    candidatId: candidat?.id ?? null,
    candidateName: p.candidateName ?? null,
    entrepriseId: target.entrepriseId,
    entrepriseNom: ou,
    domain: p.recipient.domain,
    clientId: target.clientId,
    recipientStatus: p.recipient.statut,
    mandatId,
    fileName: p.fileName ?? null,
    cvLink: p.cvLink ?? null,
    sentAt: p.sentAt.toISOString(),
  };

  await prisma.activite.create({
    data: {
      type: 'EMAIL', direction: 'SORTANT',
      entiteType: candidat ? 'CANDIDAT' : 'CLIENT',
      entiteId: candidat?.id ?? target.clientId ?? PLACEHOLDER,
      userId,
      titre: `${RESULT_LABEL[result]}: ${qui} to ${ou}${counted ? '' : ' (already counted)'}`,
      contenu: p.subject || '',
      source: 'GMAIL',
      createdAt: p.sentAt,
      metadata: { pushGmailMessageId: p.key, push: result !== 'TO_CONFIRM', cvSend } as any,
    },
  });

  if (result === 'TO_CONFIRM') {
    await prisma.activite.create({
      data: {
        type: 'TACHE', isTache: true,
        entiteType: candidat ? 'CANDIDAT' : target.clientId ? 'CLIENT' : 'CANDIDAT',
        entiteId: candidat?.id ?? target.clientId ?? PLACEHOLDER,
        userId,
        titre: `CV sent to ${ou}: to confirm`,
        contenu: `${p.fileName ? `File: ${p.fileName}. ` : ''}${p.cvLink ? `Link: ${p.cvLink}. ` : ''}Subject: "${p.subject}". ${reason ?? `Recipient status: ${p.recipient.statut ?? 'unknown contact'}`}.`,
        tacheDueDate: new Date(),
        source: 'GMAIL',
        metadata: { pushGmailMessageId: `${p.key}:task`, push: 'doubt', cvSendKey: p.key } as any,
      },
    });
  }
}

// ─── Entrées ────────────────────────────────────────

/**
 * Requête Gmail des e-mails envoyés sur la période. Tous sont lus : la recherche Gmail ne
 * retrouve pas les liens Mini-Clay dans le texte, le tri se fait ici (CV joint ou lien).
 */
export function sentQuery(after: Date, before?: Date): string {
  const a = Math.floor(after.getTime() / 1000);
  const b = before ? ` before:${Math.floor(before.getTime() / 1000)}` : '';
  return `in:sent after:${a}${b}`;
}

/** Passage régulier pour un recruteur : nouveaux envois depuis le dernier passage. */
export async function detectCvSendsForUser(userId: string): Promise<Record<CvSendResult, number>> {
  const res: Record<CvSendResult, number> = { CLIENT_SUBMISSION: 0, PUSH: 0, TO_CONFIRM: 0 };
  const config = await prisma.integrationConfig.findUnique({ where: { userId_provider: { userId, provider: 'gmail' } } });
  if (!config || !config.enabled) return res;
  const { getGoogleAccessToken } = await import('./google-auth.service.js');
  const token = await getGoogleAccessToken(userId);
  if (!token) return res;
  const cfg = (config.config as Record<string, any>) || {};
  const since = cfg.lastPushDetectCheck ? new Date(cfg.lastPushDetectCheck) : new Date(Date.now() - 24 * 3600 * 1000);
  const startedAt = new Date();

  try {
    const mails = await fetchSent(token, sentQuery(new Date(since.getTime() - 5 * 60_000)));
    const seen = new Set<string>();
    for (const m of mails) {
      try {
        for (const p of await analyseMail(m, seen)) {
          await applySend(userId, p);
          res[p.result]++;
        }
      } catch (e) {
        console.error(`[CvSend] e-mail ${m.id}:`, e);
      }
    }
  } finally {
    const fresh = await prisma.integrationConfig.findUnique({ where: { id: config.id }, select: { config: true } });
    await prisma.integrationConfig.update({
      where: { id: config.id },
      data: { config: { ...((fresh?.config as Record<string, any>) || {}), lastPushDetectCheck: startedAt.toISOString() } },
    });
  }
  if (res.CLIENT_SUBMISSION || res.PUSH || res.TO_CONFIRM) {
    console.log(`[CvSend] user ${userId}: ${res.CLIENT_SUBMISSION} soumissions client, ${res.PUSH} push, ${res.TO_CONFIRM} à confirmer`);
  }
  return res;
}

export async function detectAllCvSends(): Promise<void> {
  const configs = await prisma.integrationConfig.findMany({ where: { provider: 'gmail', enabled: true }, select: { userId: true } });
  for (const c of configs) {
    try { await detectCvSendsForUser(c.userId); }
    catch (e) { console.error(`[CvSend] user ${c.userId}:`, e); }
  }
}

// ─── Lecture des envois enregistrés ─────────────────

export interface CvSendDay {
  user_id: string;
  user_name: string;
  day: string;
  client_submissions: number;
  pushes: number;
  to_confirm: number;
  already_counted: number;
}

/** Envois de CV par personne et par jour (Europe/Paris). Seuls les envois comptés entrent dans les trois totaux. */
export async function cvSendsPerDay(from: Date, to: Date, userId?: string): Promise<CvSendDay[]> {
  const rows = await prisma.$queryRaw<Array<{ user_id: string; prenom: string | null; nom: string; day: string; result: string; counted: boolean; n: bigint }>>`
    SELECT a."userId"::text AS user_id, u.prenom, u.nom,
      to_char((a."createdAt" AT TIME ZONE 'Europe/Paris')::date, 'YYYY-MM-DD') AS day,
      a.metadata->'cvSend'->>'result' AS result,
      coalesce((a.metadata->'cvSend'->>'counted')::boolean, false) AS counted,
      count(*) AS n
    FROM activites a JOIN users u ON u.id = a."userId"
    WHERE a.type = 'EMAIL' AND a.metadata ? 'cvSend'
      AND a."createdAt" >= ${from} AND a."createdAt" < ${to}
      ${userId ? Prisma.sql`AND a."userId" = ${userId}::uuid` : Prisma.empty}
    GROUP BY 1, 2, 3, 4, 5, 6
    ORDER BY 4, 2`;
  const map = new Map<string, CvSendDay>();
  for (const r of rows) {
    const k = `${r.user_id}|${r.day}`;
    const d = map.get(k) ?? { user_id: r.user_id, user_name: `${r.prenom ?? ''} ${r.nom}`.trim(), day: r.day, client_submissions: 0, pushes: 0, to_confirm: 0, already_counted: 0 };
    const n = Number(r.n);
    if (!r.counted) d.already_counted += n;
    else if (r.result === 'CLIENT_SUBMISSION') d.client_submissions += n;
    else if (r.result === 'PUSH') d.pushes += n;
    else d.to_confirm += n;
    map.set(k, d);
  }
  return Array.from(map.values());
}

