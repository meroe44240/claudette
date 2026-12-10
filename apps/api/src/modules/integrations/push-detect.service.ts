/**
 * Détection des CV envoyés : point d'entrée historique, la logique est dans cv-send.service.ts.
 *
 *  - detectAllPushes : passage du cron (CV joints et liens Mini-Clay) ;
 *  - recordSubmissionWithoutAttachment : profil présenté au client avec un lien vers son CV,
 *    repéré par la synchro Gmail. Sans lien dans l'e-mail, rien n'est compté.
 */

import prisma from '../../lib/db.js';
import { detectAllCvSends, detectCvSendsForUser, applySend, type PlannedSend } from './cv-send.service.js';
import { countKey, resultFromRecipient, bestResult, nameSplits, sameName } from './cv-send.js';
import { matchEmail } from './gmail.service.js';
import { isPersonalEmail } from './allo.service.js';

export const detectAllPushes = detectAllCvSends;
export const detectPushesForUser = detectCvSendsForUser;

/** Lien vers un CV ou un profil : PDF, page « /cv/ », portail Propium. */
const CV_LINK = /https?:\/\/[^\s"'<>]*(\.pdf\b|\/cv\/|propium\.co)[^\s"'<>]*/i;

export async function recordSubmissionWithoutAttachment(
  userId: string,
  msg: { id: string; to: string[]; toRaw: string[]; subject: string; date: Date; snippet: string; body?: string },
  candidateName: string,
): Promise<'auto' | 'push' | 'doubt' | 'skip'> {
  const link = (msg.body || '').match(CV_LINK)?.[0];
  if (!link) return 'skip'; // pas de CV joint ni de lien : ne compte pas

  const key = `${msg.id}:${candidateName.toLowerCase()}`;
  const done = await prisma.activite.findFirst({ where: { metadata: { path: ['cvSend', 'key'], equals: key } }, select: { id: true } });
  if (done) return 'skip';

  // Destinataire professionnel le plus avancé (contact signé > prospect > reste).
  const recips: PlannedSend['recipient'][] = [];
  for (let i = 0; i < msg.to.length; i++) {
    const email = msg.to[i];
    if (!email || email.endsWith('@humanup.io') || isPersonalEmail(email)) continue;
    const m = await matchEmail(email);
    if (m?.type !== 'CLIENT') continue;
    const c = await prisma.client.findUnique({ where: { id: m.id }, select: { id: true, statutClient: true, entrepriseId: true, entreprise: { select: { nom: true } } } });
    if (!c) continue;
    recips.push({
      email, raw: msg.toRaw[i] || email, domain: email.split('@')[1], clientId: c.id, statut: c.statutClient,
      entrepriseId: c.entrepriseId, entrepriseNom: c.entreprise?.nom ?? null, result: resultFromRecipient(c.statutClient, true),
    });
  }
  if (!recips.length) return 'skip';
  const result0 = bestResult(recips.map((r) => r.result));
  const recipient = recips.find((r) => r.result === result0)!;

  const splits = nameSplits(candidateName);
  const pool = splits.length
    ? await prisma.candidat.findMany({
        where: { OR: candidateName.split(/\s+/).filter((t) => t.length >= 2).map((t) => ({ nom: { contains: t, mode: 'insensitive' as const } })) },
        select: { id: true, prenom: true, nom: true }, take: 200,
      })
    : [];
  const hits = pool.filter((c) => splits.some((s) => sameName(c.prenom, s.prenom) && sameName(c.nom, s.nom)));
  const candidat = hits.length === 1 ? hits[0] : null;
  const result = candidat ? result0 : 'TO_CONFIRM';
  const societe = recipient.entrepriseId ?? recipient.domain;
  const ck = countKey({ candidatId: candidat?.id, fileName: candidat ? null : candidateName, societe });
  const counted = !(await prisma.activite.findFirst({
    where: { AND: [{ metadata: { path: ['cvSend', 'countKey'], equals: ck } }, { metadata: { path: ['cvSend', 'counted'], equals: true } }] },
    select: { id: true },
  }));

  await applySend(userId, {
    messageId: msg.id, key, sentAt: msg.date, subject: msg.subject, via: 'link', result,
    reason: candidat ? undefined : hits.length > 1 ? `${hits.length} candidates named "${candidateName}"` : `candidate "${candidateName}" not found`,
    cvLink: link, candidateName, candidat, recipient, societe, countKey: ck, counted,
  });
  return result === 'CLIENT_SUBMISSION' ? 'auto' : result === 'PUSH' ? 'push' : 'doubt';
}
