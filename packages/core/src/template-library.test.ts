import { describe, expect, it } from 'vitest';
import { broadcastBindingProblems } from './campaigns';
import { LIBRARY_GROUPS, TEMPLATE_LIBRARY, libraryDraft } from './template-library';
import { lintTemplate } from './templates';

describe('template library', () => {
  it('has many templates with unique keys and names', () => {
    expect(TEMPLATE_LIBRARY.length).toBeGreaterThanOrEqual(40);
    expect(new Set(TEMPLATE_LIBRARY.map((t) => t.key)).size).toBe(TEMPLATE_LIBRARY.length);
    expect(new Set(TEMPLATE_LIBRARY.map((t) => t.draft.name)).size).toBe(TEMPLATE_LIBRARY.length);
    for (const g of LIBRARY_GROUPS)
      expect(TEMPLATE_LIBRARY.some((t) => t.group === g.key)).toBe(true);
  });

  it.each(TEMPLATE_LIBRARY.map((t) => [t.key, t] as const))('%s lints clean', (_k, tpl) => {
    const d = libraryDraft(tpl.key, 'https://go.example.in')!;
    // A media header needs the brand's own image before submission: that is the only gap allowed.
    const issues = lintTemplate(d).filter(
      (i) => i.severity !== 'info' && i.code !== 'header_media',
    );
    // Utility templates must not read like promotions; marketing ones must say how to stop.
    expect(issues).toEqual([]);
    if (tpl.use === 'campaign') expect(broadcastBindingProblems(d)).toEqual([]);
  });

  it('swaps the link placeholder for the workspace address', () => {
    const d = libraryDraft('flash_sale', 'https://go.example.in/')!;
    expect(d.buttons[0]).toMatchObject({ url: 'https://go.example.in/l/{{1}}' });
    expect(libraryDraft('nope', 'https://x')).toBeNull();
  });
});
