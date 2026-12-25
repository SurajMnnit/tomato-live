import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { currentUser, requireStreamAuth } from '../../http/auth.js';
import { errorResponse } from '../../http/errors.js';
import { getOrder, type Order } from '../orders/service.js';
import { getPosition, type RiderPosition } from '../riders/locations.js';
import { orderChannel, riderChannel } from './channels.js';
import { etaSeconds } from './eta.js';

// Keeps proxies from closing a quiet stream, moves the ETA along, and corrects
// the client if a live message was ever lost.
const REFRESH_EVERY_MS = 15_000;

type UpdateType = 'snapshot' | 'status' | 'location';

function describe(type: UpdateType, order: Order, position: RiderPosition | null) {
  const pickup = { lat: order.pickupLat, lng: order.pickupLng };
  const drop = { lat: order.dropLat, lng: order.dropLng };
  const eta = etaSeconds({
    status: order.status,
    since: order.updatedAt,
    pickup,
    drop,
    rider: position,
  });
  return {
    type,
    order_id: order.id,
    status: order.status,
    rider: order.riderId && {
      id: order.riderId,
      location: position && {
        lat: position.lat,
        lng: position.lng,
        seen_at: position.seenAt.toISOString(),
      },
      online: position?.online ?? false,
    },
    pickup,
    drop,
    eta_seconds: eta,
    eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
  };
}

const isFinished = (order: Order) => order.status === 'DELIVERED' || order.status === 'CANCELLED';

export const trackingRoutes: FastifyPluginAsyncZod = async (app) => {
  const openStreams = new Set<() => void>();
  // Open streams would otherwise keep the server from shutting down.
  app.addHook('preClose', async () => {
    for (const close of openStreams) close();
  });

  app.get(
    '/:id/track',
    {
      ...requireStreamAuth(),
      schema: {
        tags: ['Orders'],
        summary: 'Follow an order live (Server-Sent Events)',
        description:
          'Sends a snapshot at once and every 15 seconds, a status event on every change, and a ' +
          'location event whenever the rider moves. The stream ends when the order is finished. ' +
          'Browsers cannot set headers on an EventSource, so the token may also be sent as ?token=.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.uuid() }),
        querystring: z.object({ token: z.string().optional() }),
        produces: ['text/event-stream'],
        response: {
          200: z.string(),
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const user = currentUser(request);
      // Errors up to here are still sent as normal JSON.
      let order = await getOrder(app.db, id, user);

      const stops: (() => void)[] = [];
      let closed = false;
      const stream = reply.raw;
      const close = () => {
        if (closed) return;
        closed = true;
        openStreams.delete(close);
        for (const stop of stops) stop();
        stream.end();
      };

      const send = (type: UpdateType, position: RiderPosition | null) => {
        if (closed) return;
        // A slow client skips old positions instead of filling our memory.
        if (type === 'location' && stream.writableNeedDrain) return;
        stream.write(`event: ${type}\ndata: ${JSON.stringify(describe(type, order, position))}\n\n`);
      };

      const listen = async (channel: string, listener: (message: string) => void) => {
        const stop = await app.hub.listen(channel, listener);
        if (closed) stop();
        else stops.push(stop);
      };

      let followedRider: string | null = null;
      const refresh = async (type: UpdateType) => {
        if (closed) return;
        order = await getOrder(app.db, id, user);
        if (order.riderId && order.riderId !== followedRider) {
          followedRider = order.riderId;
          await listen(riderChannel(order.riderId), (message) => {
            const { lat, lng, seenAt } = JSON.parse(message);
            send('location', { lat, lng, seenAt: new Date(seenAt), online: true });
          });
        }
        send(type, order.riderId ? await getPosition(app.redis, order.riderId) : null);
        if (isFinished(order)) close();
      };

      // One refresh at a time, so that statuses are always sent in order.
      let last = Promise.resolve();
      const queueRefresh = (type: UpdateType) => {
        last = last
          .then(() => refresh(type))
          .catch((err: unknown) => {
            request.log.error({ err }, 'Tracking failed');
            // The client reconnects and starts again from a snapshot.
            close();
          });
      };

      // Listening starts before the snapshot is read, so no change is missed.
      await listen(orderChannel(id), () => queueRefresh('status'));

      reply.hijack();
      stream.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        // Tells nginx-style proxies to pass every event on at once.
        'X-Accel-Buffering': 'no',
      });
      openStreams.add(close);
      stream.on('close', close);
      // The client may have left while the lines above were waiting.
      if (stream.destroyed) close();

      const timer = setInterval(() => queueRefresh('snapshot'), REFRESH_EVERY_MS);
      if (closed) clearInterval(timer);
      else stops.push(() => clearInterval(timer));
      queueRefresh('snapshot');
    },
  );
};
