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
    expect(text({ draft: 'legt mir eine mail an', final: 'leg mir eine Mail an', polished: 'Legt mir eine Mail an.' })).toBe('Leg mir eine Mail an.');
  });

  it('adds words the draft missed, also a "nicht" and also at the end', () => {
    expect(text({ draft: 'wir sollten das heute deployen', final: 'wir sollten das heute nicht deployen', polished: 'Wir sollten das heute deployen.' }))
      .toBe('Wir sollten das heute nicht deployen.');
    expect(text({ draft: 'wir sehen uns dann', final: 'wir sehen uns dann morgen', polished: 'Wir sehen uns dann.' })).toBe('Wir sehen uns dann morgen.');
  });

  it('drops words that were not said', () => {
    expect(text({ draft: 'und ja das passt so', final: 'ja das passt so', polished: 'Und ja, das passt so.' })).toBe('Ja, das passt so.');
  });

  it('fixes the capital when a word goes in front', () => {
    expect(text({ draft: 'zeige mir die details', final: 'Ich zeige dir die Details', polished: 'Zeige mir die Details.' })).toBe('Ich zeige dir die Details.');
  });

  it('prefers the written form of a clipped verb', () => {
    expect(text({ draft: 'ich habe das gemacht', final: 'ich hab das gemacht', polished: 'Ich habe das gemacht.' })).toBe('Ich habe das gemacht.');
  });

  it('brings the comma along that belongs to the added words', () => {
    expect(text({ draft: 'das ist die rechnung fällig heute', final: 'das ist die Rechnung, schon fällig heute', polished: 'Das ist die Rechnung fällig heute.' }))
      .toBe('Das ist die Rechnung, schon fällig heute.');
  });

  it('ends sentences where the final transcript does, unless the level rephrases anyway', () => {
    const input = { draft: 'was mache ich damit, wie geht das', final: 'Was mache ich damit? Wie geht das?', polished: 'Was mache ich damit, wie geht das?' };
    expect(text(input)).toBe('Was mache ich damit? Wie geht das?');
    expect(text({ ...input, level: 'medium' })).toBe(input.polished);
    expect(text({ draft: 'die sechs tests betreffen alle den export', final: 'Die sechs Tests. Betreffen alle den Export.', polished: 'Die sechs Tests betreffen alle den Export.' }))
      .toBe('Die sechs Tests betreffen alle den Export.');
    expect(text({ draft: 'das sind 40 %, die meisten wollen das', final: 'Das sind 40%. Die meisten wollen das.', polished: 'Das sind 40 %, die meisten wollen das.' }))
      .toBe('Das sind 40 %. Die meisten wollen das.');
    // An abbreviation is not the end of a sentence, and neither is a date.
    expect(text({ draft: 'am 3. november', final: 'am 3. November', polished: 'Am 3. November.' })).toBe('Am 3. November.');
  });

  it('takes punctuation from the final transcript where the model did not touch it', () => {
    expect(text({ draft: 'wie nutze ich die karte? Also meine bankkarte', final: 'Wie nutze ich die Karte, also meine Bankkarte', polished: 'Wie nutze ich die Karte? Also meine Bankkarte.' }))
      .toBe('Wie nutze ich die Karte, also meine Bankkarte.');
    expect(text({ draft: 'die gebe ich dir durch?', final: 'Die gebe ich dir durch.', polished: 'Die gebe ich dir durch?' })).toBe('Die gebe ich dir durch.');
    expect(text({ draft: 'das geht so...', final: 'Das geht so!', polished: 'Das geht so...' })).toBe('Das geht so!');
    // Whisper forgot a comma: no reason to take it out.
    expect(text({ draft: 'ich weiß, dass es geht', final: 'Ich weiß dass es geht', polished: 'Ich weiß, dass es geht.' })).toBe('Ich weiß, dass es geht.');
  });

  it('writes numbers like the final transcript, unless the style has a rule for them', () => {
    const input = { draft: 'lena möchte fünf davon, ich acht', final: 'Lena möchte 5 davon, ich 8', polished: 'Lena möchte fünf davon, ich acht.' };
    expect(text(input)).toBe('Lena möchte 5 davon, ich 8.');
    expect(text({ ...input, numberRule: true })).toBe('Lena möchte fünf davon, ich acht.');
    expect(text({ ...input, polished: 'Lena möchte 5 davon, ich 8.', final: 'Lena möchte fünf davon, ich acht' })).toBe('Lena möchte 5 davon, ich 8.');
  });

  it('never loses a minus sign', () => {
    expect(canonical('-5')).not.toBe(canonical('5'));
    expect(text({ draft: 'die temperatur ist 5 grad', final: 'Die Temperatur ist -5 Grad.', polished: 'Die Temperatur ist 5 Grad.' })).toBe('Die Temperatur ist -5 Grad.');
  });

  it('takes the end of the sentence from the final transcript along with a corrected word', () => {
    expect(text({ draft: 'wir treffen uns montag?', final: 'Wir treffen uns Mittwoch.', polished: 'Wir treffen uns Montag?' })).toBe('Wir treffen uns Mittwoch.');
    expect(text({ draft: 'wir treffen uns montag, dann essen wir', final: 'Wir treffen uns Mittwoch. Dann essen wir.', polished: 'Wir treffen uns Montag, dann essen wir.' })).toMatch(/^conflict/);
  });

  it('takes acronyms from the final transcript', () => {
    expect(text({ draft: 'die api, und die sms', final: 'die API und die SMS', polished: 'Die api und die sms.' })).toBe('Die API und die SMS.');
  });

  it('keeps paragraphs and lists', () => {
    const polished = 'Wir brauchen:\n\n- Brot\n- Mich\n- Eier';
    expect(text({ draft: 'wir brauchen brot mich eier', final: 'wir brauchen Brot Milch Eier', polished })).toBe('Wir brauchen:\n\n- Brot\n- Milch\n- Eier');
  });
});

