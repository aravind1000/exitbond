import type { Pool } from 'pg';
import { assertSesFeedbackSchema } from '../../db/src/ses-feedback-schema.ts';
import {
  SesFeedbackDependencyError,
  type SesFeedbackProfile,
  SesFeedbackVerifier,
  validateSesProfile,
} from './ses-feedback.ts';

export interface SesFeedbackReceiver {
  accept(body: Buffer): Promise<'ACCEPTED' | 'DUPLICATE'>;
}
export async function readSesFeedbackProfile(pool: Pool, id: string): Promise<SesFeedbackProfile> {
  const result = await pool.query<{ profile: unknown }>(
    'SELECT eb.ses_feedback_profile($1::uuid) AS profile',
    [id],
  );
  return validateSesProfile(result.rows[0]?.profile);
}
/** Must be composed only after the deployment's separately reviewed038 schema gate. */
export async function createPostgresSesFeedbackReceiver(
  pool: Pool,
  profileId: string,
): Promise<SesFeedbackReceiver> {
  await assertSesFeedbackSchema(pool, 'exitbond_app');
  const initial = await readSesFeedbackProfile(pool, profileId),
    verifier = new SesFeedbackVerifier(initial);
  return {
    async accept(body) {
      let current: SesFeedbackProfile;
      try {
        current = await readSesFeedbackProfile(pool, profileId);
      } catch {
        throw new SesFeedbackDependencyError();
      }
      // Rotation is an explicit receiver replacement, never accepting a different source mid-request.
      if (JSON.stringify(current) !== JSON.stringify(initial)) throw new SesFeedbackDependencyError();
      const receipt = await verifier.verify(body);
      try {
        const saved = await pool.query<{ result: string }>(
          'SELECT eb.accept_ses_feedback($1::uuid,$2::jsonb) AS result',
          [profileId, JSON.stringify(receipt)],
        );
        const result = saved.rows[0]?.result;
        if (result !== 'ACCEPTED' && result !== 'DUPLICATE') throw Error('INVALID_INBOX_RESULT');
        return result;
      } catch {
        throw new SesFeedbackDependencyError();
      }
    },
  };
}
