import { describe, expect, it } from 'vitest';

import { canonical, parseNumberWord, reconcile, saysTheSame, type ReconcileInput } from '../../src/main/dictation/reconcile';

const merge = (input: Partial<ReconcileInput> & Pick<ReconcileInput, 'draft' | 'polished' | 'final'>) =>
  reconcile({ level: 'none', terms: [], ...input });

const text = (input: Parameters<typeof merge>[0]) => {
  const result = merge(input);
  return result.kind === 'conflict' ? `conflict: ${result.reason}` : result.text;
};

describe('what a word says', () => {
  it('reads German number words', () => {
    expect(['zwei', 'zwölf', 'dreizehn', 'siebzehn', 'einundzwanzig', 'zweihundertvier', 'tausendzweihundertfünfzig', 'achtundvierzigtausendfünfhundert'].map(parseNumberWord))
      .toEqual([2, 12, 13, 17, 21, 204, 1250, 48500]);
    expect(['ein', 'und', 'hundertprozentig', 'zweifel', 'wunderbar', 'achtung'].map(parseNumberWord)).toEqual([null, null, null, null, null, null]);
  });

  it('ignores how it is written', () => {
    expect(canonical('E-Mail,')).toBe(canonical('Email'));
    expect(canonical('14.30')).toBe(canonical('14:30'));
    expect(canonical('48.500')).toBe(canonical('48500'));
    expect(canonical('Grüße')).toBe(canonical('grüsse'));
    expect(canonical('4,5')).not.toBe(canonical('45'));
    expect(canonical('3.')).toBe(canonical('drei'));
  });

  it('sees through spelling, but not through different words', () => {
    expect(saysTheSame('der Pull-Request 482 kostet zehn Prozent mehr', 'Der Pull Request 482 kostet 10% mehr.')).toBe(true);
    expect(saysTheSame('312 und 318', '312 von 318')).toBe(false);
    expect(saysTheSame('kann ich', 'kann nicht')).toBe(false);
  });
});

describe('carrying a polish over to the final transcript', () => {
  it('takes it as it is when both say the same', () => {
    expect(
      merge({ draft: 'hallo herr müller wir treffen uns um 14.30 uhr', final: 'Hallo Herr Müller wir treffen uns um 14:30 Uhr', polished: 'Hallo Herr Müller, wir treffen uns um 14:30 Uhr.' }),
    ).toEqual({ kind: 'same', text: 'Hallo Herr Müller, wir treffen uns um 14:30 Uhr.' });
  });

  it('puts the final words in place of the misheard ones and keeps the punctuation', () => {
    expect(text({ draft: 'die tests laufen mit 312 und 318 erfolgreich', final: 'Die Tests laufen mit 312 von 318 erfolgreich.', polished: 'Die Tests laufen mit 312 von 318 erfolgreich.' }))
      .toBe('Die Tests laufen mit 312 von 318 erfolgreich.');
    expect(text({ draft: 'das macht jonas ruh, oder anna', final: 'das macht Jonas Truh oder Anna', polished: 'Das macht Jonas Ruh, oder Anna?' }))
      .toBe('Das macht Jonas Truh, oder Anna?');
    expect(text({ draft: 'schreibt mir eine mail', final: 'schreib mir eine Mail', polished: 'Schreibt mir eine Mail.' })).toBe('Schreib mir eine Mail.');
  });

  it('adds words the draft missed, also a "nicht" and also at the end', () => {
    expect(text({ draft: 'wir sollten das heute deployen', final: 'wir sollten das heute nicht deployen', polished: 'Wir sollten das heute deployen.' }))
      .toBe('Wir sollten das heute nicht deployen.');
    expect(text({ draft: 'wir sehen uns dann', final: 'wir sehen uns dann morgen', polished: 'Wir sehen uns dann.' })).toBe('Wir sehen uns dann morgen.');
  });

  it('drops words that were not said', () => {
    expect(text({ draft: 'und ja das passt so', final: 'ja das passt so', polished: 'Und ja, das passt so.' })).toBe('Ja, das passt so.');
  });

  it('keeps paragraphs and lists', () => {
    const polished = 'Wir brauchen:\n\n- Brot\n- Mich\n- Eier';
    expect(text({ draft: 'wir brauchen brot mich eier', final: 'wir brauchen Brot Milch Eier', polished })).toBe('Wir brauchen:\n\n- Brot\n- Milch\n- Eier');
  });
});

describe('giving up, so the final transcript gets its own polish', () => {
  const conflict = (input: Parameters<typeof merge>[0]) => expect(text(input)).toMatch(/^conflict/);

  it('when the model rewrote the misheard words', () => {
    conflict({ draft: 'ich habe versucht geld abzugeben', final: 'ich habe versucht Geld abzuleben', polished: 'Ich habe versucht, Geld abzuheben.' });
  });

  it('when a whole stretch differs', () => {
    conflict({ draft: 'das ist gut', final: 'das wollte ich dir schon lange einmal sagen', polished: 'Das ist gut.' });
  });

  it('when the dictionary might have a say', () => {
    conflict({ draft: 'frag frau meier danach', final: 'frag Frau Jilmaz danach', polished: 'Frag Frau Meier danach.', terms: ['Yilmaz'] });
  });

  it('when a filler or a correction appears that polishing acts on', () => {
    const input = { draft: 'am freitag am donnerstag', final: 'am Freitag nee am Donnerstag', polished: 'Am Freitag, am Donnerstag.' };
    conflict({ ...input, level: 'medium' });
  });

  it('when a sentence ends inside the difference', () => {
    conflict({ draft: 'für rückfragen erreichen sie mich', final: 'für Rückfragen erreicht. Verbrechen Sie mich', polished: 'Für Rückfragen erreichen Sie mich.' });
  });

  it('when the surroundings were rephrased', () => {
    conflict({ draft: 'ich würde gern am montag kommen', final: 'ich würde gern am Mittwoch kommen', polished: 'Mein Besuch passt zum Wochenstart.', level: 'high' });
  });
});
