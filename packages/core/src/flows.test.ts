/* eslint-disable @typescript-eslint/no-explicit-any -- assertions walk loose Flow JSON and stored jsonb */
import { describe, expect, it } from 'vitest';
import {
  FORM_STARTERS,
  answersPreview,
  fieldKey,
  flowDate,
  flowToken,
  formToFlowJson,
  labelLimit,
  parseFlowResponse,
  parseFlowToken,
  parseFormDefinition,
  readAnswers,
  validateForm,
  type FormDefinition,
} from './flows';
import { parseInteractive, toMetaInteractive, validateInteractive } from './interactive';
import { parseMetaSlice, routeMetaWebhook } from './meta-whatsapp';

const FORM_ID = '0193f0c2-6c1e-7a00-9a3b-1f2e3d4c5b6a';

const twoPages: FormDefinition = {
  submitLabel: 'Send',
  pages: [
    {
      title: 'About you',
      intro: 'Two quick pages.',
      fields: [
        { id: 'name', kind: 'short_text', label: 'Name', required: true, saveTo: 'first_name' },
        { id: 'mail', kind: 'email', label: 'Email', required: false, saveTo: 'email' },
      ],
    },
    {
      title: 'Your taste',
      fields: [
        {
          id: 'likes',
          kind: 'checkboxes',
          label: 'What do you like?',
          required: false,
          options: ['Chai', 'Coffee', 'Kahwa'],
        },
        { id: 'bday', kind: 'date', label: 'Birthday', required: false, saveTo: 'birthday' },
        {
          id: 'size',
          kind: 'choice',
          label: 'Pack size',
          required: true,
          options: ['100 g', '250 g'],
          saveTo: 'attr:pack_size',
        },
        {
          id: 'ok',
          kind: 'opt_in',
          label: 'Send me offers on WhatsApp',
          required: false,
          saveTo: 'marketing_opt_in',
        },
      ],
    },
  ],
};

