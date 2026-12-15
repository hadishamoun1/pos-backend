// Purchase Invoice Report: one row per purchase invoice (number, supplier,
// received date, amount) with its charges (مصروف — the unit-price modal rows
// plus any shared-charge allocations) and its items (name, qty, size, sqm,
// FOB / CFR / final cost), so the page can open either on demand.
//
// Filtered by the invoice's Recieved Date (purchase_invoices.date). Item
// costs are the values saved on the invoice lines: G invoices keep theirs in
// the OFR columns, every other type in the base ones.
import { DataSource } from 'typeorm';

const num = (v: any) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v: any) => (v == null ? null : num(v));
const ymd = (d: any): string | null => {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};
// { USD: { value, valueOFR }, EUR: {...} }
function sumByCurrency(rows: { currency: string | null; value: number; valueOFR: number }[]) {
  const out: Record<string, { value: number; valueOFR: number }> = {};
  for (const r of rows) {
    const k = r.currency || '—';
    out[k] = out[k] || { value: 0, valueOFR: 0 };
    out[k].value += r.value;
    out[k].valueOFR += r.valueOFR;
  }
  return out;
}
const marks = (ids: any[]) => ids.map(() => '?').join(',');

export type PurchaseInvoiceReportParams = {
  from: string;
  to: string;
  status?: string; // 'Recieved' (default) | 'all' (everything but Proforma)
  type?: string; // 'all' | 'S' | 'G' | 'SR' | 'RVR' | 'PR'
  supplier?: string;
  invoiceNumber?: string;
};

