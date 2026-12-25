import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { z } from 'zod';

/** Every error response in the API has this shape. */
export const errorResponse = z
  .object({
    error: z.object({
      code: z.string().describe('Stable code for programs, such as VALIDATION_ERROR'),
      message: z.string().describe('Explanation for people'),
      details: z
        .array(z.object({ path: z.string(), message: z.string() }))
        .optional()
        .describe('The fields that failed validation'),
      request_id: z.string(),
    }),
  })
  .meta({ id: 'ErrorResponse' });

type ErrorDetail = { path: string; message: string };

export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: ErrorDetail[],
  ) {
    super(message);
    this.name = 'AppError';
  }
}

const CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
};

function toAppError(error: FastifyError | AppError): AppError {
  if (error instanceof AppError) return error;

  if (hasZodFastifySchemaValidationErrors(error)) {
    const details = error.validation.map((issue) => ({
      path: [error.validationContext, ...issue.instancePath.split('/').filter(Boolean)].join('.'),
      message: issue.message ?? 'Invalid value',
    }));
    return new AppError(400, 'VALIDATION_ERROR', 'The request is not valid.', details);
  }

  const status = error.statusCode ?? 500;
  if (status >= 400 && status < 500) {
    return new AppError(status, CODES[status] ?? 'BAD_REQUEST', error.message);
  }
  // The real cause is logged, never sent to the caller.
  return new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side.');
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler<FastifyError | AppError>((error, request, reply) => {
    const appError = toAppError(error);
    if (appError.statusCode >= 500) request.log.error({ err: error }, 'Request failed');

    return reply.status(appError.statusCode).send({
      error: {
        code: appError.code,
        message: appError.message,
        ...(appError.details && { details: appError.details }),
        request_id: request.id,
      },
    });
  });

  app.setNotFoundHandler((request) => {
    throw new AppError(404, 'NOT_FOUND', `No route for ${request.method} ${request.url}`);
  });
}
