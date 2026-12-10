import { describe, it, expect } from 'vitest';
import {
  resultFromRecipient, bestResult, isNonCvDocument, isCvAttachment, nameFromCvFilename,
  nameSplits, sameName, miniClayCvLinks, countKey,
} from './cv-send.js';

describe('resultFromRecipient', () => {
  it('mandat signé ou récurrent : soumission client', () => {
    expect(resultFromRecipient('MANDAT_SIGNE', true)).toBe('CLIENT_SUBMISSION');
    expect(resultFromRecipient('RECURRENT', true)).toBe('CLIENT_SUBMISSION');
  });
  it('prospect : push', () => {
    for (const s of ['LEAD', 'PREMIER_CONTACT', 'BESOIN_QUALIFIE', 'PROPOSITION_ENVOYEE']) expect(resultFromRecipient(s, true)).toBe('PUSH');
  });
  it('société inconnue : push', () => {
    expect(resultFromRecipient(null, false)).toBe('PUSH');
  });
  it('inactif ou contact inconnu d’une société connue : à confirmer', () => {
    expect(resultFromRecipient('INACTIF', true)).toBe('TO_CONFIRM');
    expect(resultFromRecipient(null, true)).toBe('TO_CONFIRM');
  });
  it('plusieurs destinataires : le plus avancé', () => {
    expect(bestResult(['TO_CONFIRM', 'PUSH'])).toBe('PUSH');
    expect(bestResult(['PUSH', 'CLIENT_SUBMISSION'])).toBe('CLIENT_SUBMISSION');
  });
});

describe('documents', () => {
  it('écarte les pièces administratives de la semaine du 30/11', () => {
    for (const f of ['RICE.pdf', 'AttestationDeDroits_2026-11-30.pdf', "Ishaka ABDALLAH carte d'identité verso.pdf", 'Carte vitale (2).pdf',
      'Fiche information intérimaire.docx.pdf', 'Relevé Heures HumanUp-Artemis (2).pdf', 'Contrat_Alveor_01-03-2027.pdf']) {
      expect(isNonCvDocument(f)).toBe(true);
    }
  });
  it('garde les CV', () => {
    for (const f of ['LE GAL Bérangère_CV.pdf', 'DINEUR Emeric_CV.pdf', 'LESCEUX Solhan_CV (1).pdf', 'Jaouani AYMEN - Technicien Fraiseur.pdf']) {
      expect(isCvAttachment(f)).toBe(true);
    }
  });
  it('lit le nom du candidat', () => {
    expect(nameFromCvFilename('LE GAL Bérangère_CV.pdf')).toBe('LE GAL Bérangère');
    expect(nameFromCvFilename('LESCEUX Solhan_CV (1).pdf')).toBe('LESCEUX Solhan');
    expect(nameFromCvFilename('CV - Roxana Rendon.pdf')).toBe('Roxana Rendon');
  });
  it('propose les découpages prénom / nom', () => {
    expect(nameSplits('LE GAL Bérangère')).toContainEqual({ prenom: 'Bérangère', nom: 'LE GAL' });
    expect(nameSplits('Solhan')).toEqual([]);
  });
  it('compare les noms sans accents ni casse', () => {
    expect(sameName('Bérangère', 'BERANGERE')).toBe(true);
    expect(sameName('Le Gal', 'Le-Gal')).toBe(true);
    expect(sameName('Le Gal', 'Le Gall')).toBe(false);
  });
});

describe('Mini-Clay', () => {
  it('trouve le lien du CV', () => {
    const t = 'Son CV complet est ici : CV - Chargé d\'affaires\n[https://humanup-sales.mini-clay.fr/cv/Johnson_Controls_3d6952.pdf]';
    expect(miniClayCvLinks(t)).toEqual(['https://humanup-sales.mini-clay.fr/cv/Johnson_Controls_3d6952.pdf']);
  });
  it('rien sans lien', () => {
    expect(miniClayCvLinks('Bonjour, voici un profil')).toEqual([]);
  });
});

describe('countKey', () => {
  it('un compte par candidat et par société', () => {
    expect(countKey({ candidatId: 'a', societe: 'TMR' })).toBe(countKey({ candidatId: 'a', societe: 'tmr' }));
    expect(countKey({ cvLink: 'https://x/cv/1.pdf', societe: 'printemps.com' })).not.toBe(countKey({ cvLink: 'https://x/cv/1.pdf', societe: 'printemps.fr' }));
  });
});
