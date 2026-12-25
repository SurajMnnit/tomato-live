import type { OrderStatus } from '../orders/status.js';
import type { OrderFacts } from './facts.js';

const STATUS_SENTENCES: Record<OrderStatus, string> = {
  PLACED: 'Your order is placed and is waiting for the payment to be confirmed.',
  ACCEPTED: 'The restaurant has your order and is preparing it.',
  READY: 'Your food is ready.',
  PICKED_UP: 'The rider has your food and is on the way to you.',
  DELIVERED: 'Your order has been delivered.',
  CANCELLED: 'Your order was cancelled.',
};

const minutes = (count: number) => `${count} minute${count === 1 ? '' : 's'}`;

/** An answer written by code. Used when the AI is off, failing or wrong. */
export function describeOrder(facts: OrderFacts): string {
  const sentences = [STATUS_SENTENCES[facts.status]];
  if (facts.status === 'READY') {
    sentences.push(
      facts.rider_assigned
        ? 'A rider is coming to collect it.'
        : 'We are finding a rider to collect it.',
    );
  }
  if (facts.late && facts.status === 'DELIVERED') {
    sentences.push(`It arrived about ${minutes(facts.late_by_minutes)} late.`);
  } else if (facts.late && facts.payment_confirmed) {
    sentences.push(
      `It is running about ${minutes(facts.late_by_minutes)} late. ${facts.delay_explanation}`,
    );
  }
  if (facts.eta_minutes !== null && facts.payment_confirmed) {
    sentences.push(`It should arrive in about ${minutes(facts.eta_minutes)}.`);
  }
  return sentences.join(' ');
}

/** Phrases that claim a status for certain, and the statuses that allow them. */
const CLAIMS: { phrase: RegExp; allowed: OrderStatus[] }[] = [
  {
    phrase: /\b(has|have|had|it['’]s) (now |already |just )?been delivered\b|\b(was|is|already) delivered\b/i,
    allowed: ['DELIVERED'],
  },
  {
    phrase: /\b(has|have|it['’]s) (now |already |just )?been cancell?ed\b|\b(was|is|already) cancell?ed\b/i,
    allowed: ['CANCELLED'],
  },
  {
    phrase: /\bout for delivery\b|\bon (its|the|their) way to you\b|\b(has|have|it['’]s) (now |already |just )?(been )?picked (it |your \w+ )?up\b/i,
    allowed: ['PICKED_UP'],
  },
  {
    phrase: /\b(is|are) (now |still )?being (prepared|cooked|made)\b|\bis preparing\b/i,
    allowed: ['ACCEPTED'],
  },
];

const SPELLED_TIME =
  /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|half|an?|few|couple)\b[\w\s-]{0,12}\b(minutes?|mins?|hours?|hrs?)\b/i;

/**
 * Finds what is wrong with an AI answer, or returns null when it holds up.
 * It must name the real status, and may not use a number we did not give it.
 */
export function findInvention(
  claim: { status: string | null; message: string },
  facts: OrderFacts | undefined,
): string | null {
  if (claim.status !== (facts?.status ?? null)) {
    return `said ${claim.status}, but the status is ${facts?.status ?? 'unknown'}`;
  }
  for (const { phrase, allowed } of CLAIMS) {
    if (phrase.test(claim.message) && !(facts && allowed.includes(facts.status))) {
      return `made a claim that does not fit the status: ${phrase.exec(claim.message)?.[0]}`;
    }
  }

  const { order_id: orderId = '', ...known } = facts ?? {};
  const message = claim.message.replaceAll(orderId || '\0', '');
  const given = new Set(JSON.stringify(known).match(/\d+/g));
  const invented = message.match(/\d+/g)?.find((number) => !given.has(number));
  if (invented) return `used the number ${invented}, which is not in the order data`;
  const spelled = SPELLED_TIME.exec(message);
  if (spelled) return `wrote a time in words: ${spelled[0]}`;
  return null;
}
