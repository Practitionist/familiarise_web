import { InvoicePage } from "./InvoicePage";

export default async function OrgInvoicePage({
  params,
}: Readonly<{ params: Promise<{ orgId: string; invoiceId: string }> }>) {
  const { orgId, invoiceId } = await params;
  return <InvoicePage orgId={orgId} invoiceId={invoiceId} />;
}
