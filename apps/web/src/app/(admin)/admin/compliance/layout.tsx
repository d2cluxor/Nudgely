import type { Metadata } from 'next';
import { PageHead } from '@/components/admin-ui';
import { SubNav } from '@/components/admin-nav';
import { can, requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Compliance' };

export default async function ComplianceLayout({ children }: { children: React.ReactNode }) {
  const { staff } = await requireStaff(['owner', 'developer']);
  const tabs = [
    { href: '/admin/compliance', label: 'Overview', exact: true },
    { href: '/admin/compliance/access-review', label: 'Access review' },
    { href: '/admin/compliance/incidents', label: 'Incidents' },
    { href: '/admin/compliance/findings', label: 'Findings' },
    { href: '/admin/compliance/retention', label: 'Data clean-up' },
    { href: '/admin/compliance/dpdp', label: 'DPDP' },
    ...(can.complianceOwner(staff.level)
      ? [{ href: '/admin/compliance/evidence', label: 'Evidence' }]
      : []),
  ];
  return (
    <>
      <PageHead
        title="Compliance"
        subtitle="Security programme for ISO 27001 and SOC 2: tasks, reviews, incidents, findings and evidence."
      />
      <SubNav label="Compliance" items={tabs} />
      {children}
    </>
  );
}
