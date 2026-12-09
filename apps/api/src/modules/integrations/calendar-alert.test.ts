import { describe, it, expect } from 'vitest';
import { selfDeclined, workingHoursBetween } from './calendar-alert.js';

describe('selfDeclined', () => {
  it('invitation refusée par la personne', () => {
    expect(selfDeclined({ attendees: [{ email: 'a@humanup.io', self: true, responseStatus: 'declined' }] })).toBe(true);
  });
  it('refus reconnu par l’e-mail quand self manque', () => {
    expect(selfDeclined({ attendees: [{ email: 'A@humanup.io', responseStatus: 'declined' }] }, 'a@humanup.io')).toBe(true);
  });
  it('refus d’un autre invité : pas concerné', () => {
    expect(selfDeclined({ attendees: [{ email: 'x@client.fr', responseStatus: 'declined' }, { email: 'a@humanup.io', self: true, responseStatus: 'accepted' }] })).toBe(false);
  });
  it('sans invités', () => {
    expect(selfDeclined({})).toBe(false);
  });
});

describe('workingHoursBetween', () => {
  it('compte les heures d’un jour ouvré', () => {
    expect(workingHoursBetween(new Date('2026-12-08T09:00:00+01:00'), new Date('2026-12-08T18:00:00+01:00'))).toBe(9);
  });
  it('ne compte pas le week-end', () => {
    // vendredi 12h → lundi 12h : 12 h vendredi + 12 h lundi
    expect(workingHoursBetween(new Date('2026-12-04T12:00:00+01:00'), new Date('2026-12-07T12:00:00+01:00'))).toBe(24);
  });
  it('zéro si les dates sont inversées', () => {
    expect(workingHoursBetween(new Date('2026-12-08T10:00:00Z'), new Date('2026-12-08T09:00:00Z'))).toBe(0);
  });
});
