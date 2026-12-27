import type { FastifyInstance } from 'fastify';
import {
  SesFeedbackDependencyError,
  sesFeedbackBodyLimit,
} from '../../../packages/integrations/src/ses-feedback.ts';
import type { SesFeedbackReceiver } from '../../../packages/integrations/src/ses-feedback-postgres.ts';

/** Exact public provider endpoint. Never consumes browser sessions, API keys or org IDs. */
export async function installSesFeedbackRoutes(app: FastifyInstance, receiver?: SesFeedbackReceiver) {
  await app.register(async (endpoint) => {
    endpoint.removeContentTypeParser('application/json');
    endpoint.removeContentTypeParser('text/plain');
    endpoint.addContentTypeParser(
      ['application/json', 'text/plain'],
      { parseAs: 'buffer', bodyLimit: sesFeedbackBodyLimit },
      (_request, body, done) => done(null, body),
    );
    endpoint.post(
      '/webhooks/ses',
      { bodyLimit: sesFeedbackBodyLimit, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
      async (request, reply) => {
        reply.header('cache-control', 'no-store');
        if (!receiver)
          return reply.code(503).send({
            error: { code: 'SES_FEEDBACK_UNAVAILABLE', message: 'Provider feedback is not configured' },
          });
        if (
          !Buffer.isBuffer(request.body) ||
          request.headers.authorization !== undefined ||
          request.headers.cookie !== undefined
        )
          return reply
            .code(400)
            .send({ error: { code: 'INVALID_SES_FEEDBACK', message: 'Signed provider request required' } });
        try {
          const result = await receiver.accept(request.body);
          if (result !== 'ACCEPTED' && result !== 'DUPLICATE') throw new SesFeedbackDependencyError();
          return reply.code(200).send({ accepted: true, duplicate: result === 'DUPLICATE' });
        } catch (error) {
          return reply.code(error instanceof SesFeedbackDependencyError ? 503 : 400).send({
            error: {
              code:
                error instanceof SesFeedbackDependencyError
                  ? 'SES_FEEDBACK_DEPENDENCY_UNAVAILABLE'
                  : 'INVALID_SES_FEEDBACK',
              message: 'Provider request could not be accepted',
            },
          });
        }
      },
    );
  });
}
