import type { orderStatus } from '../../db/schema.js';
import type { Role } from '../auth/tokens.js';

export type OrderStatus = (typeof orderStatus.enumValues)[number];

/**
 * The whole state machine: from each status, the statuses that may follow and
 * the roles that may cause them. Anything not listed here is illegal.
 */
const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Role[]>>> = {
  PLACED: {
    ACCEPTED: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  // The food is made, so the customer can no longer cancel.
  READY: {
    PICKED_UP: ['rider', 'admin'],
    CANCELLED: ['restaurant', 'admin'],
  },
  PICKED_UP: {
    DELIVERED: ['rider', 'admin'],
  },
  DELIVERED: {},
  CANCELLED: {},
};

/** The roles that may make this change, or null when nobody may. */
export function rolesAllowedToMove(from: OrderStatus, to: OrderStatus): Role[] | null {
  return TRANSITIONS[from][to] ?? null;
}

export function nextStatuses(from: OrderStatus): OrderStatus[] {
  return Object.keys(TRANSITIONS[from]) as OrderStatus[];
}
