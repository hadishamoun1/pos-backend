// Shared charges (مصروف) group — the cost side.
//
// The owner invoice holds the group's charges at their full amounts. For item
// COST only, its add-to-cost and shipping charges are split across the owner
// and its members in proportion to each invoice's items total (the same base
// the cost formulas divide by, so every invoice ends up with the same shipping
// % and charges % — as if the shipment were one invoice). Value charges split
// by the items total, OFR charges by the offer (OFR) total.
//
// The formulas below are the purchase page's own (purchases-invoice.jsx,
// realCalculatePriceCFR / realFinalCost and their OFR twins), so the server can
// recompute a group's invoices when another invoice of the group changes:
//   CFR   = FOB × (1 + shipping ÷ items total)
//   Final = CFR × (1 + add-to-cost charges ÷ (items total + shipping))

export type ChargeTotals = {
  shipN: number; // shipping rows, Value
  chargesN: number; // add-to-cost rows, Value
  shipO: number; // shipping rows, Value OFR
  chargesO: number; // add-to-cost rows, Value OFR
};

export const ZERO_TOTALS: ChargeTotals = { shipN: 0, chargesN: 0, shipO: 0, chargesO: 0 };

const n = (v: any) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

// Same sums the purchase page makes from its مصروف rows.
export function chargeTotalsFromRows(rows: any[] | undefined | null): ChargeTotals {
  const t = { ...ZERO_TOTALS };
  for (const r of rows ?? []) {
    const ship = !!Number(r.shipping) || r.shipping === true;
    const atc = !!Number(r.addToItemCost) || r.addToItemCost === true;
    if (ship) {
      t.shipN += n(r.value);
      t.shipO += n(r.valueOFR);
    }
    if (atc) {
      t.chargesN += n(r.value);
      t.chargesO += n(r.valueOFR);
    }
  }
  return t;
}

export const itemsTotal = (items: any[]) => items.reduce((s, it) => s + n(it.totalAmount), 0);
export const offerTotal = (items: any[]) => items.reduce((s, it) => s + n(it.totalOFR), 0);

// What an invoice counts for in the split: its weight in tons (same for Value
// and OFR charges) when the owner splits by weight, else its items / offer total.
export type SplitBy = 'amount' | 'weight';
export const splitByOf = (owner: any): SplitBy =>
  owner?.chargeGroupSplitBy === 'weight' ? 'weight' : 'amount';
export function splitBase(invoice: any, splitBy: SplitBy): { n: number; o: number } {
  if (splitBy === 'weight') {
    const w = n(invoice?.chargeGroupWeight);
    return { n: w, o: w };
  }
  const items = invoice?.items ?? [];
  return { n: itemsTotal(items), o: offerTotal(items) };
}

// This invoice's share of the group's charges.
//   weightN / weightO        — this invoice's split base (see splitBase)
//   groupWeightN / groupWeightO — the same, summed over the whole group
export function shareOf(
  group: ChargeTotals,
  weightN: number,
  groupWeightN: number,
  weightO: number,
  groupWeightO: number,
): ChargeTotals {
  const pN = groupWeightN > 0 ? weightN / groupWeightN : 0;
  const pO = groupWeightO > 0 ? weightO / groupWeightO : 0;
  return {
    shipN: group.shipN * pN,
    chargesN: group.chargesN * pN,
    shipO: group.shipO * pO,
    chargesO: group.chargesO * pO,
  };
}

export const addTotals = (a: ChargeTotals, b: ChargeTotals): ChargeTotals => ({
  shipN: a.shipN + b.shipN,
  chargesN: a.chargesN + b.chargesN,
  shipO: a.shipO + b.shipO,
  chargesO: a.chargesO + b.chargesO,
});

