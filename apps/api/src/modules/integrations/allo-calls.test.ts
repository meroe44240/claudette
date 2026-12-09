import { describe, it, expect } from 'vitest';
import { toE164, userLines, answeredByFromAllo, ownerOfLine } from './allo-calls.js';

describe('toE164', () => {
  it('garde un numéro déjà en E.164', () => {
    expect(toE164('+19176727912')).toBe('+19176727912');
  });
  it('convertit un numéro français en 0X', () => {
    expect(toE164('06 44 64 72 12')).toBe('+33644647212');
  });
  it('convertit le préfixe 00', () => {
    expect(toE164('0033644604330')).toBe('+33644604330');
  });
});

describe('userLines', () => {
  it('réunit alloNumber et alloNumbers sans doublon', () => {
    expect(userLines({ alloNumber: '+33757599122', alloNumbers: ['+16692397867', '07 57 59 91 22'] })).toEqual([
      '+33757599122',
      '+16692397867',
    ]);
  });
  it('rend une liste vide sans configuration', () => {
    expect(userLines({ webhookConfigured: true })).toEqual([]);
  });
});

describe('answeredByFromAllo', () => {
  it('sortant décroché : human', () => {
    expect(answeredByFromAllo('outbound', 'ANSWERED')).toBe('human');
  });
  it('sortant sur messagerie : voicemail', () => {
    expect(answeredByFromAllo('outbound', 'VOICEMAIL')).toBe('voicemail');
  });
  it('sortant sans réponse : no_answer', () => {
    expect(answeredByFromAllo('outbound', 'CLOSED')).toBe('no_answer');
  });
  it('valeur inconnue : unknown', () => {
    expect(answeredByFromAllo('outbound', undefined)).toBe('unknown');
  });
  it('entrant : pas d’issue', () => {
    expect(answeredByFromAllo('inbound', 'ANSWERED')).toBeNull();
  });
});

describe('ownerOfLine', () => {
  const owners = [
    { userId: 'max', config: { alloNumber: '+19176727912' } },
    { userId: 'lea', config: { alloNumber: '+33757599122' } },
  ];
  it('retrouve le propriétaire en E.164', () => {
    expect(ownerOfLine('+19176727912', owners)).toBe('max');
    expect(ownerOfLine('07 57 59 91 22', owners)).toBe('lea');
  });
  it('ne rattache pas une ligne inconnue', () => {
    expect(ownerOfLine('+447451263671', owners)).toBeNull();
  });
});
