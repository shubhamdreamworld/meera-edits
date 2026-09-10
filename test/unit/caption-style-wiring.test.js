import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DICTIONARY } from '../../public/i18n.js';
import { CAPTION_STYLES, KARAOKE_STYLE } from '../../src/captions.js';

// Two features landed side by side: the karaoke caption look (which added the
// dropdown entry and its hint to public/index.html) and the sample clips (which
// owned public/i18n.js). The English half of the caption look shipped without
// its Hindi half. These tests tie the three files together so a caption look can
// never again be offered in one language only, and so the values in the markup
// cannot drift away from the ones the renderer will accept.

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '..', '..', 'public');
const html = readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const appSource = readFileSync(path.join(publicDir, 'app.js'), 'utf8');

function captionStyleSelect() {
  const open = html.indexOf('<select id="captionStyle"');
  expect(open, 'public/index.html no longer holds a #captionStyle select').toBeGreaterThan(-1);
  const close = html.indexOf('</select>', open);
  return html.slice(open, close);
}

function captionStyleOptions() {
  const block = captionStyleSelect();
  return [...block.matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g)]
    .map(([, value, label]) => ({ value, label: label.trim() }));
}

const DEVANAGARI = /[ऀ-ॿ]/;

describe('caption look: the dropdown, the renderer and the Hindi layer agree', () => {
  it('every value offered in the markup is one the renderer will accept', () => {
    const offered = captionStyleOptions().map((option) => option.value);
    expect(offered.length).toBeGreaterThanOrEqual(4);
    for (const value of offered) expect(CAPTION_STYLES, `#captionStyle offers "${value}"`).toContain(value);
  });

  it('every caption look the renderer accepts is actually offered in the markup', () => {
    const offered = new Set(captionStyleOptions().map((option) => option.value));
    for (const style of CAPTION_STYLES) expect([...offered], `no <option> for "${style}"`).toContain(style);
  });

  it('karaoke is one of the offered looks', () => {
    expect(captionStyleOptions().map((option) => option.value)).toContain(KARAOKE_STYLE);
  });

  it('every caption look label has a Hindi entry', () => {
    for (const { value, label } of captionStyleOptions()) {
      expect(Object.keys(DICTIONARY), `"${label}" (${value}) has no Hindi`).toContain(label);
      expect(DICTIONARY[label], `"${label}" is not translated`).toBeTruthy();
    }
  });

  it('the caption look labels are translated into Devanagari, not echoed back in English', () => {
    for (const { label } of captionStyleOptions()) {
      expect(DEVANAGARI.test(DICTIONARY[label]), `"${label}" -> "${DICTIONARY[label]}"`).toBe(true);
    }
  });

  it('the hint under the caption look dropdown has a Hindi entry', () => {
    const block = html.slice(html.indexOf('<select id="captionStyle"'));
    const hint = block.match(/<p class="hint">([^<]+)<\/p>/);
    expect(hint, 'no hint paragraph after the caption look dropdown').toBeTruthy();
    const text = hint[1].trim();
    expect(Object.keys(DICTIONARY), `hint "${text}" has no Hindi`).toContain(text);
    expect(DEVANAGARI.test(DICTIONARY[text])).toBe(true);
  });

  it('the karaoke wording stays free of jargon a user would not know', () => {
    // Only the words a user actually reads: the option labels and the hint. The
    // surrounding markup is excluded on purpose, or "class" would count as a
    // sighting of the subtitle format's name.
    const block = html.slice(html.indexOf('<select id="captionStyle"'));
    const hint = block.match(/<p class="hint">([^<]+)<\/p>/);
    const shown = [...captionStyleOptions().map((option) => option.label), hint ? hint[1] : ''].join(' ');
    for (const word of ['ASS', 'timestamp', 'timestamps', 'cross-attention', 'alignment', 'libass', 'decode']) {
      expect(new RegExp(`\\b${word}\\b`, 'i').test(shown), `"${word}" is visible to the user in: ${shown}`).toBe(false);
    }
  });
});

// The trim panel lets the user rewrite a caption. public/app.js reads `document`
// as it is imported, so the method is lifted out of the shipped file and run
// here rather than copied, the same way why-not-this-one.test.js does it.
// Both selector helpers are supplied with the behaviour they really have in
// app.js: $ is document.querySelector (ONE element, or null) and $$ is
// Array.from(document.querySelectorAll) (an array). Handing the method a single
// stub for both would hide which one it reaches for, and reaching for $ here is
// exactly the mistake that silently throws away every correction the user typed.
function loadTranscriptEdits(inputs) {
  const start = appSource.indexOf('  transcriptEdits(segment) {');
  expect(start, 'public/app.js no longer holds a transcriptEdits method').toBeGreaterThan(-1);
  const end = appSource.indexOf('\n  },', start);
  expect(end, 'transcriptEdits does not end where this test expects').toBeGreaterThan(start);
  const block = appSource.slice(start, end + '\n  }'.length);
  const factory = new Function('$', '$$', `'use strict';\nreturn {\n${block}\n};`);
  const one = () => (inputs.length ? inputs[0] : null);
  const all = () => [...inputs];
  return factory(one, all).transcriptEdits;
}

