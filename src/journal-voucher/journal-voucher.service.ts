import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Brackets, SelectQueryBuilder } from 'typeorm';
import { JournalVoucher } from '../entities/Vouchers/journalVoucher.entity';
import { JournalVoucherDetail } from '../entities/Vouchers/journalVoucherDetails.entity';
import { Account } from '../entities/account.entity';
import { CurrencyRate } from '../entities/currencyRate.entity';
import { Customer } from '../entities/customer.entity';
import { Settings } from '../entities/settings.entity'; 
import { QueryFailedError } from 'typeorm';
import { Invoice } from '../entities/invoice.entity';
import { ReceiptEntry } from '../entities/recievables.entities'; // ✅ adjust path
import { PurchaseInvoice } from '../entities/Purchase-Invoice/purchase-invoice.entity'; // ✅ adjust path
import { Supplier } from '../entities/supplier.entity'; // ✅ adjust path
import { AlternativeCustomer } from '../entities/alternative-customer.entity';
import { diffJv, snapshotJv } from './jv-change-diff';



@Injectable()
export class JournalVoucherService {
  constructor(
    @InjectRepository(JournalVoucher)
    private readonly journalVoucherRepository: Repository<JournalVoucher>,
    @InjectRepository(JournalVoucherDetail)
    private readonly journalVoucherDetailRepository: Repository<JournalVoucherDetail>,
    @InjectRepository(Account)
    private readonly accountRepository: Repository<Account>,
    @InjectRepository(CurrencyRate)
    private readonly currencyRateRepository: Repository<CurrencyRate>,
    @InjectRepository(Customer)
    private readonly customerRepo: Repository<Customer>,
    @InjectRepository(AlternativeCustomer)
    private readonly alternativeCustomerRepo: Repository<AlternativeCustomer>,
       @InjectRepository(Supplier)
    private readonly supplierRepo: Repository<Supplier>,
     @InjectRepository(Settings)
  private readonly settingsRepo: Repository<Settings>, 
  ) {}


private toN(v: any): number {
  if (v === null || v === undefined) return 0;
  const n = parseFloat(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}




  private async getActiveYearYY(): Promise<string> {
  const active = await this.settingsRepo.findOne({ where: { isActive: true } });
  if (!active) {
    throw new BadRequestException('Active fiscal year is not configured in Settings.');
  }
  const raw = (active.year ?? '').toString().trim();

  // keep only digits
  const digits = raw.replace(/\D/g, '');
  if (!digits) throw new BadRequestException('Settings.year must contain digits (e.g., "25" or "2025").');

  // If 4 digits (e.g. 2025) → take last two, else pad to 2
  const yy = digits.length >= 2 ? digits.slice(-2) : digits.padStart(2, '0');
  return yy;
}


async createJournalVoucher(data: {
  date: Date;
  jvType: string; // 'S' | 'G' | 'SR'
  details: {
    // Exactly one of these three must be provided:
    accountId?: number;
    customerId?: number;
    supplierId?: number;

    description?: string | null;

    // Base amounts
    debit: string;
    debitUSD: string;
    debitLL: string;
    credit: string;
    creditUSD: string;
    creditLL: string;

    // OFR amounts
    debitOFR?: string;
    debitUSDOFR?: string;
    debitLLOFR?: string;
    creditOFR?: string;
    creditUSDOFR?: string;
    creditLLOFR?: string;

    currency: string;
    exchangeRateEURtoUSD: string;
    exchangeRate: string;
    docNbr?: string | null;
  }[];
}): Promise<JournalVoucher> {
  const { date, jvType, details } = data;

  // 1) Validate JV type
  if (!jvType || !['S', 'G', 'SR'].includes(jvType)) {
    throw new BadRequestException('Invalid JV type. Must be "S", "G", or "SR".');
  }

  // 2) Validate details exist
  if (!details || details.length === 0) {
    throw new BadRequestException('Voucher must have at least one detail.');
  }

  // 3) Generate JV number: JV{YY}-#####   (G type uses JVG{YY}-#####)
  const yy = await this.getActiveYearYY(); // e.g. "25"
  const basePrefix = jvType === 'G' ? 'JVG' : 'JV';
  const seriesPrefix = `${basePrefix}${yy}-`; // e.g. "JV25-" or "JVG25-"

  // Look up the last voucher within the same series (year + type prefix).
  // Must sort by the numeric suffix as an integer — lexicographic DESC would
  // wrongly rank "JVG26-999" above "JVG26-1000" once we cross 4 digits.
  const lastInSeries = await this.journalVoucherRepository
    .createQueryBuilder('jv')
    .where('jv.jvNumber LIKE :prefix', { prefix: `${seriesPrefix}%` })
    .orderBy(`CAST(REGEXP_SUBSTR(jv.jvNumber, '[0-9]+$') AS UNSIGNED)`, 'DESC')
    .take(1)
    .getMany();

  const nextSeq =
    lastInSeries.length > 0
      ? (parseInt(lastInSeries[0].jvNumber.replace(seriesPrefix, ''), 10) || 0) + 1
      : 1;

  const jvNumber = `${seriesPrefix}${String(nextSeq).padStart(3, '0')}`;

  // helper to parse numbers safely (handles "", null, commas)
  const toN = (v: any) => {
    if (v === null || v === undefined) return 0;
    const s = String(v).replace(/,/g, '');
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : 0;
  };

  // 4) Map input rows → entity rows (base + OFR)
  const resolvedDetails = details.map((detail, idx) => {
    const setFlags = [
      detail.accountId ? 1 : 0,
      detail.customerId ? 1 : 0,
      detail.supplierId ? 1 : 0,
    ];
    const howManyTargets = setFlags.reduce((a, b) => a + b, 0);
    if (howManyTargets !== 1) {
      throw new BadRequestException(
        `Each detail must provide exactly one of accountId/customerId/supplierId (row ${idx + 1}).`
      );
    }

    const basePayload: Partial<JournalVoucherDetail> = {
      description: detail.description ?? null,

      // Base columns
      dr: toN(detail.debit),
      drUSD: toN(detail.debitUSD),
      drLL: toN(detail.debitLL),
      cr: toN(detail.credit),
      crUSD: toN(detail.creditUSD),
      crLL: toN(detail.creditLL),

      // OFR columns
      drOFR: toN(detail.debitOFR),
      drUSDOFR: toN(detail.debitUSDOFR),
      drLLOFR: toN(detail.debitLLOFR),
      crOFR: toN(detail.creditOFR),
      crUSDOFR: toN(detail.creditUSDOFR),
      crLLOFR: toN(detail.creditLLOFR),

      currency: detail.currency,
      exRateEUROToUSD: toN(detail.exchangeRateEURtoUSD),
      exRateUSD: toN(detail.exchangeRate),
      docNbr: detail.docNbr ?? null,
    };

    // Attach the correct FK column (exactly one)
    if (detail.accountId) {
      (basePayload as any).accountId = detail.accountId;
    } else if (detail.customerId) {
      (basePayload as any).customerId = detail.customerId;
    } else if (detail.supplierId) {
      (basePayload as any).supplierId = detail.supplierId;
    }

    return this.journalVoucherDetailRepository.create(basePayload);
  });

  // 5) Header totals — compute BOTH base and OFR totals
  const sum = <K extends keyof JournalVoucherDetail>(key: K) =>
    resolvedDetails.reduce((acc, d) => acc + toN((d as any)[key]), 0);

  // Base totals
  const totalDr       = sum('dr');
  const totalDrUSD    = sum('drUSD');
  const totalDrLL     = sum('drLL');
  const totalCr       = sum('cr');
  const totalCrUSD    = sum('crUSD');
  const totalCrLL     = sum('crLL');

  // OFR totals
  const totalDrOFR     = sum('drOFR');
  const totalDrUSDOFR  = sum('drUSDOFR');
  const totalDrLLOFR   = sum('drLLOFR');
  const totalCrOFR     = sum('crOFR');
  const totalCrUSDOFR  = sum('crUSDOFR');
  const totalCrLLOFR   = sum('crLLOFR');

  // 6) Create header
  const journalVoucher = this.journalVoucherRepository.create({
    date,
    jvType,
    jvNumber,

    // Base totals
    totalDr,
    totalDrUSD,
    totalDrLL,
    totalCr,
    totalCrUSD,
    totalCrLL,

    // OFR totals
    totalDrOFR,
    totalDrUSDOFR,
    totalDrLLOFR,
    totalCrOFR,
    totalCrUSDOFR,
    totalCrLLOFR,

    details: resolvedDetails,
  });

  // 7) Save
  return this.journalVoucherRepository.save(journalVoucher);
}




  async getAllJournalVouchers(): Promise<JournalVoucher[]> {
    return this.journalVoucherRepository.find({
      relations: ['account', 'exchangeRateAcc', 'exchangeRateUSD', 'details'],
    });
  }

  async getJournalVoucherById(id: number): Promise<JournalVoucher> {
    const journalVoucher = await this.journalVoucherRepository.findOne({
      where: { id },
      relations: [
        'details',
        'details.account',
        'details.customer',
        'details.alternativeCustomer',
        'details.supplier',
        'paymentVoucher', // linked payment voucher
      ],
    });

    if (!journalVoucher) {
      throw new NotFoundException(`Journal Voucher with ID ${id} not found.`);
    }

    journalVoucher.details = journalVoucher.details.map((detail) => ({
      ...detail,
      accountNumber: detail.account?.accountNumber || null,
      accountName:
        detail.account?.accountName ||
        detail.supplier?.supplierName ||
        (detail as any).alternativeCustomer?.company ||
        detail.customer?.customerName ||
        null,
    }));

    // Attach paymentVoucherId at the top level for easy access
    (journalVoucher as any).paymentVoucherId =
      journalVoucher.paymentVoucher?.id ?? null;

    return journalVoucher;
  }

  async deleteJournalVoucher(id: number): Promise<void> {
    const journalVoucher = await this.getJournalVoucherById(id);
    await this.journalVoucherDetailRepository.delete({ journalVoucherId: id });
    await this.journalVoucherRepository.remove(journalVoucher);
  }


async getVoucherSummary(params?: {
  page?: number;
  limit?: number; // hard-cap 100
  q?: string;
}): Promise<{
  data: {
    id: number;
    date: Date;
    jvNumber: string;
    jvType: string;
    description: string;

    name: string;
    kind: 'INVOICE' | 'RECEIVABLE' | 'PURCHASE' | 'PURCHASE_RETURN' | 'JV';
    customerName?: string | null;
    invoiceNumber?: string | null;
    invoiceId?: number | null;
    receiptCurrency?: string | null;
  }[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}> {
  const page = Math.max(1, Number(params?.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(params?.limit ?? 100)));
  const qRaw = (params?.q ?? '').trim();
  const like = `%${qRaw}%`;
  const likeLower = `%${qRaw.toLowerCase()}%`;

  const applyJoins = (qb: SelectQueryBuilder<JournalVoucher>) => {
    return qb
      // JV details (explicit join condition, MySQL-safe)
      .leftJoin(JournalVoucherDetail, 'd', 'd.journalVoucherId = jv.id')

      // receivable tables (use table names for customer/invoice to avoid relation-path issues)
      .leftJoin(ReceiptEntry, 're', 're.journalVoucherId = jv.id')
      .leftJoin('customers', 'rcust', 'rcust.id = re.customerId')
      .leftJoin('invoices', 'sinv', 'sinv.id = re.invoiceId')
      .leftJoin('customers', 'sinvCust', 'sinvCust.id = sinv.customerId')
      .leftJoin('alternative_customers', 'sinvAltCust', 'sinvAltCust.id = sinv.alternativeCustomerId')

      // purchase invoice (explicit FK join; does NOT require jv.invoice relation)
      .leftJoin(PurchaseInvoice, 'pinv', 'pinv.id = jv.purchaseInvoiceId')
      .leftJoin(Supplier, 'psup', 'psup.id = pinv.supplierId')

      // ✅ IMPORTANT: detect ANY sales invoice type (S/G/RVR/RTN) using docNbr
      .leftJoin('invoices', 'dinv', 'dinv.invoiceNumber = d.docNbr')
      .leftJoin('customers', 'dinvCust', 'dinvCust.id = dinv.customerId')
      .leftJoin('alternative_customers', 'dinvAltCust', 'dinvAltCust.id = dinv.alternativeCustomerId');
  };

  const applySearch = (qb: SelectQueryBuilder<JournalVoucher>) => {
    if (!qRaw) return;

    qb.andWhere(
      new Brackets((w) => {
        // Use LOWER(... ) LIKE ... to be safe cross-collation
        w.where('LOWER(jv.jvNumber) LIKE :likeLower', { likeLower })
          .orWhere('LOWER(jv.jvType) LIKE :likeLower', { likeLower })
          .orWhere('LOWER(d.description) LIKE :likeLower', { likeLower })

          // receivable
          .orWhere('LOWER(rcust.customerName) LIKE :likeLower', { likeLower })
          .orWhere('LOWER(sinv.invoiceNumber) LIKE :likeLower', { likeLower })
          .orWhere('LOWER(sinvCust.customerName) LIKE :likeLower', { likeLower })

          // purchase
          .orWhere('LOWER(pinv.invoiceNumber) LIKE :likeLower', { likeLower })
          .orWhere('LOWER(psup.supplierName) LIKE :likeLower', { likeLower })

          // docNbr invoice
          .orWhere('LOWER(dinv.invoiceNumber) LIKE :likeLower', { likeLower })
          .orWhere('LOWER(dinvCust.customerName) LIKE :likeLower', { likeLower });
      }),
    );
  };

  // -----------------------------
  // 1) COUNT DISTINCT (total)
  // -----------------------------
  // The joins are only needed to match a search term — with no search they
  // just fan every voucher out across its lines and the docNbr->invoice
  // string join, which made opening the list scan the whole ledger.
  const baseQb = () => {
    const qb = this.journalVoucherRepository.createQueryBuilder('jv');
    return qRaw ? applyJoins(qb) : qb;
  };

  const countQb = baseQb();
  applySearch(countQb);

  const countRow = await countQb
    .select('COUNT(DISTINCT jv.id)', 'cnt')
    .getRawOne<{ cnt: string }>();

  const total = Number(countRow?.cnt || 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const hasMore = page < totalPages;

  if (total === 0) {
    return { data: [], page, limit, total, totalPages, hasMore: false };
  }

  // -----------------------------
  // 2) PAGE OF IDS
  // -----------------------------
  const idQb = baseQb().select('jv.id', 'id');

  applySearch(idQb);

  const idRows = await idQb
    .groupBy('jv.id')
    .addGroupBy('jv.date')
    .orderBy('jv.date', 'DESC')
    .addOrderBy('jv.id', 'DESC')
    .skip((page - 1) * limit)
    .take(limit)
    .getRawMany<{ id: number }>();

  const ids = idRows.map((r) => Number(r.id));
  if (ids.length === 0) {
    return { data: [], page, limit, total, totalPages, hasMore };
  }

  // -----------------------------
  // 3) FETCH FIELDS FOR THOSE IDS
  // -----------------------------
  const rows = await applyJoins(this.journalVoucherRepository.createQueryBuilder('jv'))
    .select('jv.id', 'id')
    .addSelect('jv.date', 'date')
    .addSelect('jv.jvNumber', 'jvNumber')
    .addSelect('jv.jvType', 'jvType')
    .addSelect('MIN(CASE WHEN d.dr > 0 THEN d.description END)', 'description')

    // receivable fields
    .addSelect('MAX(re.id)', 'receiptEntryId')
    .addSelect('MAX(re.currency)', 'receiptCurrency')
    .addSelect('MAX(rcust.customerName)', 'receiptCustomerName')

    // receipt->invoice (optional)
    .addSelect('MAX(sinv.id)', 'receiptInvoiceId')
    .addSelect('MAX(sinv.invoiceNumber)', 'receiptInvoiceNumber')
    .addSelect('MAX(sinv.invoiceType)', 'receiptInvoiceType')
    .addSelect('MAX(sinvCust.customerName)', 'receiptInvoiceCustomerName')
    .addSelect('MAX(sinvAltCust.company)', 'receiptInvoiceAltCustomerName')

    // ✅ docNbr -> invoice (this fixes G/RTN/RVR)
    .addSelect('MAX(dinv.id)', 'docInvoiceId')
    .addSelect('MAX(dinv.invoiceNumber)', 'docInvoiceNumber')
    .addSelect('MAX(dinv.invoiceType)', 'docInvoiceType')
    .addSelect('MAX(dinvCust.customerName)', 'docInvoiceCustomerName')
    .addSelect('MAX(dinvAltCust.company)', 'docInvoiceAltCustomerName')

    // purchase
    .addSelect('MAX(pinv.id)', 'purchaseInvoiceId')
    .addSelect('MAX(pinv.invoiceNumber)', 'purchaseInvoiceNumber')
    .addSelect('MAX(psup.supplierName)', 'purchaseSupplierName')

    .where('jv.id IN (:...ids)', { ids })
    .groupBy('jv.id')
    .addGroupBy('jv.date')
    .addGroupBy('jv.jvNumber')
    .addGroupBy('jv.jvType')
    .orderBy('jv.date', 'DESC')
    .addOrderBy('jv.id', 'DESC')
    .getRawMany<{
      id: number;
      date: Date;
      jvNumber: string;
      jvType: string;
      description: string | null;

      receiptEntryId: number | null;
      receiptCurrency: string | null;
      receiptCustomerName: string | null;

      receiptInvoiceId: number | null;
      receiptInvoiceNumber: string | null;
      receiptInvoiceType: 'S' | 'G' | 'RVR' | 'RTN' | null;
      receiptInvoiceCustomerName: string | null;
      receiptInvoiceAltCustomerName: string | null;

      docInvoiceId: number | null;
      docInvoiceNumber: string | null;
      docInvoiceType: 'S' | 'G' | 'RVR' | 'RTN' | null;
      docInvoiceCustomerName: string | null;
      docInvoiceAltCustomerName: string | null;

      purchaseInvoiceId: number | null;
      purchaseInvoiceNumber: string | null;
      purchaseSupplierName: string | null;
    }>();

  // -----------------------------
  // 4) Normalize + build label
  // -----------------------------
  const data = rows.map((r) => {
    const receiptEntryId = r.receiptEntryId != null ? Number(r.receiptEntryId) : null;

    // prefer receipt-linked invoice, else docNbr-linked invoice
    const invoiceId =
      (r.receiptInvoiceId != null ? Number(r.receiptInvoiceId) : null) ??
      (r.docInvoiceId != null ? Number(r.docInvoiceId) : null) ??
      null;

    const invoiceNumber = r.receiptInvoiceNumber ?? r.docInvoiceNumber ?? null;
    const invoiceType = r.receiptInvoiceType ?? r.docInvoiceType ?? null;
    const receiptInvoiceCustomerName = r.receiptInvoiceAltCustomerName ?? r.receiptInvoiceCustomerName ?? null;
    const docInvoiceCustomerName = r.docInvoiceAltCustomerName ?? r.docInvoiceCustomerName ?? null;
    const invoiceCustomerName = receiptInvoiceCustomerName ?? docInvoiceCustomerName ?? null;

    const purchaseInvoiceId =
      r.purchaseInvoiceId != null ? Number(r.purchaseInvoiceId) : null;

    let kind: 'INVOICE' | 'RECEIVABLE' | 'PURCHASE' | 'PURCHASE_RETURN' | 'JV' = 'JV';
    let name = `قيد يومية - ${r.jvNumber}`.trim();
    let customerName: string | null = null;

    if (invoiceId && invoiceNumber) {
      kind = 'INVOICE';
      customerName = invoiceCustomerName ?? null;

      if (invoiceType === 'RTN') {
        name = `مرتجع - ${customerName ?? ''} - ${invoiceNumber}`.trim();
      } else {
        // show type so G/RVR is clear
        const tag = invoiceType ? ` ${invoiceType}` : '';
        name = `فاتورة${tag} - ${customerName ?? ''} - ${invoiceNumber}`.trim();
      }
    } else if (receiptEntryId) {
      kind = 'RECEIVABLE';
      customerName = r.receiptCustomerName ?? null;

      const cur = (r.receiptCurrency ?? '').toUpperCase();
      const payTag = cur === 'USD' ? 'دفعة $$' : cur === 'LL' ? 'دفعة LL' : 'دفعة';
      name = `${payTag} - ${customerName ?? ''} - ${r.jvNumber}`.trim();
    } else if (purchaseInvoiceId && r.purchaseInvoiceNumber) {
      customerName = r.purchaseSupplierName ?? null;
      if (r.jvType === 'PR') {
        kind = 'PURCHASE_RETURN';
        name = `مرتجع شراء - ${customerName ?? ''} - ${r.purchaseInvoiceNumber}`.trim();
      } else {
        kind = 'PURCHASE';
        name = `فاتورة شراء - ${customerName ?? ''} - ${r.purchaseInvoiceNumber}`.trim();
      }
    } else {
      kind = 'JV';
      name = `قيد يومية - ${r.jvNumber}`.trim();
    }

    return {
      id: Number(r.id),
      date: r.date,
      jvNumber: r.jvNumber,
      jvType: r.jvType,
      description: r.description ?? 'No Description',

      name,
      kind,
      customerName,
      invoiceNumber,
      invoiceId,
      receiptCurrency: r.receiptCurrency ?? null,
    };
  });

  return { data, page, limit, total, totalPages, hasMore };
}







async getCustomerStatementOFR(params: {
  customerId: number;
  type?: "S" | "G" | "ALL";
  from?: string;
  to?: string;
}) {
  const { customerId, type = "ALL", from, to } = params;

  const ymdToStart = (ymd: string) => `${ymd} 00:00:00`;
  const nextYMD = (ymd: string) => {
    const d = new Date(`${ymd}T00:00:00`);
    d.setDate(d.getDate() + 1);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };

  const fromStart = from ? ymdToStart(from) : null;
  const toNext = to ? ymdToStart(nextYMD(to)) : null;

  const customer = await this.customerRepo.findOne({
    where: { id: customerId },
    relations: ["currency"],
  });
  if (!customer) throw new NotFoundException(`Customer ${customerId} not found`);

  const customerAccountNumber: string | null =
    (customer as any)?.customerAccountNumber ??
    (customer as any)?.accountNumber ??
    null;

  const customerInvoiceType: string | null =
    (customer as any)?.invoiceType ?? null;

  const statementCurrency = "USD" as const;

  const isOfrRow = (jv: any) => {
    const jvNumber = String(jv?.jvNumber ?? "").trim().toUpperCase();
    return jvNumber.includes("G");
  };

  const getColsForRow = (useOfr: boolean) => {
    return useOfr
      ? ({
          drCol: "drUSDOFR" as keyof JournalVoucherDetail,
          crCol: "crUSDOFR" as keyof JournalVoucherDetail,
        })
      : ({
          drCol: "drUSD" as keyof JournalVoucherDetail,
          crCol: "crUSD" as keyof JournalVoucherDetail,
        });
  };

  const applyTypeFilter = (
    qb: ReturnType<typeof this.journalVoucherDetailRepository.createQueryBuilder>
  ) => {
    if (type === "G") {
      qb.andWhere(`UPPER(jv.jvNumber) LIKE '%G%'`);
    } else if (type === "S") {
      qb.andWhere(`UPPER(jv.jvNumber) NOT LIKE '%G%'`);
    }
    // ALL: no filter
    return qb;
  };

  // Main period query
  const qb = this.journalVoucherDetailRepository
    .createQueryBuilder("d")
    .leftJoinAndSelect("d.journalVoucher", "jv")
    .leftJoinAndSelect("d.customer", "c")
    .where("d.customerId = :customerId", { customerId });

  if (fromStart) qb.andWhere("jv.date >= :fromStart", { fromStart });
  if (toNext) qb.andWhere("jv.date < :toNext", { toNext });

  applyTypeFilter(qb);
  qb.orderBy("jv.date", "ASC").addOrderBy("d.id", "ASC");

  const rows = await qb.getMany();

  // Opening balance (before fromStart)
  let openingBalance = 0;
  if (fromStart) {
    const beforeQb = this.journalVoucherDetailRepository
      .createQueryBuilder("d")
      .leftJoinAndSelect("d.journalVoucher", "jv")
      .where("d.customerId = :customerId", { customerId })
      .andWhere("jv.date < :fromStart", { fromStart });

    applyTypeFilter(beforeQb);

    const beforeRows = await beforeQb.getMany();

    let openingDr = 0;
    let openingCr = 0;

    for (const r of beforeRows) {
      const useOfr = isOfrRow(r.journalVoucher);
      const { drCol, crCol } = getColsForRow(useOfr);
      openingDr += Number((r as any)[drCol] || 0);
      openingCr += Number((r as any)[crCol] || 0);
    }

    openingBalance = openingDr - openingCr;
  }

  // Items + running balance
  let running = openingBalance;

  const fmtLL = (n: number) =>
    Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });

  const items = rows.map((r) => {
    const useOfr = isOfrRow(r.journalVoucher);
    const { drCol, crCol } = getColsForRow(useOfr);

    const debit = Number((r as any)[drCol] || 0);
    const credit = Number((r as any)[crCol] || 0);

    let description = (r.description ?? null) as string | null;
    if (description && description.includes("دفعة نقدا LL")) {
      const llDrCol = useOfr ? "drLLOFR" : "drLL";
      const llCrCol = useOfr ? "crLLOFR" : "crLL";

      const llAmount =
        debit > 0
          ? Number((r as any)[llDrCol] || 0)
          : credit > 0
          ? Number((r as any)[llCrCol] || 0)
          : 0;

      description = `${description} (${fmtLL(llAmount)})`;
    }

    running += debit - credit;

    return {
      journalVoucherId: r.journalVoucherId,
      date: r.journalVoucher?.date,
      jvNumber: r.journalVoucher?.jvNumber,
      jvType: r.journalVoucher?.jvType,
      description,
      docNbr: r.docNbr ?? null,
      usesOfr: useOfr,
      debit,
      credit,
      balanceAfter: running,
      exRateUSD: Number((r as any).exRateUSD || 0),
      exRateEUROToUSD: Number((r as any).exRateEUROToUSD || 0),
    };
  });

  const totals = items.reduce(
    (acc, li) => {
      acc.totalDebit += li.debit;
      acc.totalCredit += li.credit;
      return acc;
    },
    { totalDebit: 0, totalCredit: 0 }
  );

  return {
    customerId,
    statementCurrency,
    customerAccountNumber,
    customerInvoiceType,
    from: from ?? null,
    to: to ?? null,
    openingBalance,
    totals,
    closingBalance: running,
    items,
  };
}

// Same shape as getCustomerStatementOFR, but scoped to JournalVoucherDetail rows
// tagged with a specific alternativeCustomerId instead of the real customerId.
async getAlternativeCustomerStatementOFR(params: {
  alternativeCustomerId: number;
  type?: "S" | "G" | "ALL";
  from?: string;
  to?: string;
}) {
  const { alternativeCustomerId, type = "ALL", from, to } = params;

  const ymdToStart = (ymd: string) => `${ymd} 00:00:00`;
  const nextYMD = (ymd: string) => {
    const d = new Date(`${ymd}T00:00:00`);
    d.setDate(d.getDate() + 1);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };

  const fromStart = from ? ymdToStart(from) : null;
  const toNext = to ? ymdToStart(nextYMD(to)) : null;

  const altCustomer = await this.alternativeCustomerRepo.findOne({ where: { id: alternativeCustomerId } });
  if (!altCustomer) throw new NotFoundException(`Alternative customer ${alternativeCustomerId} not found`);

  const statementCurrency = "USD" as const;

  const isOfrRow = (jv: any) => {
    const jvNumber = String(jv?.jvNumber ?? "").trim().toUpperCase();
    return jvNumber.includes("G");
  };

  const getColsForRow = (useOfr: boolean) => {
    return useOfr
      ? ({
          drCol: "drUSDOFR" as keyof JournalVoucherDetail,
          crCol: "crUSDOFR" as keyof JournalVoucherDetail,
        })
      : ({
          drCol: "drUSD" as keyof JournalVoucherDetail,
          crCol: "crUSD" as keyof JournalVoucherDetail,
        });
  };

  const applyTypeFilter = (
    qb: ReturnType<typeof this.journalVoucherDetailRepository.createQueryBuilder>
  ) => {
    if (type === "G") {
      qb.andWhere(`UPPER(jv.jvNumber) LIKE '%G%'`);
    } else if (type === "S") {
      qb.andWhere(`UPPER(jv.jvNumber) NOT LIKE '%G%'`);
    }
    return qb;
  };

  const qb = this.journalVoucherDetailRepository
    .createQueryBuilder("d")
    .leftJoinAndSelect("d.journalVoucher", "jv")
    .where("d.alternativeCustomerId = :alternativeCustomerId", { alternativeCustomerId });

  if (fromStart) qb.andWhere("jv.date >= :fromStart", { fromStart });
  if (toNext) qb.andWhere("jv.date < :toNext", { toNext });

  applyTypeFilter(qb);
  qb.orderBy("jv.date", "ASC").addOrderBy("d.id", "ASC");

  const rows = await qb.getMany();

  let openingBalance = 0;
  if (fromStart) {
    const beforeQb = this.journalVoucherDetailRepository
      .createQueryBuilder("d")
      .leftJoinAndSelect("d.journalVoucher", "jv")
      .where("d.alternativeCustomerId = :alternativeCustomerId", { alternativeCustomerId })
      .andWhere("jv.date < :fromStart", { fromStart });

    applyTypeFilter(beforeQb);

    const beforeRows = await beforeQb.getMany();

    let openingDr = 0;
    let openingCr = 0;

    for (const r of beforeRows) {
      const useOfr = isOfrRow(r.journalVoucher);
      const { drCol, crCol } = getColsForRow(useOfr);
      openingDr += Number((r as any)[drCol] || 0);
      openingCr += Number((r as any)[crCol] || 0);
    }

    openingBalance = openingDr - openingCr;
  }

  let running = openingBalance;

  const fmtLL = (n: number) =>
    Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });

