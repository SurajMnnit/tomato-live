import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';

/** Serves the docs page at /docs and the OpenAPI file at /docs/json. */
export async function registerDocs(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Live API',
        description: 'Food delivery backend: order dispatch and live rider tracking.',
        version: '0.1.0',
      },
      tags: [
        { name: 'Auth', description: 'Accounts and login tokens' },
        { name: 'Orders', description: 'Placing orders and moving them along' },
        { name: 'Payments', description: 'Payment webhook and a mock provider' },
        { name: 'Riders', description: 'Rider positions and offers' },
        { name: 'Support', description: 'Questions about orders, and delay reasons for ops' },
        { name: 'Evaluation', description: 'Test-only routes, off by default' },
        { name: 'System', description: 'Service health' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
}
