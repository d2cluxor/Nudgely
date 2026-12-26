import { ADDRESS_ISSUE_INFO, COD_RISK_BAND_INFO, type AddressIssue } from '@nudgely/core';

export type RiskBand = 'low' | 'medium' | 'high';
export type AddressQuality = 'good' | 'check' | 'poor';

export const RISK_BANDS: readonly RiskBand[] = ['low', 'medium', 'high'];

export const RISK_BADGE: Record<RiskBand, string> = {
  low: 'bg-success-bg text-success',
  medium: 'bg-warning-bg text-warning',
  high: 'bg-danger-bg text-danger',
};
export const RISK_DOT: Record<RiskBand, string> = {
  low: 'bg-success',
  medium: 'bg-warning',
  high: 'bg-danger',
};
export const RISK_SHORT: Record<RiskBand, string> = { low: 'Low', medium: 'Medium', high: 'High' };

export const ADDRESS_LABEL: Record<AddressQuality, string> = {
  good: 'Good',
  check: 'Needs a check',
  poor: 'Poor',
};

const issueLabel = (code: string) =>
  code in ADDRESS_ISSUE_INFO ? ADDRESS_ISSUE_INFO[code as AddressIssue].label : code;
const isMajor = (code: string) =>
  code in ADDRESS_ISSUE_INFO && ADDRESS_ISSUE_INFO[code as AddressIssue].severity === 'major';

/** "High · 72" pill with the band hint as its accessible description. */
export function RiskBadge({ band, score }: { band: RiskBand; score: number | null }) {
  return (
    <span
      data-testid="cod-risk-badge"
      title={`${COD_RISK_BAND_INFO[band].hint} ${COD_RISK_BAND_INFO[band].action}`}
      className={`inline-flex w-fit items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${RISK_BADGE[band]}`}
    >
      <span className="sr-only">RTO risk: </span>
      {RISK_SHORT[band]}
      {score != null ? <span className="tabular-nums"> · {score}</span> : null}
    </span>
  );
}

/** Address problem chips and the pincode. Renders nothing when there is nothing to show. */
export function AddressIssues({ issues, pincode }: { issues: string[]; pincode: string | null }) {
  if (issues.length === 0 && !pincode) return null;
  return (
    <ul
      data-testid="cod-address-issues"
      aria-label="Address check"
      className="mt-1 flex flex-wrap gap-1"
    >
      {issues.map((i) => (
        <li
          key={i}
          className={`rounded-full px-2 py-0.5 text-xs ${isMajor(i) ? 'bg-danger-bg text-danger' : 'bg-warning-bg text-warning'}`}
        >
          {issueLabel(i)}
        </li>
      ))}
      {pincode ? (
        <li className="rounded-full border border-border px-2 py-0.5 text-xs text-fg-muted tabular-nums">
          Pincode {pincode}
        </li>
      ) : null}
    </ul>
  );
}

/** "Why?" disclosure listing every reason with its +/− points. */
export function RiskWhy({
  reasons,
  score,
}: {
  reasons: Array<{ code: string; label: string; points: number }>;
  score: number | null;
}) {
  if (reasons.length === 0) return null;
  return (
    <details data-testid="cod-risk-why" className="mt-1 text-xs">
      <summary className="cursor-pointer text-primary hover:underline">Why?</summary>
      <ul className="mt-1 space-y-0.5">
        {reasons.map((r) => (
          <li key={r.code} className="flex gap-2">
            <span
              className={`w-8 shrink-0 text-right font-medium tabular-nums ${r.points > 0 ? 'text-danger' : 'text-success'}`}
            >
              {r.points > 0 ? `+${r.points}` : `−${Math.abs(r.points)}`}
            </span>
            <span>{r.label}</span>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-fg-muted">
        {score != null ? `Score ${score} out of 100, ` : ''}from your own store&apos;s history.
      </p>
    </details>
  );
}
