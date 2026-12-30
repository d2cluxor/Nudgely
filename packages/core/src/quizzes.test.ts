import { describe, expect, it } from 'vitest';
import { formToFlowJson, readAnswers, validateForm } from './flows';
import { validateInteractive } from './interactive';
import {
  BLANK_QUIZ,
  QUIZ_STARTERS,
  parseQuizDefinition,
  quizResultMessage,
  quizToForm,
  rankProducts,
  scoreQuiz,
  validQuizKeyword,
  validateQuiz,
  type QuizProduct,
} from './quizzes';

const skincare = QUIZ_STARTERS.find((s) => s.key === 'skincare_routine')!.definition;

const product = (o: Partial<QuizProduct>): QuizProduct => ({
  id: o.title ?? 'p',
  title: 'Product',
  url: 'https://shop.example/products/p',
  tags: [],
  productType: null,
  available: true,
  retailerId: null,
  ...o,
});

describe('quiz definitions', () => {
  it('the ready-made quizzes and the blank one are valid', () => {
    for (const s of QUIZ_STARTERS) expect(validateQuiz(s.definition), s.key).toEqual([]);
    expect(validateQuiz(BLANK_QUIZ)).toEqual([]);
    expect(QUIZ_STARTERS.map((s) => s.key)).toEqual([
      'skincare_routine',
      'size_finder',
      'gift_finder',
    ]);
  });

  it('keeps to WhatsApp limits', () => {
    const tooMany = parseQuizDefinition({
      questions: Array.from({ length: 6 }, (_, i) => ({
        text: `Q${i}`,
        options: Array.from({ length: 11 }, (_, j) => ({
          label: `Answer ${j}`,
          points: { 'tag:x': 1 },
        })),
      })),
    });
    const errs = validateQuiz(tooMany).join(' ');
    expect(errs).toMatch(/5 questions or fewer/);
    expect(errs).toMatch(/at most 10 answers/);
  });

  it('normalises targets and refuses answers with no scoring at all', () => {
    const d = parseQuizDefinition({
      questions: [
        {
          text: 'Q',
          options: [{ label: 'a', points: { 'Oily Skin': 2, 'Type: Serum': 1 } }, { label: 'b' }],
        },
      ],
    });
    expect(d.questions[0]!.options[0]!.points).toEqual({ 'tag:oily skin': 2, 'type:serum': 1 });
    const none = parseQuizDefinition({
      questions: [{ text: 'Q', options: [{ label: 'a' }, { label: 'b' }] }],
    });
    expect(validateQuiz(none).join(' ')).toMatch(/at least one answer points/);
  });

  it('keywords are one word and not reserved', () => {
    expect(validQuizKeyword('skin')).toBeNull();
    expect(validQuizKeyword('stop')).toMatch(/something else/);
    expect(validQuizKeyword('two words')).toMatch(/one word/);
  });
});

describe('the WhatsApp form behind a quiz', () => {
  it('becomes a valid form and Flow JSON through the form builders', () => {
    const form = quizToForm('Skincare routine finder', skincare);
    expect(validateForm(form)).toEqual([]);
    expect(form.pages).toHaveLength(3);
    expect(form.pages[2]!.fields.map((f) => f.kind)).toEqual(['choice', 'opt_in']);
    const flow = formToFlowJson(form) as {
      version: string;
      screens: Array<{
        id: string;
        terminal?: boolean;
        layout: { children: Array<Record<string, unknown>> };
      }>;
    };
    expect(flow.version).toBeTruthy();
    expect(flow.screens.map((s) => s.id)).toEqual(['PAGE_A', 'PAGE_B', 'PAGE_C']);
    expect(flow.screens[2]!.terminal).toBe(true);
    const concern = flow.screens[1]!.layout.children.find((c) => c.type === 'CheckboxGroup')!;
    expect((concern['data-source'] as unknown[]).length).toBe(5);
    const footer = flow.screens[2]!.layout.children.find((c) => c.type === 'Footer')!;
    expect(footer.label).toBe('See my routine');
  });

  it('answers are saved to contact attributes and the opt-in by the form rules', () => {
    const form = quizToForm('Skincare', skincare);
    const { updates } = readAnswers(form, {
      skin_type: 'Oily and shiny',
      concern: ['Acne and breakouts'],
      routine: '3 steps',
      marketing_opt_in: true,
    });
    expect(updates.attributes).toEqual({
      skin_type: 'Oily and shiny',
      skin_concern: 'Acne and breakouts',
      routine_steps: '3 steps',
    });
    expect(updates.optIn).toBe(true);
  });
});