  const items = rows.map((r) => {
    const useOfr = isOfrRow(r.journalVoucher);
    const { drCol, crCol } = getColsForRow(useOfr);

    const debit = Number((r as any)[drCol] || 0);
    const credit = Number((r as any)[crCol] || 0);

    let description = (r.description ?? null) as string | null;
    if (description && description.includes("دفعة نقدا LL")) {
      const llDrCol = useOfr ? "drLLOFR" : "drLL";
      const llCrCol = useOfr ? "crLLOFR" : "crLL";

      const llAmount =
        debit > 0
          ? Number((r as any)[llDrCol] || 0)
          : credit > 0
          ? Number((r as any)[llCrCol] || 0)
          : 0;

      description = `${description} (${fmtLL(llAmount)})`;
    }

    running += debit - credit;

    return {
      journalVoucherId: r.journalVoucherId,
      date: r.journalVoucher?.date,
      jvNumber: r.journalVoucher?.jvNumber,
      jvType: r.journalVoucher?.jvType,
      description,
      docNbr: r.docNbr ?? null,
      usesOfr: useOfr,
      debit,
      credit,
      balanceAfter: running,
      exRateUSD: Number((r as any).exRateUSD || 0),
      exRateEUROToUSD: Number((r as any).exRateEUROToUSD || 0),
    };
  });

