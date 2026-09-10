import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseBrief, SCENE_TAGS } from '../../public/logic.js';
import { DICTIONARY } from '../../public/i18n.js';
import { tagStrength, describeSelection } from '../../src/analyzer.js';
import { buildChapters, normalizeConfig, DEFAULT_CONFIG } from '../../src/editor.js';
import { objectTagIds } from '../../src/clip.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PROMPTS = JSON.parse(readFileSync(path.join(ROOT, 'models/builtin/clip/prompts.json'), 'utf8'));

// ---------------------------------------------------------------------------
// The join between the two halves of this batch. The brief reader turns words
// into tag ids; the scorer matches those ids against what the scene reader
// found. Moving a label from one bank to the other silently breaks that join,
// which is exactly what happened to food, dog, cat and wildlife: the brief
// still offered them and nothing in the ranking could see them any more.
// ---------------------------------------------------------------------------
describe('every tag the brief can produce is a tag the scorer can match', () => {
  const sceneIds = new Set((PROMPTS.scenes || []).map((scene) => scene.id));
  const objectIds = new Set((PROMPTS.objects || []).map((object) => object.id));

  it('names every SCENE_TAGS id in one of the two shipped banks', () => {
    const orphans = SCENE_TAGS.filter((tag) => !sceneIds.has(tag) && !objectIds.has(tag));
    expect(orphans, `no bank scores these, so a brief asking for them does nothing: ${orphans.join(', ')}`).toEqual([]);
  });

  it('reaches the object bank as well as the scene bank, for the four labels that live there', () => {
    // Named individually rather than derived, so moving one back without
    // thinking fails here instead of quietly passing.
    for (const id of ['food', 'dog', 'cat', 'wildlife']) {
      expect(objectIds.has(id), `${id} is expected in the object bank`).toBe(true);
      expect(tagStrength({ objects: [{ id, score: 0.9 }] }, [id])).toBeGreaterThan(0.12);
    }
  });

  it('gives a brief asking for the food parts something the ranking can act on', () => {
    const parsed = parseBrief('30 seconds of the food, no dogs');
    expect(parsed.preferTags).toContain('food');
    expect(parsed.avoidTags).toContain('dog');
    const config = normalizeConfig({ ...DEFAULT_CONFIG, input: ROOT, preferTags: parsed.preferTags, avoidTags: parsed.avoidTags });
    // A moment the scene reader called food only in its object field still
    // clears the 0.12 bar the lift and the penalty share.
    const candidate = { tags: [{ id: 'restaurant', score: 0.34 }], objects: [{ id: 'food', score: 0.99 }] };
    expect(tagStrength(candidate, config.preferTags)).toBeGreaterThanOrEqual(0.12);
    expect(tagStrength(candidate, config.avoidTags)).toBe(0);
  });
});

describe('tagStrength', () => {
  it('reads scene tags and object labels from their separate fields', () => {
    expect(tagStrength({ tags: [{ id: 'beach', score: 0.4 }] }, ['beach'])).toBe(0.4);
    expect(tagStrength({ objects: [{ id: 'dog', score: 0.9 }] }, ['dog'])).toBe(0.9);
  });

  it('takes the strongest single match rather than adding them up', () => {
    const candidate = { tags: [{ id: 'beach', score: 0.4 }], objects: [{ id: 'dog', score: 0.9 }] };
    expect(tagStrength(candidate, ['beach', 'dog'])).toBe(0.9);
  });

  it('compares ids without regard to case', () => {
    expect(tagStrength({ objects: [{ id: 'Dog', score: 0.7 }] }, ['dog'])).toBe(0.7);
  });

  it('is zero rather than an error when a field, a list or the candidate is missing', () => {
    expect(tagStrength(null, ['dog'])).toBe(0);
    expect(tagStrength({}, ['dog'])).toBe(0);
    expect(tagStrength({ tags: [{ id: 'beach', score: 0.4 }] }, [])).toBe(0);
    expect(tagStrength({ tags: [{ id: 'beach', score: 0.4 }] }, null)).toBe(0);
    expect(tagStrength({ objects: [{ id: 'dog' }] }, ['dog'])).toBe(0);
  });

  it('ignores a tag the caller did not ask about', () => {
    expect(tagStrength({ tags: [{ id: 'beach', score: 0.9 }] }, ['dog'])).toBe(0);
  });
});

