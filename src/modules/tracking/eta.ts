import type { Point } from '../riders/locations.js';

// Simple averages for a city. Real ones would come from past deliveries.
const SPEED_KMH = 20;
// Roads are longer than a straight line.
const ROAD_FACTOR = 1.3;
export const COOKING_MINUTES = 15;
export const FIND_RIDER_MINUTES = 3;
export const HANDOVER_MINUTES = 2;

const EARTH_RADIUS_KM = 6371;
const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** Straight-line distance over the surface of the earth. */
export function distanceKm(a: Point, b: Point): number {
  const h =
    Math.sin(radians(b.lat - a.lat) / 2) ** 2 +
    Math.cos(radians(a.lat)) *
      Math.cos(radians(b.lat)) *
      Math.sin(radians(b.lng - a.lng) / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const travelMinutes = (from: Point, to: Point) =>
  ((distanceKm(from, to) * ROAD_FACTOR) / SPEED_KMH) * 60;

export type EtaInput = {
  status: string;
  /** When the order got its current status. */
  since: Date;
  pickup: Point;
  drop: Point;
  /** The assigned rider's last position. */
  rider: Point | null;
};

/** Seconds until delivery, or null when the order is finished. */
export function etaSeconds(order: EtaInput, now = Date.now()): number | null {
  const { pickup, drop, rider } = order;
  const lastLeg = travelMinutes(pickup, drop) + HANDOVER_MINUTES;
  const minutesInStatus = Math.max(0, now - order.since.getTime()) / 60_000;

  let minutes: number;
  switch (order.status) {
    case 'PLACED':
      minutes = COOKING_MINUTES + FIND_RIDER_MINUTES + lastLeg;
      break;
    case 'ACCEPTED':
      // Cooking that takes longer than planned is assumed to be nearly done.
      minutes = Math.max(2, COOKING_MINUTES - minutesInStatus) + FIND_RIDER_MINUTES + lastLeg;
      break;
    case 'READY':
      minutes = rider
        ? travelMinutes(rider, pickup) + HANDOVER_MINUTES + lastLeg
        : FIND_RIDER_MINUTES + lastLeg;
      break;
    case 'PICKED_UP':
      minutes = travelMinutes(rider ?? pickup, drop) + HANDOVER_MINUTES;
      break;
    default:
      return null;
  }
  return Math.round(minutes * 60);
}
