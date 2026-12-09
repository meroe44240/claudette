import crypto from 'crypto';
import prisma from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import * as notificationService from '../notifications/notification.service.js';
import * as callSummaryService from '../ai/call-summary.service.js';
import { toE164, userLines, answeredByFromAllo, ownerOfLine } from './allo-calls.js';

// ─── TYPES ──────────────────────────────────────────

interface AlloWebhookPayload {
  event: string;            // e.g. 'call.ended'
  callId: string;
  from: string;             // caller phone number
  to: string;               // recipient phone number
  direction: 'inbound' | 'outbound';
  duration: number;         // seconds
  recordingUrl?: string;
  transcript?: string;      // call transcript text
  alloSummary?: string;     // Allo AI-generated summary (markdown)
  timestamp: string;
  userId?: string;          // Allo user id (maps to recruiter)
  userEmail?: string;       // e-mail Allo de la personne qui a passé ou pris l'appel
  alloResult?: string;      // issue donnée par Allo (ANSWERED, VOICEMAIL, CLOSED…)
  metadata?: Record<string, unknown>;
}

interface AlloContact {
  id: string;
  name: string;
  last_name?: string;
  company?: { name: string; id: string } | null;
  job_title?: string;
  numbers: Array<{ number: string; type?: string }>;
}

interface PhoneMatchResult {
  type: 'CANDIDAT' | 'CLIENT';
  id: string;
  nom: string;
  prenom?: string | null;
  telephone?: string | null;
}

// Personal email domains — used to classify contacts
const PERSONAL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.fr',
  'outlook.com', 'outlook.fr', 'live.com', 'live.fr',
  'yahoo.com', 'yahoo.fr', 'icloud.com', 'me.com', 'mac.com',
  'aol.com', 'protonmail.com', 'proton.me', 'orange.fr',
  'wanadoo.fr', 'free.fr', 'sfr.fr', 'laposte.net',
  'gmx.com', 'gmx.fr', 'mail.com', 'yandex.com',
]);

// ─── HELPERS ────────────────────────────────────────

/**
 * Extract bullet points from Allo markdown summary (## Summary section).
 * Returns up to 3 sentences as summary bullets.
 */