  const totals = items.reduce(
    (acc, li) => {
      acc.totalDebit += li.debit;
      acc.totalCredit += li.credit;
      return acc;
    },
    { totalDebit: 0, totalCredit: 0 }
  );

  return {
    alternativeCustomerId,
    customerId: alternativeCustomerId,
    statementCurrency,
    customerAccountNumber: null,
    customerInvoiceType: null,
    customerName: altCustomer.company,
    from: from ?? null,
    to: to ?? null,
    openingBalance,
    totals,
    closingBalance: running,
    items,
  };
}




async getNetPositionStatement(params: {
  customerId: number;
  from?: string;
  to?: string;
  type?: 'S' | 'G' | 'ALL';
}) {
  const { customerId, from, to, type = 'ALL' } = params;

  const ymdToStart = (ymd: string) => `${ymd} 00:00:00`;
  const nextYMD = (ymd: string) => {
    const d = new Date(`${ymd}T00:00:00`);
    d.setDate(d.getDate() + 1);
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  };

  const fromStart = from ? ymdToStart(from) : null;
  const toNext   = to   ? ymdToStart(nextYMD(to)) : null;

  const customer = await this.customerRepo.findOne({ where: { id: customerId } });
  if (!customer) throw new NotFoundException(`Customer ${customerId} not found`);

  const linkedSupplierId: number | null = (customer as any).linkedSupplierId ?? null;

  const isOfrRow = (jv: any) => String(jv?.jvNumber ?? '').toUpperCase().includes('G');
  const getColsForRow = (useOfr: boolean) => useOfr
    ? { drCol: 'drUSDOFR' as const, crCol: 'crUSDOFR' as const }
    : { drCol: 'drUSD'    as const, crCol: 'crUSD'    as const };

  const applyFilters = (
    qb: ReturnType<typeof this.journalVoucherDetailRepository.createQueryBuilder>,
    fStart: string | null,
    tNext:  string | null,
  ) => {
    if (fStart) qb.andWhere('jv.date >= :fStart', { fStart });
    if (tNext)  qb.andWhere('jv.date < :tNext',  { tNext });
    if (type === 'G') qb.andWhere(`UPPER(jv.jvNumber) LIKE '%G%'`);
    if (type === 'S') qb.andWhere(`UPPER(jv.jvNumber) NOT LIKE '%G%'`);
    return qb;
  };

  // ── Customer side (AR) ──
  const customerQb = this.journalVoucherDetailRepository
    .createQueryBuilder('d')
    .leftJoinAndSelect('d.journalVoucher', 'jv')
    .where('d.customerId = :customerId', { customerId });
  applyFilters(customerQb, fromStart, toNext);
  customerQb.orderBy('jv.date', 'ASC').addOrderBy('d.id', 'ASC');
  const customerRows = await customerQb.getMany();

  // ── Supplier side (AP) — only if linked ──
  let supplierRows: any[] = [];
  let supplierName: string | null = null;
  if (linkedSupplierId) {
    const supplier = await this.supplierRepo.findOne({ where: { id: linkedSupplierId } });
    supplierName = supplier?.supplierName ?? null;
    const supplierQb = this.journalVoucherDetailRepository
      .createQueryBuilder('d')
      .leftJoinAndSelect('d.journalVoucher', 'jv')
      .where('d.supplierId = :supplierId', { supplierId: linkedSupplierId });
    applyFilters(supplierQb, fromStart, toNext);
    supplierQb.orderBy('jv.date', 'ASC').addOrderBy('d.id', 'ASC');
    supplierRows = await supplierQb.getMany();
  }

  // ── Opening balance (before fromStart) ──
  let openingBalance = 0;
  if (fromStart) {
    const calcOpening = async (whereField: string, whereVal: number, flipSign: boolean) => {
      const qb = this.journalVoucherDetailRepository
        .createQueryBuilder('d')
        .leftJoinAndSelect('d.journalVoucher', 'jv')
        .where(`d.${whereField} = :val`, { val: whereVal })
        .andWhere('jv.date < :fromStart', { fromStart });
      if (type === 'G') qb.andWhere(`UPPER(jv.jvNumber) LIKE '%G%'`);
      if (type === 'S') qb.andWhere(`UPPER(jv.jvNumber) NOT LIKE '%G%'`);
      const rows = await qb.getMany();
      let dr = 0, cr = 0;
      for (const r of rows) {
        const { drCol, crCol } = getColsForRow(isOfrRow(r.journalVoucher));
        dr += Number((r as any)[drCol] || 0);
        cr += Number((r as any)[crCol] || 0);
      }
      return flipSign ? (cr - dr) : (dr - cr);
    };

    const custOpening = await calcOpening('customerId', customerId, false);
    const suppOpening = linkedSupplierId
      ? await calcOpening('supplierId', linkedSupplierId, false)
      : 0;
    openingBalance = custOpening + suppOpening;
  }

  // ── Merge & sort all rows ──
  const allRows = [
    ...customerRows.map(r => ({ ...r, _side: 'customer' as const })),
    ...supplierRows.map(r => ({ ...r, _side: 'supplier' as const })),
  ].sort((a, b) => {
    const da = new Date(a.journalVoucher?.date ?? 0).getTime();
    const db = new Date(b.journalVoucher?.date ?? 0).getTime();
    if (da !== db) return da - db;
    return (a.id ?? 0) - (b.id ?? 0);
  });

  let running = openingBalance;
  const items = allRows.map(r => {
    const useOfr = isOfrRow(r.journalVoucher);
    const { drCol, crCol } = getColsForRow(useOfr);
    let debit  = Number((r as any)[drCol] || 0);
    let credit = Number((r as any)[crCol] || 0);

    // Supplier rows are stored on the credit side in the JV (purchase invoice = Cr supplier)
    // so we use the raw dr/cr values without flipping.

    running += debit - credit;
    return {
      journalVoucherId: r.journalVoucherId,
      date:        r.journalVoucher?.date,
      jvNumber:    r.journalVoucher?.jvNumber,
      jvType:      r.journalVoucher?.jvType,
      description: r.description ?? null,
      docNbr:      r.docNbr ?? null,
      side:        r._side,
      debit,
      credit,
      balanceAfter: running,
    };
  });

  const totals = items.reduce(
    (acc, li) => { acc.totalDebit += li.debit; acc.totalCredit += li.credit; return acc; },
    { totalDebit: 0, totalCredit: 0 },
  );

  return {
    customerId,
    customerName: customer.customerName,
    linkedSupplierId,
    supplierName,
    from: from ?? null,
    to:   to   ?? null,
    openingBalance,
    totals,
    closingBalance: running,
    items,
  };
}

