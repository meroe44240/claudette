import { AppError } from '../../lib/errors.js';

/**
 * Blue (appli de sourcing, dossier /opt/humanup-harvest) : compteurs par sourceur sur un mandat.
 * Lu sur son port interne, joignable seulement depuis le réseau Docker du serveur.
 */
const blueUrl = () => (process.env.BLUE_INTERNAL_URL || 'http://humanup-harvest:4101').replace(/\/$/, '');

export interface BlueCounts {
  found: number;
  viewed: number;
  shortlisted: number;
  contacted: number;
  replied: number;
  interested: number;
  inPropium: number;
}
export interface BlueActivity {
  total: BlueCounts;
  people: Array<BlueCounts & { name: string; email: string | null; lastActivityAt: string | null }>;
}

export async function getMandatBlueActivity(mandatId: string): Promise<BlueActivity> {
  let res: Response;
  try {
    res = await fetch(`${blueUrl()}/stats/mandates/${encodeURIComponent(mandatId)}`, { signal: AbortSignal.timeout(8_000) });
  } catch {
    throw new AppError(502, 'Blue ne répond pas');
  }
  if (!res.ok) throw new AppError(502, 'Blue ne répond pas');
  const body = (await res.json()) as BlueActivity;
  return { total: body.total, people: body.people };
}

// ─── Prises de contact et réponses ──────────────────────────────

/** Un échange avec un profil en shortlist : envoyé, Blue le passe en « Contacted » ; reçu (replied), en « Replied ». */
export interface BlueContact {
  kind?: 'replied';
  userEmail: string;
  at: string;
  linkedinIds?: string[];
  emails?: string[];
  phones?: string[];
  candidateId?: string;
}

export async function pushContacts(contacts: BlueContact[]): Promise<{ updated: number }> {
  if (!contacts.length) return { updated: 0 };
  let res: Response;
  try {
    res = await fetch(`${blueUrl()}/contacts`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contacts }), signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new AppError(502, 'Blue ne répond pas');
  }
  if (!res.ok) throw new AppError(502, 'Blue ne répond pas');
  return (await res.json()) as { updated: number };
}

interface Exchange {
  type: string;
  direction: string | null;
  titre: string | null;
  entiteId: string | null;
  createdAt: Date;
  metadata: unknown;
  user: { email: string } | null;
}
interface Fiche { id: string; email: string | null; telephone: string | null }

const strings = (v: unknown) => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && !!x.trim());
const addresses = (v: unknown) => strings(v).flatMap((x) => x.toLowerCase().match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? []);