function input(index, value) {
  return { dataset: { line: String(index) }, value };
}

function line(text, words) {
  return words ? { start: 0, end: 1, text, words } : { start: 0, end: 1, text };
}

describe('editing a caption drops word timings that no longer describe it', () => {
  const timings = [{ start: 0, end: 0.4, text: 'We' }, { start: 0.4, end: 0.8, text: 'walked' }];

  it('a rewritten line loses its stale timings', () => {
    const edits = loadTranscriptEdits([input(0, 'They ran')]);
    const out = edits({ captions: [line('We walked', timings)] });
    expect(out[0].text).toBe('They ran');
    expect('words' in out[0], 'stale word timings survived the edit').toBe(false);
  });

  it('an untouched line keeps its timings so the sweep still works', () => {
    const edits = loadTranscriptEdits([input(0, 'We walked')]);
    const out = edits({ captions: [line('We walked', timings)] });
    expect(out[0].words).toEqual(timings);
  });

  it('re-typing the same words with different spacing counts as untouched', () => {
    const edits = loadTranscriptEdits([input(0, '  We   walked ')]);
    const out = edits({ captions: [line('We walked', timings)] });
    expect(out[0].text).toBe('We walked');
    expect(out[0].words).toEqual(timings);
  });

  it('editing one line leaves the timings of its neighbours alone', () => {
    const other = [{ start: 1, end: 1.5, text: 'along' }];
    const edits = loadTranscriptEdits([input(0, 'They ran'), input(1, 'along')]);
    const out = edits({ captions: [line('We walked', timings), line('along', other)] });
    expect('words' in out[0]).toBe(false);
    expect(out[1].words).toEqual(other);
  });

  it('a line with no input of its own is passed through untouched', () => {
    const edits = loadTranscriptEdits([input(0, 'They ran')]);
    const second = line('along', [{ start: 1, end: 1.5, text: 'along' }]);
    const out = edits({ captions: [line('We walked', timings), second] });
    expect(out[1]).toBe(second);
  });

  it('a line that never had timings is unharmed by an edit', () => {
    const edits = loadTranscriptEdits([input(0, 'They ran')]);
    const out = edits({ captions: [line('We walked')] });
    expect(out[0].text).toBe('They ran');
    expect('words' in out[0]).toBe(false);
  });

  it('a clip with no recognised speech returns null rather than throwing', () => {
    const edits = loadTranscriptEdits([]);
    expect(edits({ captions: undefined })).toBe(null);
  });

  it('a closed trim panel returns the captions exactly as they were', () => {
    const captions = [line('We walked', timings)];
    const edits = loadTranscriptEdits([]);
    expect(edits({ captions })).toBe(captions);
  });

  it('a clip whose captions came back empty does not throw', () => {
    // segment.captions is set to [] when recognition fails, so the panel draws
    // no inputs at all. Asking querySelector for them returns null, and reading
    // .length off that is a crash inside saveTrim.
    const edits = loadTranscriptEdits([]);
    expect(() => edits({ captions: [] })).not.toThrow();
    expect(edits({ captions: [] })).toEqual([]);
  });

  it('corrections survive: every edited line comes back with the typed text', () => {
    const edits = loadTranscriptEdits([input(0, 'They ran'), input(1, 'past the pier')]);
    const out = edits({ captions: [line('We walked'), line('along the road')] });
    expect(out.map((entry) => entry.text)).toEqual(['They ran', 'past the pier']);
  });
});

describe('choosing karaoke shows the user that the export will be painted on', () => {
  it('app.js ties the caption look to the burn-in box', () => {
    expect(appSource).toContain('function syncKaraokeBurnIn()');
    expect(appSource).toContain("if (name === 'captionStyle') syncKaraokeBurnIn();");
  });

  it('the box is only ever ticked, never unticked behind the user', () => {
    const start = appSource.indexOf('function syncKaraokeBurnIn()');
    const body = appSource.slice(start, appSource.indexOf('\n}', start));
    expect(body).toContain('checked = true');
    expect(body, 'unticking would throw away a choice the user made').not.toContain('checked = false');
  });

  it('the burn-in checkbox the code reaches for exists in the markup', () => {
    expect(html).toContain('id="captionsBurnIn"');
  });
});
