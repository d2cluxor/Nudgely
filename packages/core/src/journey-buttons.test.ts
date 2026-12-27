import { describe, expect, it } from 'vitest';
import { cleanDraft, nodePorts, addNode, blankDefinition } from './journey-editor';
import {
  buttonsStepProblems,
  freeFormWarnings,
  stepMediaProblem,
  validateDefinition,
  type JourneyDefinition,
  type JourneyNode,
} from './journeys';
import { parseInteractive, toMetaInteractive, validateInteractive } from './interactive';

const buttons = (config: Record<string, unknown>): JourneyNode => ({
  id: 'ask',
  type: 'send_buttons',
  label: 'Ask',
  config: {
    style: 'buttons',
    body: 'Did it arrive?',
    timeout: 'P1D',
    choices: [
      { id: 'yes', label: 'Yes' },
      { id: 'no', label: 'No' },
    ],
    ...config,
  },
});

/** Trigger → ask (yes → photo, no → finish, timeout → finish). */
function journey(ask: JourneyNode, extra: JourneyNode[] = []): JourneyDefinition {
  return {
    schema_version: '1.0',
    trigger: { type: 'order_created' },
    nodes: [
      ask,
      {
        id: 'photo',
        type: 'send_media',
        config: {
          media: { kind: 'image', url: '{{context.product.image_url}}' },
          caption: 'Here it is',
        },
      },
      { id: 'finish', type: 'exit', config: {} },
      ...extra,
    ],
    edges: [
      { from: 'trigger', to: 'ask' },
      { from: 'ask', port: 'choice:yes', to: 'photo' },
      { from: 'ask', port: 'choice:no', to: 'finish' },
      { from: 'ask', port: 'timeout', to: 'finish' },
      { from: 'photo', to: 'finish' },
    ],
  };
}

describe('"Reply with buttons" steps', () => {
  it('is valid with a path per button and one for no reply', () => {
    expect(validateDefinition(journey(buttons({})))).toEqual([]);
    expect(nodePorts(buttons({})).map((p) => p.port)).toEqual([
      'choice:yes',
      'choice:no',
      'timeout',
    ]);
  });

  it('asks for a path for every answer', () => {
    const def = journey(
      buttons({
        choices: [
          { id: 'yes', label: 'Yes' },
          { id: 'no', label: 'No' },
          { id: 'later', label: 'Later' },
        ],
      }),
    );
    expect(validateDefinition(def).map((p) => p.message)).toContain(
      '"Ask" has no path for the answer “Later”.',
    );
  });

  it('keeps WhatsApp’s limits: 3 buttons of 20 characters, 10 list rows of 24', () => {
    const four = [1, 2, 3, 4].map((i) => ({ id: `b${i}`, label: `B${i}` }));
    expect(buttonsStepProblems(buttons({ choices: four }))).toContain('Use 1 to 3 buttons.');
    expect(
      buttonsStepProblems(buttons({ choices: [{ id: 'a', label: 'x'.repeat(21) }] }))[0],
    ).toMatch(/over 20 characters/);
    const list = buttons({
      style: 'list',
      list_button: 'Pick one',
      choices: four.map((c) => ({ ...c, label: 'y'.repeat(24) + c.id })),
    });
    expect(buttonsStepProblems(list).some((m) => /over 24/.test(m))).toBe(true);
    const ten = Array.from({ length: 10 }, (_, i) => ({
      id: `r${i}`,
      label: `Row ${i}`,
      description: 'Small text',
    }));
    expect(
      buttonsStepProblems(buttons({ style: 'list', list_button: 'Pick one', choices: ten })),
    ).toEqual([]);
    expect(
      buttonsStepProblems(
        buttons({
          style: 'list',
          list_button: 'Pick one',
          choices: [...ten, { id: 'r10', label: 'Row 10' }],
        }),
      ),
    ).toContain('A list has 1 to 10 options.');
    expect(buttonsStepProblems(buttons({ style: 'list', list_button: '' }))).toContain(
      'The list button needs 1 to 20 characters.',
    );
    expect(
      buttonsStepProblems(
        buttons({
          choices: [
            { id: 'a', label: 'Same' },
            { id: 'b', label: 'same' },
          ],
        }),
      ),
    ).toContain('“same” is used twice.');
    expect(buttonsStepProblems(buttons({ body: ' ' }))).toContain('Write the message text.');
  });

  it('allows a photo or video above buttons, not above a list', () => {
    expect(
      buttonsStepProblems(
        buttons({
          header_media: { kind: 'video', file_id: '7b0f4c56-0c1f-4c4e-9a43-6a6f3e1b2c3d' },
        }),
      ),
    ).toEqual([]);
    expect(
      buttonsStepProblems(
        buttons({ header_media: { kind: 'image', url: 'http://plain.test/x.jpg' } }),
      )[0],
    ).toMatch(/https/);
    expect(
      buttonsStepProblems(
        buttons({
          style: 'list',
          list_button: 'Pick',
          header_media: { kind: 'image', url: 'https://x.test/a.jpg' },
        }),
      ),
    ).toContain('A list cannot have a picture or video above it.');
  });
});

