import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBrief, buildJobConfig } from '../../public/logic.js';
import { normalizeConfig } from '../../src/editor.js';
import { DICTIONARY } from '../../public/i18n.js';

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public');

// Every case in the first block is a reading the shipped parser got wrong.
// "no drone shots" asked for drone shots; "don't stabilise it" switched
// stabilisation on; "skip the music" did nothing at all.
describe('a negation changes the reading instead of being ignored', () => {
  it('turns "skip the music" and "without music" off rather than leaving music alone', () => {
    expect(parseBrief('skip the music').values.musicMode).toBe('off');
    expect(parseBrief('a reel without music').values.musicMode).toBe('off');
    expect(parseBrief('no background music please').values.musicMode).toBe('off');
    expect(parseBrief('with music throughout').values.musicMode).toBe('full');
  });

  it('puts "no drone shots and no selfies" on the avoid list, never the favour list', () => {
    const parsed = parseBrief('no drone shots and no selfies');
    expect(parsed.avoidTags).toEqual(expect.arrayContaining(['aerial', 'selfie']));
    expect(parsed.preferTags).toEqual([]);
    expect(parsed.values.avoidTags).toContain('aerial');
    expect(parsed.values.preferTags).toBeUndefined();
  });

  it('reads "don\u2019t stabilise it" as off, with either shape of apostrophe', () => {
    expect(parseBrief("please don't stabilise it").values.stabilize).toBe(false);
    expect(parseBrief('please don\u2019t stabilise it').values.stabilize).toBe(false);
    expect(parseBrief('the footage is shaky').values.stabilize).toBe(true);
  });

  it('keeps a complaint about shake a request to fix it, whichever way it is phrased', () => {
    // "no shaky clips" is not a request to stop stabilising, it is the
    // opposite; only an explicit "stabilise"/"steady" can be switched off.
    expect(parseBrief('no shaky clips please').values.stabilize).toBe(true);
  });

  it('scopes a negation inside its clause, not across the whole sentence', () => {
    const parsed = parseBrief('mountains not city');
    expect(parsed.preferTags).toEqual(['mountains']);
    expect(parsed.avoidTags).toEqual(['city']);
    const mixed = parseBrief('beach parts but no selfies');
    expect(mixed.preferTags).toEqual(['beach']);
    expect(mixed.avoidTags).toEqual(['selfie']);
    const long = parseBrief('2 minute video without music, mountains not city');
    expect(long.values.targetLength).toBe('120');
    expect(long.values.musicMode).toBe('off');
    expect(long.preferTags).toEqual(['mountains']);
    expect(long.avoidTags).toEqual(['city']);
  });

  it('does not treat "nothing but" as a negation', () => {
    const parsed = parseBrief('nothing but the beach');
    expect(parsed.preferTags).toEqual(['beach']);
    expect(parsed.avoidTags).toEqual([]);
  });

  it('leaves a tag out of the favour list when the same brief also excludes it', () => {
    const parsed = parseBrief('the beach parts, no beach at night');
    expect(parsed.avoidTags).toContain('beach');
    expect(parsed.preferTags).not.toContain('beach');
    expect(parsed.preferTags.some((tag) => parsed.avoidTags.includes(tag))).toBe(false);
  });

  it('says out loud when a chained brief scopes further than the user meant', () => {
    // Forward scope cannot get this one right and no rule set closes it: the
    // guard is that the summary shows the reading before anything is rendered.
    const parsed = parseBrief('no music with the beach but not the city');
    expect(parsed.avoidTags).toContain('beach');
    expect(parsed.summary).toContain('fewer beach');
  });
});

describe('lengths written as words', () => {
  it('reads "thirty seconds", "a minute" and "twenty five seconds"', () => {
    expect(parseBrief('thirty seconds').lengthSeconds).toBe(30);
    expect(parseBrief('thirty seconds').values.targetLength).toBe('30');
    expect(parseBrief('under a minute').lengthSeconds).toBe(60);
    expect(parseBrief('twenty five seconds of the beach').lengthSeconds).toBe(25);
    expect(parseBrief('half a minute').lengthSeconds).toBe(30);
  });

  it('keeps the half in "a minute and a half"', () => {
    expect(parseBrief('a minute and a half').lengthSeconds).toBe(90);
    // The dropdown has no 90, so the setting snaps to the nearest it offers
    // while lengthSeconds keeps what the user actually said.
    expect(parseBrief('a minute and a half').values.targetLength).toBe('60');
  });

  it('reads a Hinglish length', () => {
    const parsed = parseBrief('ek minute ka reel');
    expect(parsed.lengthSeconds).toBe(60);
    expect(parsed.values.editGoal).toBe('reel');
    expect(parsed.values.shortsSeconds).toBe(60);
  });

  it('still reads digits, and still adds minutes to seconds only when they are written together', () => {
    expect(parseBrief('a 30 second reel').lengthSeconds).toBe(30);
    expect(parseBrief('2 minutes 30 seconds').lengthSeconds).toBe(150);
    // A minutes figure describing the FOOTAGE must not be added to a length.
    expect(parseBrief('45 seconds from 20 minutes of footage').lengthSeconds).toBe(45);
  });
});

