/**
 * Règles pures des envois de CV par e-mail.
 *
 *  - soumission client : le destinataire est un contact au statut « Mandat signé » ou « Récurrent » ;
 *  - push : le destinataire est un prospect (Lead, Premier contact, Besoin qualifié,
 *    Proposition envoyée) ou une société inconnue de Propium ;
 *  - à confirmer : tout le reste (contact inactif, contact inconnu d'une société connue,
 *    candidat impossible à identifier).
 * Un envoi compte une fois par candidat (ou par lien de CV) et par société.
 */

export type CvSendResult = 'CLIENT_SUBMISSION' | 'PUSH' | 'TO_CONFIRM';

const SIGNE = new Set(['MANDAT_SIGNE', 'RECURRENT']);
const PROSPECT = new Set(['LEAD', 'PREMIER_CONTACT', 'BESOIN_QUALIFIE', 'PROPOSITION_ENVOYEE']);

/**
 * Résultat d'après le destinataire.
 * statut : statut du contact trouvé dans Propium (null si pas de contact).
 * societeConnue : la société du destinataire existe dans Propium.
 */
export function resultFromRecipient(statut: string | null | undefined, societeConnue: boolean): CvSendResult {
  if (statut && SIGNE.has(statut)) return 'CLIENT_SUBMISSION';
  if (statut && PROSPECT.has(statut)) return 'PUSH';
  if (!statut && !societeConnue) return 'PUSH';
  return 'TO_CONFIRM';
}

/** Plusieurs destinataires : le plus avancé l'emporte (soumission client > push > à confirmer). */
export function bestResult(results: CvSendResult[]): CvSendResult {
  if (results.includes('CLIENT_SUBMISSION')) return 'CLIENT_SUBMISSION';
  if (results.includes('PUSH')) return 'PUSH';
  return 'TO_CONFIRM';
}

const sansAccents = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

// Documents qui ne sont pas des CV : administratif, identité, paie, temps passé.
const NON_CV = /\b(facture|invoice|devis|contrat|contract|proforma|bon de commande|rib|rice|kbis|attestation|attestationdedroits|bulletin|paie|paiement|honoraires?|reglement|remboursement|avoir|acompte|releve|heures?|timesheet|feuille de temps|carte d ?identite|identite|cni|passeport|passport|titre de sejour|carte vitale|vitale|mutuelle|fiche information|fiche d ?information|justificatif|domicile|permis|diplome|certificat|planning|conditions generales|cgv|proposition commerciale)\b/i;

/** Le nom de fichier est celui d'un document administratif, pas d'un CV. */
export function isNonCvDocument(filename: string): boolean {
  const n = sansAccents(filename).replace(/\.(pdf|docx?|odt)$/i, '').replace(/[_\-.()]+/g, ' ').replace(/'/g, ' ');
  if (/\b(cv|resume|curriculum)\b/i.test(n)) return false;
  return NON_CV.test(n);
}

/** Pièce jointe candidate au statut de CV (format bureautique et pas un document administratif). */
export function isCvAttachment(filename: string): boolean {
  return /\.(pdf|docx?|odt)$/i.test(filename) && !isNonCvDocument(filename);
}

/**
 * Nom du candidat lu dans le nom du fichier : « LE GAL Bérangère_CV.pdf » → « LE GAL Bérangère »,
 * « CV - Roxana Rendon (1).pdf » → « Roxana Rendon ». Chaîne vide si rien d'exploitable.
 */
export function nameFromCvFilename(filename: string): string {
  return filename
    .replace(/\.(pdf|docx?|odt)$/i, '')
    .replace(/\(\d+\)/g, ' ')
    .replace(/[_\-|.,]+/g, ' ')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(^|\s)(cv|dossier|profil|resume|résumé|one ?pager|candidature|anonymis[ée]e?|curriculum|vitae|humanup|final|v\d)(?=\s|$)/giu, ' ')
    .replace(/\d+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Découpages possibles d'un nom en (prénom, nom) : « LE GAL Bérangère » donne
 * [Le Gal / Bérangère], [Bérangère / Le Gal], [Le / Gal Bérangère]…
 */
export function nameSplits(name: string): Array<{ prenom: string; nom: string }> {
  const t = name.split(/\s+/).filter((w) => w.replace(/[^\p{L}]/gu, '').length >= 1);
  if (t.length < 2 || t.length > 5) return [];
  const out: Array<{ prenom: string; nom: string }> = [];
  for (let i = 1; i < t.length; i++) {
    const a = t.slice(0, i).join(' ');
    const b = t.slice(i).join(' ');
    out.push({ prenom: a, nom: b }, { prenom: b, nom: a });
  }
  return out;
}

/** Comparaison de noms sans casse, accents, tirets ni espaces multiples. */
export function sameName(a: string | null | undefined, b: string | null | undefined): boolean {
  const n = (s: string | null | undefined) => sansAccents(String(s || '')).toLowerCase().replace(/[-'’]/g, ' ').replace(/\s+/g, ' ').trim();
  return !!n(a) && n(a) === n(b);
}

/** Liens de CV Mini-Clay dans le texte d'un e-mail (profil anonyme envoyé en prospection). */
export function miniClayCvLinks(text: string): string[] {
  const found = text.match(/https?:\/\/[a-z0-9.-]*mini-clay\.[a-z]+\/cv\/[^\s"'<>\])]+/gi) || [];
  return Array.from(new Set(found.map((u) => u.replace(/[.,;]+$/, ''))));
}

/** Clé de comptage : un envoi par candidat (ou lien de CV) et par société. */
export function countKey(p: { candidatId?: string | null; cvLink?: string | null; fileName?: string | null; societe: string }): string {
  const qui = p.candidatId ? `c:${p.candidatId}` : p.cvLink ? `l:${p.cvLink.toLowerCase()}` : `f:${(p.fileName || '').toLowerCase()}`;
  return `${qui}|${p.societe.toLowerCase()}`;
}
