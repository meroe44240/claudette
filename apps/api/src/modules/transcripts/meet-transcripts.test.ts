import { describe, it, expect } from 'vitest';
import { docKindOf, pickDriveDoc, normaliseTitle } from './meet-transcripts.service.js';

describe('docKindOf', () => {
  it('reconnaît les titres Google FR et EN', () => {
    expect(docKindOf('Jane Doe and John Smith - 2026/12/03 15:00 CET - Notes by Gemini')).toBe('gemini_notes');
    expect(docKindOf('Premier Échange Candidat (Paul Martin) - 2026/12/02 17:59 GMT+07:00 - Notes par Gemini')).toBe('gemini_notes');
    expect(docKindOf('Notes de Gemini')).toBe('gemini_notes');
    expect(docKindOf('Call with Max (Alex Test) - 2026/12/02 21:00 GMT+07:00 - Transcript')).toBe('transcript');
    expect(docKindOf('Fiche de poste CFO')).toBeNull();
  });
});

describe('pickDriveDoc', () => {
  const files = [
    { id: 'a', name: 'Call with Max, Humanup Executive Search (Alex Test) - 2026/12/02 21:00 GMT+07:00 - Transcript' },
    { id: 'b', name: 'Call with Max, Humanup Executive Search (Sam Exemple) - 2026/12/02 22:00 GMT+07:00 - Transcript' },
    { id: 'c', name: 'Morning Brief - 2026/12/02 10:00 CET - Notes by Gemini' },
  ];
  it('prend le document dont le titre commence par celui de l’événement', () => {
    expect(pickDriveDoc('Call with Max, Humanup Executive Search (Sam Exemple)', files)?.id).toBe('b');
  });
  it('ne prend rien si aucun titre ne correspond', () => {
    expect(pickDriveDoc('Call with Max, Humanup Executive Search (Kim Autre)', files)).toBeNull();
  });
  it('préfère la transcription aux notes Gemini', () => {
    const both = [
      { id: 'n', name: 'Entretien X - 2026/12/02 10:00 CET - Notes by Gemini' },
      { id: 't', name: 'Entretien X - 2026/12/02 10:00 CET - Transcript' },
    ];
    expect(pickDriveDoc('Entretien X', both)?.id).toBe('t');
  });
  it('accepte une réunion sans titre seulement si son dossier porte le code Meet', () => {
    const untitled = [{ id: 'u', name: 'Réunion commencée à 2026/12/04 12:01 CET - Notes par Gemini', folder: 'abc-defg-hij - 2026/12/04 12:01 CET' }];
    expect(pickDriveDoc('Entretien BDR - Paul Martin', untitled, 'abc-defg-hij')?.id).toBe('u');
    // Autre entretien de la même matinée : pas ce document.
    expect(pickDriveDoc('Premier Échange Candidat (Lucie Durand)', untitled, 'xyz-wxyz-xyz')).toBeNull();
    expect(pickDriveDoc('Entretien BDR - Paul Martin', untitled, null)).toBeNull();
  });
  it('normalise accents et ponctuation', () => {
    expect(normaliseTitle('Premier échange – Aurélie TEST x HumanUp')).toBe('premier echange aurelie test x humanup');
  });
});