function extractBullets(markdown: string): string[] {
  // Try to get the ## Summary section
  const summaryMatch = markdown.match(/## Summary\s*\n([\s\S]*?)(?=\n## |\n###|$)/);
  if (summaryMatch) {
    const text = summaryMatch[1].trim();
    // Split into sentences, take up to 3
    const sentences = text.split(/(?<=[.!?])\s+/).filter(s => s.length > 10);
    return sentences.slice(0, 3).map(s => s.length > 120 ? s.substring(0, 117) + '...' : s);
  }
  // Fallback: first line after #
  const titleMatch = markdown.match(/^#\s+(.+)/m);
  return titleMatch ? [titleMatch[1]] : ['Résumé disponible'];
}

/**
 * Extract action items from Allo markdown summary (## Conclusion & next steps).
 */
function extractActions(markdown: string): Array<{ title: string; priority: string; deadline_hint: string | null }> {
  const actions: Array<{ title: string; priority: string; deadline_hint: string | null }> = [];
  // Look for conclusion/next steps section
  const conclusionMatch = markdown.match(/(?:Conclusion|next steps|Prochaines étapes|Actions?)\s*\n([\s\S]*?)(?=\n## |$)/i);
  if (conclusionMatch) {
    const lines = conclusionMatch[1].split('\n').filter(l => l.trim().startsWith('-'));
    for (const line of lines.slice(0, 5)) {
      const title = line.replace(/^-\s*/, '').trim();
      if (title.length > 5) {
        // Detect deadline hints
        let deadline: string | null = null;
        if (/demain/i.test(title)) deadline = 'demain';
        else if (/cette semaine|fin de semaine/i.test(title)) deadline = 'cette semaine';
        else if (/semaine prochaine/i.test(title)) deadline = 'semaine prochaine';
        else if (/urgent|immédiat|asap/i.test(title)) deadline = 'ASAP';

        actions.push({
          title: title.length > 100 ? title.substring(0, 97) + '...' : title,
          priority: deadline === 'ASAP' ? 'high' : 'medium',
          deadline_hint: deadline,
        });
      }
    }
  }
  return actions;
}

/**
 * Normalise a phone number to its last 10 digits for partial matching.
 */
function normalisePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.slice(-10);
}

/**
 * Check if an email domain is personal (→ Candidat) or professional (→ Client).
 */
export function isPersonalEmail(email: string): boolean {
  const domain = email.split('@')[1]?.toLowerCase();
  if (!domain) return true; // no domain = treat as personal
  return PERSONAL_DOMAINS.has(domain);
}

/**
 * Find a candidat or client by phone number (partial match on last 10 digits).
 */
export async function matchPhoneNumber(phone: string): Promise<PhoneMatchResult | null> {
  const normalised = normalisePhone(phone);
  if (normalised.length < 7) return null;

  // Try candidats first
  const candidats = await prisma.candidat.findMany({
    where: { telephone: { not: null } },
    select: { id: true, nom: true, prenom: true, telephone: true },
  });

  for (const c of candidats) {
    if (c.telephone && normalisePhone(c.telephone) === normalised) {
      return { type: 'CANDIDAT', id: c.id, nom: c.nom, prenom: c.prenom, telephone: c.telephone };
    }
  }

  // Try clients
  const clients = await prisma.client.findMany({
    where: { telephone: { not: null } },
    select: { id: true, nom: true, prenom: true, telephone: true },
  });

  for (const cl of clients) {
    if (cl.telephone && normalisePhone(cl.telephone) === normalised) {
      return { type: 'CLIENT', id: cl.id, nom: cl.nom, prenom: cl.prenom, telephone: cl.telephone };
    }
  }

  return null;
}

// ─── ALLO CONTACTS ─────────────────────────────────

/**
 * Fetch all contacts from Allo API and build a phone → contact map.
 */
async function fetchAlloContacts(
  apiKey: string,
  baseUrl: string,
): Promise<Map<string, AlloContact>> {
  const phoneMap = new Map<string, AlloContact>();

  let page = 0;
  let totalPages = 1;

  while (page < totalPages) {
    const url = new URL(`${baseUrl}/v1/api/contacts`);
    url.searchParams.set('size', '100');
    url.searchParams.set('page', String(page));

    const res = await fetch(url.toString(), {
      headers: { Authorization: apiKey },
    });

    if (!res.ok) break;

    const body = await res.json() as any;
    const contacts: AlloContact[] = body.data?.results || [];
    totalPages = body.data?.metadata?.pagination?.total_pages || 1;

    for (const contact of contacts) {
      for (const num of contact.numbers || []) {
        if (num.number) {
          phoneMap.set(normalisePhone(num.number), contact);
        }
      }
    }

    page++;
  }

  return phoneMap;
}

/**
 * Try to match by name (Allo contact name) against existing candidats/clients.
 * Used as fallback when phone matching fails but Allo provides a name.
 */
async function matchByName(
  firstName: string,
  lastName: string,
  companyName?: string,
): Promise<PhoneMatchResult | null> {
  if (!firstName && !lastName) return null;

  // Try client first if company name is known
  if (companyName && lastName) {
    const client = await prisma.client.findFirst({
      where: {
        nom: { equals: lastName, mode: 'insensitive' },
        ...(firstName ? { prenom: { equals: firstName, mode: 'insensitive' } } : {}),
        entreprise: { nom: { equals: companyName, mode: 'insensitive' } },
      },
      select: { id: true, nom: true, prenom: true, telephone: true },
    });
    if (client) {
      return { type: 'CLIENT', id: client.id, nom: client.nom, prenom: client.prenom, telephone: client.telephone };
    }
  }

  // Try candidat by name
  if (lastName) {
    const candidat = await prisma.candidat.findFirst({
      where: {
        nom: { equals: lastName, mode: 'insensitive' },
        ...(firstName ? { prenom: { equals: firstName, mode: 'insensitive' } } : {}),
      },
      select: { id: true, nom: true, prenom: true, telephone: true },
    });
    if (candidat) {
      // Update phone number if missing
      if (!candidat.telephone) {
        // phone will be set by caller
      }
      return { type: 'CANDIDAT', id: candidat.id, nom: candidat.nom, prenom: candidat.prenom, telephone: candidat.telephone };
    }
  }

  return null;
}

/**
 * Auto-create a Client or Candidat from an Allo contact or phone number.
 * First tries name-based matching to avoid duplicates.
 *
 * Logic:
 *  - Has company → Client (pro)
 *  - No company  → Candidat (perso)
 */
async function autoCreateContact(
  phone: string,
  alloContact: AlloContact | undefined,
  recruiterId: string | null,
): Promise<PhoneMatchResult | null> {
  const firstName = alloContact?.name || '';
  const lastName = alloContact?.last_name || '';
  const fullName = `${firstName} ${lastName}`.trim();
  const companyName = alloContact?.company?.name;
  const jobTitle = alloContact?.job_title;

  // 1. Try name-based matching first (avoid duplicates)
  if (firstName || lastName) {
    const nameMatch = await matchByName(firstName, lastName, companyName);
    if (nameMatch) {
      // Update phone number on the matched contact if missing
      if (!nameMatch.telephone) {
        if (nameMatch.type === 'CANDIDAT') {
          await prisma.candidat.update({ where: { id: nameMatch.id }, data: { telephone: phone } });
        } else {
          await prisma.client.update({ where: { id: nameMatch.id }, data: { telephone: phone } });
        }
        nameMatch.telephone = phone;
      }
      console.log(`[Allo Auto] Matched by name: ${fullName} → ${nameMatch.type} ${nameMatch.id}`);
      return nameMatch;
    }
  }

  // 2. If no real name available, DON'T create a phantom contact — return null
  //    The caller will create a task for the recruiter to identify the contact
  if (!firstName && !lastName) {
    console.log(`[Allo Auto] No name for ${phone} — skipping contact creation, task will be created`);
    return null;
  }

  // 3. Create new contact only when we have a real name
  if (companyName) {
    // ─── PRO → Create Entreprise + Client ───
    let entreprise = await prisma.entreprise.findFirst({
      where: { nom: { equals: companyName, mode: 'insensitive' } },
    });

    if (!entreprise) {
      entreprise = await prisma.entreprise.create({
        data: {
          nom: companyName,
          createdById: recruiterId,
        },
      });
      console.log(`[Allo Auto] Created entreprise: ${companyName}`);
    }

    const client = await prisma.client.create({
      data: {
        nom: lastName || firstName,
        prenom: lastName ? firstName : undefined,
        telephone: phone,
        poste: jobTitle || undefined,
        entrepriseId: entreprise.id,
        notes: 'Créé automatiquement depuis Allo',
        createdById: recruiterId,
      },
    });

    console.log(`[Allo Auto] Created CLIENT: ${fullName} @ ${companyName}`);
    return {
      type: 'CLIENT',
      id: client.id,
      nom: client.nom,
      prenom: client.prenom,
      telephone: phone,
    };
  } else {
    // ─── PERSO → Create Candidat ───
    const candidat = await prisma.candidat.create({
      data: {
        nom: lastName || firstName,
        prenom: lastName ? firstName : undefined,
        telephone: phone,
        source: 'ALLO',
        createdById: recruiterId,
      },
    });

    console.log(`[Allo Auto] Created CANDIDAT: ${fullName}`);
    return {
      type: 'CANDIDAT',
      id: candidat.id,
      nom: candidat.nom,
      prenom: candidat.prenom,
      telephone: phone,
    };
  }
}

// ─── RATTACHEMENT D'UN APPEL ───────────────────────

/** Issue de l'appel et auteur côté Allo, enregistrés sur l'activité. */
function issueAppel(payload: AlloWebhookPayload) {
  const answeredBy = answeredByFromAllo(payload.direction, payload.alloResult);
  return {
    ...(payload.alloResult ? { alloResult: payload.alloResult } : {}),
    ...(answeredBy ? { answeredBy } : {}),
    ...(payload.userEmail ? { alloUserEmail: payload.userEmail.toLowerCase() } : {}),
  };
}

/**
 * Utilisateur Propium à qui revient l'appel, dans l'ordre :
 *  1. la personne qui a passé ou pris l'appel selon Allo (e-mail) ;
 *  2. le propriétaire de la ligne synchronisée (synchro par ligne) ;
 *  3. l'identifiant Allo enregistré dans la configuration ;
 *  4. la ligne Allo de l'appel, comparée en E.164.
 * Sinon personne : l'appel n'est jamais attribué au hasard.
 */
async function resolveRecruiter(payload: AlloWebhookPayload, overrideRecruiterId?: string): Promise<string | null> {
  if (payload.userEmail) {
    const user = await prisma.user.findFirst({
      where: { email: { equals: payload.userEmail.trim(), mode: 'insensitive' } },
      select: { id: true },
    });
    if (user) return user.id;
  }
  if (overrideRecruiterId) return overrideRecruiterId;

  if (payload.userId) {
    const config = await prisma.integrationConfig.findFirst({
      where: { provider: 'allo', enabled: true, config: { path: ['alloUserId'], equals: payload.userId } },
      select: { userId: true },
    });
    if (config) return config.userId;
  }

  const line = payload.direction === 'inbound' ? payload.to : payload.from;
  if (line) {
    const configs = await prisma.integrationConfig.findMany({
      where: { provider: 'allo', enabled: true },
      select: { userId: true, config: true },
    });
    const owner = ownerOfLine(line, configs);
    if (owner) return owner;
  }

  console.warn(`[Allo] Appel ${payload.callId} sur la ligne ${toE164(line)} : aucun utilisateur Propium ne correspond.`);
  return null;
}

// ─── WEBHOOK PROCESSING ────────────────────────────

/**
 * Process an Allo webhook event (call ended).
 * Matches phone number with candidats/clients, auto-creates if not found,
 * creates Activite and Notification.
 */
export async function processAlloWebhook(
  payload: AlloWebhookPayload,
  alloContactMap?: Map<string, AlloContact>,
  overrideRecruiterId?: string,
  opts: { quiet?: boolean } = {},
) {
  // SMS entrants/sortants Allo → traités séparément (fil Messages)
  if (payload.event === 'SMS_RECEIVED' || payload.event === 'SMS_SENT') {
    return processSmsWebhook(payload);
  }

  const callEndedEvents = ['call.ended', 'call_finished', 'Call Finished', 'call.finished'];
  if (!callEndedEvents.includes(payload.event)) {
    return { processed: false, reason: `Event ${payload.event} not handled` };
  }

  // Determine which phone number to match (the external party)
  const externalPhone = payload.direction === 'inbound' ? payload.from : payload.to;
  let match = await matchPhoneNumber(externalPhone);

  // Appel déjà enregistré (webhook rejoué, synchro concurrente) : on ne le recrée pas.
  if (payload.callId && payload.callId !== 'unknown') {
    const deja = await prisma.activite.findFirst({
      where: { source: 'ALLO', type: 'APPEL', metadata: { path: ['callId'], equals: payload.callId } },
      select: { id: true },
    });
    if (deja) return { processed: false, reason: 'already_synced', activiteId: deja.id };
  }

  const recruiterId = await resolveRecruiter(payload, overrideRecruiterId);

  // Auto-create contact if not found in DB (pas en rattrapage silencieux)
  if (!match && !opts.quiet) {
    const alloContact = alloContactMap?.get(normalisePhone(externalPhone));
    match = await autoCreateContact(externalPhone, alloContact, recruiterId);
  }

  const direction = payload.direction === 'inbound' ? 'ENTRANT' : 'SORTANT';
  const durationMinutes = Math.ceil(payload.duration / 60);

  // Use Allo's real call start time (from payload.timestamp) for createdAt
  // so stats/reports reflect when the call actually happened, not when it was synced.
  const callStartedAt = payload.timestamp ? new Date(payload.timestamp) : undefined;

  // ─── UNIDENTIFIED PHONE NUMBER — create task instead of phantom contact ───
  if (!match) {
    // Create activity without entity link
    const activite = await prisma.activite.create({
      data: {
        type: 'APPEL',
        direction,
        userId: recruiterId,
        titre: `Appel ${direction === 'ENTRANT' ? 'entrant' : 'sortant'} - ${externalPhone}`,
        contenu: payload.transcript
          ? `Appel de ${durationMinutes} min avec ${externalPhone}\n\n--- Transcript ---\n${payload.transcript}`
          : `Appel de ${durationMinutes} min avec ${externalPhone}`,
        source: 'ALLO',
        ...(callStartedAt ? { createdAt: callStartedAt } : {}),
        metadata: {
          callId: payload.callId,
          from: payload.from,
          to: payload.to,
          duration: payload.duration,
          recordingUrl: payload.recordingUrl,
          transcript: payload.transcript || undefined,
          matched: false,
          unidentifiedPhone: externalPhone,
          callStartedAt: payload.timestamp || undefined,
          ...issueAppel(payload),
        },
      },
    });

    // Create TASK for recruiter to identify the contact
    if (recruiterId && !opts.quiet) {
      await prisma.activite.create({
        data: {
          type: 'TACHE',
          isTache: true,
          userId: recruiterId,
          titre: `Identifier le contact : ${externalPhone}`,
          contenu: `Un appel ${direction === 'ENTRANT' ? 'entrant' : 'sortant'} de ${durationMinutes} min a eu lieu avec le numéro ${externalPhone}.\n\nCe numéro n'est associé à aucun candidat ou client.\n→ Attribuez ce numéro au bon contact dans votre CRM.`,
          source: 'ALLO',
          metadata: {
            unidentifiedPhone: externalPhone,
            callId: payload.callId,
            activiteId: activite.id,
          },
        },
      });

      await notificationService.create({
        userId: recruiterId,
        type: 'APPEL_ENTRANT',
        titre: `Numéro non identifié : ${externalPhone}`,
        contenu: `Appel de ${durationMinutes} min avec un numéro inconnu. Une tâche a été créée pour l'identifier.`,
      });
    }

    // Store Allo summary even for unidentified contacts
    if (payload.alloSummary && recruiterId) {
      try {
        const fallbackUuid = '00000000-0000-0000-0000-000000000000';
        await prisma.aiCallSummary.create({
          data: {
            activiteId: activite.id,
            entityType: 'CANDIDAT',
            entityId: fallbackUuid,
            userId: recruiterId,
            summaryJson: {
              source: 'allo',
              alloSummary: payload.alloSummary,
              interlocutor: { first_name: null, last_name: null, company: null, job_title: null },
              summary: extractBullets(payload.alloSummary),
              sentiment: 'neutral',
              sentiment_detail: '',
              action_items: extractActions(payload.alloSummary),
              info_updates: [],
              key_quotes: [],
            } as any,
            actionsAccepted: [],
            updatesApplied: [],
          },
        });
      } catch (err) {
        console.error('[Allo] Failed to store Allo summary for unidentified:', err);
      }
    }

    return { processed: true, activiteId: activite.id, matched: false, unidentifiedPhone: externalPhone };
  }

  // ─── IDENTIFIED CONTACT — normal flow ───
  const contactName = `${match.prenom ?? ''} ${match.nom}`.trim();

  // Create Activite
  const activite = await prisma.activite.create({
    data: {
      type: 'APPEL',
      direction,
      entiteType: match.type,
      entiteId: match.id,
      userId: recruiterId,
      titre: `Appel ${direction === 'ENTRANT' ? 'entrant' : 'sortant'} - ${contactName}`,
      contenu: payload.transcript
        ? `Appel de ${durationMinutes} min avec ${contactName}\n\n--- Transcript ---\n${payload.transcript}`
        : `Appel de ${durationMinutes} min avec ${contactName}`,
      source: 'ALLO',
      ...(callStartedAt ? { createdAt: callStartedAt } : {}),
      metadata: {
        callId: payload.callId,
        from: payload.from,
        to: payload.to,
        duration: payload.duration,
        recordingUrl: payload.recordingUrl,
        transcript: payload.transcript || undefined,
        matched: true,
        callStartedAt: payload.timestamp || undefined,
        ...issueAppel(payload),
      },
    },
  });

  // Create Notification for the recruiter
  if (recruiterId && !opts.quiet) {
    await notificationService.create({
      userId: recruiterId,
      type: 'APPEL_ENTRANT',
      titre: `Appel ${direction === 'ENTRANT' ? 'entrant' : 'sortant'} terminé`,
      contenu: `Appel de ${durationMinutes} min avec ${contactName}`,
      entiteType: match.type,
      entiteId: match.id,
    });
  }

  // Auto-import Allo AI summary into AiCallSummary (no extra AI call needed)
  if (payload.alloSummary && recruiterId) {
    try {
      const existing = await prisma.aiCallSummary.findUnique({ where: { activiteId: activite.id } });
      if (!existing) {
        const fallbackUuid = '00000000-0000-0000-0000-000000000000';
        await prisma.aiCallSummary.create({
          data: {
            activiteId: activite.id,
            entityType: match.type,
            entityId: match.id || fallbackUuid,
            userId: recruiterId,
            summaryJson: {
              source: 'allo',
              alloSummary: payload.alloSummary,
              interlocutor: {
                first_name: match.prenom || null,
                last_name: match.nom || null,
                company: null,
                job_title: null,
              },
              summary: extractBullets(payload.alloSummary),
              sentiment: 'neutral',
              sentiment_detail: '',
              action_items: extractActions(payload.alloSummary),
              info_updates: [],
              key_quotes: [],
            } as any,
            actionsAccepted: [],
            updatesApplied: [],
          },
        });
      }
    } catch (err) {
      console.error('[Allo] Failed to store Allo summary:', err);
    }
  }

  return { processed: true, activiteId: activite.id, matched: true, contactType: match.type };
}

// ─── SYNC ──────────────────────────────────────────

/** Appel renvoyé par GET /v1/api/calls, converti en payload interne. */
export function payloadFromAlloCall(call: any): AlloWebhookPayload {
  const callId = call.id || call.callId;
  const durationSeconds = Math.round((call.length_in_minutes || 0) * 60);

  // Convert Allo transcript array to readable text
  let transcriptText: string | undefined;
  if (Array.isArray(call.transcript) && call.transcript.length > 0) {
    transcriptText = call.transcript
      .map((t: { source?: string; text?: string }) => {
        const speaker = t.source === 'USER' ? 'Recruteur' : 'Interlocuteur';
        return `${speaker}: ${t.text}`;
      })
      .join('\n');
  } else if (typeof call.transcript === 'string' && call.transcript) {
    transcriptText = call.transcript;
  }

  // Append Allo AI summary if available
  if (call.summary) {
    transcriptText = transcriptText ? `${transcriptText}\n\n--- Résumé Allo ---\n${call.summary}` : call.summary;
  }

  return {
    event: 'call.ended',
    callId,
    from: call.from_number || call.from,
    to: call.to_number || call.to,
    direction: call.type === 'INBOUND' ? 'inbound' : 'outbound',
    duration: durationSeconds,
    recordingUrl: call.recording_url || call.recordingUrl,
    transcript: transcriptText,
    alloSummary: call.summary || undefined,
    timestamp: call.start_date || call.timestamp || call.createdAt,
    userId: call.userId,
    userEmail: call.user_email || undefined,
    alloResult: call.result || undefined,
  };
}

/**
 * Fetch calls from Allo API, auto-create Candidat/Client, and create activities.
 *
 * Classification:
 *  - Allo contact has company → Client (domaine pro)
 *  - No company              → Candidat (perso)
 */
export async function syncCalls(userId: string) {
  const config = await prisma.integrationConfig.findUnique({
    where: { userId_provider: { userId, provider: 'allo' } },
  });

  if (!config || !config.enabled) {
    throw new AppError(400, 'Intégration Allo non configurée ou désactivée');
  }

  const alloApiKey = config.accessToken;
  const alloBaseUrl = process.env.ALLO_BASE_URL || 'https://api.withallo.com';

  if (!alloApiKey) {
    throw new AppError(400, 'Clé API Allo manquante. Veuillez configurer votre intégration.');
  }

  // Lignes Allo de l'utilisateur (alloNumber + alloNumbers), en E.164
  const lines = userLines(config.config);
  // Date plancher : les appels plus anciens ne sont pas importés (rattrapage limité, ex. depuis le 1/11).
  const sinceRaw = (config.config as any)?.alloSyncSince;
  const since = sinceRaw ? new Date(sinceRaw) : null;
  if (lines.length === 0) {
    throw new AppError(400, 'Numéro Allo manquant. Veuillez reconfigurer votre intégration.');
  }

  try {
    // Pre-fetch all Allo contacts for phone-based lookup
    const alloContactMap = await fetchAlloContacts(alloApiKey, alloBaseUrl);
    console.log(`[Allo Sync] Loaded ${alloContactMap.size} Allo contact phone mappings`);

    let synced = 0;
    let created = { candidats: 0, clients: 0 };

    for (const alloNumber of lines) {
    console.log(`[Allo Sync] Fetching calls for user ${userId}, number ${alloNumber}`);
    // Fetch calls page by page
    let page = 0;
    let totalPages = 1;

    while (page < totalPages) {
      const url = new URL(`${alloBaseUrl}/v1/api/calls`);
      url.searchParams.set('allo_number', alloNumber);
      url.searchParams.set('size', '100');
      url.searchParams.set('page', String(page));

      const response = await fetch(url.toString(), {
        headers: { Authorization: alloApiKey },
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        console.error('[Allo Sync] API error:', errData);
        return { status: 'error', message: `Erreur API Allo: ${response.status}` };
      }

      const body = await response.json() as any;
      const calls = body.data?.results || body.data || [];
      totalPages = body.data?.metadata?.pagination?.total_pages || 1;

      let toutAvantPlancher = calls.length > 0;
      for (const call of calls) {
        const callId = call.id || call.callId;
        const debut = call.start_date ? new Date(call.start_date) : null;
        if (since && debut && debut < since) continue;
        toutAvantPlancher = false;
        // Check if activity already exists for this callId
        const existing = await prisma.activite.findFirst({
          where: {
            source: 'ALLO',
            metadata: { path: ['callId'], equals: callId },
          },
        });

        if (!existing) {
          let result: unknown;
          try {
          result = await processAlloWebhook(
            payloadFromAlloCall(call),
            alloContactMap,
            userId, // Pass the syncing user's ID to correctly attribute activities
          );
          } catch (err: any) {
            if (err?.code === 'P2002') continue; // déjà enregistré par un autre passage
            throw err;
          }

          if ((result as { processed?: boolean }).processed === false) continue;
          synced++;
          const ct = (result as { contactType?: string }).contactType;
          if (ct === 'CANDIDAT') created.candidats++;
          if (ct === 'CLIENT') created.clients++;
        }
      }

      page++;
      // Allo renvoie les appels du plus récent au plus ancien : une page entière avant la date plancher clôt la ligne.
      if (since && toutAvantPlancher) break;
    }
    }

    console.log(`[Allo Sync] Synced ${synced} calls. Created: ${created.candidats} candidats, ${created.clients} clients`);
    return {
      status: 'completed',
      synced,
      created,
      message: `${synced} appels synchronisés (${created.candidats} candidats, ${created.clients} clients créés)`,
    };
  } catch (e) {
    console.error('[Allo Sync] Error:', e);
    return { status: 'error', message: 'Erreur lors de la synchronisation Allo' };
  }
}

// ─── AUTO-PROCESS TRANSCRIPTS WITH AI ────────────

/**
 * Find all Allo call activities with transcripts that haven't been AI-analyzed,
 * then run AI summary → auto-update candidat/client name + fields → auto-create tasks.
 */
export async function autoProcessTranscripts(userId: string) {
  // 1. Find ALLO call activities with content > 50 words but no AI summary yet
  //    Use raw query since there's no Prisma relation between Activite and AiCallSummary
  const activitiesWithSummary = await prisma.aiCallSummary.findMany({
    where: { userId },
    select: { activiteId: true },
  });
  const analyzedIds = new Set(activitiesWithSummary.map(s => s.activiteId));

  const activities = await prisma.activite.findMany({
    where: {
      source: 'ALLO',
      type: 'APPEL',
      contenu: { not: null },
    },
    select: {
      id: true,
      contenu: true,
      entiteType: true,
      entiteId: true,
    },
  });

  // Filter out already analyzed
  const unanalyzed = activities.filter(a => !analyzedIds.has(a.id));

  // Filter to those with >= 50 words (AI requirement)
  const processable = unanalyzed.filter(a => {
    const wordCount = (a.contenu ?? '').trim().split(/\s+/).length;
    return wordCount >= 50;
  });

  console.log(`[Allo AI] Found ${processable.length} calls to process (out of ${unanalyzed.length} without summary)`);

  let processed = 0;
  let namesUpdated = 0;
  let fieldsUpdated = 0;
  let tasksCreated = 0;
  const errors: string[] = [];

  for (const activity of processable) {
    try {
      // 2. Generate AI summary
      const summary = await callSummaryService.generateCallSummary(activity.id, userId);
      const summaryJson = summary.summaryJson as any;
      processed++;

      // 3. Auto-update candidat/client name if currently a phone number
      if (summaryJson.interlocutor && activity.entiteId) {
        const { first_name, last_name, company, job_title } = summaryJson.interlocutor;

        if (activity.entiteType === 'CANDIDAT' && (first_name || last_name)) {
          const candidat = await prisma.candidat.findUnique({
            where: { id: activity.entiteId },
            select: { nom: true, prenom: true, posteActuel: true, entrepriseActuelle: true },
          });

          if (candidat) {
            const updateData: Record<string, string> = {};

            // Update name only if current name looks like a phone number
            const isPhoneName = /^\+?\d[\d\s-]{6,}$/.test(candidat.nom);
            if (isPhoneName) {
              if (last_name) updateData.nom = last_name;
              if (first_name) updateData.prenom = first_name;
              console.log(`[Allo AI] Updated CANDIDAT name: ${candidat.nom} → ${first_name ?? ''} ${last_name ?? ''}`);
              namesUpdated++;
            }

            // Update company/title if empty
            if (!candidat.entrepriseActuelle && company) {
              updateData.entrepriseActuelle = company;
            }
            if (!candidat.posteActuel && job_title) {
              updateData.posteActuel = job_title;
            }

            if (Object.keys(updateData).length > 0) {
              await prisma.candidat.update({
                where: { id: activity.entiteId },
                data: updateData,
              });
            }
          }
        } else if (activity.entiteType === 'CLIENT' && (first_name || last_name)) {
          const client = await prisma.client.findUnique({
            where: { id: activity.entiteId },
            select: { nom: true, prenom: true, poste: true },
          });

          if (client) {
            const updateData: Record<string, string> = {};
            const isPhoneName = /^\+?\d[\d\s-]{6,}$/.test(client.nom);
            if (isPhoneName) {
              if (last_name) updateData.nom = last_name;
              if (first_name) updateData.prenom = first_name;
              console.log(`[Allo AI] Updated CLIENT name: ${client.nom} → ${first_name ?? ''} ${last_name ?? ''}`);
              namesUpdated++;
            }
            if (!client.poste && job_title) {
              updateData.poste = job_title;
            }

            if (Object.keys(updateData).length > 0) {
              await prisma.client.update({
                where: { id: activity.entiteId },
                data: updateData,
              });
            }
          }
        }
      }

      // 4. Create notification for user to review & validate actions/updates
      //    (NO auto-apply: the recruiter validates via notification → call summary page)
      const actionCount = summaryJson.action_items?.length ?? 0;
      const updateCount = summaryJson.info_updates?.length ?? 0;
      const contactName = summaryJson.interlocutor
        ? `${summaryJson.interlocutor.first_name ?? ''} ${summaryJson.interlocutor.last_name ?? ''}`.trim()
        : null;

      const notifParts: string[] = [];
      if (actionCount > 0) notifParts.push(`${actionCount} action${actionCount > 1 ? 's' : ''} proposée${actionCount > 1 ? 's' : ''}`);
      if (updateCount > 0) notifParts.push(`${updateCount} info${updateCount > 1 ? 's' : ''} à valider`);

      await notificationService.create({
        userId,
        type: 'AI_SUMMARY_READY',
        titre: `Analyse IA : appel ${contactName || 'inconnu'}`,
        contenu: notifParts.length > 0
          ? `${summaryJson.summary?.[0] ?? 'Appel analysé'} — ${notifParts.join(', ')}`
          : summaryJson.summary?.[0] ?? 'Appel analysé par IA',
        entiteType: activity.entiteType === 'CANDIDAT' ? 'CANDIDAT' : 'CLIENT',
        entiteId: activity.entiteId!,
      });
      tasksCreated++; // reuse counter for notifications created

      // Update activity title with real name if we found one
      if (summaryJson.interlocutor) {
        const { first_name, last_name } = summaryJson.interlocutor;
        if (first_name || last_name) {
          const contactName = `${first_name ?? ''} ${last_name ?? ''}`.trim();
          const currentActivity = await prisma.activite.findUnique({
            where: { id: activity.id },
            select: { titre: true, direction: true },
          });
          if (currentActivity?.titre?.match(/\+\d/)) {
            // Title contains a phone number → replace with real name
            const dirLabel = currentActivity.direction === 'ENTRANT' ? 'entrant' : 'sortant';
            await prisma.activite.update({
              where: { id: activity.id },
              data: { titre: `Appel ${dirLabel} - ${contactName}` },
            });
          }
        }
      }

    } catch (err: any) {
      console.error(`[Allo AI] Error processing activity ${activity.id}:`, err.message);
      errors.push(`${activity.id}: ${err.message}`);
    }
  }

  console.log(`[Allo AI] Done. Processed: ${processed}, Names updated: ${namesUpdated}, Fields: ${fieldsUpdated}, Notifications: ${tasksCreated}`);

  return {
    status: 'completed',
    processed,
    total: processable.length,
    namesUpdated,
    fieldsUpdated,
    notificationsSent: tasksCreated,
    errors: errors.length > 0 ? errors : undefined,
    message: `${processed} appels analysés par IA. ${namesUpdated} noms mis à jour, ${tasksCreated} notifications envoyées. Validez les actions proposées depuis vos notifications.`,
  };
}

// ─── SMS (via Allo) ────────────────────────────────

/**
 * Envoie un SMS via Allo depuis le numéro Allo du recruteur, puis logge
 * l'activité SMS sortante (type NOTE + metadata.channel='SMS' — pas de
 * migration d'enum nécessaire), affichée dans l'onglet Messages de la fiche.
 */
export async function sendSms(
  userId: string,
  toPhone: string,
  message: string,
  entite?: { entiteType?: string; entiteId?: string },
): Promise<{ success: boolean; error?: string }> {
  const apiKey = process.env.ALLO_API_KEY;
  const baseUrl = process.env.ALLO_BASE_URL || 'https://api.withallo.com';
  if (!apiKey) return { success: false, error: 'Allo non configuré (ALLO_API_KEY manquant)' };
  if (!toPhone) return { success: false, error: 'Numéro du destinataire manquant' };
  if (!message.trim()) return { success: false, error: 'Message vide' };

  const config = await prisma.integrationConfig.findFirst({ where: { userId, provider: 'allo' } });
  const from = (config?.config as any)?.alloNumber as string | undefined;
  if (!from) return { success: false, error: "Aucun numéro Allo configuré pour ton compte" };

  const to = toE164(toPhone);
  try {
    const res = await fetch(`${baseUrl}/v1/api/sms/fr`, {
      method: 'POST',
      headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, message: message.trim() }),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error('[Allo] SMS send failed:', res.status, errText);
      return { success: false, error: `Erreur API Allo (${res.status})` };
    }
    const result = (await res.json().catch(() => ({}))) as any;

    if (entite?.entiteType && entite?.entiteId) {
      await prisma.activite.create({
        data: {
          type: 'NOTE',
          direction: 'SORTANT',
          entiteType: entite.entiteType as any,
          entiteId: entite.entiteId,
          userId,
          titre: 'SMS envoyé',
          contenu: message.trim(),
          source: 'ALLO',
          metadata: { channel: 'SMS', from, to, smsId: result?.data?.id ?? result?.id ?? undefined },
        },
      });
    }
    return { success: true };
  } catch (err) {
    console.error('[Allo] SMS send error:', err);
    return { success: false, error: "Erreur réseau lors de l'envoi du SMS" };
  }
}

/**
 * Traite un webhook SMS entrant Allo (SMS_RECEIVED) : associe le numéro à un
 * candidat/client et logge l'activité SMS entrante. Les SMS_SENT sont déjà
 * loggés à l'envoi (sendSms) → ignorés ici pour éviter les doublons.
 */
export async function processSmsWebhook(payload: any): Promise<{ processed: boolean; reason?: string }> {
  if (payload.event !== 'SMS_RECEIVED') {
    return { processed: false, reason: `SMS event ${payload.event} ignoré` };
  }
  const externalPhone = payload.from || payload.fromNumber || '';
  const alloNumber = payload.to || payload.toNumber || '';
  const text = payload.message || payload.text || payload.body || '';
  if (!externalPhone || !text) return { processed: false, reason: 'payload SMS incomplet' };

  const match = await matchPhoneNumber(externalPhone);

  let recruiterId: string | undefined;
  if (alloNumber) {
    const configs = await prisma.integrationConfig.findMany({ where: { provider: 'allo' } });
    const owner = configs.find(
      (c) => userLines(c.config).includes(toE164(alloNumber)),
    );
    if (owner) recruiterId = owner.userId;
  }

  if (!match) return { processed: false, reason: `Numéro ${externalPhone} non associé` };

  await prisma.activite.create({
    data: {
      type: 'NOTE',
      direction: 'ENTRANT',
      entiteType: match.type as any,
      entiteId: match.id,
      ...(recruiterId ? { userId: recruiterId } : {}),
      titre: 'SMS reçu',
      contenu: text,
      source: 'ALLO',
      metadata: { channel: 'SMS', from: externalPhone, to: alloNumber },
    },
  });

  return { processed: true };
}

// ─── PUSH CONTACT TO ALLO ──────────────────────────

/**
 * Create a contact in Allo so caller-ID shows the name when they call back.
 * Silently skips if Allo is not configured or if the contact already exists.
 */
export async function pushContactToAllo(
  phone: string,
  data: { name?: string; lastName?: string; jobTitle?: string; email?: string },
): Promise<{ success: boolean; alloId?: string }> {
  const apiKey = process.env.ALLO_API_KEY;
  const baseUrl = process.env.ALLO_BASE_URL || 'https://api.withallo.com';

  if (!apiKey || !phone) return { success: false };

  // Normalize phone to E.164 (if not already)
  let e164 = phone.replace(/[\s.\-()]/g, '');
  if (!e164.startsWith('+')) {
    // French number without prefix
    if (e164.startsWith('0') && e164.length === 10) {
      e164 = '+33' + e164.slice(1);
    } else {
      e164 = '+' + e164;
    }
  }

  try {
    // Check if contact already exists in Allo
    const searchRes = await fetch(`${baseUrl}/v1/api/contacts?size=1&search=${encodeURIComponent(e164)}`, {
      headers: { Authorization: apiKey },
    });
    if (searchRes.ok) {
      const searchBody = await searchRes.json() as any;
      const existing = searchBody.data?.results || [];
      if (existing.length > 0) {
        return { success: true, alloId: existing[0].id };
      }
    }

    // Create the contact
    const body: Record<string, any> = {
      numbers: [e164],
    };
    if (data.name) body.name = data.name;
    if (data.lastName) body.last_name = data.lastName;
    if (data.jobTitle) body.job_title = data.jobTitle;
    if (data.email) body.emails = [data.email];

    const res = await fetch(`${baseUrl}/v1/api/contacts`, {
      method: 'POST',
      headers: {
        Authorization: apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error('[Allo] Failed to create contact:', res.status, errText);
      return { success: false };
    }

    const result = await res.json() as any;
    console.log(`[Allo] Contact created: ${data.name || ''} ${data.lastName || ''} → ${e164}`);
    return { success: true, alloId: result.data?.id };
  } catch (err) {
    console.error('[Allo] Error pushing contact:', err);
    return { success: false };
  }
}

/**
 * Push multiple contacts to Allo in batch (for CSV imports etc.).
 * Returns count of successfully created contacts.
 */
export async function pushContactsToAlloBatch(
  contacts: Array<{ phone: string; name?: string; lastName?: string; jobTitle?: string; email?: string }>,
): Promise<number> {
  let created = 0;
  for (const c of contacts) {
    if (!c.phone) continue;
    const result = await pushContactToAllo(c.phone, c);
    if (result.success) created++;
  }
  return created;
}

/**
 * Validate Allo webhook signature.
 */
export function validateWebhookSignature(
  body: string,
  signature: string | undefined,
): boolean {
  const webhookSecret = process.env.ALLO_WEBHOOK_SECRET;

  if (!webhookSecret) {
    console.warn('[Allo] No ALLO_WEBHOOK_SECRET configured, skipping signature validation');
    return true;
  }

  if (!signature) {
    return false;
  }

  const expected = crypto.createHmac('sha256', webhookSecret).update(body).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}