export async function buildPurchaseInvoiceReport(ds: DataSource, p: PurchaseInvoiceReportParams) {
  const where: string[] = ['inv.date BETWEEN ? AND ?'];
  const args: any[] = [p.from, p.to];

  if (!p.status || p.status === 'Recieved') where.push(`inv.status = 'Recieved'`);
  else where.push(`inv.status <> 'Proforma'`);

  if (p.type && p.type !== 'all') {
    where.push('inv.type = ?');
    args.push(p.type);
  }
  if (p.supplier?.trim()) {
    where.push('(s.supplierName LIKE ? OR s.supplierAccountNumber LIKE ?)');
    args.push(`%${p.supplier.trim()}%`, `%${p.supplier.trim()}%`);
  }
  if (p.invoiceNumber?.trim()) {
    const like = `%${p.invoiceNumber.trim()}%`;
    where.push(`(inv.invoiceNumber LIKE ? OR inv.orderNumber LIKE ? OR inv.proformaNumber LIKE ?
                 OR inv.supplierInvoiceNumber LIKE ?)`);
    args.push(like, like, like, like);
  }

  const invoices: any[] = await ds.query(
    `SELECT inv.id, inv.invoiceNumber, inv.orderNumber, inv.proformaNumber,
            inv.supplierInvoiceNumber, inv.date, inv.poDate, inv.type, inv.status,
            inv.grandAmount, inv.vatAmount, inv.exchangeRate,
            s.supplierName, s.supplierAccountNumber
       FROM purchase_invoices inv
       LEFT JOIN suppliers s ON s.id = inv.supplierId
      WHERE ${where.join(' AND ')}
      ORDER BY inv.date DESC, inv.id DESC`,
    args,
  );
  if (!invoices.length) return { invoices: [], totals: { count: 0, amount: 0, chargesByCurrency: {} } };

  const ids = invoices.map((r) => Number(r.id));

  // Charges (مصروف) entered on each invoice.
  const chargeRows: any[] = await ds.query(
    `SELECT r.id, r.invoiceId, r.chargeName, r.chargeType, r.value, r.valueOFR, r.currency,
            r.valueExch, r.valueExchOFR, r.addToItemCost, r.shipping, r.invoiceNbTax,
            a.accountNumber, a.accountName, sp.supplierName AS paidToSupplier
       FROM unit_price_modal_rows r
       LEFT JOIN accounts a ON a.id = r.accountId
       LEFT JOIN suppliers sp ON sp.id = r.supplierId
      WHERE r.invoiceId IN (${marks(ids)})
      ORDER BY r.invoiceId, r.id`,
    ids,
  );

  // Shared charges split across several invoices. Each invoice's share is
  // already one of its charge rows above (createSharedCharge writes it as a
  // normal row), so these only MARK that row as shared — never add to it.
  // The link (unitPriceRowId) is lost once the invoice is edited and saved
  // (its charge rows are recreated), so fall back to matching the amount.
  const sharedRows: any[] = await ds.query(
    `SELECT al.id, al.purchaseInvoiceId AS invoiceId, al.allocatedAmount, al.unitPriceRowId,
            sc.description, sc.currency, sc.totalAmount,
            (SELECT COUNT(*) FROM shared_charge_allocations a2 WHERE a2.sharedChargeId = sc.id) AS splitCount
       FROM shared_charge_allocations al
       JOIN shared_charges sc ON sc.id = al.sharedChargeId
      WHERE al.purchaseInvoiceId IN (${marks(ids)})
      ORDER BY al.purchaseInvoiceId, al.id`,
    ids,
  ).catch(() => []);

  const itemRows: any[] = await ds.query(
    `SELECT pii.id, pii.invoiceId, pii.quantity, pii.sqm, pii.sqmOfr,
            pii.unitPrice, pii.priceOFR, pii.cfr, pii.cfrOFR, pii.finalCost, pii.finalOFR,
            pii.totalAmount, pii.totalOFR,
            v.length, v.width, v.sheetsPerBox, th.thickness, i.itemName, i.type AS itemType
       FROM purchase_invoice_items pii
       JOIN item_variant v ON v.id = pii.itemVariantId
       JOIN thickness th ON th.id = v.thicknessId
       JOIN item i ON i.id = th.itemId
      WHERE pii.invoiceId IN (${marks(ids)})
      ORDER BY pii.invoiceId, pii.id`,
    ids,
  );

  const byInvoice = <T>(rows: any[], map: (r: any) => T) => {
    const m = new Map<number, T[]>();
    for (const r of rows) {
      const k = Number(r.invoiceId);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(map(r));
    }
    return m;
  };

  const charges = byInvoice(chargeRows, (r) => ({
    id: Number(r.id),
    shared: false,
    chargeName: r.chargeName || '—',
    chargeType: r.chargeType || null,
    paidTo: r.paidToSupplier || [r.accountNumber, r.accountName].filter(Boolean).join(' - ') || null,
    value: num(r.value),
    valueOFR: num(r.valueOFR),
    currency: r.currency || null,
    exchangeRate: num(r.valueExch),
    exchangeRateOFR: num(r.valueExchOFR),
    addToItemCost: !!Number(r.addToItemCost),
    shipping: !!Number(r.shipping),
    taxInvoiceNb: r.invoiceNbTax || null,
    sharedInfo: null as string | null,
  }));
  for (const r of sharedRows) {
    const list = charges.get(Number(r.invoiceId)) || [];
    const amt = num(r.allocatedAmount);
    const row =
      list.find((c) => !c.shared && r.unitPriceRowId != null && c.id === Number(r.unitPriceRowId)) ||
      list.find((c) => !c.shared && Math.abs(c.value - amt) < 0.005 && (c.currency || 'USD') === (r.currency || 'USD'));
    if (!row) continue; // that share's row was removed from the invoice
    row.shared = true;
    row.sharedInfo = `${r.description || 'Shared charge'}: share of ${num(r.totalAmount).toLocaleString('en-US')} ${r.currency || ''} split across ${Number(r.splitCount)} invoices`;
  }

  const invType = new Map(invoices.map((r) => [Number(r.id), r.type]));
  const items = byInvoice(itemRows, (r) => {
    const isG = invType.get(Number(r.invoiceId)) === 'G';
    return {
      id: Number(r.id),
      itemName: r.itemName,
      itemType: r.itemType,
      thickness: numOrNull(r.thickness),
      length: numOrNull(r.length),
      width: numOrNull(r.width),
      sheetsPerBox: numOrNull(r.sheetsPerBox),
      quantity: num(r.quantity),
      sqm: num(isG ? r.sqmOfr || r.sqm : r.sqm),
      fob: numOrNull(isG ? r.priceOFR : r.unitPrice),
      cfr: numOrNull(isG ? r.cfrOFR : r.cfr),
      finalCost: numOrNull(isG ? r.finalOFR : r.finalCost),
      total: num(isG ? r.totalOFR : r.totalAmount),
      ofr: isG,
    };
  });

  const out = invoices.map((r) => {
    const id = Number(r.id);
    const ch = charges.get(id) || [];
    const it = items.get(id) || [];
    return {
      id,
      documentNumber: r.invoiceNumber || r.orderNumber || r.proformaNumber || `#${id}`,
      supplierInvoiceNumber: r.supplierInvoiceNumber || null,
      supplierName: r.supplierName || '—',
      supplierAccountNumber: r.supplierAccountNumber || null,
      receivedDate: ymd(r.date),
      poDate: ymd(r.poDate),
      type: r.type,
      status: r.status,
      amount: num(r.grandAmount),
      vatAmount: num(r.vatAmount),
      // Charges can be in different currencies — totalled per currency.
      chargesByCurrency: sumByCurrency(ch),
      totalQty: it.reduce((s, x) => s + x.quantity, 0),
      totalSqm: it.reduce((s, x) => s + x.sqm, 0),
      charges: ch,
      items: it,
    };
  });

  return {
    invoices: out,
    totals: {
      count: out.length,
      amount: out.reduce((s, r) => s + r.amount, 0),
      chargesByCurrency: sumByCurrency(out.flatMap((r) => r.charges)),
    },
  };
}