describe('forms (WhatsApp Flows)', () => {
  it('every ready-made form is valid and builds Flow JSON', () => {
    expect(FORM_STARTERS.length).toBeGreaterThanOrEqual(6);
    for (const s of FORM_STARTERS) {
      expect(validateForm(s.definition), s.key).toEqual([]);
      const json = formToFlowJson(s.definition);
      expect(json.version).toBe('7.3');
      expect(s.cta.length).toBeLessThanOrEqual(30);
    }
  });

  it('finds problems people can fix', () => {
    expect(validateForm({ submitLabel: 'Go', pages: [] })).toEqual(['Add at least one page.']);
    const bad: FormDefinition = {
      submitLabel: '',
      pages: [
        {
          title: '',
          fields: [
            { id: 'Bad Key', kind: 'short_text', label: 'Name', required: true },
            { id: 'pick', kind: 'dropdown', label: 'Pick', required: true, options: ['Only one'] },
            { id: 'pick', kind: 'email', label: 'Mail', required: true, saveTo: 'birthday' },
            {
              id: 'tick',
              kind: 'short_text',
              label: 'Tick',
              required: true,
              saveTo: 'marketing_opt_in',
            },
          ],
        },
      ],
    };
    const errs = validateForm(bad);
    expect(errs).toContain('The submit button needs a label.');
    expect(errs).toContain('the page needs a title.');
    expect(errs).toContain('“Name” needs a key of lower-case letters, digits and _.');
    expect(errs).toContain('“Pick” needs at least 2 options.');
    expect(errs).toContain('Two questions use the key “pick”.');
    expect(errs).toContain('save a birthday from a “Date” question.');
    expect(errs).toContain('only a tick box can record the opt-in.');
    // Meta's Dropdown label is 20 characters; radio and checkbox groups allow 30.
    expect(labelLimit('dropdown')).toBe(20);
    expect(labelLimit('choice')).toBe(30);
  });

  it('builds one screen per page, carrying earlier answers to the end', () => {
    expect(validateForm(twoPages)).toEqual([]);
    const json = formToFlowJson(twoPages) as { screens: Array<Record<string, any>> };
    expect(json.screens.map((s) => s.id)).toEqual(['PAGE_A', 'PAGE_B']);
    const [a, b] = json.screens;
    expect(a!.terminal).toBeUndefined();
    const aFooter = a!.layout.children.at(-1);
    expect(aFooter.label).toBe('Continue');
    expect(aFooter['on-click-action']).toEqual({
      name: 'navigate',
      next: { type: 'screen', name: 'PAGE_B' },
      payload: { name: '${form.name}', mail: '${form.mail}' },
    });
    expect(a!.layout.children[0]).toEqual({ type: 'TextBody', text: 'Two quick pages.' });
    expect(a!.layout.children[2]).toMatchObject({
      type: 'TextInput',
      name: 'mail',
      'input-type': 'email',
      required: false,
    });
    expect(b!.terminal).toBe(true);
    expect(b!.data).toEqual({
      name: { type: 'string', __example__: '' },
      mail: { type: 'string', __example__: '' },
    });
    const done = b!.layout.children.at(-1);
    expect(done.label).toBe('Send');
    expect(done['on-click-action'].name).toBe('complete');
    expect(done['on-click-action'].payload).toEqual({
      name: '${data.name}',
      mail: '${data.mail}',
      likes: '${form.likes}',
      bday: '${form.bday}',
      size: '${form.size}',
      ok: '${form.ok}',
    });
    expect(b!.layout.children.map((c: { type: string }) => c.type)).toEqual([
      'CheckboxGroup',
      'DatePicker',
      'RadioButtonsGroup',
      'OptIn',
      'Footer',
    ]);
    expect(b!.layout.children[0]['data-source']).toEqual([
      { id: 'Chai', title: 'Chai' },
      { id: 'Coffee', title: 'Coffee' },
      { id: 'Kahwa', title: 'Kahwa' },
    ]);
  });

  it('makes answer keys from labels', () => {
    expect(fieldKey('Your email')).toBe('your_email');
    expect(fieldKey('Your email', ['your_email'])).toBe('your_email_2');
    expect(fieldKey('1st choice')).toBe('f_1st_choice');
    expect(fieldKey('🙂')).toBe('answer');
    expect(fieldKey('Flow token')).toBe('flow_token_1');
  });

  it('round-trips the flow token and reads the answers', () => {
    const token = flowToken(FORM_ID, 'ab-c1_23');
    expect(token).toBe(`nf1.${FORM_ID}.abc123`);
    expect(parseFlowToken(token)).toEqual({ formId: FORM_ID, nonce: 'abc123' });
    expect(parseFlowToken('unused')).toBeNull();
    expect(parseFlowToken(null)).toBeNull();

    const raw = JSON.stringify({
      flow_token: token,
      name: 'Asha',
      mail: 'Asha@Example.com',
      likes: ['Chai', 'Kahwa'],
      bday: '1994-08-15',
      size: '250 g',
      ok: true,
      extra: 7,
      'bad key': 'x',
      nested: { a: 1 },
    });
    const parsed = parseFlowResponse(raw);
    expect(parsed.flowToken).toBe(token);
    expect(parsed.values).toEqual({
      name: 'Asha',
      mail: 'Asha@Example.com',
      likes: ['Chai', 'Kahwa'],
      bday: '1994-08-15',
      size: '250 g',
      ok: true,
      extra: '7',
    });
    expect(parseFlowResponse('not json')).toEqual({ flowToken: null, values: {} });

    const { answers, updates } = readAnswers(twoPages, parsed.values);
    expect(answers.map((a) => [a.label, a.text])).toEqual([
      ['Name', 'Asha'],
      ['Email', 'Asha@Example.com'],
      ['What do you like?', 'Chai, Kahwa'],
      ['Birthday', '1994-08-15'],
      ['Pack size', '250 g'],
      ['Send me offers on WhatsApp', 'Yes'],
      ['extra', '7'],
    ]);
    expect(updates).toEqual({
      firstName: 'Asha',
      email: 'asha@example.com',
      birthday: '1994-08-15',
      attributes: { pack_size: '250 g' },
      optIn: true,
    });
    expect(answersPreview('VIP list', answers.slice(0, 2))).toBe(
      '📝 VIP list\nName: Asha\nEmail: Asha@Example.com',
    );
    // A bad email is not saved; an unticked box is no opt-in.
    const r2 = readAnswers(twoPages, { name: 'A', mail: 'nope', ok: false });
    expect(r2.updates.email).toBeUndefined();
    expect(r2.updates.optIn).toBe(false);
  });

  it('reads dates in both formats Meta has used', () => {
    expect(flowDate('2025-03-09')).toBe('2025-03-09');
    expect(flowDate('1741478400000')).toBe('2025-03-09');
    expect(flowDate('soon')).toBeNull();
  });

  it('reads a stored definition back safely', () => {
    expect(parseFormDefinition(JSON.parse(JSON.stringify(twoPages)))).toEqual(twoPages);
    expect(parseFormDefinition(null)).toEqual({ submitLabel: 'Submit', pages: [] });
    const odd = parseFormDefinition({
      pages: [{ title: 'X', fields: [{ id: 'a', kind: 'weird', label: 'A' }] }],
    });
    expect(odd.pages[0]!.fields[0]).toEqual({
      id: 'a',
      kind: 'short_text',
      label: 'A',
      required: false,
    });
  });
});

