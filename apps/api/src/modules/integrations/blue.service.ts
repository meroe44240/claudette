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

// ─── Prises de contact ──────────────────────────────

/** Une prise de contact : Blue passe le profil en « Contacted » s'il est dans une shortlist et encore à contacter. */
export interface BlueContact {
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

interface OutgoingActivity {
  type: string;
  entiteId: string | null;
  createdAt: Date;
  metadata: unknown;
  user: { email: string } | null;
}
interface Fiche { id: string; email: string | null; telephone: string | null }

const strings = (v: unknown) => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && !!x.trim());
const addresses = (v: unknown) => strings(v).flatMap((x) => x.toLowerCase().match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? []);

/** Mails, appels et SMS envoyés → prises de contact. Un CV envoyé au client est rangé sur le candidat : seul le destinataire compte. */
export function contactsFromActivities(activities: OutgoingActivity[], candidats: Fiche[]): BlueContact[] {
  const byId = new Map(candidats.map((c) => [c.id, c]));
  return activities.flatMap((a): BlueContact[] => {
    if (!a.user) return [];
    const m = (a.metadata ?? {}) as Record<string, unknown>;
    const fiche = a.entiteId ? byId.get(a.entiteId) : undefined;
    const base = { userEmail: a.user.email, at: a.createdAt.toISOString() };
    if (a.type === 'EMAIL') {
      const emails = addresses(m.to);
      if (!emails.length) return [];
      const direct = !!fiche?.email && emails.includes(fiche.email.toLowerCase());
      return [{ ...base, emails, ...(direct ? { candidateId: fiche!.id } : {}) }];
    }
    // appel, ou SMS (enregistré en note)
    if (a.type !== 'APPEL' && m.channel !== 'SMS') return [];
    const phones = [...strings(m.to), ...strings(m.unidentifiedPhone), ...strings(fiche?.telephone)];
    if (!phones.length && !fiche) return [];
    return [{ ...base, phones, ...(fiche ? { candidateId: fiche.id } : {}) }];
  });
}

const LOOKBACK_MS = 3 * 24 * 3600 * 1000;

/** Toutes les 10 minutes. Relire trois jours est sans effet sur ce qui est déjà traité et rattrape les synchros en retard. */
export async function pushRecentContacts(): Promise<{ updated: number }> {
  const { default: prisma } = await import('../../lib/db.js');
  const activities = await prisma.activite.findMany({
    where: {
      direction: 'SORTANT', isTache: false, userId: { not: null }, createdAt: { gte: new Date(Date.now() - LOOKBACK_MS) },
      OR: [{ type: { in: ['EMAIL', 'APPEL'] } }, { type: 'NOTE', metadata: { path: ['channel'], equals: 'SMS' } }],
    },
    select: { type: true, entiteType: true, entiteId: true, createdAt: true, metadata: true, user: { select: { email: true } } },
    orderBy: { createdAt: 'asc' },
  });
  const ids = [...new Set(activities.flatMap((a) => (a.entiteType === 'CANDIDAT' && a.entiteId ? [a.entiteId] : [])))];
  const candidats = await prisma.candidat.findMany({ where: { id: { in: ids } }, select: { id: true, email: true, telephone: true } });
  const contacts = contactsFromActivities(activities, candidats);
  let updated = 0;
  for (let i = 0; i < contacts.length; i += 500) updated += (await pushContacts(contacts.slice(i, i + 500))).updated;
  return { updated };
}
