import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import {
  BatchStatus,
  ClassProvider,
  MaterialKind,
  NoticeAudience,
  NoticePriority,
  NotificationType,
  PrismaClient,
  Role,
  ScheduledClassStatus,
  SessionStatus,
  UserStatus,
} from '@prisma/client';
import bcrypt from 'bcrypt';
import { addDays } from 'date-fns';
import { formatInTimeZone } from 'date-fns-tz';
import {
  getCurrentIstWeekBounds,
  IST_TZ,
  normalizeToIstDayUtc,
  resolveIstScheduleWindow,
} from '../src/utils/time.js';
import { generateBatchScheduledClasses } from '../src/services/scheduler.js';

const prisma = new PrismaClient();
const DEMO_PASSWORD = process.env.DEMO_USER_PASSWORD || 'Demo@12345';

async function main() {
  console.log('Seeding The Master Academy Portal (MySQL) demo data...');
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);

  // Clean existing demo records idempotently in dependency order
  await prisma.auditLog.deleteMany({ where: { isDemo: true } });
  await prisma.notification.deleteMany({ where: { isDemo: true } });
  await prisma.studyMaterial.deleteMany({ where: { isDemo: true } });
  await prisma.notice.deleteMany({ where: { isDemo: true } });
  await prisma.batchTopicProgress.deleteMany({ where: { batch: { isDemo: true } } });
  await prisma.sessionScreenshot.deleteMany({ where: { session: { isDemo: true } } });
  await prisma.session.deleteMany({ where: { isDemo: true } });
  await prisma.scheduledClass.deleteMany({ where: { isDemo: true } });
  await prisma.studentProfile.deleteMany({ where: { isDemo: true } });
  await prisma.batchTrainerHistory.deleteMany({ where: { batch: { isDemo: true } } });
  await prisma.batchSchedule.deleteMany({ where: { batch: { isDemo: true } } });
  await prisma.batch.deleteMany({ where: { isDemo: true } });
  await prisma.topic.deleteMany({ where: { isDemo: true } });
  await prisma.module.deleteMany({ where: { isDemo: true } });
  await prisma.course.deleteMany({ where: { isDemo: true } });
  await prisma.userTrack.deleteMany({ where: { user: { isDemo: true } } });
  await prisma.employeeProfile.deleteMany({ where: { user: { isDemo: true } } });
  await prisma.user.deleteMany({ where: { isDemo: true } });
  await prisma.track.deleteMany({ where: { isDemo: true } });

  // 0. Portal settings singleton
  await prisma.portalSetting.upsert({
    where: { id: 'singleton' },
    update: {},
    create: {
      id: 'singleton',
      allowParallelClasses: false,
      studentsCanSeeJoinLink: false,
    },
  });

  // 1. Tracks (3 core specializations)
  const pyTrack = await prisma.track.create({
    data: {
      name: 'Python and AI',
      slug: 'python-and-ai',
      description: 'Python fundamentals, LLM APIs, prompt engineering, and AI automation.',
      isDemo: true,
    },
  });

  const webTrack = await prisma.track.create({
    data: {
      name: 'Web Development',
      slug: 'web-development',
      description: 'Modern React, TypeScript, Tailwind CSS, Express APIs, and SQL databases.',
      isDemo: true,
    },
  });

  const awsTrack = await prisma.track.create({
    data: {
      name: 'AWS and DevOps',
      slug: 'aws-and-devops',
      description: 'AWS cloud infrastructure, Docker containers, CI/CD, and Terraform.',
      isDemo: true,
    },
  });

  // 2. Staff Users: 3 Admins, 2 Employees, 2 Main Trainers, 6 Trainers
  const staffSpecs = [
    // 3 Admins
    {
      name: 'Priyanka G.',
      email: 'priyanka@demo.local',
      role: Role.ADMIN,
      designation: 'Academic Admin',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-01-10T00:00:00Z'),
      phone: '+91 9820011001',
      address: 'Pune, Maharashtra',
      qualification: 'MBA Tech Management',
      skills: 'Operations, Curriculum Strategy, Mentoring',
      bio: 'Leads academic operations, trainer scheduling, and quality governance across all tracks.',
      trackIds: [pyTrack.id, webTrack.id, awsTrack.id],
    },
    {
      name: 'Vikram Sharma',
      email: 'vikram@demo.local',
      role: Role.ADMIN,
      designation: 'Operations Director',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-02-01T00:00:00Z'),
      phone: '+91 9820011002',
      address: 'Bengaluru, Karnataka',
      qualification: 'M.Tech Computer Science',
      skills: 'Academic Ops, Cloud Architecture',
      bio: 'Oversees cohort planning, delivery SLAs, and campus partnerships.',
      trackIds: [pyTrack.id, webTrack.id, awsTrack.id],
    },
    {
      name: 'Ananya Rao',
      email: 'ananya@demo.local',
      role: Role.ADMIN,
      designation: 'Curriculum Lead',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-03-15T00:00:00Z'),
      phone: '+91 9820011003',
      address: 'Hyderabad, Telangana',
      qualification: 'B.E. Information Technology',
      skills: 'Faculty Onboarding, Quality Assurance',
      bio: 'Designs academy syllabi, assessments, and trainer enablement standards.',
      trackIds: [pyTrack.id, webTrack.id, awsTrack.id],
    },

    // 2 Employees (read-only dashboards/students/batches/schedule, can post notices)
    {
      name: 'Meera Joshi',
      email: 'meera@demo.local',
      role: Role.EMPLOYEE,
      designation: 'HR',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-04-05T00:00:00Z'),
      phone: '+91 9820022001',
      address: 'Pune, Maharashtra',
      qualification: 'MBA Human Resources',
      skills: 'Faculty Hiring, Onboarding, Operations Support',
      bio: 'Coordinates staff onboarding, student support, and official academy notices.',
      trackIds: [],
    },
    {
      name: 'Karan Deshpande',
      email: 'karan@demo.local',
      role: Role.EMPLOYEE,
      designation: 'Student Counsellor',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-05-12T00:00:00Z'),
      phone: '+91 9820022002',
      address: 'Mumbai, Maharashtra',
      qualification: 'B.Com, EdTech Counselling',
      skills: 'Admissions, Cohort Guidance, Attendance Follow-ups',
      bio: 'Supports enrolled students across cohorts with batch schedules and announcements.',
      trackIds: [],
    },

    // 2 Main Trainers
    {
      name: 'Rahul Patil',
      email: 'rahul@demo.local',
      role: Role.MAIN_TRAINER,
      designation: 'AI Lead Trainer',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-08-10T00:00:00Z'),
      phone: '+91 9876543210',
      address: 'Chhatrapati Sambhajinagar',
      qualification: 'B.E. Computer Science',
      skills: 'Python, AI, Automation',
      bio: 'Lead AI mentor specializing in Python automation, LLM workflows, and applied GenAI projects.',
      trackIds: [pyTrack.id],
    },
    {
      name: 'Neha Verma',
      email: 'neha@demo.local',
      role: Role.MAIN_TRAINER,
      designation: 'Web Lead Trainer',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-08-20T00:00:00Z'),
      phone: '+91 9876543211',
      address: 'Mumbai, Maharashtra',
      qualification: 'M.Sc. Computer Science',
      skills: 'System Design, Full-Stack TypeScript, React',
      bio: 'Principal web architecture mentor guiding full-stack React, TypeScript, and API engineering.',
      trackIds: [webTrack.id],
    },

    // 6 Trainers spread across the 3 tracks (2 per track)
    {
      name: 'Kavya Nair',
      email: 'kavya@demo.local',
      role: Role.TRAINER,
      designation: 'AI Trainer',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-11-02T00:00:00Z'),
      phone: '+91 9866778899',
      address: 'Kochi, Kerala',
      qualification: 'M.Tech AI & ML',
      skills: 'Python, LangChain, Prompt Engineering',
      bio: 'Teaches practical Python data structures, prompt design, and LLM API integrations.',
      trackIds: [pyTrack.id],
    },
    {
      name: 'Pooja Deshmukh',
      email: 'pooja@demo.local',
      role: Role.TRAINER,
      designation: 'Python Trainer',
      status: UserStatus.INACTIVE,
      joiningDate: new Date('2026-10-20T00:00:00Z'),
      phone: '+91 9844556677',
      address: 'Nagpur, Maharashtra',
      qualification: 'MCA',
      skills: 'Python, SQL, Data Visualization',
      bio: 'Former Python foundations instructor focused on analytics and scripting.',
      trackIds: [pyTrack.id],
    },
    {
      name: 'Sneha Joshi',
      email: 'sneha@demo.local',
      role: Role.TRAINER,
      designation: 'Web Development Trainer',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-09-01T00:00:00Z'),
      phone: '+91 9822334455',
      address: 'Pune, Maharashtra',
      qualification: 'B.Tech Software Engineering',
      skills: 'React, TypeScript, Node.js, Tailwind CSS',
      bio: 'Full-stack trainer helping students ship production React and Express applications.',
      trackIds: [webTrack.id],
    },
    {
      name: 'Rohan Mehta',
      email: 'rohan@demo.local',
      role: Role.TRAINER,
      designation: 'Frontend Trainer',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-10-25T00:00:00Z'),
      phone: '+91 9855667788',
      address: 'Ahmedabad, Gujarat',
      qualification: 'B.Tech Computer Engineering',
      skills: 'React, Tailwind CSS, Accessibility, UI Engineering',
      bio: 'Frontend engineering mentor covering responsive design systems and interactive React UIs.',
      trackIds: [webTrack.id],
    },
    {
      name: 'Amit Kulkarni',
      email: 'amit@demo.local',
      role: Role.TRAINER,
      designation: 'DevOps Trainer',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-09-15T00:00:00Z'),
      phone: '+91 9811223344',
      address: 'Nashik, Maharashtra',
      qualification: 'B.E. Electronics & Telecom',
      skills: 'AWS, Docker, Kubernetes, Terraform, CI/CD',
      bio: 'Cloud & DevOps instructor mentoring hands-on AWS deployments, Docker, and GitHub Actions.',
      trackIds: [awsTrack.id],
    },
    {
      name: 'Siddharth Iyer',
      email: 'siddharth@demo.local',
      role: Role.TRAINER,
      designation: 'Cloud Trainer',
      status: UserStatus.ACTIVE,
      joiningDate: new Date('2026-11-10T00:00:00Z'),
      phone: '+91 9877889900',
      address: 'Chennai, Tamil Nadu',
      qualification: 'B.E. Computer Science',
      skills: 'Linux, AWS, CloudWatch, Terraform',
      bio: 'Cloud reliability trainer focused on VPC networking, observability, and Terraform IaC.',
      trackIds: [awsTrack.id],
    },
  ];

  const createdUsers: Record<string, any> = {};
  for (const u of staffSpecs) {
    const user = await prisma.user.create({
      data: {
        name: u.name,
        email: u.email,
        passwordHash,
        role: u.role,
        designation: u.designation,
        status: u.status,
        isDemo: true,
        settings: {
          emailReminders: true,
          newSessionAlerts: true,
          soundEnabled: true,
          defaultLanding: '/dashboard',
          timeFormat: '12h',
        },
        profile: {
          create: {
            phone: u.phone,
            address: u.address,
            qualification: u.qualification,
            skills: u.skills,
            bio: u.bio,
            workingElsewhere: 'No',
            emergencyContact: '',
            joiningDate: u.joiningDate,
            documents: [],
          },
        },
        tracks: {
          create: u.trackIds.map((trackId) => ({ trackId })),
        },
      },
    });
    createdUsers[u.email] = user;
  }

  // 3. Courses (one per track), Modules & Topics
  const pythonCourse = await prisma.course.create({
    data: {
      trackId: pyTrack.id,
      title: 'Python Programming with AI',
      shortName: 'Python with AI',
      description: '2-hour live course covering Python fundamentals, AI tools, and automation.',
      durationHours: 2,
      isDemo: true,
      modules: {
        create: [
          {
            title: 'Python fundamentals and syntax',
            order: 1,
            isDemo: true,
            topics: {
              create: [
                { title: 'Variables and data types', durationMinutes: 20, order: 1, isDemo: true },
                { title: 'Loops and functions', durationMinutes: 15, order: 2, isDemo: true },
                { title: 'Lists, dictionaries and comprehensions', durationMinutes: 30, order: 3, isDemo: true },
              ],
            },
          },
          {
            title: 'AI concepts and modern tools',
            order: 2,
            isDemo: true,
            topics: {
              create: [
                { title: 'Prompt engineering and LLM APIs', durationMinutes: 35, order: 1, isDemo: true },
                { title: 'Automating workflows with Python', durationMinutes: 40, order: 2, isDemo: true },
              ],
            },
          },
        ],
      },
    },
    include: { modules: { include: { topics: { orderBy: { order: 'asc' } } }, orderBy: { order: 'asc' } } },
  });

  const webCourse = await prisma.course.create({
    data: {
      trackId: webTrack.id,
      title: 'Practical Web Development with Real Projects and AI',
      shortName: 'Practical Web Dev',
      description: '2-hour live course building React, TypeScript, Express, and MySQL apps.',
      durationHours: 2,
      isDemo: true,
      modules: {
        create: [
          {
            title: 'Modern UI & Responsive Layouts',
            order: 1,
            isDemo: true,
            topics: {
              create: [
                { title: 'Semantic HTML and Tailwind CSS systems', durationMinutes: 30, order: 1, isDemo: true },
                { title: 'Flexbox, Grid and mobile-first breakpoints', durationMinutes: 30, order: 2, isDemo: true },
              ],
            },
          },
          {
            title: 'React, TypeScript & Backend APIs',
            order: 2,
            isDemo: true,
            topics: {
              create: [
                { title: 'Components, hooks and Zod validation', durationMinutes: 35, order: 1, isDemo: true },
                { title: 'Express REST APIs with MySQL & Prisma', durationMinutes: 40, order: 2, isDemo: true },
              ],
            },
          },
        ],
      },
    },
    include: { modules: { include: { topics: { orderBy: { order: 'asc' } } }, orderBy: { order: 'asc' } } },
  });

  const awsCourse = await prisma.course.create({
    data: {
      trackId: awsTrack.id,
      title: 'AWS Cloud Computing with DevOps',
      shortName: 'AWS and DevOps',
      description: '2-hour live course on AWS infrastructure, Docker, and CI/CD.',
      durationHours: 2,
      isDemo: true,
      modules: {
        create: [
          {
            title: 'AWS Core Cloud Foundations',
            order: 1,
            isDemo: true,
            topics: {
              create: [
                { title: 'IAM roles, EC2 instances and VPC networking', durationMinutes: 35, order: 1, isDemo: true },
                { title: 'S3 storage, CloudFront and Route 53', durationMinutes: 25, order: 2, isDemo: true },
              ],
            },
          },
          {
            title: 'Containers & CI/CD Automation',
            order: 2,
            isDemo: true,
            topics: {
              create: [
                { title: 'Dockerizing apps & GitHub Actions pipelines', durationMinutes: 40, order: 1, isDemo: true },
                { title: 'Terraform fundamentals on AWS', durationMinutes: 35, order: 2, isDemo: true },
              ],
            },
          },
        ],
      },
    },
    include: { modules: { include: { topics: { orderBy: { order: 'asc' } } }, orderBy: { order: 'asc' } } },
  });

  // 4. Batches in 3 non-overlapping IST slots (15:00-17:00, 17:30-19:30, 20:00-22:00)
  const now = new Date();
  const rahul = createdUsers['rahul@demo.local'];
  const sneha = createdUsers['sneha@demo.local'];
  const amit = createdUsers['amit@demo.local'];
  const priyanka = createdUsers['priyanka@demo.local'];
  const meera = createdUsers['meera@demo.local'];

  const pythonBatch = await prisma.batch.create({
    data: {
      name: 'Python with AI – Batch A',
      courseId: pythonCourse.id,
      trainerId: rahul.id,
      provider: ClassProvider.ZOOM,
      classLink: 'https://zoom.us/j/demo-python-a',
      studentsCount: 4,
      startDate: normalizeToIstDayUtc(addDays(now, -14)),
      endDate: normalizeToIstDayUtc(addDays(now, 30)),
      status: BatchStatus.ACTIVE,
      isDemo: true,
      schedules: {
        create: [1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
          dayOfWeek,
          startTime: '15:00',
          endTime: '17:00',
        })),
      },
      trainerHistory: {
        create: { trainerId: rahul.id, assignedAt: normalizeToIstDayUtc(addDays(now, -14)) },
      },
    },
  });

  const webBatch = await prisma.batch.create({
    data: {
      name: 'Practical Web Dev – Batch A',
      courseId: webCourse.id,
      trainerId: sneha.id,
      provider: ClassProvider.ZOOM,
      classLink: 'https://zoom.us/j/demo-web-a',
      studentsCount: 3,
      startDate: normalizeToIstDayUtc(addDays(now, -10)),
      endDate: normalizeToIstDayUtc(addDays(now, 35)),
      status: BatchStatus.ACTIVE,
      isDemo: true,
      schedules: {
        create: [1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
          dayOfWeek,
          startTime: '17:30',
          endTime: '19:30',
        })),
      },
      trainerHistory: {
        create: { trainerId: sneha.id, assignedAt: normalizeToIstDayUtc(addDays(now, -10)) },
      },
    },
  });

  const awsBatch = await prisma.batch.create({
    data: {
      name: 'AWS and DevOps – Batch A',
      courseId: awsCourse.id,
      trainerId: amit.id,
      provider: ClassProvider.ZOOM,
      classLink: 'https://zoom.us/j/demo-aws-a',
      studentsCount: 3,
      startDate: normalizeToIstDayUtc(addDays(now, -7)),
      endDate: normalizeToIstDayUtc(addDays(now, 40)),
      status: BatchStatus.ACTIVE,
      isDemo: true,
      schedules: {
        create: [1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
          dayOfWeek,
          startTime: '20:00',
          endTime: '22:00',
        })),
      },
      trainerHistory: {
        create: { trainerId: amit.id, assignedAt: normalizeToIstDayUtc(addDays(now, -7)) },
      },
    },
  });

  // Generate 14 days of non-overlapping ScheduledClass rows for each batch
  await prisma.$transaction(async (tx) => {
    await generateBatchScheduledClasses(tx, pythonBatch.id, { horizonDays: 14, enforceConflict: true });
    await generateBatchScheduledClasses(tx, webBatch.id, { horizonDays: 14, enforceConflict: true });
    await generateBatchScheduledClasses(tx, awsBatch.id, { horizonDays: 14, enforceConflict: true });
  });

  // 5. 10 Demo Students (including Pranit)
  const studentSpecs = [
    { name: 'Pranit Kulkarni', email: 'pranit@demo.local', phone: '+91 9011001101', college: 'COEP Technological University', trackId: pyTrack.id, batchId: pythonBatch.id },
    { name: 'Riya Sharma', email: 'riya@demo.local', phone: '+91 9011001102', college: 'PICT Pune', trackId: pyTrack.id, batchId: pythonBatch.id },
    { name: 'Aarav Patel', email: 'aarav@demo.local', phone: '+91 9011001103', college: 'VIT Vellore', trackId: pyTrack.id, batchId: pythonBatch.id },
    { name: 'Tanvi Deshmukh', email: 'tanvi@demo.local', phone: '+91 9011001104', college: 'MIT WPU Pune', trackId: pyTrack.id, batchId: pythonBatch.id },
    { name: 'Omkar Joshi', email: 'omkar@demo.local', phone: '+91 9011001105', college: 'VJTI Mumbai', trackId: webTrack.id, batchId: webBatch.id },
    { name: 'Isha Nair', email: 'isha@demo.local', phone: '+91 9011001106', college: 'NIT Surathkal', trackId: webTrack.id, batchId: webBatch.id },
    { name: 'Kunal Verma', email: 'kunal@demo.local', phone: '+91 9011001107', college: 'DTU Delhi', trackId: webTrack.id, batchId: webBatch.id },
    { name: 'Diya Menon', email: 'diya@demo.local', phone: '+91 9011001108', college: 'PES University', trackId: awsTrack.id, batchId: awsBatch.id },
    { name: 'Harshvardhan Rao', email: 'harsh@demo.local', phone: '+91 9011001109', college: 'RVCE Bengaluru', trackId: awsTrack.id, batchId: awsBatch.id },
    { name: 'Nandini Iyer', email: 'nandini@demo.local', phone: '+91 9011001110', college: 'Anna University', trackId: awsTrack.id, batchId: awsBatch.id },
  ];

  const createdStudents: Record<string, any> = {};
  for (const s of studentSpecs) {
    const st = await prisma.user.create({
      data: {
        name: s.name,
        email: s.email,
        passwordHash,
        role: Role.STUDENT,
        designation: 'Student',
        status: UserStatus.ACTIVE,
        isDemo: true,
        settings: {
          emailReminders: true,
          newSessionAlerts: true,
          soundEnabled: true,
          defaultLanding: '/dashboard',
          timeFormat: '12h',
        },
        studentProfile: {
          create: {
            phone: s.phone,
            college: s.college,
            trackId: s.trackId,
            batchId: s.batchId,
            isDemo: true,
          },
        },
      },
    });
    createdStudents[s.email] = st;
  }

  // 6. Sessions (linked to past/today ScheduledClass where applicable)
  const { days } = getCurrentIstWeekBounds(now);
  const todayIst = formatInTimeZone(now, IST_TZ, 'yyyy-MM-dd');
  const todayIdx = Math.max(0, days.findIndex((d) => d.dateStr === todayIst));
  const yesterdayIdx = Math.max(0, todayIdx - 1);

  const pyTopic1 = pythonCourse.modules[0].topics[0];
  const pyTopic2 = pythonCourse.modules[0].topics[1];
  const webTopic1 = webCourse.modules[0].topics[0];
  const awsTopic1 = awsCourse.modules[0].topics[0];

  const sessionsSeed = [
    {
      batchId: pythonBatch.id,
      trainerId: rahul.id,
      dayDate: days[todayIdx].dayStartUtc,
      present: 4,
      topicId: pyTopic1.id,
      status: SessionStatus.SUBMITTED,
      notes: 'Variables, types, and live coding exercises completed with cohort.',
    },
    {
      batchId: webBatch.id,
      trainerId: sneha.id,
      dayDate: days[yesterdayIdx].dayStartUtc,
      present: 3,
      topicId: webTopic1.id,
      status: SessionStatus.VERIFIED,
      notes: 'Built responsive hero card and Tailwind token setup.',
    },
    {
      batchId: awsBatch.id,
      trainerId: amit.id,
      dayDate: days[yesterdayIdx].dayStartUtc,
      present: 3,
      topicId: awsTopic1.id,
      status: SessionStatus.VERIFIED,
      notes: 'IAM least-privilege roles and EC2 SSH setup walkthrough.',
    },
  ];

  // Dedup by batchId+dayDate if todayIdx === yesterdayIdx (Monday)
  const seenSessions = new Set<string>();
  for (const s of sessionsSeed) {
    const key = `${s.batchId}:${s.dayDate.toISOString()}`;
    if (seenSessions.has(key)) continue;
    seenSessions.add(key);

    // Ensure matching ScheduledClass exists for historical reference
    const dateStr = formatInTimeZone(s.dayDate, IST_TZ, 'yyyy-MM-dd');
    const win = resolveIstScheduleWindow(dateStr, '15:00', '17:00');
    let sc = await prisma.scheduledClass.findFirst({
      where: { batchId: s.batchId, date: s.dayDate },
    });
    if (!sc) {
      sc = await prisma.scheduledClass.create({
        data: {
          batchId: s.batchId,
          topicId: s.topicId,
          date: s.dayDate,
          startAt: win.startUtc,
          endAt: win.endUtc,
          status: ScheduledClassStatus.COMPLETED,
          isDemo: true,
        },
      });
    }

    const createdSession = await prisma.session.create({
      data: {
        batchId: s.batchId,
        trainerId: s.trainerId,
        scheduledClassId: sc.id,
        date: s.dayDate,
        studentsPresent: s.present,
        topicId: s.topicId,
        notes: s.notes,
        status: s.status,
        verifiedById: s.status === SessionStatus.VERIFIED ? priyanka.id : null,
        verifiedAt: s.status === SessionStatus.VERIFIED ? now : null,
        isDemo: true,
      },
    });

    await prisma.batchTopicProgress.upsert({
      where: { batchId_topicId: { batchId: s.batchId, topicId: s.topicId } },
      update: { coveredOn: s.dayDate, sessionId: createdSession.id },
      create: { batchId: s.batchId, topicId: s.topicId, coveredOn: s.dayDate, sessionId: createdSession.id },
    });
  }

  await prisma.batchTopicProgress.upsert({
    where: { batchId_topicId: { batchId: pythonBatch.id, topicId: pyTopic2.id } },
    update: {},
    create: { batchId: pythonBatch.id, topicId: pyTopic2.id, coveredOn: now },
  });

  // 7. Notices (pinned + track + all-students notices)
  await prisma.notice.createMany({
    data: [
      {
        title: 'Mid-module AI Mini-Project Check-in',
        message: 'Submit your Python automation script notebook before Friday 6:00 PM IST for mentor review.',
        audience: NoticeAudience.TRACK,
        trackId: pyTrack.id,
        priority: NoticePriority.IMPORTANT,
        pinned: true,
        createdById: rahul.id,
        isDemo: true,
      },
      {
        title: 'Saturday Doubt-Clearing Clinic',
        message: 'Extra 1-hour live Q&A open for all cohorts this Saturday at 11:00 AM IST.',
        audience: NoticeAudience.ALL_STUDENTS,
        priority: NoticePriority.NORMAL,
        pinned: false,
        createdById: meera.id,
        isDemo: true,
      },
      {
        title: 'Bring GitHub Repo Links for Review',
        message: 'Practical Web Dev Batch A students should keep their Tailwind layout repository ready before class.',
        audience: NoticeAudience.BATCH,
        batchId: webBatch.id,
        priority: NoticePriority.IMPORTANT,
        pinned: true,
        createdById: sneha.id,
        isDemo: true,
      },
    ],
  });

  // 8. Study Materials (sample private file + reference links)
  const uploadDir = path.resolve(process.cwd(), 'uploads');
  if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
  const sampleFileName = 'materials-demo-python-cheatsheet.pdf';
  fs.writeFileSync(
    path.join(uploadDir, sampleFileName),
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R/Resources<<>>>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF\n',
  );

  await prisma.studyMaterial.createMany({
    data: [
      {
        title: 'Python & Prompt Engineering Quick Reference (PDF)',
        description: 'Core syntax, list comprehensions, and OpenAI / Gemini SDK examples.',
        kind: MaterialKind.FILE,
        fileUrl: `/api/uploads/${sampleFileName}`,
        originalName: 'Python-AI-Cheatsheet.pdf',
        mimeType: 'application/pdf',
        fileSize: 380,
        trackId: pyTrack.id,
        batchId: pythonBatch.id,
        uploadedById: rahul.id,
        isDemo: true,
      },
      {
        title: 'Tailwind CSS v3 Dark Theme Design Tokens',
        description: 'Official utility cheat-sheet and accessible focus ring patterns.',
        kind: MaterialKind.LINK,
        externalUrl: 'https://tailwindcss.com/docs',
        trackId: webTrack.id,
        batchId: webBatch.id,
        uploadedById: sneha.id,
        isDemo: true,
      },
      {
        title: 'AWS VPC & IAM Architecture Guide',
        description: 'Step-by-step reference lab for IAM roles and EC2 security groups.',
        kind: MaterialKind.LINK,
        externalUrl: 'https://docs.aws.amazon.com/vpc/',
        trackId: awsTrack.id,
        batchId: awsBatch.id,
        uploadedById: amit.id,
        isDemo: true,
      },
    ],
  });

  // 9. Notifications (Admins, Trainers, and Student Pranit)
  const pranit = createdStudents['pranit@demo.local'];
  await prisma.notification.createMany({
    data: [
      {
        userId: priyanka.id,
        type: NotificationType.SESSION_ADDED,
        title: 'New session',
        message: 'Rahul Patil (AI Lead Trainer) added a session (4 present)',
        link: '/sessions',
        isDemo: true,
        createdAt: new Date(now.getTime() - 2 * 60 * 1000),
      },
      {
        userId: priyanka.id,
        type: NotificationType.EMPLOYEE_ADDED,
        title: 'Employee added',
        message: 'Vikram Sharma (Operations Director) added Sneha Joshi (Web Development Trainer)',
        link: '/trainers',
        isDemo: true,
        createdAt: new Date(now.getTime() - 60 * 60 * 1000),
      },
      {
        userId: rahul.id,
        type: NotificationType.CLASS_REMINDER_30MIN,
        title: 'Reminder · 30 min',
        message: 'Python Programming with AI (Python with AI – Batch A) starts at 3:00 PM IST',
        link: `/batches/${pythonBatch.id}`,
        isDemo: true,
        createdAt: new Date(now.getTime() - 15 * 60 * 1000),
      },
      {
        userId: pranit.id,
        type: NotificationType.NOTICE_POSTED,
        title: 'Important notice',
        message: 'Mid-module AI Mini-Project Check-in — posted by Rahul Patil (AI Lead Trainer)',
        link: '/notices',
        isDemo: true,
        createdAt: new Date(now.getTime() - 5 * 60 * 1000),
      },
    ],
  });

  console.log('MySQL seed completed! Demo password for all @demo.local accounts:', DEMO_PASSWORD);
}

main()
  .catch((e) => {
    console.error('Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
