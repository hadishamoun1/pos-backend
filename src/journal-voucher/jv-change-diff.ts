// Change tracking for Journal Voucher edits (shown in Activity Monitor → Log).
//
// An edit replaces all JV lines, so lines are matched old ↔ new by who they
// post to (account / customer / supplier); several lines for the same party
// are paired in order. Result:
//   { header: { date: {from,to}, ... },
//     lines: { added: [line], removed: [line], modified: [{...line, changes}] } }
import { EntityManager } from 'typeorm';
import { computeDiff, normalizeDiffValue } from '../common/compute-diff';

export type JvLineSnapshot = {
  key: string; // "A:12" | "C:7" | "S:3"
  partyType: 'Account' | 'Customer' | 'Supplier' | null;
  party: string;
  description: string | null;
  currency: string | null;
  debit: number;
  credit: number;
  debitUSD: number;
  creditUSD: number;
  docNbr: string | null;
};

export type JvSnapshot = {
  date: any;
  jvType: string | null;
  totalDebit: number;
  totalCredit: number;
  lines: JvLineSnapshot[];
};

const n = (v: any) => {
  const x = Number(String(v ?? 0).replace(/,/g, ''));
  return Number.isFinite(x) ? Math.round(x * 100) / 100 : 0;
};

async function partyNames(manager: EntityManager, details: any[]) {
  const ids = (k: string) =>
    Array.from(new Set(details.map((d) => Number(d?.[k])).filter((x) => x > 0)));
  const [acc, cus, sup] = [ids('accountId'), ids('customerId'), ids('supplierId')];
  const map = new Map<string, string>();
  if (acc.length) {
    const rows = await manager.query(
      `SELECT id, accountNumber AS nb, accountName AS name FROM accounts WHERE id IN (?)`, [acc]);
    for (const r of rows) map.set(`A:${r.id}`, [r.nb, r.name].filter(Boolean).join(' - '));
  }
  if (cus.length) {
    const rows = await manager.query(
      `SELECT id, customerAccountNumber AS nb, customerName AS name FROM customers WHERE id IN (?)`, [cus]);
    for (const r of rows) map.set(`C:${r.id}`, [r.nb, r.name].filter(Boolean).join(' - '));
  }
  if (sup.length) {
    const rows = await manager.query(
      `SELECT id, supplierAccountNumber AS nb, supplierName AS name FROM suppliers WHERE id IN (?)`, [sup]);
    for (const r of rows) map.set(`S:${r.id}`, [r.nb, r.name].filter(Boolean).join(' - '));
  }
  return map;
}

// `details` may be saved entities (dr/cr/drOFR…) — G vouchers keep their
// amounts in the OFR columns, S/SR in the base ones.
export async function snapshotJv(
  manager: EntityManager,
  jv: { date: any; jvType: string | null; details?: any[] },
): Promise<JvSnapshot> {
  const details = jv.details ?? [];
  const names = await partyNames(manager, details);
  const isG = jv.jvType === 'G';
  const lines: JvLineSnapshot[] = details.map((d) => {
    const [key, partyType] =
      d.accountId ? [`A:${d.accountId}`, 'Account'] :
      d.customerId ? [`C:${d.customerId}`, 'Customer'] :
      d.supplierId ? [`S:${d.supplierId}`, 'Supplier'] : ['?', null];
    return {
      key,
      partyType: partyType as any,
      party: names.get(key) || (partyType ? `${partyType} #${key.slice(2)}` : '—'),
      description: d.description || null,
      currency: d.currency || null,
      debit: n(isG ? d.drOFR : d.dr),
      credit: n(isG ? d.crOFR : d.cr),
      debitUSD: n(isG ? d.drUSDOFR : d.drUSD),
      creditUSD: n(isG ? d.crUSDOFR : d.crUSD),
      docNbr: d.docNbr || null,
    };
  });
  return {
    date: normalizeDiffValue(jv.date),
    jvType: jv.jvType ?? null,
    totalDebit: n(lines.reduce((s, l) => s + l.debit, 0)),
    totalCredit: n(lines.reduce((s, l) => s + l.credit, 0)),
    lines,
  };
}

const LINE_FIELDS = ['description', 'currency', 'debit', 'credit', 'debitUSD', 'creditUSD', 'docNbr'];

export function diffJv(before: JvSnapshot, after: JvSnapshot) {
  const header = computeDiff(before as any, after as any, ['date', 'jvType', 'totalDebit', 'totalCredit']);

  // Pair lines by party, in order.
  const pool = new Map<string, JvLineSnapshot[]>();
  for (const l of before.lines) {
    if (!pool.has(l.key)) pool.set(l.key, []);
    pool.get(l.key)!.push(l);
  }
  const added: JvLineSnapshot[] = [];
  const modified: any[] = [];
  for (const nl of after.lines) {
    const ol = pool.get(nl.key)?.shift();
    if (!ol) { added.push(nl); continue; }
    const changes = computeDiff(ol as any, nl as any, LINE_FIELDS);
    if (Object.keys(changes).length) modified.push({ ...nl, changes });
  }
  const removed = Array.from(pool.values()).flat();

  const out: any = {};
  if (Object.keys(header).length) out.header = header;
  if (added.length || removed.length || modified.length) {
    out.lines = { added, removed, modified };
  }
  return Object.keys(out).length ? out : null;
}