describe('when the model repaired a misheard word itself', () => {
  it('keeps a repair that is what was said, give or take a letter', () => {
    expect(text({ draft: 'bitte heute noch revieren und dann mergen', final: 'bitte heute noch reviven und dann mergen', polished: 'Bitte heute noch reviewen und dann mergen.' }))
      .toBe('Bitte heute noch reviewen und dann mergen.');
  });

  it('replaces a guess with the final words', () => {
    const input = { draft: 'ich will geld berlin einzahlen', final: 'ich will Geld bei dir einzahlen', polished: 'Ich will Geld in Berlin einzahlen.' };
    expect(text(input)).toBe('Ich will Geld bei dir einzahlen.');
    expect(text({ ...input, level: 'medium' })).toMatch(/^conflict/);
  });

  it('does not guess names, and never keeps a repaired number', () => {
    expect(text({ draft: 'frag herrn becka danach', final: 'frag Herrn Beckler danach', polished: 'Frag Herrn Becker danach.' })).toMatch(/^conflict/);
    expect(text({ draft: 'das kostet 15 hundert euro', final: 'das kostet 1501 Euro', polished: 'Das kostet 1500 Euro.' })).toBe('Das kostet 1501 Euro.');
  });

  it('trusts the dictionary', () => {
    expect(text({ draft: 'das liegt auf steigen', final: 'das liegt auf Starging', polished: 'Das liegt auf Staging.', terms: ['Staging'] })).toBe('Das liegt auf Staging.');
  });
});

describe('giving up, so the final transcript gets its own polish', () => {
  const conflict = (input: Parameters<typeof merge>[0]) => expect(text(input)).toMatch(/^conflict/);

  it('when the model rewrote the misheard words', () => {
    conflict({ draft: 'ich gebe das ab', final: 'ich nehme das ab', polished: 'Ich überreiche das ab.', level: 'high' });
  });

  it('when one of two similar plain words must be a slip', () => {
    conflict({ draft: 'ich möchte eine zahlung tätigen', final: 'ich möchte eine Zahlung tweetigen', polished: 'Ich möchte eine Zahlung tätigen.' });
    // Names and nouns are not up for discussion.
    expect(text({ draft: 'zeig mir die transaktion', final: 'zeig mir die Transaktionen', polished: 'Zeig mir die Transaktion.' })).toBe('Zeig mir die Transaktionen.');
  });

  it('when several words were missed in the middle', () => {
    conflict({ draft: 'ich wollte fragen bei wem ich das mache', final: 'ich wollte fragen ob ich das bei wem ich das mache', polished: 'Ich wollte fragen, bei wem ich das mache.' });
  });

  it('when a whole stretch differs', () => {
    conflict({ draft: 'das ist gut', final: 'das wollte ich dir schon lange einmal sagen', polished: 'Das ist gut.' });
  });

  it('when the dictionary might have a say', () => {
    // Everyday words are not close enough to a term to slow a dictation down.
    expect(text({ draft: 'frag mal tina', final: 'frag mal Lina', polished: 'Frag mal Tina.', terms: ['Yilmaz', 'Vercel', 'Nina Hagen'] })).toBe('Frag mal Lina.');
    conflict({ draft: 'frag frau meier danach', final: 'frag Frau Jilmaz danach', polished: 'Frag Frau Meier danach.', terms: ['Yilmaz'] });
  });

  it('when a filler or a correction appears that polishing acts on', () => {
    const input = { draft: 'am freitag am donnerstag', final: 'am Freitag nee am Donnerstag', polished: 'Am Freitag, am Donnerstag.' };
    conflict({ ...input, level: 'medium' });
  });

  it('when a sentence ends inside the difference', () => {
    conflict({ draft: 'für rückfragen erreichen sie mich', final: 'für Rückfragen erreicht. Verbrechen Sie mich', polished: 'Für Rückfragen erreichen Sie mich.' });
  });

  it('when the model rebuilt the sentence around the misheard word', () => {
    conflict({ draft: 'ich würde gerne eine rechnung bitten', final: 'ich würde gerne eine Rechnung bezahlen', polished: 'Ich würde gerne um eine Rechnung bitten.' });
    conflict({ draft: 'ein hochpreisiges bezahlingen tätigen', final: 'ein hochpreisiges Bezahlen tätigen', polished: 'Eine hochpreisige Bezahlung tätigen.' });
    // In another sentence it does not matter.
    expect(text({ draft: 'ich bitte eine rechnung. das geht an anne', final: 'ich bitte eine Rechnung. Das geht an Anna', polished: 'Ich bitte um eine Rechnung. Das geht an Anne.' }))
      .toBe('Ich bitte um eine Rechnung. Das geht an Anna.');
  });

  it('when the surroundings were rephrased', () => {
    conflict({ draft: 'ich würde gern am montag kommen', final: 'ich würde gern am Mittwoch kommen', polished: 'Mein Besuch passt zum Wochenstart.', level: 'high' });
  });
});