describe('Hindi and Hinglish scene words', () => {
  it('reads a Hinglish brief', () => {
    const parsed = parseBrief('samundar ke kinare wale hisse, bachchon ke saath');
    expect(parsed.preferTags).toEqual(expect.arrayContaining(['beach', 'kids']));
  });

  it('reads a Devanagari brief', () => {
    const parsed = parseBrief('\u092c\u091a\u094d\u091a\u094b\u0902 \u0915\u0947 \u0938\u093e\u0925 \u0938\u092e\u0941\u0926\u094d\u0930 \u0924\u091f');
    expect(parsed.preferTags).toEqual(expect.arrayContaining(['beach', 'kids']));
    expect(parsed.notes.ignored).toEqual([]);
  });

  it('reads a Hinglish exclusion', () => {
    const parsed = parseBrief('shaadi ke gaane, bina drone ke');
    expect(parsed.preferTags).toContain('wedding');
    expect(parsed.avoidTags).toEqual(['aerial']);
  });

  // The vocabulary is matched word by word across the whole brief, so this is
  // where a regression would show first: an English brief must not pick up a
  // scene because a Hindi word happens to look like part of it.
  it.each([
    ['a holiday video, nothing fancy', []],
    ['the safari park bits', ['wildlife', 'garden']],
    ['teenagers skating downtown', ['city']],
    ['char siu pork cooking video', ['food']],
    ['dust and wind on the highway', ['road']],
    ['a video for the charity dinner', ['food']],
    ['nadir of the trip, honestly', []],
    ['sabotage scene from the film', []],
    ['my bike ride through the category of bikers', ['driving']]
  ])('reads only what is there in %s', (brief, expected) => {
    expect(parseBrief(brief).preferTags).toEqual(expected);
  });
});

describe('one bounded typo repair, and no guessing beyond it', () => {
  it('repairs a single-letter slip when only one word fits', () => {
    const parsed = parseBrief('a 30 second reel of the beech parts');
    expect(parsed.preferTags).toContain('beach');
    expect(parsed.notes.ignored).not.toContain('beech');
  });

  it('refuses a repair when two words fit equally well', () => {
    // "shope" is one edit from both "shore" (a beach) and "shops" (shopping),
    // which are different answers, so it stays unread and is reported back.
    const parsed = parseBrief('the shope bits');
    expect(parsed.preferTags).toEqual([]);
    expect(parsed.notes.ignored).toContain('shope');
    expect(parsed.notes.suggestions).toEqual([]);
  });

  it('leaves an ordinary English word alone rather than bending it to a scene', () => {
    const parsed = parseBrief('reach the beach');
    expect(parsed.preferTags).toEqual(['beach']);
    expect(parsed.notes.ignored).toContain('reach');
  });

  it('offers a two-edit near miss as a suggestion without applying it', () => {
    const parsed = parseBrief('my bike ride through the category of bikers');
    expect(parsed.notes.ignored).toContain('bikers');
    expect(parsed.notes.suggestions).toContain('bike');
    expect(parsed.ignoredLine).toMatch(/did you mean/);
  });
});

describe('the summary says what was understood, ignored and still missing', () => {
  it('fills all three lines', () => {
    const parsed = parseBrief('a 30 second reel of the beach parts, no selfies, sunny hisse');
    expect(parsed.summary).toMatch(/^Understood: /);
    expect(parsed.summary).toContain('a Reel');
    expect(parsed.summary).toContain('30 seconds');
    expect(parsed.summary).toContain('favouring beach');
    expect(parsed.summary).toContain('fewer selfie shots');
    expect(parsed.ignoredLine).toContain('sunny');
    expect(parsed.missingLine).toContain('whether you want captions or music');
  });

  it('promises fewer of an excluded scene, never none of it', () => {
    // The scene reader keeps only its three strongest guesses per moment, so a
    // shot it read as something else still gets through; the wording has to
    // match what the pipeline can actually deliver.
    const parsed = parseBrief('no selfies');
    expect(parsed.summary).toContain('fewer selfie shots');
    expect(parsed.summary).not.toMatch(/no selfie/);
  });

  it('leaves the ignored and missing lines empty when there is nothing to say', () => {
    const parsed = parseBrief('a 30 second reel of the beach parts with the kids, hindi captions, no music');
    expect(parsed.ignoredLine).toBe('');
    expect(parsed.missingLine).toBe('');
  });

  it('keeps the guidance sentence for a brief it could not read at all', () => {
    expect(parseBrief('').summary).toBe('');
    expect(parseBrief('').ignoredLine).toBe('');
    expect(parseBrief('something nice please').summary).toMatch(/Tell me the length/);
    expect(parseBrief('something nice please').values).toEqual({});
    expect(parseBrief('something nice please').missingLine).toBe('');
  });

  it('names each missing piece on its own', () => {
    expect(parseBrief('skip the music').missingLine).toBe('Still need: the length, the format.');
    expect(parseBrief('a 30 second reel').missingLine).toBe('Still need: whether you want captions or music.');
  });
});

