import { expect } from 'vitest';
import { getDb } from '../../src/db/client.js';

/** Shared data invariant: the materialized student stage must match its latest transition event. */
export async function assertStageMatchesEvents(studentIds?: readonly string[]): Promise<void> {
  const ids = studentIds ? [...studentIds] : null;
  const mismatches = await getDb()<{
    id: string;
    stage: string;
    eventStage: string | null;
  }[]>`
    SELECT student.id, student.status AS stage, latest.to_status AS "eventStage"
      FROM students AS student
      LEFT JOIN LATERAL (
        SELECT event.to_status FROM onboarding_events AS event
         WHERE event.student_id = student.id ORDER BY event.id DESC LIMIT 1
      ) AS latest ON TRUE
     WHERE (${ids}::uuid[] IS NULL OR student.id = ANY(${ids}::uuid[]))
       AND student.status IS DISTINCT FROM latest.to_status
     ORDER BY student.id
  `;
  expect(mismatches).toEqual([]);
}
