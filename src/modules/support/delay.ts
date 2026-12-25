import type { OrderStatus } from '../orders/status.js';
import type { Point } from '../riders/locations.js';
import {
  COOKING_MINUTES,
  FIND_RIDER_MINUTES,
  HANDOVER_MINUTES,
  travelMinutes,
} from '../tracking/eta.js';

/** Why an order is late, with a sentence that can be shown to anyone. */
export const DELAY_REASONS = {
  AWAITING_PAYMENT: 'The payment has not been confirmed yet.',
  KITCHEN_SLOW: 'The restaurant is taking longer than planned to prepare the food.',
  NO_RIDER_AVAILABLE: 'No rider with room for the order was free nearby.',
  RIDERS_DID_NOT_ACCEPT: 'Riders were offered the order but did not take it.',
  RIDER_SLOW_TO_RESTAURANT: 'The rider is taking longer than planned to reach the restaurant.',
  RIDER_OFFLINE: 'The rider’s app has stopped sending a location.',
  SLOW_RIDE: 'The ride to the customer is taking longer than planned.',
} as const;

export type DelayReason = keyof typeof DELAY_REASONS;

export type DelayInput = {
  status: OrderStatus;
  placedAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  riderAssignedAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  pickup: Point;
  drop: Point;
  riderOnline: boolean;
  /** Offers that riders rejected or let run out. */
  missedOffers: number;
  etaSeconds: number | null;
};

export type Delay = { lateMinutes: number; reason: DelayReason };

const PAYMENT_MINUTES = 5;
// Being a minute or two out is not worth calling late.
const GRACE_MINUTES = 2;

/**
 * Compares each stage of the order with its plan. The order is late when it
 * will arrive after the time planned at payment, and the reason is the stage
 * that ran over the most. Returns null when the order is on time.
 */
export function findDelay(order: DelayInput, now = Date.now()): Delay | null {
  if (order.status === 'CANCELLED') return null;

  const minutesBetween = (start: Date, end: Date | null) =>
    ((end?.getTime() ?? now) - start.getTime()) / 60_000;

  if (!order.acceptedAt) {
    const over = minutesBetween(order.placedAt, null) - PAYMENT_MINUTES;
    return over > 0 ? { lateMinutes: Math.ceil(over), reason: 'AWAITING_PAYMENT' } : null;
  }

  const ride = travelMinutes(order.pickup, order.drop) + HANDOVER_MINUTES;
  // The same sum as the ETA the customer saw when they paid.
  const planned = COOKING_MINUTES + FIND_RIDER_MINUTES + ride;
  const total =
    minutesBetween(order.acceptedAt, order.deliveredAt) +
    (order.deliveredAt ? 0 : (order.etaSeconds ?? 0) / 60);
  const late = total - planned;
  if (late <= GRACE_MINUTES) return null;

  const riderGone = !order.riderOnline && !order.deliveredAt;
  const stages: { start: Date | null; end: Date | null; planned: number; reason: DelayReason }[] = [
    {
      start: order.acceptedAt,
      end: order.readyAt,
      planned: COOKING_MINUTES,
      reason: 'KITCHEN_SLOW',
    },
    {
      start: order.readyAt,
      end: order.riderAssignedAt,
      planned: FIND_RIDER_MINUTES,
      reason: order.missedOffers > 0 ? 'RIDERS_DID_NOT_ACCEPT' : 'NO_RIDER_AVAILABLE',
    },
    {
      start: order.riderAssignedAt,
      end: order.pickedUpAt,
      planned: HANDOVER_MINUTES,
      reason: riderGone && !order.pickedUpAt ? 'RIDER_OFFLINE' : 'RIDER_SLOW_TO_RESTAURANT',
    },
    {
      start: order.pickedUpAt,
      end: order.deliveredAt,
      planned: ride,
      reason: riderGone ? 'RIDER_OFFLINE' : 'SLOW_RIDE',
    },
  ];

  let worst: { over: number; reason: DelayReason } = {
    // Late with no stage over its plan means the rider has far to come.
    over: 0,
    reason: 'RIDER_SLOW_TO_RESTAURANT',
  };
  for (const stage of stages) {
    if (!stage.start) break;
    const over = minutesBetween(stage.start, stage.end) - stage.planned;
    if (over > worst.over) worst = { over, reason: stage.reason };
  }
  return { lateMinutes: Math.round(late), reason: worst.reason };
}