describe('"Send media" steps', () => {
  it('needs a stored file or an https address / picture variable', () => {
    expect(stepMediaProblem({ kind: 'image', url: '{{context.product.image_url}}' })).toBeNull();
    expect(stepMediaProblem({ kind: 'video', url: 'https://cdn.test/v.mp4' })).toBeNull();
    expect(stepMediaProblem({ kind: 'image' })).toMatch(/Choose the file/);
    expect(stepMediaProblem({ kind: 'sticker', url: 'https://cdn.test/s.webp' })).toMatch(
      /Stickers/,
    );
    expect(stepMediaProblem({ kind: 'audio', url: 'https://cdn.test/a.ogg' })).toMatch(/what kind/);
    const sticker: JourneyNode = {
      id: 'photo',
      type: 'send_media',
      config: {
        media: { kind: 'sticker', file_id: '7b0f4c56-0c1f-4c4e-9a43-6a6f3e1b2c3d' },
        caption: 'Hi',
      },
    };
    const def = journey(buttons({}));
    def.nodes[1] = sticker;
    expect(validateDefinition(def).map((p) => p.message)).toContain(
      'Stickers cannot have a caption.',
    );
  });
});

describe('free-form warnings', () => {
  it('warns about steps people can reach without having just replied', () => {
    const w = freeFormWarnings(journey(buttons({})));
    // The buttons step is the first step: it needs a recent message. The photo comes after a tap.
    expect(w.map((x) => x.nodeId)).toEqual(['ask']);
    expect(w[0]!.message).toMatch(/last 24 hours.*No reply/);
  });
});

describe('editor', () => {
  it('adds the new steps with working defaults', () => {
    const a = addNode(blankDefinition('order_created'), 'send_buttons');
    const node = a.def.nodes.find((n) => n.id === a.id)!;
    expect(a.id).toBe('buttons_1');
    expect(buttonsStepProblems(node)).toEqual([]);
    expect(addNode(blankDefinition('order_created'), 'send_media').id).toBe('media_1');
  });

  it('cleans what the browser sends', () => {
    const base = blankDefinition('order_created');
    const draft = journey(
      buttons({
        header_media: { kind: 'image', file_id: '7b0f4c56-0c1f-4c4e-9a43-6a6f3e1b2c3d', junk: 1 },
        extra: 'dropped',
        choices: [
          { id: 'yes', label: 'Yes', description: 'only for lists' },
          { id: 'BAD ID', label: 'x' },
        ],
      }),
    );
    draft.nodes[1]!.config = {
      media: { kind: 'sticker', file_id: '7b0f4c56-0c1f-4c4e-9a43-6a6f3e1b2c3d' },
      caption: 'no captions on stickers',
    };
    const clean = cleanDraft(draft, base);
    expect(clean.nodes[0]!.config).toEqual({
      style: 'buttons',
      body: 'Did it arrive?',
      timeout: 'P1D',
      header_media: { kind: 'image', file_id: '7b0f4c56-0c1f-4c4e-9a43-6a6f3e1b2c3d' },
      choices: [{ id: 'yes', label: 'Yes' }],
    });
    expect(clean.nodes[1]!.config).toEqual({
      media: { kind: 'sticker', file_id: '7b0f4c56-0c1f-4c4e-9a43-6a6f3e1b2c3d' },
    });
    // The "No" path went with its button.
    expect(clean.edges.some((e) => e.port === 'choice:no')).toBe(false);
  });
});

describe('interactive header media', () => {
  it('sends a stored file as a placeholder, a link as a link, and reads it back', () => {
    const m = {
      kind: 'buttons' as const,
      body: 'New in',
      header: 'ignored when there is media',
      buttons: [{ id: 'j1.x', title: 'Show me' }],
      headerMedia: { kind: 'video' as const, fileId: '7b0f4c56-0c1f-4c4e-9a43-6a6f3e1b2c3d' },
    };
    expect(validateInteractive(m)).toEqual([]);
    expect(toMetaInteractive(m)).toMatchObject({
      type: 'button',
      header: {
        type: 'video',
        video: { id: 'nudgely-media:7b0f4c56-0c1f-4c4e-9a43-6a6f3e1b2c3d' },
      },
      body: { text: 'New in' },
    });
    expect(
      toMetaInteractive({ ...m, headerMedia: { kind: 'image', link: 'https://x.test/a.jpg' } }),
    ).toMatchObject({
      header: { type: 'image', image: { link: 'https://x.test/a.jpg' } },
    });
    expect(parseInteractive(JSON.parse(JSON.stringify(m)))).toEqual(m);
    expect(
      validateInteractive({ ...m, headerMedia: { kind: 'image', link: 'ftp://x' } }),
    ).toContain('The picture or video above the buttons is missing.');
  });
});