describe('form messages and replies', () => {
  const msg = {
    kind: 'flow' as const,
    body: 'Join our VIP list',
    flowId: '1234567890',
    flowCta: 'Join now',
    flowToken: flowToken(FORM_ID, 'n1'),
    screen: 'PAGE_A',
    formName: 'VIP list',
  };

  it('sends a form as an interactive flow message', () => {
    expect(validateInteractive(msg)).toEqual([]);
    expect(validateInteractive({ ...msg, flowId: '' })).toContain('Publish the form first.');
    expect(validateInteractive({ ...msg, flowCta: 'x'.repeat(31) })).toContain(
      'The form button needs 1–30 characters.',
    );
    expect(toMetaInteractive(msg)).toEqual({
      type: 'flow',
      body: { text: 'Join our VIP list' },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_id: '1234567890',
          flow_cta: 'Join now',
          flow_token: msg.flowToken,
          flow_action: 'navigate',
          flow_action_payload: { screen: 'PAGE_A' },
        },
      },
    });
    const draft = toMetaInteractive({ ...msg, draft: true }) as {
      action: { parameters: Record<string, unknown> };
    };
    expect(draft.action.parameters.mode).toBe('draft');
    expect(parseInteractive(JSON.parse(JSON.stringify(msg)))).toEqual(msg);
  });

  it('parses a filled-in form (nfm_reply) and Flow status webhooks', () => {
    const responseJson = JSON.stringify({ flow_token: msg.flowToken, name: 'Asha' });
    const body = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '102290129340398',
          time: 1766300100,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: '919800000001',
                  phone_number_id: '106540352242922',
                },
                contacts: [{ wa_id: '919876543210', profile: { name: 'Asha' } }],
                messages: [
                  {
                    id: 'wamid.flow1',
                    from: '919876543210',
                    timestamp: '1766300100',
                    type: 'interactive',
                    context: { id: 'wamid.out9' },
                    interactive: {
                      type: 'nfm_reply',
                      nfm_reply: { name: 'flow', body: 'Sent', response_json: responseJson },
                    },
                  },
                ],
              },
            },
            {
              field: 'flows',
              value: {
                event: 'FLOW_STATUS_CHANGE',
                message: 'Flow VIP changed status from DRAFT to PUBLISHED',
                flow_id: 1234567890,
                old_status: 'DRAFT',
                new_status: 'PUBLISHED',
              },
            },
          ],
        },
      ],
    };
    const routed = routeMetaWebhook(body);
    expect(routed.map((r) => r.topic)).toEqual(['messages', 'flows']);
    expect(routed[1]!.externalAccountId).toBe('102290129340398');
    const [reply] = parseMetaSlice(routed[0]!.slice);
    expect(reply).toMatchObject({
      kind: 'inbound_message',
      type: 'flow',
      text: 'Sent',
      from: '+919876543210',
      contextProviderMessageId: 'wamid.out9',
      flowReply: { responseJson },
    });
    expect(parseMetaSlice(routed[1]!.slice)).toEqual([
      {
        kind: 'flow_status',
        externalFlowId: '1234567890',
        event: 'FLOW_STATUS_CHANGE',
        status: 'published',
        message: 'Flow VIP changed status from DRAFT to PUBLISHED',
      },
    ]);
    expect(parseMetaSlice({ type: 'flows', value: { event: 'X' } })).toEqual([]);
  });
});