describe('scoring', () => {
  it('adds the points of chosen answers and picks the best result', () => {
    const s = scoreQuiz(skincare, {
      skin_type: 'oily and shiny',
      concern: ['Acne and breakouts', 'Dullness'],
      routine: '3 steps',
    });
    expect(s.targets[0]).toEqual({ target: 'tag:oily-skin', points: 4 });
    expect(s.result?.title).toBe('Oil-control routine');
    expect(s.answers).toEqual({
      skin_type: ['Oily and shiny'],
      concern: ['Acne and breakouts', 'Dullness'],
      routine: ['3 steps'],
    });
  });

  it('a single-choice question counts one answer, unknown answers count nothing', () => {
    const s = scoreQuiz(skincare, {
      skin_type: ['Dry or tight', 'Oily and shiny'],
      concern: 'Made up',
    });
    expect(s.answers.skin_type).toEqual(['Dry or tight']);
    expect(s.answers.concern).toEqual([]);
    expect(s.result?.target).toBe('tag:dry-skin');
    expect(scoreQuiz(skincare, {}).result).toBeNull();
  });

  it('ranks available products by tag and type points', () => {
    const s = scoreQuiz(skincare, {
      skin_type: 'Oily and shiny',
      concern: ['Acne and breakouts'],
      routine: '3 steps',
    });
    const ranked = rankProducts(
      [
        product({ title: 'Gel cleanser', tags: ['Oily-Skin', 'acne'], productType: 'Cleanser' }),
        product({ title: 'Clay mask', tags: ['oily-skin'] }),
        product({ title: 'Rich cream', tags: ['dry-skin'] }),
        product({
          title: 'Sold out serum',
          tags: ['oily-skin', 'acne'],
          productType: 'serum',
          available: false,
        }),
      ],
      s.targets,
      3,
    );
    expect(ranked.map((p) => [p.title, p.score])).toEqual([
      ['Gel cleanser', 4 + 2 + 1],
      ['Clay mask', 4],
    ]);
  });
});

describe('result message', () => {
  const picks = [
    { ...product({ title: 'Gel cleanser', retailerId: 'sku-1' }), score: 5 },
    { ...product({ title: 'Clay mask', retailerId: 'sku-2' }), score: 3 },
    { ...product({ title: 'Toner', retailerId: null }), score: 2 },
  ];
  const result = skincare.results[0]!;

  it('sends a catalog product list when products are in the catalog', () => {
    const m = quizResultMessage({
      quizName: 'Skincare',
      result,
      products: picks,
      catalogId: '1234',
    });
    expect(m.interactive).toMatchObject({
      kind: 'product_list',
      catalogId: '1234',
      sections: [{ retailerIds: ['sku-1', 'sku-2'] }],
    });
    expect(validateInteractive(m.interactive!)).toEqual([]);
    const one = quizResultMessage({
      quizName: 'Skincare',
      result,
      products: picks.slice(0, 1),
      catalogId: '1234',
    });
    expect(one.interactive).toMatchObject({ kind: 'product', retailerId: 'sku-1' });
    expect(validateInteractive(one.interactive!)).toEqual([]);
  });

  it('falls back to links, and to a friendly note with no match', () => {
    const m = quizResultMessage({ quizName: 'Skincare', result, products: picks, catalogId: null });
    expect(m.interactive).toBeNull();
    expect(m.text).toContain('*Oil-control routine*');
    expect(m.text).toContain('1. Gel cleanser\nhttps://shop.example/products/p');
    const none = quizResultMessage({
      quizName: 'Skincare',
      result: null,
      products: [],
      catalogId: '1',
    });
    expect(none.text).toMatch(/could not match/);
  });
});
