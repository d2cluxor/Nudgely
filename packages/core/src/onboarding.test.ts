import { describe, expect, it } from 'vitest';
import {
  messagingLimitLabel,
  qualityLabel,
  setupState,
  starterNoticeText,
  STARTER_PLAYBOOKS,
} from './onboarding';
import { describeNotification } from './notifications';

const none = {
  store: false,
  whatsapp: false,
  notice: false,
  journey: false,
  live: false,
  delivered: false,
};

describe('guided setup', () => {
  it('shows the first step not done, or the one chosen', () => {
    expect(setupState(none)).toMatchObject({ current: 'store', done: 0 });
    const s = setupState({ ...none, store: true, whatsapp: true });
    expect(s.current).toBe('notice');
    expect(s.states).toMatchObject({
      store: 'done',
      whatsapp: 'done',
      notice: 'current',
      journey: 'todo',
    });
    expect(setupState({ ...none, store: true }, 'journey')).toMatchObject({
      current: 'journey',
      done: 1,
    });
    expect(setupState(none, 'hack')).toMatchObject({ current: 'store' });
    // Skipping the store is allowed: done steps count wherever they are.
    expect(
      setupState({ ...none, whatsapp: true, notice: true, journey: true, live: true }),
    ).toMatchObject({ current: 'store', done: 4 });
    const all = setupState({
      store: true,
      whatsapp: true,
      notice: true,
      journey: true,
      live: true,
      delivered: true,
    });
    expect(all).toMatchObject({ current: 'live', done: 6 });
  });

  it('writes a notice with the brand name and how to stop', () => {
    const t = starterNoticeText('  Kesar   Kitchen ');
    expect(t).toMatch(/^By sharing your WhatsApp number with Kesar Kitchen, you agree/);
    expect(t).toMatch(/Reply STOP/);
    expect(t.length).toBeGreaterThanOrEqual(20);
    expect(t.length).toBeLessThanOrEqual(1000);
    expect(starterNoticeText('')).toMatch(/with us,/);
  });

  it('offers COD confirmation first, and only the welcome series without a store', () => {
    expect(STARTER_PLAYBOOKS[0].key).toBe('cod_confirmation');
    expect(STARTER_PLAYBOOKS.filter((p) => !p.needsStore).map((p) => p.key)).toEqual([
      'welcome_series',
    ]);
  });

  it('puts Meta’s number status in plain words', () => {
    expect(messagingLimitLabel('TIER_1K')).toBe('1,000 new customers a day');
    expect(messagingLimitLabel(null)).toBeNull();
    expect(qualityLabel('GREEN')).toEqual({ label: 'High quality', tone: 'good' });
    expect(qualityLabel('RED')?.tone).toBe('bad');
    expect(
      describeNotification('journey_live', {
        journey_id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
        name: 'COD confirmation',
      }),
    ).toMatchObject({
      title: 'COD confirmation is live',
      href: '/journeys/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    });
  });
});