// Container shipping split — same as the page's containerShipping.js.
// Rows sharing one container carry the same containerGroup; the shipping
// is split equally per container, except containers with a typed quotation
// (shippingQuotation not null), which keep it — the rest is shared equally
// by the others. A row's charge = its share of the container (quantity ÷
// container quantity) × quotation × Nb of Cont. Returns item id → charge.
export function containerShippingCharges(items: any[], totalShipping: number): Map<number, number> {
  const groups = new Map<string, { rows: number[]; qty: number }>();
  items.forEach((it, i) => {
    const k = it?.containerGroup;
    if (!k) return;
    if (!groups.has(k)) groups.set(k, { rows: [], qty: 0 });
    const g = groups.get(k)!;
    g.rows.push(i);
    g.qty += n(it.quantity);
  });
  const leadOf = (it: any, i: number) => {
    const g = it?.containerGroup ? groups.get(it.containerGroup) : null;
    return g && g.rows.length > 1 ? g.rows[0] : i;
  };
  const typedQuote = (v: any) => v !== null && v !== undefined && v !== '';

  let typed = 0;
  let autoContainers = 0;
  items.forEach((it, i) => {
    if (leadOf(it, i) !== i) return;
    const containers = n(it.numberOfContainers) || 1;
    if (typedQuote(it.shippingQuotation)) typed += n(it.shippingQuotation) * containers;
    else autoContainers += containers;
  });
  const autoQuote = autoContainers > 0 ? Math.max(0, n(totalShipping) - typed) / autoContainers : 0;

  const out = new Map<number, number>();
  items.forEach((it, i) => {
    const g = it?.containerGroup ? groups.get(it.containerGroup) : null;
    const merged = !!(g && g.rows.length > 1);
    const lead = merged ? items[g!.rows[0]] : it;
    const quote = typedQuote(lead.shippingQuotation) ? n(lead.shippingQuotation) : autoQuote;
    const containers = n(lead.numberOfContainers) || 1;
    const pct = merged ? (g!.qty > 0 ? n(it.quantity) / g!.qty : 0) : 1;
    out.set(Number(it.id), Math.round(pct * quote * containers * 100) / 100);
  });
  return out;
}

// CFR / final cost for every item of a Recieved invoice, given the charge
// totals that apply to it. Returns null for a type the page doesn't cost.
//   useRowShipping — the invoice has a Shipping row in مصروف (its own, or its
//   group's): each item's CFR then uses its own shipping % from its row
//   shippingCharge, as on the page.
export function computeItemCosts(
  invoice: { type: string; returnBaseType?: string | null },
  items: any[],
  t: ChargeTotals,
  useRowShipping = false,
): Map<number, { cfr: number; finalCost: number; cfrOFR: number; finalOFR: number }> | null {
  const eff = invoice.type === 'PR' ? invoice.returnBaseType || 'S' : invoice.type;
  if (!['S', 'G', 'SR', 'RVR'].includes(eff)) return null;

  const totN = itemsTotal(items);
  const totO = offerTotal(items);

  // Container shipping on the item rows: each item's CFR uses its own
  // shipping %   CFR = FOB × (1 + shippingCharge ÷ row total)
  // and the rows' charges replace the مصروف shipping in the cost % base.
  const rowShip = items.reduce((s, it) => s + n(it.shippingCharge), 0);
  const usesRow = useRowShipping;
  const rowPct = (it: any, base: any) => (n(base) > 0 ? n(it.shippingCharge) / n(base) : 0);

  const cfrN = (it: any) =>
    usesRow ? n(it.unitPrice) * (1 + rowPct(it, it.totalAmount)) : totN === 0 ? 0 : (t.shipN / totN + 1) * n(it.unitPrice);
  const pctN = () => {
    const base = totN + (usesRow ? rowShip : t.shipN);
    return base <= 0 ? 0 : t.chargesN / base;
  };
  const finalN = (it: any) => cfrN(it) * (1 + pctN());

  const cfrO = (it: any) =>
    usesRow ? n(it.priceOFR) * (1 + rowPct(it, it.totalOFR)) : totO === 0 ? 0 : (t.shipO / totO + 1) * n(it.priceOFR);
  const pctO = () => {
    const base = totO + (usesRow ? rowShip : t.shipO);
    return base <= 0 ? 0 : t.chargesO / base;
  };
  const finalO = (it: any) => cfrO(it) * (1 + pctO());

  const r6 = (x: number) => parseFloat((Number.isFinite(x) ? x : 0).toFixed(6));
  const out = new Map<number, { cfr: number; finalCost: number; cfrOFR: number; finalOFR: number }>();
  for (const it of items) {
    let cfr = 0, finalCost = 0, cfrOFR = 0, finalOFR = 0;
    if (eff === 'S') {
      // S: the OFR figures use the value formulas (as on the page)
      cfr = cfrN(it); finalCost = finalN(it);
      cfrOFR = cfr; finalOFR = finalCost;
    } else if (eff === 'G') {
      cfrOFR = cfrO(it); finalOFR = finalO(it);
    } else if (eff === 'SR') {
      cfr = cfrN(it); finalCost = finalN(it);
      cfrOFR = cfrO(it); finalOFR = finalO(it);
    } else if (eff === 'RVR') {
      cfr = cfrN(it); finalCost = finalN(it);
    }
    out.set(Number(it.id), { cfr: r6(cfr), finalCost: r6(finalCost), cfrOFR: r6(cfrOFR), finalOFR: r6(finalOFR) });
  }
  return out;
}
