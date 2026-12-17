import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { PurchaseInvoice } from './purchase-invoice.entity';
import { ItemVariant } from '../inventory/itemVariant.entity';

@Entity('purchase_invoice_items')
export class PurchaseInvoiceItem {
  @PrimaryGeneratedColumn()
  id: number;

  @ManyToOne(() => PurchaseInvoice, (invoice) => invoice.items)
  @JoinColumn({ name: 'invoiceId' })
  invoice: PurchaseInvoice;

  @Column()
  invoiceId: number;

  // Set on an order-invoice item created via "Create Order" from a Proforma
  // — points back to the specific Proforma line it was split off from, so
  // the picker can show how much of that line has already been ordered
  // across however many separate orders (a Proforma can be split into
  // several orders shipped separately).
  @Column({ type: 'int', nullable: true })
  sourceProformaItemId: number | null;

  @ManyToOne(() => ItemVariant)
  @JoinColumn({ name: 'itemVariantId' })
  itemVariant: ItemVariant;

  @Column()
  itemVariantId: number;

  @Column({ type: 'decimal', precision: 10, scale: 2 })
  quantity: number;
  @Column({ type: 'decimal', precision: 10, scale: 2 })
  sqm: number;
   @Column({ type: 'decimal', precision: 10, scale: 2 })
  sqmOfr: number;

  @Column({ type: 'decimal', precision: 10, scale: 2 })
  unitPrice: number;

  @Column({ type: 'decimal', precision: 10, scale: 2 })
  totalAmount: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  euroPrice: number;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  euroOFRPrice: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  priceOFR: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  totalOFR: number;

  @Column({ type: 'int', nullable: true })
  numberOfContainers: number;

  // Container shipping (purchase items table). Rows sharing one container
  // carry the same containerGroup key; each row's share of the container is
  // its quantity ÷ the container's total, and
  //   shippingCharge = share × shippingQuotation × numberOfContainers.
  // Recorded only for now — not used in CFR / final cost.
  @Column({ type: 'varchar', length: 40, nullable: true })
  containerType: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  containerGroup: string | null;

  @Column({ type: 'decimal', precision: 12, scale: 2, nullable: true })
  shippingQuotation: number | null;

  @Column({ type: 'decimal', precision: 12, scale: 2, nullable: true })
  shippingCharge: number | null;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  cfr: number;

  /** Final cost (CFR × potentialCostRatio) */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  finalCost: number;

  /** CFR calculated off the OFR price */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  cfrOFR: number;

  /** Final OFR cost (CFR-OFR × potentialCostRatio) */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  finalOFR: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  costpercentage: number;

  // ───────── NEW PREVIOUS QUANTITIES ─────────

  /** Quantity on hand before this invoice */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  previousQuantity: number;

  /** Previous quantity × C (e.g. local currency) */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  previousQuantityC: number;

  /** Previous quantity × VM (e.g. vendor margin) */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  previousQuantityVM: number;

  /** Previous quantity × C × VM */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  previousQuantityCVM: number;

  // ───────── NEW PREVIOUS AVERAGE COSTS ─────────

  /** Average cost before this invoice */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  previousAverageCost: number;

  /** Previous average cost × C */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  previousAverageCostC: number;

  /** Previous average cost × VM */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  previousAverageCostVM: number;

  /** Previous average cost × C × VM */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  previousAverageCostCVM: number;

  // ───────── NEW RUNNING AVERAGE COSTS ─────────

  /** New average cost after this invoice */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  averageCost: number;

  /** New average cost × C */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  averageCostC: number;

  /** New average cost × VM */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  averageCostVM: number;

  /** New average cost × C × VM */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  averageCostCVM: number;
}
