import Link from 'next/link';
import { can } from '@nudgely/core';
import { getReviewSetup } from '@nudgely/db';
import { connectJudgeMeAction, removeJudgeMeAction } from '@/app/review-subscription-actions';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import { ActionButton } from './forms';
import { StateForm } from './review-subscription-forms';

/**
 * G8: the brand's private Judge.me API token, for sending reviews collected on WhatsApp to
 * Judge.me (Settings → Reviews). Stored in the vault; never shown again.
 */
export async function JudgeMeTokenSection({ slug }: { slug: string }) {
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) return null;
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const { judgeme } = await getReviewSetup(appPool(), actor);
  const canManage = can(membership.role, 'channels.manage');
  return (
    <section
      aria-labelledby="judgeme-token-title"
      className="space-y-3 rounded-lg border border-border bg-bg p-5"
      data-testid="judgeme-token"
    >
      <h2 id="judgeme-token-title" className="text-h4 font-semibold">
        Judge.me API token (reviews from WhatsApp)
      </h2>
      <p className="text-sm text-fg-muted">
        {judgeme.hasToken
          ? `Token saved for ${judgeme.shopDomain ?? 'your store'}. Reviews collected on WhatsApp can be sent to Judge.me.`
          : 'Add your private Judge.me API token to send reviews collected on WhatsApp to Judge.me. All reviews are sent, good or bad: nothing is filtered.'}{' '}
        <Link className="text-primary underline" href={`/w/${slug}/settings/reviews`}>
          Review settings
        </Link>
      </p>
      {canManage ? (
        <>
          <StateForm
            action={connectJudgeMeAction.bind(null, slug)}
            submitLabel={judgeme.hasToken ? 'Replace token' : 'Save token'}
          >
            <label className="block text-sm">
              Private API token (Judge.me: Settings → Integrations → View API token)
              <input
                name="apiToken"
                type="password"
                autoComplete="off"
                required
                className="min-h-11 w-full rounded-md border border-border bg-bg px-3 font-mono text-sm"
              />
            </label>
          </StateForm>
          {judgeme.hasToken ? (
            <ActionButton
              action={removeJudgeMeAction.bind(null, slug)}
              label="Remove token"
              tone="danger"
              confirmText="Remove the Judge.me token? Reviews stop being sent to Judge.me."
            />
          ) : null}
        </>
      ) : (
        <p className="text-sm text-fg-muted">Only the owner or an admin can add the token.</p>
      )}
    </section>
  );
}
