import { Card } from '@/components/admin-ui';

export function FindingGuide() {
  return (
    <Card title="How findings work">
      <ul className="list-disc space-y-2 pl-5 text-sm text-fg-muted">
        <li>
          Record every finding: from auditors, pentests, access reviews, incidents, scans or a
          brand’s report.
        </li>
        <li>
          Each one gets a ref (FND-2026-001), an owner and a fix-by date: 7 days for critical, 30
          high, 90 medium, 180 low.
        </li>
        <li>
          When the fix is done, mark it <strong>Fixed, to be checked</strong>. Someone else checks
          it and marks it <strong>Checked and closed</strong>.
        </li>
        <li>
          If you decide not to fix it, choose <strong>Risk accepted</strong> and write why and who
          agreed. Review these each year.
        </li>
        <li>
          Auditors ask for this list: export it from Evidence (owner only). Every change is in the
          console audit log.
        </li>
      </ul>
    </Card>
  );
}