describe('editing the brief takes settings back out again', () => {
  it('reports every form key a brief spoke about, so the next one can undo it', () => {
    const first = parseBrief('a reel, no music');
    expect(first.touched).toEqual(expect.arrayContaining(['editGoal', 'musicMode']));
    const second = parseBrief('a reel');
    expect(second.touched).toContain('editGoal');
    expect(second.touched).not.toContain('musicMode');
    expect('musicMode' in second.values).toBe(false);
  });

  it('reports a key it spoke about even when the words produced no value', () => {
    // "not black and white" says something about the look without asking for
    // one, and applyBrief has to know to clear whatever the last brief set.
    expect(parseBrief('not black and white').touched).toContain('colorLook');
    expect(parseBrief('not black and white').values.colorLook).toBeUndefined();
  });
});

describe('avoidTags travels from the words to the pipeline', () => {
  it('is carried through buildJobConfig alongside preferTags', () => {
    const config = buildJobConfig({ input: 'C:/footage', output: 'C:/out/v.mp4', editGoal: 'highlights', targetLength: 'auto', preferTags: 'beach, kids', avoidTags: 'Selfie, drone' }, { desktop: true });
    expect(config.preferTags).toEqual(['beach', 'kids']);
    expect(config.avoidTags).toEqual(['selfie', 'drone']);
    expect(buildJobConfig({ input: 'C:/f', output: 'C:/o.mp4' }, { desktop: true }).avoidTags).toEqual([]);
  });

  it('is lowercased, trimmed and capped by normalizeConfig the same way preferTags is', () => {
    const config = normalizeConfig({ input: 'C:/footage', output: 'C:/out/v.mp4', preferTags: 'Beach, food', avoidTags: ' Selfie ,  Drone ' });
    expect(config.avoidTags).toEqual(['selfie', 'drone']);
    expect(normalizeConfig({ input: 'C:/f', output: 'C:/o.mp4' }).avoidTags).toEqual([]);
    const many = normalizeConfig({ input: 'C:/f', output: 'C:/o.mp4', avoidTags: Array.from({ length: 20 }, (_, index) => `tag${index}`) });
    expect(many.avoidTags).toHaveLength(12);
  });

  it('drops a tag from preferTags when the same config also avoids it', () => {
    const config = normalizeConfig({ input: 'C:/f', output: 'C:/o.mp4', preferTags: 'beach, kids', avoidTags: 'beach' });
    expect(config.preferTags).toEqual(['kids']);
    expect(config.avoidTags).toEqual(['beach']);
  });
});

describe('the page can show the reading, in English and in Hindi', () => {
  const html = readFileSync(path.join(publicDir, 'index.html'), 'utf8');

  it('carries the avoided scenes on the form', () => {
    expect(html).toMatch(/<input type="hidden" id="avoidTags" name="avoidTags"/);
  });

  it('keeps the three lines in three separate elements', () => {
    // The Hindi walker matches a whole trimmed text node against its
    // dictionary, so three sentences in one paragraph would match nothing and
    // the line would silently stop translating.
    for (const id of ['brief-summary', 'brief-ignored', 'brief-missing']) {
      expect(html, `missing #${id}`).toContain(`id="${id}"`);
    }
  });

  it.each([
    'Understood: {0+}.',
    'I ignored: {0+}.',
    'I ignored: {0+} — did you mean {1+}?',
    'Still need: {0+}.',
    'fewer {0+} shots',
    'favouring {0+}',
    'the length',
    'the format',
    'whether you want captions or music',
    'scenery first',
    'no captions',
    'not stabilised',
    'title cards',
    'no title cards',
    'Length, format, what to favour or leave out, captions and music are read from your words and set below. Nothing is sent anywhere.'
  ])('has Hindi for "%s"', (english) => {
    expect(DICTIONARY[english], `missing Hindi for "${english}"`).toBeTruthy();
  });
});

describe('the live preview stays instant', () => {
  it('parses a full brief far inside the 250 ms the preview waits', () => {
    const briefs = [
      'a 30 second reel of the beach parts with the kids, hindi captions, no music',
      'a 3 minute travel vlog of the trip, mountains and sunsets, with music throughout, translate the captions to english',
      'samundar ke kinare wale hisse, bachchon ke saath, bina drone ke',
      'i want a lovely cinematic montage of unrecognised vocabulary items, thirty five seconds, no drone'
    ];
    for (let index = 0; index < 2000; index += 1) parseBrief(briefs[index % briefs.length]);
    const started = process.hrtime.bigint();
    const runs = 4000;
    for (let index = 0; index < runs; index += 1) parseBrief(briefs[index % briefs.length]);
    const perParse = Number(process.hrtime.bigint() - started) / 1e6 / runs;
    // Measured at about 0.012 ms on the machine this was written on. The bar
    // is deliberately loose so a slow CI box does not fail the build, and
    // still tight enough to catch a per-keystroke parse turning quadratic.
    expect(perParse).toBeLessThan(2);
  });
});
