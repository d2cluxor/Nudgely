import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { erasureCertificateValid, getErasureCertificate, membershipBySlug } from '@nudgely/db';
import { actionLimitResponse } from '@/lib/action-limits';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

type Table = { table: string; action: string; rows: number | null };

/**
 * Certificate of erasure (proof for the customer or an auditor): the stored JSON exactly as it
 * was hashed, or a one-page PDF with the same facts and the SHA-256. No personal data on either.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ slug: string; id: string }> },
) {
  const { slug, id } = await params;
  const session = await getSession();
  if (!session) return new Response('Unauthorized', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found', { status: 404 });
  const limited = await actionLimitResponse('dataExport', session.user.id);
  if (limited) return limited;
  let cert;
  try {
    cert = await getErasureCertificate(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      id,
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden', { status: 403 });
    throw err;
  }
  if (!cert) return new Response('Not found', { status: 404 });
  const headers = { 'cache-control': 'no-store' };
  if (new URL(req.url).searchParams.get('format') !== 'pdf') {
    const body = JSON.stringify(
      {
        certificate: JSON.parse(cert.payloadText),
        certificateText: cert.payloadText,
        sha256: cert.sha256,
        issuedAt: cert.issuedAt,
      },
      null,
      2,
    );
    return new Response(body, {
      headers: {
        ...headers,
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="erasure-certificate-${cert.erasureRequestId}.json"`,
      },
    });
  }

  const p = cert.payload as Record<string, unknown>;
  const doc = await PDFDocument.create();
  doc.setTitle('Certificate of erasure');
  doc.setProducer('Nudgely');
  const page = doc.addPage([595.28, 841.89]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);
  let y = 790;
  const line = (text: string, size = 10, f = font, x = 50) => {
    page.drawText(text.replace(/[^\x20-\x7e]/g, '?'), {
      x,
      y,
      size,
      font: f,
      color: rgb(0.1, 0.1, 0.12),
    });
    y -= size + 6;
  };
  const fmt = (v: unknown) =>
    typeof v === 'string' ? new Date(v).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '-';
  line('Certificate of erasure', 20, bold);
  y -= 6;
  line(`Brand: ${membership.name}`);
  line(`Erasure request: ${String(p.requestId ?? cert.erasureRequestId)}`);
  line(`Asked by: ${p.origin === 'customer' ? 'the customer' : 'the brand'}`);
  line(`Requested: ${fmt(p.requestedAt)}`);
  line(`Completed: ${fmt(p.completedAt)}`);
  line(
    `Scope: ${p.scope === 'one_customer' ? 'one customer record' : 'no matching customer was found'}`,
  );
  y -= 8;
  line('What was erased', 12, bold);
  for (const t of (Array.isArray(p.tablesCleared) ? p.tablesCleared : []) as Table[]) {
    line(`${t.table}: ${t.action}${t.rows === null ? '' : ` (${t.rows} rows)`}`, 9);
  }
  y -= 8;
  line('What was kept', 12, bold);
  for (const k of (Array.isArray(p.kept) ? p.kept : []) as string[]) line(`- ${k}`, 9);
  y -= 8;
  line('Proof', 12, bold);
  line('SHA-256 of the certificate text (download the JSON to check it):', 9);
  line(cert.sha256, 9, mono);
  line(
    `Hash check: ${erasureCertificateValid(cert) ? 'matches the stored certificate' : 'DOES NOT MATCH'}`,
    9,
  );
  line(
    `Issued: ${cert.issuedAt.toISOString().replace('T', ' ').slice(0, 19)} UTC by Nudgely (data processor).`,
    9,
  );
  y -= 8;
  line('This certificate holds no personal data. Consent history is kept as evidence.', 8);
  const bytes = await doc.save();
  return new Response(Buffer.from(bytes), {
    headers: {
      ...headers,
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="erasure-certificate-${cert.erasureRequestId}.pdf"`,
    },
  });
}