describe('describeSelection names the thing in shot', () => {
  const base = { metrics: { visual: {} }, score: 0.7, demoMode: true };

  it('leads with the object label rather than the scene tag', () => {
    const { reasons } = describeSelection({ ...base, tags: [{ id: 'garden', score: 0.9 }], objects: [{ id: 'dog', score: 0.9 }] });
    expect(reasons[0]).toBe('dog');
    expect(reasons).not.toContain('garden');
  });

  it('still names the scene when there is no object', () => {
    expect(describeSelection({ ...base, tags: [{ id: 'garden', score: 0.9 }] }).reasons[0]).toBe('garden');
  });

  it('spells the one id that does not read as plain English', () => {
    expect(describeSelection({ ...base, objects: [{ id: 'rickshaw', score: 0.9 }] }).reasons[0]).toBe('auto rickshaw');
  });

  it('says a kept moment was one the user asked to leave out', () => {
    expect(describeSelection({ ...base, avoidedTag: true }).reasons).toContain('asked to leave out');
    expect(describeSelection({ ...base }).reasons).not.toContain('asked to leave out');
  });
});

describe('an object never titles a chapter', () => {
  // buildChapters returns nothing below two chapters and folds a section of
  // one clip into its neighbour, so every case here runs two clips a side.
  const clips = (tags, count = 2) => Array.from({ length: count }, () => ({ tags, duration: 10 }));

  it('skips a plain-string object id restored from a saved project', () => {
    const titles = buildChapters([...clips(['dog', 'beach']), ...clips(['temple'])]).map((chapter) => chapter.title);
    expect(titles).not.toContain('Dog');
    expect(titles).toContain('Beach');
    expect(titles).toContain('Temple');
  });

  it('names no chapter at all when every tag on a clip is an object', () => {
    const titles = buildChapters([...clips(['dog']), ...clips(['temple'])]).map((chapter) => chapter.title);
    expect(titles).not.toContain('Dog');
  });

  it('still titles a chapter from an ordinary scored place tag', () => {
    const titles = buildChapters([
      ...clips([{ id: 'beach', group: 'place', score: 0.9 }]),
      ...clips([{ id: 'temple', group: 'place', score: 0.9 }])
    ]).map((chapter) => chapter.title);
    expect(titles).toEqual(['Beach', 'Temple']);
  });

  it('lists the shipped object ids, and nothing when the bank cannot be read', () => {
    const ids = objectTagIds();
    expect(ids).toContain('dog');
    expect(ids).toContain('rickshaw');
    expect(ids.length).toBe((PROMPTS.objects || []).length);
  });
});

// ---------------------------------------------------------------------------
// Readings that came back wrong from a run of realistic briefs.
// ---------------------------------------------------------------------------
describe('a request for no soundtrack is not a request to drop the singing', () => {
  it('reads "bina gaane ke" as music off and leaves the footage alone', () => {
    const parsed = parseBrief('wedding video, bina gaane ke');
    expect(parsed.values.musicMode).toBe('off');
    expect(parsed.avoidTags).not.toContain('concert');
    expect(parsed.preferTags).toContain('wedding');
  });

  it('still reads singing as a scene when nothing is negated', () => {
    expect(parseBrief('gaane wale hisse').preferTags).toContain('concert');
  });
});

describe('Devanagari negation is seen at all', () => {
  // \p{M} in the cue finder: without it "बिना" is found as the bare letters
  // ब and न and never matches a cue.
  it('reads a leading बिना as a negation', () => {
    expect(parseBrief('बिना संगीत के').values.musicMode).toBe('off');
    expect(parseBrief('बग़ैर संगीत के').values.musicMode).toBe('off');
  });

  it('leaves out a scene named after बिना', () => {
    const parsed = parseBrief('बिना बच्चों के');
    expect(parsed.avoidTags).toContain('kids');
    expect(parsed.preferTags).not.toContain('kids');
  });

  it('reads a Devanagari brief with no negation as a preference', () => {
    const parsed = parseBrief('खाना और बच्चों के दृश्य');
    expect(parsed.preferTags).toEqual(expect.arrayContaining(['food', 'kids']));
    expect(parsed.avoidTags).toEqual([]);
  });
});

