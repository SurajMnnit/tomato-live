import { eq, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { orderEvents, orders, paymentEvents } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';

export type PaymentEvent = {
  id: string;
  type: string;
  data: { order_id: string; amount: number };
};

/** What the webhook did: applied it, had seen it before, or had no use for it. */
export type PaymentOutcome = 'processed' | 'duplicate' | 'ignored';

const inPaise = (rupees: number) => Math.round(rupees * 100);

/** Records a payment once and accepts its order, all or nothing. */
export async function handlePaymentEvent(
  db: Database,
  event: PaymentEvent,
): Promise<PaymentOutcome> {
  if (event.type !== 'payment.succeeded') return 'ignored';
  const { order_id: orderId, amount } = event.data;

  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'No such order.');

    // The event id is the primary key, so the same event can only get in once.
    const recorded = await tx
      .insert(paymentEvents)
      .values({ id: event.id, type: event.type, orderId, amount })
      .onConflictDoNothing()
      .returning({ id: paymentEvents.id });
    if (recorded.length === 0) return 'duplicate';

    // Throwing here also undoes the insert above.
    if (inPaise(amount) !== inPaise(order.total)) {
      throw new AppError(409, 'AMOUNT_MISMATCH', 'The amount does not match the order total.');
    }

    // A cancelled order still records the payment, but is not brought back.
    const accept = order.status === 'PLACED';
    await tx
      .update(orders)
      .set({
        paymentStatus: 'SUCCEEDED',
        updatedAt: sql`now()`,
        ...(accept && { status: 'ACCEPTED' }),
      })
      .where(eq(orders.id, orderId));
    if (accept) {
      await tx
        .insert(orderEvents)
        .values({ orderId, fromStatus: order.status, toStatus: 'ACCEPTED' });
    }
    return 'processed';
  });
}