async getAllCustomersNetPosition(params: {
  from?: string;
  to?: string;
  type?: 'S' | 'G' | 'ALL';
}) {
  const { from, to, type = 'ALL' } = params;

  const ymdToStart = (ymd: string) => `${ymd} 00:00:00`;
  const nextYMD = (ymd: string) => {
    const d = new Date(`${ymd}T00:00:00`);
    d.setDate(d.getDate() + 1);
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  };

  const fromStart = from ? ymdToStart(from) : null;
  const toNext   = to   ? ymdToStart(nextYMD(to)) : null;

  const isOfrRow = (jv: any) => String(jv?.jvNumber ?? '').toUpperCase().includes('G');
  const getColsForRow = (useOfr: boolean) => useOfr
    ? { drCol: 'drUSDOFR' as const, crCol: 'crUSDOFR' as const }
    : { drCol: 'drUSD'    as const, crCol: 'crUSD'    as const };

  const sumRows = async (whereField: string, whereVal: number, fStart: string | null, tNext: string | null) => {
    const qb = this.journalVoucherDetailRepository
      .createQueryBuilder('d')
      .leftJoinAndSelect('d.journalVoucher', 'jv')
      .where(`d.${whereField} = :val`, { val: whereVal });
    if (fStart) qb.andWhere('jv.date >= :fStart', { fStart });
    if (tNext)  qb.andWhere('jv.date < :tNext',  { tNext });
    if (type === 'G') qb.andWhere(`UPPER(jv.jvNumber) LIKE '%G%'`);
    if (type === 'S') qb.andWhere(`UPPER(jv.jvNumber) NOT LIKE '%G%'`);
    const rows = await qb.getMany();
    let dr = 0, cr = 0;
    for (const r of rows) {
      const { drCol, crCol } = getColsForRow(isOfrRow(r.journalVoucher));
      dr += Number((r as any)[drCol] || 0);
      cr += Number((r as any)[crCol] || 0);
    }
    return { dr, cr };
  };

  const customers = await this.customerRepo.find({ order: { customerName: 'ASC' } as any });
  const results: any[] = [];

  for (const customer of customers) {
    const customerId = customer.id;
    const linkedSupplierId: number | null = (customer as any).linkedSupplierId ?? null;

    const custRange = await sumRows('customerId', customerId, fromStart, toNext);

    let suppRange = { dr: 0, cr: 0 };
    let supplierName: string | null = null;
    if (linkedSupplierId) {
      const supplier = await this.supplierRepo.findOne({ where: { id: linkedSupplierId } as any });
      supplierName = (supplier as any)?.supplierName ?? null;
      suppRange = await sumRows('supplierId', linkedSupplierId, fromStart, toNext);
    }

    let openingBalance = 0;
    if (fromStart) {
      const custOpen = await sumRows('customerId', customerId, null, fromStart);
      const suppOpen = linkedSupplierId ? await sumRows('supplierId', linkedSupplierId, null, fromStart) : { dr: 0, cr: 0 };
      openingBalance = (custOpen.dr - custOpen.cr) + (suppOpen.dr - suppOpen.cr);
    }

    const totalDebit  = custRange.dr + suppRange.dr;
    const totalCredit = custRange.cr + suppRange.cr;
    const closingBalance = openingBalance + totalDebit - totalCredit;

    if (totalDebit !== 0 || totalCredit !== 0 || openingBalance !== 0) {
      results.push({
        customerId,
        customerName: (customer as any).customerName || '',
        linkedSupplierId,
        supplierName,
        openingBalance: Math.round(openingBalance * 100) / 100,
        totalDebit:    Math.round(totalDebit    * 100) / 100,
        totalCredit:   Math.round(totalCredit   * 100) / 100,
        closingBalance: Math.round(closingBalance * 100) / 100,
      });
    }
  }

  return { from: from ?? null, to: to ?? null, type, customers: results };
}