describe('the guess offered for an unknown word', () => {
  it('offers nothing for an ordinary five-letter English word', () => {
    // Two edits from a five-letter word reaches ordinary vocabulary rather
    // than typos: these two suggested "house" and "nadi".
    expect(parseBrief('a 1 minute reel out of 3 hours of clips').notes.suggestions).toEqual([]);
    expect(parseBrief('a video of my nadir moments').notes.suggestions).toEqual([]);
  });

  it('still reports the word it did not understand', () => {
    expect(parseBrief('a video of my nadir moments').notes.ignored).toContain('nadir');
    expect(parseBrief('a video of my nadir moments').ignoredLine).toBe('I ignored: nadir.');
  });

  it('still offers a guess for a longer word', () => {
    expect(parseBrief('bikers on the road').notes.suggestions).toEqual(['bike']);
  });

  it('still repairs a one-edit typo outright', () => {
    expect(parseBrief('the beech parts').preferTags).toContain('beach');
  });
});

// ---------------------------------------------------------------------------
// Anything the user can read has to exist in the Hindi layer.
// ---------------------------------------------------------------------------
describe('the Hindi layer covers what these changes added', () => {
  it('translates every object label the review card can show', () => {
    const missing = (PROMPTS.objects || [])
      .map((object) => (object.id === 'rickshaw' ? 'auto rickshaw' : object.id))
      .filter((word) => !DICTIONARY[word]);
    expect(missing, `no Hindi for: ${missing.join(', ')}`).toEqual([]);
  });

  it('translates the reason given for a moment kept against an exclusion', () => {
    expect(DICTIONARY['asked to leave out']).toBeTruthy();
    expect(DICTIONARY['asked for']).toBeTruthy();
  });

  it('translates every part the brief summary can be built from', () => {
    // A dictionary key may carry placeholders -- '{0} look' covers "warm look"
    // -- so a plain index misses half the entries. This rebuilds the same
    // matching i18n.js does: {0} takes one run of non-space characters, {0+}
    // takes any run.
    const patterns = Object.keys(DICTIONARY)
      .filter((key) => /\{\d+\+?\}/.test(key))
      .map((key) => new RegExp(`^${key
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\\\{(\d+)\\\}/g, '(\\S+)')
        .replace(/\\\{(\d+)\\\+\\\}/g, '(.+?)')}$`));
    const known = (part) => Boolean(DICTIONARY[part]) || patterns.some((pattern) => pattern.test(part));

    const briefs = [
      'a story arc building up to the best bits',
      'a 30 second reel of the beach, no drone shots',
      'travel vlog, scenery first, no people',
      "don't stabilise it",
      'youtube video of the whole trip with chapters',
      'birthday party, title cards, english subtitles',
      'best moments, warm look, music throughout',
      'black and white cinematic look, no captions',
      'square video for whatsapp, punchy colours, stabilised',
      'a family video without music, 3 minutes'
    ];
    const missing = new Set();
    for (const brief of briefs) {
      const match = /^Understood: (.*)\.$/.exec(parseBrief(brief).summary);
      if (!match) continue;
      for (const part of match[1].split(', ')) if (!known(part)) missing.add(part);
    }
    expect([...missing], `no Hindi for: ${[...missing].join(', ')}`).toEqual([]);
  });

  it('has a pattern that covers the colour looks the brief can set', () => {
    // Proves the pattern above is really doing the work, not vacuously passing.
    expect(DICTIONARY['{0} look']).toBeTruthy();
    for (const look of ['warm', 'mono', 'film', 'vivid']) expect(DICTIONARY[look], look).toBeTruthy();
  });
});
