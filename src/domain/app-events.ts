import type { Tx } from '../db/client.js';
import { applyTransition } from './state.js';

export interface AppEventResult {
  studentExists: boolean;
  applied: boolean;
}

export async function recordAppLaunchedTx(tx: Tx, studentId: string, actor = 'student:app'): Promise<AppEventResult> {
  const [student] = await tx<{ status: string }[]>`
    SELECT status FROM students WHERE id = ${studentId} FOR UPDATE
  `;
  if (!student) return { studentExists: false, applied: false };
  if (student.status !== 'APP_INSTALL_PENDING') return { studentExists: true, applied: false };

  const transition = await applyTransition(tx, studentId, 'APP_LAUNCHED', actor);
  if (!transition.applied) return { studentExists: true, applied: false };
  await tx`UPDATE students
              SET first_launch_at = COALESCE(first_launch_at, virtual_now()), updated_at = virtual_now()
            WHERE id = ${studentId}`;
  return { studentExists: true, applied: true };
}

export async function recordFirstLoginTx(tx: Tx, studentId: string, actor = 'student:app'): Promise<AppEventResult> {
  const [student] = await tx<{ status: string; firstLaunchAt: Date | null }[]>`
    SELECT status, first_launch_at AS "firstLaunchAt"
      FROM students WHERE id = ${studentId} FOR UPDATE
  `;
  if (!student) return { studentExists: false, applied: false };
  if (student.status !== 'APP_INSTALL_PENDING' && student.status !== 'APP_INSTALLED') {
    return { studentExists: true, applied: false };
  }

  if (student.status === 'APP_INSTALL_PENDING') {
    // A first login proves the app launched even when its separate launch ping was lost.
    await tx`
      INSERT INTO onboarding_events (student_id, event_type, from_status, to_status, actor, metadata)
      VALUES (
        ${studentId}, 'APP_LAUNCHED', 'APP_INSTALL_PENDING', 'APP_INSTALLED', ${actor},
        ${tx.json({ synthetic: true, reason: 'lost_launch_ping' })}
      )
    `;
  }
  if (!student.firstLaunchAt) {
    await tx`UPDATE students
                SET first_launch_at = virtual_now(), updated_at = virtual_now()
              WHERE id = ${studentId}`;
  }

  const transition = await applyTransition(tx, studentId, 'FIRST_LOGIN', actor);
  if (!transition.applied) return { studentExists: true, applied: false };
  await tx`UPDATE students
              SET first_login_at = COALESCE(first_login_at, virtual_now()), updated_at = virtual_now()
            WHERE id = ${studentId}`;
  return { studentExists: true, applied: true };
}
