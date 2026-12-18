import { describe, expect, it } from 'vitest';
import { matchesPage, palettePages } from './palette-pages';

describe('palettePages', () => {
  it('offers each role only the pages it can open, inside the workspace', () => {
    const owner = palettePages('owner', 'shop').map((p) => p.label);
    expect(owner).toContain('Webhooks');
    expect(owner).toContain('Invite a teammate');
    expect(palettePages('owner', 'shop').every((p) => p.path.startsWith('/w/shop'))).toBe(true);

    const support = palettePages('support', 'shop').map((p) => p.label);
    expect(support).toContain('Contacts');
    expect(support).not.toContain('Campaigns');
    expect(support).not.toContain('Webhooks');
    expect(support).not.toContain('New campaign');

    const developer = palettePages('developer', 'shop').map((p) => p.label);
    expect(developer).toContain('Webhooks');
    expect(developer).toContain('Audit log');
    expect(developer).not.toContain('Import contacts from CSV');
  });

  it('matches every typed word against the label and keywords', () => {
    const [cod] = palettePages('owner', 'shop').filter((p) => p.label === 'COD orders');
    expect(matchesPage(cod!, 'cash')).toBe(true);
    expect(matchesPage(cod!, 'COD confirm')).toBe(true);
    expect(matchesPage(cod!, 'cod refund')).toBe(false);
    const [rules] = palettePages('owner', 'shop').filter((p) => p.label === 'Sending rules');
    expect(matchesPage(rules!, 'quiet')).toBe(true);
  });
});