async getCustomerBalancesReport(params: {
  to?: string;
  type?: 'S' | 'G' | 'ALL';
  minBalance?: number;
}) {
  const { to, type = 'ALL', minBalance } = params;

  const ymdToStart = (ymd: string) => `${ymd} 00:00:00`;
  const nextYMD = (ymd: string) => {
    const d = new Date(`${ymd}T00:00:00`);
    d.setDate(d.getDate() + 1);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const today = new Date();
  const todayYMD = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const toDate = to || todayYMD;
  const toNext = ymdToStart(nextYMD(toDate));

  const applyTypeFilter = (
    qb: ReturnType<typeof this.journalVoucherDetailRepository.createQueryBuilder>
  ) => {
    if (type === 'G') {
      qb.andWhere(`UPPER(jv.jvNumber) LIKE '%G%'`);
    } else if (type === 'S') {
      qb.andWhere(`UPPER(jv.jvNumber) NOT LIKE '%G%'`);
    }
    // ALL: no filter
    return qb;
  };

  const isOfrRow = (jvNumber?: string | null): boolean => {
    return String(jvNumber ?? '').trim().toUpperCase().includes('G');
  };

  const customers = await this.customerRepo.find({
    relations: ['currency'],
    order: { customerName: 'ASC' },
  });

  const results = [];

  for (const customer of customers) {
    const customerId = customer.id;

    let currencyCode =
      (customer as any)?.currency?.code as 'USD' | 'LL' | 'EURO' | 'BASE' | undefined;
    if (!currencyCode) {
      currencyCode = (customer as any).currencyId === 2 ? 'LL' : 'USD';
    }

    const customerAccountNumber: string | null =
      (customer as any)?.customerAccountNumber ?? (customer as any)?.accountNumber ?? null;

    const ofrColMap = {
      USD: { dr: 'drUSDOFR', cr: 'crUSDOFR' },
      LL: { dr: 'drLLOFR', cr: 'crLLOFR' },
      EURO: { dr: 'drOFR', cr: 'crOFR' },
      BASE: { dr: 'drOFR', cr: 'crOFR' },
    } as const;

    const baseColMap = {
      USD: { dr: 'drUSD', cr: 'crUSD' },
      LL: { dr: 'drLL', cr: 'crLL' },
      EURO: { dr: 'dr', cr: 'cr' },
      BASE: { dr: 'dr', cr: 'cr' },
    } as const;

    const getColsFor = (useOfr: boolean) => {
      if (useOfr) {
        const p = ofrColMap[currencyCode] ?? ofrColMap.USD;
        return {
          drCol: p.dr as keyof JournalVoucherDetail,
          crCol: p.cr as keyof JournalVoucherDetail,
        };
      }
      const p = baseColMap[currencyCode] ?? baseColMap.USD;
      return {
        drCol: p.dr as keyof JournalVoucherDetail,
        crCol: p.cr as keyof JournalVoucherDetail,
      };
    };

    const qb = this.journalVoucherDetailRepository
      .createQueryBuilder('d')
      .leftJoinAndSelect('d.journalVoucher', 'jv')
      .where('d.customerId = :customerId', { customerId })
      .andWhere('jv.date < :toNext', { toNext });

    applyTypeFilter(qb);

    const rows = await qb.getMany();

    let totalDr = 0;
    let totalCr = 0;

    for (const r of rows) {
      const useOfr = isOfrRow(r.journalVoucher?.jvNumber);
      const { drCol, crCol } = getColsFor(useOfr);

      totalDr += Number((r as any)[drCol] || 0);
      totalCr += Number((r as any)[crCol] || 0);
    }

    const balance = totalDr - totalCr;
    const roundedBalance = Math.round(balance * 100) / 100;

    const meetsBalanceFilter = minBalance === undefined || roundedBalance >= minBalance;

    if ((rows.length > 0 || balance !== 0) && meetsBalanceFilter) {
      results.push({
        customerId,
        customerName: (customer as any).customerName || '',
        customerAccountNumber,
        currencyCode,
        balance: roundedBalance,
        transactionCount: rows.length,
      });
    }
  }

  results.sort((a, b) => {
    const accA = a.customerAccountNumber || '';
    const accB = b.customerAccountNumber || '';

    const numA = parseInt(accA, 10);
    const numB = parseInt(accB, 10);

    if (!isNaN(numA) && !isNaN(numB)) {
      return numA - numB;
    }

    return accA.localeCompare(accB, undefined, { numeric: true, sensitivity: 'base' });
  });

  return {
    reportDate: toDate,
    type,
    minBalance,
    customers: results,
    summary: {
      totalCustomers: results.length,
      totalPositiveBalances: results.filter((c) => c.balance > 0).length,
      totalNegativeBalances: results.filter((c) => c.balance < 0).length,
    },
  };
}


async getAccountStatementOFR(params: {
  accountId?: number;
  customerId?: number;
  supplierId?: number;
  type?: 'S' | 'G' | 'ALL';
  from?: string;
  to?: string;
  currency?: 'USD' | 'LL';
}) {
  const { accountId, customerId, supplierId, type = 'ALL', from, to, currency = 'USD' } = params;

  const targets = [
    accountId != null ? 'account' : null,
    customerId != null ? 'customer' : null,
    supplierId != null ? 'supplier' : null,
  ].filter(Boolean);

  if (targets.length !== 1) {
    throw new BadRequestException('Provide exactly one of: accountId, customerId, supplierId');
  }

  let meta: any = {};
  if (accountId != null) {
    const account = await this.accountRepository.findOne({
      where: { id: accountId },
      relations: ['currency'],
    });
    if (!account) throw new NotFoundException(`Account ${accountId} not found`);

    meta = {
      targetKind: 'account',
      targetId: accountId,
      accountCode: (account as any).accountNumber,
      accountName: (account as any).accountName ?? (account as any).arabicAccountName,
    };
  } else if (customerId != null) {
    const customer = await this.customerRepo.findOne({ where: { id: customerId } });
    if (!customer) throw new NotFoundException(`Customer ${customerId} not found`);

    meta = {
      targetKind: 'customer',
      targetId: customerId,
      accountCode: customer.customerAccountNumber,
      accountName: customer.customerName,
    };
  } else if (supplierId != null) {
    const supplier = await this.supplierRepo.findOne({ where: { id: supplierId } });
    if (!supplier) throw new NotFoundException(`Supplier ${supplierId} not found`);

    meta = {
      targetKind: 'supplier',
      targetId: supplierId,
      accountCode: supplier.supplierAccountNumber,
      accountName: supplier.supplierName,
    };
  }

  // Determine if row is OFR (G) based on jvNumber containing 'G'
  const isOfrRow = (r: JournalVoucherDetail): boolean => {
    return String(r.journalVoucher?.jvNumber ?? '').trim().toUpperCase().includes('G');
  };

  const rowKind = (r: JournalVoucherDetail): 'S' | 'G' => {
    return isOfrRow(r) ? 'G' : 'S';
  };

  const amounts = (r: JournalVoucherDetail) => {
    const kind = rowKind(r);
    if (kind === 'G') {
      return currency === 'LL'
        ? { kind, debit: Number(r.drLLOFR || 0), credit: Number(r.crLLOFR || 0) }
        : { kind, debit: Number(r.drUSDOFR || 0), credit: Number(r.crUSDOFR || 0) };
    }
    return currency === 'LL'
      ? { kind, debit: Number(r.drLL || 0), credit: Number(r.crLL || 0) }
      : { kind, debit: Number(r.drUSD || 0), credit: Number(r.crUSD || 0) };
  };

  const applyTargetWhere = (qb: any) => {
    if (accountId != null) qb.where('d.accountId = :id', { id: accountId });
    if (customerId != null) qb.where('d.customerId = :id', { id: customerId });
    if (supplierId != null) qb.where('d.supplierId = :id', { id: supplierId });
    return qb;
  };

  const applyTypeFilter = (qb: any) => {
    if (type === 'G') qb.andWhere(`UPPER(jv.jvNumber) LIKE '%G%'`);
    if (type === 'S') qb.andWhere(`UPPER(jv.jvNumber) NOT LIKE '%G%'`);
    // ALL: no filter
    return qb;
  };

  // Period query
  const qb = applyTargetWhere(
    this.journalVoucherDetailRepository
      .createQueryBuilder('d')
      .leftJoinAndSelect('d.journalVoucher', 'jv'),
  );

  if (from) qb.andWhere('jv.date >= :from', { from });
  if (to)   qb.andWhere('jv.date <= :to',   { to });

  applyTypeFilter(qb);
  qb.orderBy('jv.date', 'ASC').addOrderBy('d.id', 'ASC');

  const periodRows = await qb.getMany();

  // Opening balance (before "from")
  let openingBalance = 0;
  if (from) {
    const beforeQb = applyTargetWhere(
      this.journalVoucherDetailRepository
        .createQueryBuilder('d')
        .leftJoinAndSelect('d.journalVoucher', 'jv'),
    ).andWhere('jv.date < :from', { from });

    applyTypeFilter(beforeQb);

    const beforeRows = await beforeQb.getMany();

    let dr = 0, cr = 0;
    for (const r of beforeRows) {
      const { debit, credit } = amounts(r);
      dr += debit;
      cr += credit;
    }
    openingBalance = dr - cr;
  }

  // Items + running balance
  let running = openingBalance;

  const items = periodRows.map((r) => {
    const { kind, debit, credit } = amounts(r);
    running += debit - credit;
    return {
      journalVoucherId: r.journalVoucherId,
      date: r.journalVoucher?.date,
      jvNumber: r.journalVoucher?.jvNumber,
      description: r.description ?? null,
      docNbr: r.docNbr ?? null,
      kind,
      debit,
      credit,
      balanceAfter: running,
      exRateUSD: r.exRateUSD ?? undefined,
      exRateEUROToUSD: r.exRateEUROToUSD ?? undefined,
    };
  });

  const totals = items.reduce(
    (t, it) => {
      t.totalDebit += it.debit;
      t.totalCredit += it.credit;
      return t;
    },
    { totalDebit: 0, totalCredit: 0 },
  );

  return {
    ...meta,
    from: from ?? null,
    to: to ?? null,
    openingBalance,
    totals,
    closingBalance: running,
    items,
    basis: {
      selection: type,
      columnBasis: {
        S: { debit: 'drUSD', credit: 'crUSD' },
        G: { debit: 'drUSDOFR', credit: 'crUSDOFR' },
      },
    },
  };
}




private static readonly TRAILING_DIGITS_EXPR =
    `substring(jv."jvNumber" from '([0-9]+)$')`;




async searchBySeq(params?: {
  seq?: string;
  q?: string; // ✅ NEW: customer/supplier/account search
  page?: number;
  limit?: number;
  type?: string; // 'INVOICE'|'RECEIVABLE'|'JV' OR Arabic
}): Promise<{
  data: {
    id: number;
    date: Date;
    jvNumber: string;
    jvType: string;
    description: string;

    name: string;
    kind: "INVOICE" | "RECEIVABLE" | "PURCHASE" | "PURCHASE_RETURN" | "JV";
    customerName?: string | null;
    invoiceNumber?: string | null;
    invoiceId?: number | null;
    receiptCurrency?: string | null;
  }[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}> {
  const page = Math.max(1, Number(params?.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(params?.limit ?? 100)));

  const seqDigits = (params?.seq ?? "").replace(/\D+/g, "");
  const seqExpr = "REGEXP_SUBSTR(jv.jvNumber, '[0-9]+$')";

  // ✅ normalize type filter (Arabic/English)
  const rawType = (params?.type ?? "").trim();
  const normType = (() => {
    if (!rawType) return "";
    const t = rawType.toUpperCase();

    if (t === "INVOICE") return "INVOICE";
    if (t === "RECEIVABLE") return "RECEIVABLE";
    if (t === "JV") return "JV";
    if (t === "PURCHASE") return "PURCHASE";
    if (t === "PURCHASE_RETURN") return "PURCHASE_RETURN";

    // Arabic mapping
    if (rawType.includes("مرتجع شراء")) return "PURCHASE_RETURN";
    if (rawType.includes("فات")) return "INVOICE";
    if (rawType.includes("دف")) return "RECEIVABLE";
    if (rawType.includes("قيد")) return "JV";

    return t;
  })();

  const applyJoins = (qb: SelectQueryBuilder<JournalVoucher>) => {
    return qb
      // Details
      .leftJoin(JournalVoucherDetail, "d", "d.journalVoucherId = jv.id")

      // ✅ Account join (so we can search accountName/accountNumber)
      .leftJoin("accounts", "acc", "acc.id = d.accountId")

      // Receivable
      .leftJoin(ReceiptEntry, "re", "re.journalVoucherId = jv.id")
      .leftJoin("customers", "rcust", "rcust.id = re.customerId")

      // Receipt -> Invoice (sales)
      .leftJoin("invoices", "sinv", "sinv.id = re.invoiceId")
      .leftJoin("customers", "sinvCust", "sinvCust.id = sinv.customerId")
      .leftJoin("alternative_customers", "sinvAltCust", "sinvAltCust.id = sinv.alternativeCustomerId")

      // Purchase invoice
      .leftJoin(PurchaseInvoice, "pinv", "pinv.id = jv.purchaseInvoiceId")
      .leftJoin(Supplier, "psup", "psup.id = pinv.supplierId")

      // DocNbr -> Invoice (fixes G / RTN / RVR)
      .leftJoin("invoices", "dinv", "dinv.invoiceNumber = d.docNbr")
      .leftJoin("customers", "dinvCust", "dinvCust.id = dinv.customerId")
      .leftJoin("alternative_customers", "dinvAltCust", "dinvAltCust.id = dinv.alternativeCustomerId");
  };

  const applySeqFilter = (qb: SelectQueryBuilder<JournalVoucher>) => {
    if (!seqDigits) return;
    qb.andWhere(
      `(${seqExpr}) = :seq OR CAST((${seqExpr}) AS UNSIGNED) = :seqNum`,
      { seq: seqDigits, seqNum: Number(seqDigits) }
    );
  };

  // Count + page-of-ids filter with targeted IN/EXISTS subqueries instead of
  // the full applyJoins() fan-out (every voucher x every line x the
  // docNbr->invoice string join), which made each search scan the whole
  // ledger. applyJoins() is still used below, but only for the page's own
  // ids (to build each row's label).
  const hasReceipt = `EXISTS (SELECT 1 FROM receipt_entries fre WHERE fre.journalVoucherId = jv.id)`;
  const hasReceiptInvoice = `EXISTS (SELECT 1 FROM receipt_entries fre JOIN invoices fi ON fi.id = fre.invoiceId WHERE fre.journalVoucherId = jv.id)`;
  const hasDocInvoice = `EXISTS (SELECT 1 FROM journal_voucher_details fd JOIN invoices fi ON fi.invoiceNumber = fd.docNbr WHERE fd.journalVoucherId = jv.id)`;
  const hasPurchase = `EXISTS (SELECT 1 FROM purchase_invoices fp WHERE fp.id = jv.purchaseInvoiceId)`;

  const applyFastFilters = (qb: SelectQueryBuilder<JournalVoucher>) => {
    applySeqFilter(qb);

    const raw = (params?.q ?? "").trim();
    if (raw) {
      const like = `%${raw.replace(/\s+/g, " ")}%`;
      const digits = raw.replace(/\D+/g, "");
      qb.andWhere(
        new Brackets((w) => {
          // receipt customer
          w.where(
            `jv.id IN (SELECT fre.journalVoucherId FROM receipt_entries fre JOIN customers fc ON fc.id = fre.customerId WHERE fc.customerName LIKE :like)`,
            { like },
          )
            // receipt -> invoice customer
            .orWhere(
              `jv.id IN (SELECT fre.journalVoucherId FROM receipt_entries fre JOIN invoices fi ON fi.id = fre.invoiceId JOIN customers fc ON fc.id = fi.customerId WHERE fc.customerName LIKE :like)`,
              { like },
            )
            // docNbr -> invoice customer
            .orWhere(
              `jv.id IN (SELECT fd.journalVoucherId FROM customers fc JOIN invoices fi ON fi.customerId = fc.id JOIN journal_voucher_details fd ON fd.docNbr = fi.invoiceNumber WHERE fc.customerName LIKE :like)`,
              { like },
            )
            // supplier
            .orWhere(
              `jv.purchaseInvoiceId IN (SELECT fp.id FROM purchase_invoices fp JOIN suppliers fs ON fs.id = fp.supplierId WHERE fs.supplierName LIKE :like)`,
              { like },
            )
            // account name / number
            .orWhere(
              `jv.id IN (SELECT fd.journalVoucherId FROM accounts fa JOIN journal_voucher_details fd ON fd.accountId = fa.id WHERE fa.accountName LIKE :like OR fa.accountNumber LIKE :like${digits ? " OR fa.accountNumber = :accNum" : ""})`,
              digits ? { like, accNum: digits } : { like },
            );
        }),
      );
    }

    if (normType === "INVOICE") {
      qb.andWhere(`(${hasReceiptInvoice} OR ${hasDocInvoice} OR ${hasPurchase})`);
    } else if (normType === "RECEIVABLE") {
      qb.andWhere(hasReceipt)
        .andWhere(`NOT ${hasReceiptInvoice}`)
        .andWhere(`NOT ${hasDocInvoice}`)
        .andWhere(`NOT ${hasPurchase}`);
    } else if (normType === "JV") {
      qb.andWhere(`NOT ${hasReceipt}`)
        .andWhere(`NOT ${hasDocInvoice}`)
        .andWhere(`NOT ${hasPurchase}`);
    } else if (normType === "PURCHASE") {
      qb.andWhere(hasPurchase).andWhere("jv.jvType != 'PR'");
    } else if (normType === "PURCHASE_RETURN") {
      qb.andWhere(hasPurchase).andWhere("jv.jvType = 'PR'");
    }
  };

  // -----------------------------
  // 1) COUNT
  // -----------------------------
  const countQb = this.journalVoucherRepository.createQueryBuilder("jv");
  applyFastFilters(countQb);

  const countRow = await countQb
    .select("COUNT(jv.id)", "cnt")
    .getRawOne();

  const total = Number(countRow?.cnt || 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const hasMore = page < totalPages;

  if (total === 0) {
    return { data: [], page, limit, total, totalPages, hasMore: false };
  }

  // -----------------------------
  // 2) PAGE OF IDS
  // -----------------------------
  const idQb = this.journalVoucherRepository.createQueryBuilder("jv")
    .select("jv.id", "id");
  applyFastFilters(idQb);

  const idRows = await idQb
    .orderBy("jv.date", "DESC")
    .addOrderBy("jv.id", "DESC")
    .offset((page - 1) * limit)
    .limit(limit)
    .getRawMany();

  const ids = (idRows || []).map((r: any) => Number(r.id)).filter(Boolean);
  if (ids.length === 0) {
    return { data: [], page, limit, total, totalPages, hasMore };
  }

  // -----------------------------
  // 3) FETCH FIELDS FOR THOSE IDS
  // -----------------------------
  const rows = await applyJoins(this.journalVoucherRepository.createQueryBuilder("jv"))
    .select("jv.id", "id")
    .addSelect("jv.date", "date")
    .addSelect("jv.jvNumber", "jvNumber")
    .addSelect("jv.jvType", "jvType")
    .addSelect("MIN(CASE WHEN d.dr > 0 THEN d.description END)", "description")

    // receivable
    .addSelect("MAX(re.id)", "receiptEntryId")
    .addSelect("MAX(re.currency)", "receiptCurrency")
    .addSelect("MAX(rcust.customerName)", "receiptCustomerName")

    // receipt->invoice
    .addSelect("MAX(sinv.id)", "receiptInvoiceId")
    .addSelect("MAX(sinv.invoiceNumber)", "receiptInvoiceNumber")
    .addSelect("MAX(sinv.invoiceType)", "receiptInvoiceType")
    .addSelect("MAX(sinvCust.customerName)", "receiptInvoiceCustomerName")
    .addSelect("MAX(sinvAltCust.company)", "receiptInvoiceAltCustomerName")

    // docNbr->invoice
    .addSelect("MAX(dinv.id)", "docInvoiceId")
    .addSelect("MAX(dinv.invoiceNumber)", "docInvoiceNumber")
    .addSelect("MAX(dinv.invoiceType)", "docInvoiceType")
    .addSelect("MAX(dinvCust.customerName)", "docInvoiceCustomerName")
    .addSelect("MAX(dinvAltCust.company)", "docInvoiceAltCustomerName")

    // purchase
    .addSelect("MAX(pinv.id)", "purchaseInvoiceId")
    .addSelect("MAX(pinv.invoiceNumber)", "purchaseInvoiceNumber")
    .addSelect("MAX(psup.supplierName)", "purchaseSupplierName")

    .where("jv.id IN (:...ids)", { ids })
    .groupBy("jv.id")
    .addGroupBy("jv.date")
    .addGroupBy("jv.jvNumber")
    .addGroupBy("jv.jvType")
    .orderBy("jv.date", "DESC")
    .addOrderBy("jv.id", "DESC")
    .getRawMany();

  // -----------------------------
  // 4) Normalize + build label
  // -----------------------------
  const data = (rows || []).map((r: any) => {
    const receiptEntryId = r.receiptEntryId != null ? Number(r.receiptEntryId) : null;

    const receiptInvoiceId = r.receiptInvoiceId != null ? Number(r.receiptInvoiceId) : null;
    const docInvoiceId = r.docInvoiceId != null ? Number(r.docInvoiceId) : null;
    const purchaseInvoiceId = r.purchaseInvoiceId != null ? Number(r.purchaseInvoiceId) : null;

    // invoice priority: receipt invoice -> docNbr invoice -> purchase invoice
    const invoiceId = receiptInvoiceId ?? docInvoiceId ?? purchaseInvoiceId ?? null;
    const invoiceNumber =
      r.receiptInvoiceNumber ?? r.docInvoiceNumber ?? r.purchaseInvoiceNumber ?? null;
    const invoiceType = r.receiptInvoiceType ?? r.docInvoiceType ?? null;

    const invoiceCustomerName =
      r.receiptInvoiceAltCustomerName ?? r.receiptInvoiceCustomerName ??
      r.docInvoiceAltCustomerName ?? r.docInvoiceCustomerName ?? null;

    let kind: "INVOICE" | "RECEIVABLE" | "PURCHASE" | "PURCHASE_RETURN" | "JV" = "JV";
    let name = `قيد يومية - ${r.jvNumber}`.trim();
    let customerName: string | null = null;

    if (invoiceId && invoiceNumber) {
      // INVOICE or PURCHASE
      if (purchaseInvoiceId && !receiptInvoiceId && !docInvoiceId) {
        customerName = r.purchaseSupplierName ?? null;
        if (r.jvType === "PR") {
          kind = "PURCHASE_RETURN";
          name = `مرتجع شراء - ${customerName ?? ""} - ${invoiceNumber}`.trim();
        } else {
          kind = "PURCHASE";
          name = `فاتورة شراء - ${customerName ?? ""} - ${invoiceNumber}`.trim();
        }
      } else {
        kind = "INVOICE";
        customerName = invoiceCustomerName ?? null;

        if (invoiceType === "RTN") {
          name = `مرتجع - ${customerName ?? ""} - ${invoiceNumber}`.trim();
        } else {
          const tag = invoiceType ? ` ${invoiceType}` : "";
          name = `فاتورة${tag} - ${customerName ?? ""} - ${invoiceNumber}`.trim();
        }
      }
    } else if (receiptEntryId) {
      kind = "RECEIVABLE";
      customerName = r.receiptCustomerName ?? null;

      const cur = String(r.receiptCurrency ?? "").toUpperCase();
      const payTag = cur === "USD" ? "دفعة $$" : cur === "LL" ? "دفعة LL" : "دفعة";
      name = `${payTag} - ${customerName ?? ""} - ${r.jvNumber}`.trim();
    } else {
      kind = "JV";
      name = `قيد يومية - ${r.jvNumber}`.trim();
    }

    return {
      id: Number(r.id),
      date: r.date,
      jvNumber: r.jvNumber,
      jvType: r.jvType,
      description: r.description ?? "No Description",

      name,
      kind,
      customerName,
      invoiceNumber,
      invoiceId,
      receiptCurrency: r.receiptCurrency ?? null,
    };
  });

  return { data, page, limit, total, totalPages, hasMore };
}











  async updateJournalVoucherFull(
    id: number,
    data: {
      date: Date | string;
      jvType: 'S' | 'G' | 'SR';
      details: Array<{
        accountId?: number;
        customerId?: number;
        supplierId?: number;

        description?: string | null;

        // Base (S/SR) amounts
        debit?: string | number;
        debitUSD?: string | number;
        debitLL?: string | number;
        credit?: string | number;
        creditUSD?: string | number;
        creditLL?: string | number;

        // OFR (G) amounts
        debitOFR?: string | number;
        debitUSDOFR?: string | number;
        debitLLOFR?: string | number;
        creditOFR?: string | number;
        creditUSDOFR?: string | number;
        creditLLOFR?: string | number;

        currency?: string;
        exchangeRateEURtoUSD?: string | number;
        exchangeRate?: string | number;
        docNbr?: string | null;
      }>;
    },
  ): Promise<JournalVoucher> {
    const existing = await this.journalVoucherRepository.findOne({
      where: { id },
      relations: ['details'],
    });
    if (!existing) throw new NotFoundException(`Journal Voucher ${id} not found`);

    // "Before" picture for the activity log (never blocks the save).
    const manager = this.journalVoucherRepository.manager;
    const before = await snapshotJv(manager, existing).catch(() => null);

    const { date, jvType, details } = data;

    if (!jvType || !['S', 'G', 'SR'].includes(jvType)) {
      throw new BadRequestException('Invalid JV type. Must be "S", "G", or "SR".');
    }
    if (!details || details.length === 0) {
      throw new BadRequestException('Voucher must have at least one detail.');
    }

    // Helpers
    const toN = (v: any) => {
      if (v === null || v === undefined || v === '') return 0;
      const s = String(v).replace(/,/g, '');
      const n = parseFloat(s);
      return Number.isFinite(n) ? n : 0;
    };

    // Map details → entity rows, ALWAYS setting all numeric columns
    const newDetails: JournalVoucherDetail[] = details.map((row, idx) => {
      const flags = [(row.accountId ? 1 : 0), (row.customerId ? 1 : 0), (row.supplierId ? 1 : 0)];
      const targets = flags.reduce((a, b) => a + b, 0);
      if (targets !== 1) {
        throw new BadRequestException(
          `Each detail must provide exactly one of accountId/customerId/supplierId (row ${idx + 1}).`,
        );
      }

      // Base
      let dr = toN(row.debit);
      let drUSD = toN(row.debitUSD);
      let drLL = toN(row.debitLL);
      let cr = toN(row.credit);
      let crUSD = toN(row.creditUSD);
      let crLL = toN(row.creditLL);

      // OFR
      const drOFR = toN(row.debitOFR);
      const drUSDOFR = toN(row.debitUSDOFR);
      const drLLOFR = toN(row.debitLLOFR);
      const crOFR = toN(row.creditOFR);
      const crUSDOFR = toN(row.creditUSDOFR);
      const crLLOFR = toN(row.creditLLOFR);

      // For type G, force base columns to 0 (critical for MySQL strict mode)
      if (jvType === 'G') {
        dr = 0; drUSD = 0; drLL = 0;
        cr = 0; crUSD = 0; crLL = 0;
      }

      const entity = this.journalVoucherDetailRepository.create({
        description: row.description ?? null,
        currency: row.currency ?? null,
        exRateEUROToUSD: toN(row.exchangeRateEURtoUSD),
        exRateUSD: toN(row.exchangeRate),
        docNbr: row.docNbr ?? null,

        // base (ALWAYS present)
        dr, drUSD, drLL,
        cr, crUSD, crLL,

        // OFR (ALWAYS present)
        drOFR, drUSDOFR, drLLOFR,
        crOFR, crUSDOFR, crLLOFR,
      });

      if (row.accountId) (entity as any).accountId = row.accountId;
      if (row.customerId) (entity as any).customerId = row.customerId;
      if (row.supplierId) (entity as any).supplierId = row.supplierId;

      return entity;
    });

    // Recompute totals
    const totals = newDetails.reduce(
      (t, d) => {
        t.totalDr += toN(d.dr);
        t.totalDrUSD += toN(d.drUSD);
        t.totalDrLL += toN(d.drLL);
        t.totalDrOFR += toN(d.drOFR);
        t.totalDrUSDOFR += toN(d.drUSDOFR);
        t.totalDrLLOFR += toN(d.drLLOFR);

        t.totalCr += toN(d.cr);
        t.totalCrUSD += toN(d.crUSD);
        t.totalCrLL += toN(d.crLL);
        t.totalCrOFR += toN(d.crOFR);
        t.totalCrUSDOFR += toN(d.crUSDOFR);
        t.totalCrLLOFR += toN(d.crLLOFR);
        return t;
      },
      {
        totalDr: 0, totalDrUSD: 0, totalDrLL: 0,
        totalDrOFR: 0, totalDrUSDOFR: 0, totalDrLLOFR: 0,
        totalCr: 0, totalCrUSD: 0, totalCrLL: 0,
        totalCrOFR: 0, totalCrUSDOFR: 0, totalCrLLOFR: 0,
      },
    );

    // Replace header fields
    existing.date = (date as any) as Date;
    existing.jvType = jvType;

    // Replace details: easiest is to remove existing and insert new
    await this.journalVoucherDetailRepository.delete({ journalVoucherId: existing.id });

    existing.details = newDetails;

    // Assign totals
    existing.totalDr = totals.totalDr;
    existing.totalDrUSD = totals.totalDrUSD;
    existing.totalDrLL = totals.totalDrLL;
    existing.totalDrOFR = totals.totalDrOFR;
    existing.totalDrUSDOFR = totals.totalDrUSDOFR;
    existing.totalDrLLOFR = totals.totalDrLLOFR;

    existing.totalCr = totals.totalCr;
    existing.totalCrUSD = totals.totalCrUSD;
    existing.totalCrLL = totals.totalCrLL;
    existing.totalCrOFR = totals.totalCrOFR;
    existing.totalCrUSDOFR = totals.totalCrUSDOFR;
    existing.totalCrLLOFR = totals.totalCrLLOFR;

    const saved = await this.journalVoucherRepository.save(existing);

    // What changed, for Activity Monitor → Log (picked up by the interceptor).
    if (before) {
      try {
        const _changes = diffJv(before, await snapshotJv(manager, saved));
        if (_changes) (saved as any)._changes = _changes;
      } catch {}
    }
    return saved;
  }






async searchByCustomerOrJv(params?: {
  q?: string;
  page?: number;
  limit?: number; // hard-cap 100
}): Promise<{
  data: { id: number; date: Date; jvNumber: string; jvType: string; description: string }[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}> {
  const page = Math.max(1, Number(params?.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(params?.limit ?? 50)));
  const rawQ = (params?.q ?? "").trim();

  if (!rawQ) {
    return this.getVoucherSummary({ page, limit });
  }

  const qLower = rawQ.toLowerCase();
  const like = `%${qLower}%`;

  // ✅ Works in MySQL + Postgres
  const custNameExpr = `LOWER(COALESCE(c.customerName, ''))`;
  const fullNameExpr = `LOWER(CONCAT_WS(' ', COALESCE(c.firstName,''), COALESCE(c.middleName,''), COALESCE(c.lastName,'')))`;
  const fullNameRevExpr = `LOWER(CONCAT_WS(' ', COALESCE(c.lastName,''), COALESCE(c.firstName,''), COALESCE(c.middleName,'')))`;

  // Reuse the same WHERE for count + ids
  const applySearch = (qb: any) => {
    qb.where(
      new Brackets((w) => {
        w.where("LOWER(jv.jvNumber) LIKE :like", { like })
          // ✅ original customerName
          .orWhere(`${custNameExpr} LIKE :like`, { like })
          // ✅ first/middle/last
          .orWhere(`${fullNameExpr} LIKE :like`, { like })
          // ✅ reversed order: "last first"
          .orWhere(`${fullNameRevExpr} LIKE :like`, { like });
      }),
    );
  };

  // -------- 1) COUNT DISTINCT JV IDs --------
  const countQb = this.journalVoucherRepository
    .createQueryBuilder("jv")
    .leftJoin("jv.details", "d")
    .leftJoin("d.customer", "c");

  applySearch(countQb);

  const { cnt } = await countQb
    .select("COUNT(DISTINCT jv.id)", "cnt")
    .getRawOne<{ cnt: string }>();

  const total = Number(cnt || 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const hasMore = page < totalPages;

  if (total === 0) {
    return { data: [], page, limit, total, totalPages, hasMore: false };
  }

  // -------- 2) PAGE OF JV IDs --------
  const idQb = this.journalVoucherRepository
    .createQueryBuilder("jv")
    .leftJoin("jv.details", "d")
    .leftJoin("d.customer", "c")
    .select("jv.id", "id");

  applySearch(idQb);

  const idRows = await idQb
    .groupBy("jv.id")
    .orderBy("jv.date", "DESC")
    .addOrderBy("jv.id", "DESC")
    .offset((page - 1) * limit)
    .limit(limit)
    .getRawMany<{ id: number }>();

  const ids = idRows.map((r) => Number(r.id));
  if (ids.length === 0) {
    return { data: [], page, limit, total, totalPages, hasMore };
  }

  // -------- 3) HYDRATE FIELDS FOR THOSE IDS --------
  const rows = await this.journalVoucherRepository
    .createQueryBuilder("jv")
    .leftJoin("jv.details", "d")
    .leftJoin("d.customer", "c")
    .select([
      "jv.id AS id",
      "jv.date AS date",
      'jv.jvNumber AS "jvNumber"',
      'jv.jvType AS "jvType"',
    ])
    .addSelect(
      "MIN(CASE WHEN d.dr > 0 THEN d.description END)",
      "description",
    )
    .where("jv.id IN (:...ids)", { ids })
    .groupBy("jv.id")
    .addGroupBy("jv.date")
    .addGroupBy("jv.jvNumber")
    .addGroupBy("jv.jvType")
    .orderBy("jv.date", "DESC")
    .addOrderBy("jv.id", "DESC")
    .getRawMany<{
      id: number;
      date: Date;
      jvNumber: string;
      jvType: string;
      description: string | null;
    }>();

  const data = rows.map((r) => ({
    id: Number(r.id),
    date: r.date,
    jvNumber: r.jvNumber,
    jvType: r.jvType,
    description: r.description ?? "No Description",
  }));

  return { data, page, limit, total, totalPages, hasMore };
}



// ─────────────────────────────────────────────────────────────────────────────
// ADD THIS METHOD to JournalVoucherService
// ─────────────────────────────────────────────────────────────────────────────

async getCustomerActivityReport(params: {
  from: string;  // 'YYYY-MM-DD' inclusive
  to: string;    // 'YYYY-MM-DD' inclusive
  type?: 'S' | 'G' | 'ALL';
  minInvoices?: number;
  minPaid?: number;
}) {
  const { from, to, type = 'ALL', minInvoices, minPaid } = params;

  if (!from || !to) {
    throw new BadRequestException('Both from and to dates are required.');
  }

  // TypeORM date range: jv.date >= from AND jv.date <= to
  const applyTypeFilter = (
    qb: ReturnType<typeof this.journalVoucherDetailRepository.createQueryBuilder>,
  ) => {
    if (type === 'G') {
      qb.andWhere(`(UPPER(jv.jvNumber) LIKE 'JVG%' OR UPPER(TRIM(jv.jvType)) = 'G')`);
    } else if (type === 'S') {
      qb.andWhere(`UPPER(TRIM(jv.jvType)) IN ('S','RVR')`);
    }
    return qb;
  };

  // ── 1) Get all customers ──────────────────────────────────────────────────
  const customers = await this.customerRepo.find({
    order: { customerName: 'ASC' },
  });

  const results: {
    customerId: number;
    customerName: string;
    customerAccountNumber: string | null;
    currencyCode: string;
    invoices: number;   // sum of drUSD in period
    paid: number;       // sum of crUSD in period
    balance: number;    // invoices - paid
  }[] = [];

  for (const customer of customers) {
    const customerId = customer.id;

    // Currency detection (same as existing report)
    let currencyCode: 'USD' | 'LL' | 'EURO' | 'BASE' =
      (customer as any)?.currencyId === 2 ? 'LL' : 'USD';

    // Column map: G type uses OFR cols, S uses base cols
    const drCol = (jvType: string) =>
      jvType?.trim().toUpperCase() === 'G' ? 'drUSDOFR' : 'drUSD';
    const crCol = (jvType: string) =>
      jvType?.trim().toUpperCase() === 'G' ? 'crUSDOFR' : 'crUSD';

    // ── Query period rows for this customer ───────────────────────────────
    const qb = this.journalVoucherDetailRepository
      .createQueryBuilder('d')
      .leftJoinAndSelect('d.journalVoucher', 'jv')
      .where('d.customerId = :customerId', { customerId })
      .andWhere('jv.date >= :from', { from })
      .andWhere('jv.date <= :to', { to });

    applyTypeFilter(qb);
    qb.orderBy('jv.date', 'ASC');

    const rows = await qb.getMany();
    if (rows.length === 0) continue;

    let totalDr = 0;
    let totalCr = 0;

    for (const r of rows) {
      const jvType = r.journalVoucher?.jvType ?? '';
      totalDr += Number((r as any)[drCol(jvType)] || 0);
      totalCr += Number((r as any)[crCol(jvType)] || 0);
    }

    const invoices = Math.round(totalDr * 100) / 100;
    const paid     = Math.round(totalCr * 100) / 100;
    const balance  = Math.round((invoices - paid) * 100) / 100;

    // Apply optional filters
    if (minInvoices !== undefined && invoices < minInvoices) continue;
    if (minPaid !== undefined && paid < minPaid) continue;

    // Skip customers with zero activity in the period
    if (invoices === 0 && paid === 0) continue;

    results.push({
      customerId,
      customerName: (customer as any).customerName || '',
      customerAccountNumber:
        (customer as any).customerAccountNumber ??
        (customer as any).accountNumber ??
        null,
      currencyCode,
      invoices,
      paid,
      balance,
    });
  }

  // Sort by account number
  results.sort((a, b) => {
    const numA = parseInt(a.customerAccountNumber || '', 10);
    const numB = parseInt(b.customerAccountNumber || '', 10);
    if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
    return (a.customerAccountNumber || '').localeCompare(
      b.customerAccountNumber || '',
      undefined,
      { numeric: true, sensitivity: 'base' },
    );
  });

  const summary = {
    totalCustomers: results.length,
    totalInvoices: Math.round(results.reduce((s, r) => s + r.invoices, 0) * 100) / 100,
    totalPaid:     Math.round(results.reduce((s, r) => s + r.paid,     0) * 100) / 100,
    totalBalance:  Math.round(results.reduce((s, r) => s + r.balance,  0) * 100) / 100,
  };

  return {
    from,
    to,
    type,
    summary,
    customers: results,
  };
}

  // ────────────────────────────────────────────────────────────
  // Journal Audit — surfaces the specific failure mode seen in practice:
  // the same debit/credit line posted twice under the same voucher (e.g. a
  // save/posting path that ran twice), which still nets to a "balanced"
  // total so it's easy to miss just eyeballing the totals. Also flags
  // vouchers whose lines don't actually balance at all, as a broader
  // sanity check. Scans in JS rather than a grouped SQL query — this
  // dataset is small enough that correctness/simplicity wins over a
  // fancier HAVING-COUNT query across several decimal columns.
  // ────────────────────────────────────────────────────────────
  async auditJournalVouchers(params?: { from?: string; to?: string }) {
    const qb = this.journalVoucherRepository
      .createQueryBuilder('jv')
      .leftJoinAndSelect('jv.details', 'detail')
      .leftJoinAndSelect('detail.account', 'account')
      .orderBy('jv.date', 'DESC')
      .addOrderBy('jv.id', 'DESC');

    if (params?.from) qb.andWhere('jv.date >= :from', { from: params.from });
    if (params?.to) qb.andWhere('jv.date <= :to', { to: params.to });

    const vouchers = await qb.getMany();

    const duplicateGroups: any[] = [];
    const unbalancedVouchers: any[] = [];
    const duplicateVouchers: any[] = [];
    const EPSILON = 0.01;

    // Per-line signature reused by both the within-voucher and
    // across-voucher duplicate checks below.
    //
    // - customerId/supplierId/alternativeCustomerId matter, not just
    //   accountId — who the line is actually with is tracked in those
    //   separate fields (e.g. a customer payment line's ledger account can
    //   be the same generic receivable/cash account for every customer,
    //   with only customerId distinguishing which one it actually is), and
    //   the description is often just a generic boilerplate note ("cash
    //   payment") reused across many different customers/suppliers, so it
    //   doesn't discriminate either.
    // - Every dr/cr amount pair the entity has is included, not just one —
    //   which pair actually holds the real amount depends on the voucher
    //   type (jvType). A "G – Opening / OFR only" voucher leaves dr/cr at 0
    //   and puts the real amount in drOFR/crOFR; other types may do the
    //   opposite, or only populate drUSD/crUSD, etc. Checking only one pair
    //   already caused a false match once (two G-type invoices for the same
    //   customer with completely different amounts, 969.10 vs 3,246.63,
    //   both read as "0.00 vs 0.00" on the pair that was checked). Rather
    //   than special-case each jvType's convention as it's discovered,
    //   this includes all of them — harmless for a genuine duplicate (every
    //   field matches identically either way), but closes off this whole
    //   class of false negative/positive regardless of voucher type.
    const lineSignature = (r: JournalVoucherDetail) =>
      [
        r.accountId,
        r.customerId,
        r.supplierId,
        r.alternativeCustomerId,
        Number(r.dr).toFixed(2),
        Number(r.cr).toFixed(2),
        Number(r.drUSD).toFixed(2),
        Number(r.crUSD).toFixed(2),
        Number(r.drLL).toFixed(2),
        Number(r.crLL).toFixed(2),
        Number(r.drOFR).toFixed(2),
        Number(r.crOFR).toFixed(2),
        Number(r.drUSDOFR).toFixed(2),
        Number(r.crUSDOFR).toFixed(2),
        Number(r.drLLOFR).toFixed(2),
        Number(r.crLLOFR).toFixed(2),
        (r.docNbr || '').trim(),
        (r.description || '').trim(),
      ].join('|');

    // Cross-voucher duplicate detection — two entirely SEPARATE voucher
    // records (different id/jvNumber) whose full set of lines is identical
    // (same date, same accounts, same amounts, same descriptions, line
    // order ignored). This is the "whole thing got saved as two different
    // vouchers" version of the same underlying bug, rather than two copies
    // living inside one voucher.
    const voucherSignatures = new Map<string, JournalVoucher[]>();
    for (const jv of vouchers) {
      const rows = jv.details ?? [];
      if (!rows.length) continue;
      const sortedLineKeys = rows.map(lineSignature).sort();
      const dateKey = jv.date ? String(jv.date).slice(0, 10) : '';
      const signature = [dateKey, ...sortedLineKeys].join('~~');
      if (!voucherSignatures.has(signature)) voucherSignatures.set(signature, []);
      voucherSignatures.get(signature)!.push(jv);
    }
    for (const group of voucherSignatures.values()) {
      if (group.length < 2) continue;
      duplicateVouchers.push({
        date: group[0].date,
        lineCount: (group[0].details ?? []).length,
        vouchers: group.map((v) => ({ journalVoucherId: v.id, jvNumber: v.jvNumber })),
      });
    }

    for (const jv of vouchers) {
      const rows = jv.details ?? [];
      if (!rows.length) continue;

      // Duplicate-VOUCHER detection (not duplicate-LINE) — checking single
      // lines in isolation turned out to false-positive constantly on
      // legitimate batch vouchers (e.g. a "monthly bank fees" JV covering
      // many different bank accounts, where two unrelated fee lines just
      // happen to share the same amount/account/description — same debit
      // side, but paired with a *different* credit account each time, so
      // they're real, separate transactions). A genuine double-post instead
      // duplicates the WHOLE voucher: every single line reappears the same
      // number of times. That's the much stronger, high-precision signal
      // checked here — only fires when every distinct line in the voucher
      // has the exact same repeat count (2 or more), i.e. the voucher is
      // uniformly N copies of the same content, not just a couple of lines
      // that coincidentally match inside an otherwise-varied batch.
      const seen = new Map<string, JournalVoucherDetail[]>();
      for (const r of rows) {
        // Same customer/supplier-aware signature as the cross-voucher check
        // above — see lineSignature's comment for why accountId+amount+
        // description alone isn't enough.
        if (!seen.has(lineSignature(r))) seen.set(lineSignature(r), []);
        seen.get(lineSignature(r))!.push(r);
      }
      const groupSizes = Array.from(seen.values()).map((g) => g.length);
      const wholeVoucherDuplicated =
        groupSizes.length > 0 && groupSizes[0] >= 2 && groupSizes.every((n) => n === groupSizes[0]);

      if (wholeVoucherDuplicated) {
        for (const group of seen.values()) {
          const first = group[0];
          duplicateGroups.push({
            journalVoucherId: jv.id,
            jvNumber: jv.jvNumber,
            date: jv.date,
            docNbr: first.docNbr,
            accountId: first.accountId,
            accountNumber: first.account?.accountNumber ?? null,
            accountName: first.account?.accountName ?? null,
            description: first.description,
            dr: Number(first.dr),
            cr: Number(first.cr),
            drOFR: Number(first.drOFR),
            crOFR: Number(first.crOFR),
            occurrences: group.length,
            detailIds: group.map((g) => g.id),
          });
        }
      }

      // Balance check — must use a currency-NORMALIZED total (USD-
      // equivalent, matching what the voucher's own "Total Debit/Credit
      // (Base)" footer already computes), not the raw dr/cr or drOFR/crOFR
      // fields. Those hold each line's amount in ITS OWN native currency
      // (USD for a USD line, LL for an LL line), so a voucher mixing
      // currencies — completely normal — would sum wildly "unbalanced"
      // numbers that are really just USD and LL magnitudes added together.
      const totalDrUSD = rows.reduce((s, r) => s + Number(r.drUSD || 0), 0);
      const totalCrUSD = rows.reduce((s, r) => s + Number(r.crUSD || 0), 0);
      if (Math.abs(totalDrUSD - totalCrUSD) > EPSILON) {
        unbalancedVouchers.push({
          journalVoucherId: jv.id,
          jvNumber: jv.jvNumber,
          date: jv.date,
          lineCount: rows.length,
          totalDrUSD: Number(totalDrUSD.toFixed(2)),
          totalCrUSD: Number(totalCrUSD.toFixed(2)),
          difference: Number((totalDrUSD - totalCrUSD).toFixed(2)),
        });
      }
    }

    return {
      scannedVouchers: vouchers.length,
      duplicateGroups,
      unbalancedVouchers,
      duplicateVouchers,
    };
  }

}