/** Réponses automatiques d'absence : personne n'a répondu. */
const AUTO_REPLY = /automatic reply|auto(matic)?[- ]?reply|r[ée]ponse automatique|out of (the )?office|absence du bureau|message d['’]absence/i;

/** Mails, appels et SMS envoyés → prises de contact ; reçus → réponses. Un CV envoyé au client est rangé sur le candidat : seul le destinataire compte. */
export function contactsFromActivities(activities: Exchange[], candidats: Fiche[]): BlueContact[] {
  const byId = new Map(candidats.map((c) => [c.id, c]));
  return activities.flatMap((a): BlueContact[] => {
    if (!a.user) return [];
    const m = (a.metadata ?? {}) as Record<string, unknown>;
    const fiche = a.entiteId ? byId.get(a.entiteId) : undefined;
    const received = a.direction === 'ENTRANT';
    const base = { ...(received ? { kind: 'replied' as const } : {}), userEmail: a.user.email, at: a.createdAt.toISOString() };
    if (a.type === 'EMAIL') {
      const emails = addresses(received ? m.from : m.to);
      if (!emails.length || (received && AUTO_REPLY.test(a.titre ?? ''))) return [];
      const direct = !!fiche?.email && emails.includes(fiche.email.toLowerCase());
      return [{ ...base, emails, ...(direct ? { candidateId: fiche!.id } : {}) }];
    }
    // appel, ou SMS (enregistré en note)
    if (a.type !== 'APPEL' && m.channel !== 'SMS') return [];
    const phones = [...strings(received ? m.from : m.to), ...strings(m.unidentifiedPhone), ...strings(fiche?.telephone)];
    if (!phones.length && !fiche) return [];
    return [{ ...base, phones, ...(fiche ? { candidateId: fiche.id } : {}) }];
  });
}

/** SMS lu chez Allo : seuls le numéro, le sens et la date servent, jamais le texte. */
interface AlloSms { type: string; message_type?: string; direction: string; contact_number?: string | null; date: string; user?: { email?: string | null } | null }

export function contactsFromSms(items: AlloSms[], lineOwner: string): BlueContact[] {
  return items.flatMap((s): BlueContact[] => {
    if (s.type !== 'SMS' || s.message_type === 'FAX' || !s.contact_number) return [];
    return [{ ...(s.direction === 'INBOUND' ? { kind: 'replied' as const } : {}), userEmail: s.user?.email || lineOwner, at: s.date, phones: [s.contact_number] }];
  });
}

/** Les SMS écrits dans l'app Allo n'arrivent pas dans Propium : on les lit chez Allo, avec la clé de chaque personne. */
async function recentSms(since: Date): Promise<BlueContact[]> {
  const [{ default: prisma }, { userLines }] = await Promise.all([import('../../lib/db.js'), import('./allo-calls.js')]);
  const configs = await prisma.integrationConfig.findMany({
    where: { provider: 'allo', enabled: true, accessToken: { not: null } },
    select: { userId: true, accessToken: true, config: true },
  });
  const users = await prisma.user.findMany({ where: { id: { in: configs.map((c) => c.userId) } }, select: { id: true, email: true } });
  const base = process.env.ALLO_BASE_URL || 'https://api.withallo.com';
  const out: BlueContact[] = [];
  for (const c of configs) {
    const owner = users.find((u) => u.id === c.userId)?.email;
    if (!owner) continue;
    for (const line of userLines(c.config)) {
      try {
        for (let page = 1; page <= 5; page++) {
          const res = await fetch(`${base}/v2/api/conversations/items/search`, {
            method: 'POST',
            headers: { Authorization: `Api-Key ${c.accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'SMS', allo_number: line, date_from: since.toISOString().slice(0, 10), page, size: 100 }),
            signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) throw new Error(`Allo ${res.status}`);
          const body = (await res.json()) as { data?: AlloSms[]; pagination?: { has_more?: boolean } };
          out.push(...contactsFromSms(body.data ?? [], owner));
          if (!body.pagination?.has_more) break;
        }
      } catch (err) {
        // une ligne illisible ne bloque ni les autres, ni les mails et appels
        console.error(`[Blue] SMS de ${owner} non lus :`, (err as Error).message);
      }
    }
  }
  return out;
}

const LOOKBACK_MS = 3 * 24 * 3600 * 1000;

/** Toutes les 10 minutes. Relire trois jours est sans effet sur ce qui est déjà traité et rattrape les synchros en retard. */
export async function pushRecentContacts(): Promise<{ updated: number }> {
  const { default: prisma } = await import('../../lib/db.js');
  const since = new Date(Date.now() - LOOKBACK_MS);
  const activities = await prisma.activite.findMany({
    where: {
      direction: { in: ['SORTANT', 'ENTRANT'] }, isTache: false, userId: { not: null }, createdAt: { gte: since },
      OR: [{ type: { in: ['EMAIL', 'APPEL'] } }, { type: 'NOTE', metadata: { path: ['channel'], equals: 'SMS' } }],
    },
    select: { type: true, direction: true, titre: true, entiteType: true, entiteId: true, createdAt: true, metadata: true, user: { select: { email: true } } },
    orderBy: { createdAt: 'asc' },
  });
  const ids = [...new Set(activities.flatMap((a) => (a.entiteType === 'CANDIDAT' && a.entiteId ? [a.entiteId] : [])))];
  const candidats = await prisma.candidat.findMany({ where: { id: { in: ids } }, select: { id: true, email: true, telephone: true } });
  // Blue remet chaque lot dans l'ordre ; entre lots, l'ordre vient d'ici
  const contacts = [...contactsFromActivities(activities, candidats), ...(await recentSms(since))].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  let updated = 0;
  for (let i = 0; i < contacts.length; i += 500) updated += (await pushContacts(contacts.slice(i, i + 500))).updated;
  return { updated };
}
