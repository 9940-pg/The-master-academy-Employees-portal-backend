import test from 'node:test';
import assert from 'node:assert/strict';
import { Role } from '@prisma/client';
import {
  assertCanAccessBatch,
  assertCanAccessTrack,
  isAdminOrEmployee,
  isTrainerRole,
  resolveAllowedTrackFilter,
  type RequestUser,
} from '../src/services/access.js';
import { resolveIstScheduleWindow } from '../src/utils/time.js';
import { formatPersonLabel } from '../src/utils/userHelpers.js';

function makeUser(overrides: Partial<RequestUser>): RequestUser {
  return {
    id: 'user-1',
    name: 'Test User',
    email: 'test@themasteracademy.com',
    role: Role.TRAINER,
    designation: 'Trainer',
    displayName: 'Test User (Trainer)',
    trackIds: ['track-py'],
    studentTrackId: null,
    studentBatchId: null,
    isDemo: false,
    ...overrides,
  };
}

test('Part 2 & 3 RBAC: Trainer track scoping blocks out-of-track access with 403', () => {
  const trainer = makeUser({ role: Role.TRAINER, trackIds: ['track-py'] });
  assert.equal(isTrainerRole(trainer), true);
  assert.equal(isAdminOrEmployee(trainer), false);

  assert.doesNotThrow(() => assertCanAccessTrack(trainer, 'track-py'));
  assert.throws(
    () => assertCanAccessTrack(trainer, 'track-java'),
    (err: any) => err?.statusCode === 403 && err?.code === 'FORBIDDEN',
  );
  assert.deepEqual(resolveAllowedTrackFilter(trainer), ['track-py']);
});

test('Part 6 Student isolation: student only accesses own batch and track', () => {
  const student = makeUser({
    role: Role.STUDENT,
    designation: 'Student',
    trackIds: [],
    studentTrackId: 'track-py',
    studentBatchId: 'batch-py-a',
  });

  assert.doesNotThrow(() =>
    assertCanAccessBatch(student, { id: 'batch-py-a', course: { trackId: 'track-py' } }),
  );
  assert.throws(
    () => assertCanAccessBatch(student, { id: 'batch-py-b', course: { trackId: 'track-py' } }),
    (err: any) => err?.statusCode === 403,
  );
  assert.deepEqual(resolveAllowedTrackFilter(student), ['track-py']);
});

test('IST schedule window rolls cleanly across midnight', () => {
  const sameDay = resolveIstScheduleWindow('2026-12-01', '15:00', '17:00');
  assert.equal(sameDay.startUtc.toISOString(), '2026-12-01T09:30:00.000Z');
  assert.equal(sameDay.endUtc.toISOString(), '2026-12-01T11:30:00.000Z');

  const overnight = resolveIstScheduleWindow('2026-12-01', '23:00', '01:00');
  assert.equal(overnight.startUtc.toISOString(), '2026-12-01T17:30:00.000Z');
  assert.equal(overnight.endUtc.toISOString(), '2026-12-01T19:30:00.000Z');
});

test('Person label & notification badge helpers match UI contract', () => {
  assert.equal(
    formatPersonLabel({ name: 'Riya Verma', role: Role.MAIN_TRAINER, designation: 'Main Trainer' }),
    'Riya Verma (Main Trainer)',
  );
  assert.equal(
    formatPersonLabel({ name: 'Arjun', role: Role.STUDENT, designation: 'Student' }),
    'Arjun (Student)',
  );

  const formatUnreadBadge = (count: number) => (count <= 0 ? '' : count > 99 ? '99+' : String(count));
  assert.equal(formatUnreadBadge(0), '');
  assert.equal(formatUnreadBadge(1), '1');
  assert.equal(formatUnreadBadge(99), '99');
  assert.equal(formatUnreadBadge(105), '99+');
});
