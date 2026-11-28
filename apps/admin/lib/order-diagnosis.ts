/**
 * Plain-language diagnosis of why a marketplace order has not finished
 * (WS6-FAILED-ORDER-RESOLUTION). Pure: derives only from fields
 * GET /admin/orders/:id already returns. It states what each vendor order is
 * WAITING ON; it never claims reservation or payment state the API does not
 * report, and it invents no timing or policy.
 */
export interface DiagVendorOrder {
  id: string;
  orderNumber: string;
  status: string;
  deliveryMethod: 'PICKUP' | 'DELIVERY';
  delivery: { status: string } | null;
  vendor: { businessName: string };
}

export interface VendorOrderDiagnosis {
  id: string;
  orderNumber: string;
  vendorName: string;
  status: string;
  /** True while this vendor order is still holding the order open. */
  holding: boolean;
  waitingOn: string;
}

export interface OrderDiagnosis {
  /** done = nothing is holding the order; cancelled = the order is cancelled. */
  state: 'cancelled' | 'done' | 'in-progress';
  headline: string;
  vendorOrders: VendorOrderDiagnosis[];
}

const DELIVERY_WAIT: Record<string, string> = {
  PENDING_ASSIGNMENT: 'Waiting for a driver to be assigned.',
  ASSIGNED: 'A driver is assigned and has not yet accepted.',
  DRIVER_ACCEPTED: 'A driver accepted and has not yet collected it.',
  DRIVER_DECLINED: 'The driver declined; waiting for another driver.',
};

const humanise = (s: string) => s.toLowerCase().replace(/_/g, ' ');

function diagnoseOne(vo: DiagVendorOrder): VendorOrderDiagnosis {
  const base = { id: vo.id, orderNumber: vo.orderNumber, vendorName: vo.vendor.businessName, status: vo.status };
  if (vo.status === 'CANCELLED') return { ...base, holding: false, waitingOn: 'Cancelled — not holding the order.' };
  if (vo.status === 'PICKED_UP') return { ...base, holding: false, waitingOn: 'Collected by the customer.' };
  if (vo.delivery?.status === 'DELIVERED') return { ...base, holding: false, waitingOn: 'Delivered.' };
  if (vo.status === 'PENDING') return { ...base, holding: true, waitingOn: 'Waiting for the vendor to start preparing it.' };
  if (vo.status === 'PREPARING') return { ...base, holding: true, waitingOn: 'The vendor is preparing it and has not marked it ready.' };
  if (vo.status === 'READY_FOR_PICKUP') {
    if (vo.deliveryMethod === 'PICKUP') return { ...base, holding: true, waitingOn: 'Ready, waiting for the customer to collect it.' };
    const d = vo.delivery?.status;
    if (!d) return { ...base, holding: true, waitingOn: 'Ready, but no delivery has been created for it.' };
    return { ...base, holding: true, waitingOn: DELIVERY_WAIT[d] ?? `Delivery is ${humanise(d)}.` };
  }
  return { ...base, holding: true, waitingOn: `Status ${humanise(vo.status)} is not recognised by this screen.` };
}

export function diagnoseOrder(order: { status: string; vendorOrders: DiagVendorOrder[] }): OrderDiagnosis {
  const vendorOrders = order.vendorOrders.map(diagnoseOne);
  const n = vendorOrders.filter((v) => v.holding).length;
  if (order.status === 'CANCELLED') return { state: 'cancelled', headline: 'This order is cancelled.', vendorOrders };
  if (n === 0) return { state: 'done', headline: 'Nothing is holding this order open.', vendorOrders };
  return {
    state: 'in-progress',
    headline: n === 1 ? `1 of ${vendorOrders.length} vendor orders is holding this order open.` : `${n} of ${vendorOrders.length} vendor orders are holding this order open.`,
    vendorOrders,
  };
}
