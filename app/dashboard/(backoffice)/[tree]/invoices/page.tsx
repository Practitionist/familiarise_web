import { InvoicesTaxPage } from "@/components/dashboard/backoffice/invoices/InvoicesTaxPage";
import { requireBackofficePage } from "@/lib/auth-guard";
import { ENABLE_TDS_ADMIN_VIEW } from "@/lib/feature-flags";

export default async function BackofficeInvoicesPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  const { tree } = await params;
  await requireBackofficePage("invoices.read", tree);
  return <InvoicesTaxPage tdsEnabled={ENABLE_TDS_ADMIN_VIEW} />;
}
