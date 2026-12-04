import assert from 'node:assert/strict';

const BASE = (process.env.VERIFY_BASE_URL || 'http://127.0.0.1:4000').replace(/\/$/, '');
const DEMO_PASSWORD = process.env.DEMO_USER_PASSWORD || 'Demo@12345';

class SessionClient {
  constructor(label) {
    this.label = label;
    this.cookies = new Map();
  }

  _cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  _storeCookies(headers) {
    const rawList =
      typeof headers.getSetCookie === 'function'
        ? headers.getSetCookie()
        : headers.get('set-cookie')
          ? [headers.get('set-cookie')]
          : [];
    for (const raw of rawList) {
      if (!raw) continue;
      const firstPart = raw.split(';')[0];
      const eq = firstPart.indexOf('=');
      if (eq > 0) {
        const k = firstPart.slice(0, eq).trim();
        const v = firstPart.slice(eq + 1).trim();
        if (v) this.cookies.set(k, v);
        else this.cookies.delete(k);
      }
    }
  }

  async req(path, opts = {}) {
    const headers = {
      ...(opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(this.cookies.size > 0 ? { Cookie: this._cookieHeader() } : {}),
      ...(opts.headers || {}),
    };
    const res = await fetch(`${BASE}/api${path}`, {
      ...opts,
      headers,
    });
    this._storeCookies(res.headers);
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.text();
    return { status: res.status, headers: res.headers, data };
  }

  async login(email, password = DEMO_PASSWORD) {
    const res = await this.req('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    assert.equal(
      res.status,
      200,
      `[${this.label}] Login failed for ${email}: HTTP ${res.status} ${JSON.stringify(res.data)}`,
    );
    return res.data.user;
  }
}

async function main() {
  console.log(`Verifying portal API against ${BASE}...`);

  // 1. Health & unauthenticated guard
  const anon = new SessionClient('anon');
  const health = await anon.req('/health');
  assert.equal(health.status, 200, 'Health endpoint should return 200');
  assert.equal(health.data?.status, 'ok');
  assert.equal(health.data?.db, 'connected');
  console.log('✓ GET /api/health connected');

  const unauthCount = await anon.req('/notifications/unread-count');
  assert.equal(unauthCount.status, 401, 'Unauthenticated unread-count must return 401');
  console.log('✓ Unauthenticated requests rejected with 401');

  // 2. Role logins
  const admin = new SessionClient('admin');
  const adminUser = await admin.login('priyanka@demo.local');
  assert.equal(adminUser.role, 'ADMIN');

  const employee = new SessionClient('employee');
  const empUser = await employee.login('meera@demo.local');
  assert.equal(empUser.role, 'EMPLOYEE');

  const pyTrainer = new SessionClient('py-trainer');
  const pyTrainerUser = await pyTrainer.login('rahul@demo.local');
  assert.equal(pyTrainerUser.role, 'MAIN_TRAINER');

  const pyStudent = new SessionClient('py-student');
  const pyStudentUser = await pyStudent.login('pranit@demo.local');
  assert.equal(pyStudentUser.role, 'STUDENT');
  console.log('✓ Admin, Employee, Main Trainer, and Student logins passed');

  // 3. Part 3: Unread notification count & scoped delivery
  const beforeTrainerUnread = await pyTrainer.req('/notifications/unread-count');
  assert.equal(beforeTrainerUnread.status, 200);
  assert.equal(typeof beforeTrainerUnread.data.unreadCount, 'number');

  const beforeStudentUnread = await pyStudent.req('/notifications/unread-count');
  assert.equal(beforeStudentUnread.status, 200);

  const tracksRes = await admin.req('/tracks');
  assert.equal(tracksRes.status, 200);
  const pyTrack = tracksRes.data.tracks.find((t) => t.slug === 'python-and-ai');
  assert.ok(pyTrack, 'Python and AI track must exist');

  // Students cannot post notices
  const forbiddenNotice = await pyStudent.req('/notices', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Unauthorized',
      message: 'Should fail with 403',
      audience: 'ALL_STUDENTS',
    }),
  });
  assert.equal(forbiddenNotice.status, 403);

  // Admin posts a scoped track notice; student unread count must increment
  const createdNotice = await admin.req('/notices', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Verify Track Notice',
      message: 'Automated verification notice for Python and AI.',
      audience: 'TRACK',
      trackId: pyTrack.id,
      priority: 'NORMAL',
    }),
  });
  assert.equal(createdNotice.status, 201, `Notice create failed: ${JSON.stringify(createdNotice.data)}`);

  const afterStudentUnread = await pyStudent.req('/notifications/unread-count');
  assert.equal(afterStudentUnread.status, 200);
  assert.ok(
    afterStudentUnread.data.unreadCount > beforeStudentUnread.data.unreadCount,
    'Student unread notification count should increment when track notice is posted',
  );

  // Student marks the new notification read and unreadCount decrements cleanly
  const studentNotifs = await pyStudent.req('/notifications?unread=true');
  assert.equal(studentNotifs.status, 200);
  assert.ok(studentNotifs.data.notifications.length > 0);
  const newestId = studentNotifs.data.notifications[0].id;
  const markOne = await pyStudent.req(`/notifications/${newestId}/read`, { method: 'PATCH' });
  assert.equal(markOne.status, 200);
  assert.equal(markOne.data.unreadCount, afterStudentUnread.data.unreadCount - 1);

  // Clean up test notice
  if (createdNotice.data?.notice?.id) {
    await admin.req(`/notices/${createdNotice.data.notice.id}`, { method: 'DELETE' });
  }
  console.log('✓ Live notification unread count & track-scoped recipient delivery passed');

  // 4. Part 2: Delete permission enforcement + 409 upcoming class safeguard + soft delete + restore
  const empList = await admin.req('/employees');
  assert.equal(empList.status, 200);
  const kavya = empList.data.employees.find((e) => e.email === 'kavya@demo.local');
  const meera = empList.data.employees.find((e) => e.email === 'meera@demo.local');
  assert.ok(kavya && meera);

  // Trainer MUST be blocked from deleting employees or trainers (403)
  const trainerDelEmp = await pyTrainer.req(`/employees/${meera.id}`, { method: 'DELETE' });
  assert.equal(trainerDelEmp.status, 403, 'Trainer deleting employee must return 403');
  const trainerDelTrainer = await pyTrainer.req(`/employees/${kavya.id}`, { method: 'DELETE' });
  assert.equal(trainerDelTrainer.status, 403, 'Trainer deleting another trainer must return 403');

  // Employee MUST be blocked from deleting students (403)
  const adminStudents = await admin.req('/students');
  assert.equal(adminStudents.status, 200);
  const pyTargetStudent = adminStudents.data.students.find((s) => s.email === 'tanvi@demo.local');
  const webStudent = adminStudents.data.students.find((s) => s.email === 'omkar@demo.local');
  assert.ok(pyTargetStudent && webStudent);

  const empDelStudent = await employee.req(`/students/${pyTargetStudent.id}`, { method: 'DELETE' });
  assert.equal(empDelStudent.status, 403, 'Employee deleting student must return 403');

  // Trainer deleting out-of-track student MUST return 403
  const trainerDelOutOfTrack = await pyTrainer.req(`/students/${webStudent.id}`, { method: 'DELETE' });
  assert.equal(trainerDelOutOfTrack.status, 403, 'Trainer deleting out-of-track student must return 403');

  // Trainer deleting own-track student succeeds + 10s Undo restore works
  const trainerDelInTrack = await pyTrainer.req(`/students/${pyTargetStudent.id}`, { method: 'DELETE' });
  assert.equal(trainerDelInTrack.status, 200, 'Trainer deleting own-track student must succeed');
  const whileDeleted = await admin.req(`/students/${pyTargetStudent.id}`);
  assert.equal(whileDeleted.status, 404);
  const restored = await pyTrainer.req(`/students/${pyTargetStudent.id}/restore`, { method: 'POST' });
  assert.equal(restored.status, 200);
  const afterRestore = await admin.req(`/students/${pyTargetStudent.id}`);
  assert.equal(afterRestore.status, 200);

  // Admin deleting trainer with upcoming classes returns 409 TRAINER_HAS_UPCOMING_CLASSES
  const conflictDel = await admin.req(`/employees/${pyTrainerUser.id}`, { method: 'DELETE' });
  assert.equal(conflictDel.status, 409, 'Deleting trainer with upcoming classes must return 409');
  assert.equal(conflictDel.data?.error?.code, 'TRAINER_HAS_UPCOMING_CLASSES');
  console.log('✓ Delete RBAC, 409 trainer-reassign safeguard & undo restore passed');

  // 5. Part 6 & Part 8: Student isolation + Admin free-tier usage + .ics calendar export
  assert.equal((await pyStudent.req('/employees')).status, 403);
  assert.equal((await pyStudent.req('/students')).status, 403);
  assert.equal((await pyStudent.req('/admin/usage')).status, 403);

  const studentDash = await pyStudent.req('/dashboard/student');
  assert.equal(studentDash.status, 200);
  assert.equal(studentDash.data.attendanceSummary?.heatmapDays?.length, 14);
  assert.equal(typeof studentDash.data.attendanceSummary?.certificateReady, 'boolean');

  const usageRes = await admin.req('/admin/usage');
  assert.equal(usageRes.status, 200);
  assert.equal(typeof usageRes.data.dbSizeMb, 'number');
  assert.equal(typeof usageRes.data.emailDailyLimit, 'number');

  const studentSched = await pyStudent.req('/schedule');
  assert.equal(studentSched.status, 200);
  if (studentSched.data.classes.length > 0) {
    const icsRes = await pyStudent.req(`/schedule/${studentSched.data.classes[0].id}/ics`);
    assert.equal(icsRes.status, 200);
    assert.ok(String(icsRes.data).includes('BEGIN:VCALENDAR'));
  }
  const allSched = await admin.req('/schedule');
  assert.equal(allSched.status, 200);
  const otherBatchClass = allSched.data.classes.find((c) => c.trackId !== pyTrack.id);
  if (otherBatchClass) {
    const blockedIcs = await pyStudent.req(`/schedule/${otherBatchClass.id}/ics`);
    assert.equal(blockedIcs.status, 403, 'Student must not export .ics from another track');
  }
  console.log('✓ Student isolation, heatmap/certificate fields, /admin/usage & .ics export passed');

  console.log('\nALL PRODUCTION VERIFICATION CHECKS PASSED!');
}

main().catch((err) => {
  console.error('\nVerification FAILED:', err);
  process.exit(1);
});

