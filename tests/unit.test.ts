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
import {
  boundedLevenshtein,
  buildSqlCandidateTerms,
  parseSearchQuery,
  rankSearchResults,
} from '../src/services/smartSearch.js';
import { formatNoticeTimestamps } from '../src/routes/notices.js';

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

test('Smart Search: handles extra spaces, case, multi-keyword ranking, synonyms, and typos', () => {
  const parsed = parseSearchQuery('   pYtHoN    batch   ');
  assert.equal(parsed.normalized, 'python batch');
  assert.deepEqual(parsed.tokens, ['python', 'batch']);

  const records = [
    { id: '1', name: 'Batch A', course: 'Full Stack Java', email: 'java@academy.com' },
    { id: '2', name: 'Batch B', course: 'Python with AI', email: 'python@academy.com' },
    { id: '3', name: 'Priyanka Sharma', course: 'Data Science', email: 'priyanka@academy.com' },
  ];

  // Multi-word ranking prioritizes record matching BOTH keywords over record matching one keyword
  const multiRanked = rankSearchResults(records, parsed, (r) => [
    { value: r.name, weight: 3 },
    { value: r.course, weight: 2.2 },
    { value: r.email, weight: 2 },
  ]);
  assert.equal(multiRanked[0].item.id, '2');
  assert.ok(multiRanked[0].score > multiRanked[1].score);

  // Synonym expansion ("ml" matches "Python with AI", "py" matches "Python")
  const synParsed = parseSearchQuery('ml py');
  const synRanked = rankSearchResults(records, synParsed, (r) => [
    { value: r.name, weight: 3 },
    { value: r.course, weight: 2.2 },
  ]);
  assert.equal(synRanked[0].item.id, '2');
  assert.ok(synRanked[0].matchedTerms.includes('python') || synRanked[0].matchedTerms.includes('ai'));

  // Typo tolerance ("priynka" -> "Priyanka", "pyhton" -> "Python")
  assert.equal(boundedLevenshtein('pyhton', 'python', 1), 1);
  assert.ok(buildSqlCandidateTerms('pyhton').includes('python'));

  const typoParsed = parseSearchQuery('priynka');
  const typoRanked = rankSearchResults(records, typoParsed, (r) => [
    { value: r.name, weight: 3 },
    { value: r.email, weight: 2 },
  ]);
  assert.equal(typoRanked.length, 1);
  assert.equal(typoRanked[0].item.id, '3');

  // Non-matching query returns zero results
  const noneRanked = rankSearchResults(records, parseSearchQuery('xyznonexistentterm999'), (r) => [
    { value: r.name, weight: 3 },
  ]);
  assert.equal(noneRanked.length, 0);
});

test('Notice timestamps: preserves createdAt, sets Last Updated only when edited, computes isNew', () => {
  const createdAt = new Date('2026-12-05T07:15:00.000Z'); // 12:45 PM IST
  const fresh = formatNoticeTimestamps(createdAt, null);
  assert.equal(fresh.createdDateIst, '05 December 2026');
  assert.equal(fresh.createdTimeIst, '12:45 PM');
  assert.equal(fresh.isEdited, false);
  assert.equal(fresh.editedAt, null);

  const editedAt = new Date('2026-12-05T08:30:00.000Z'); // 2:00 PM IST
  const updated = formatNoticeTimestamps(createdAt, editedAt);
  assert.equal(updated.createdAt.toISOString(), createdAt.toISOString());
  assert.equal(updated.createdTimeIst, '12:45 PM');
  assert.equal(updated.isEdited, true);
  assert.equal(updated.editedDateIst, '05 December 2026');
  assert.equal(updated.editedTimeIst, '2:00 PM');

  const oldDate = new Date(Date.now() - 72 * 60 * 60 * 1000);
  const oldNotice = formatNoticeTimestamps(oldDate, null);
  assert.equal(oldNotice.isNew, false);
});
