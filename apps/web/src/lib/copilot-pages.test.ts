import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('pre-send score and copilot are wired into the pages', () => {
  const campaign = read('../app/(dashboard)/w/[slug]/campaigns/[id]/page.tsx');

  it('the approval step (E3) shows the pre-send score', () => {
    const panel = campaign.slice(
      campaign.indexOf('data-testid="approval-panel"'),
      campaign.indexOf('<ApprovalDecision'),
    );
    expect(panel).toContain('{scorePanel}');
    expect(campaign).toContain('campaignPreSendScore(');
    expect(campaign).toMatch(/<ReviewPanel review=\{review\} score=\{scorePanel\}>/);
  });

  it('approving keeps the score with the approval', () => {
    const actions = read('../app/campaign-actions.ts');
    const approve = actions.slice(
      actions.indexOf('export async function approveCampaignAction'),
      actions.indexOf('export async function rejectCampaignAction'),
    );
    expect(approve).toContain('recordApprovalScore(');
  });

  it('copilot results go into the composer, never straight to sending', () => {
    const actions = read('../app/copilot-actions.ts');
    expect(actions).not.toMatch(/sendAgentReply|sendMedia|queueMessage/);
    const composer = read('../components/wa-composer.tsx');
    expect(composer).toContain('<CopilotBar');
    expect(read('../app/(dashboard)/w/[slug]/inbox/page.tsx')).toContain(
      'copilotDraftAction.bind(null, slug, selected)',
    );
  });
});
