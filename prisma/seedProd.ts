import 'dotenv/config';
import bcrypt from 'bcrypt';
import { PrismaClient, Role, UserStatus } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const adminEmail = (process.env.FIRST_ADMIN_EMAIL || '').trim().toLowerCase();
  const adminPassword = process.env.FIRST_ADMIN_PASSWORD || '';
  const adminName = (process.env.FIRST_ADMIN_NAME || 'Academy Admin').trim();
  const adminDesignation = (process.env.FIRST_ADMIN_DESIGNATION || 'Academic Admin').trim();

  if (!adminEmail || !adminPassword || adminPassword.length < 10) {
    throw new Error(
      'Set FIRST_ADMIN_EMAIL and FIRST_ADMIN_PASSWORD (min 10 chars) before running seed:prod.',
    );
  }

  await prisma.portalSetting.upsert({
    where: { id: 'singleton' },
    update: {},
    create: {
      id: 'singleton',
      allowParallelClasses: false,
      studentsCanSeeJoinLink: false,
    },
  });

  const coreTracks = [
    {
      name: 'Python & AI',
      slug: 'python-ai',
      description: 'Python Programming, Automation & Applied AI',
    },
    {
      name: 'Web Development',
      slug: 'web-development',
      description: 'HTML, CSS, Tailwind, JavaScript & React',
    },
    {
      name: 'Cloud & DevOps',
      slug: 'cloud-devops',
      description: 'AWS, Docker, Kubernetes & CI/CD',
    },
  ];

  for (const t of coreTracks) {
    await prisma.track.upsert({
      where: { slug: t.slug },
      update: {},
      create: { ...t, isDemo: false },
    });
  }

  const existing = await prisma.user.findUnique({ where: { email: adminEmail } });
  if (!existing) {
    const passwordHash = await bcrypt.hash(adminPassword, 12);
    await prisma.user.create({
      data: {
        name: adminName,
        email: adminEmail,
        role: Role.ADMIN,
        designation: adminDesignation,
        status: UserStatus.ACTIVE,
        passwordHash,
        isDemo: false,
        profile: {
          create: {
            joiningDate: new Date(),
            documents: [],
          },
        },
      },
    });
    console.log(`Production admin created: ${adminEmail}`);
  } else {
    console.log(`Production admin already exists: ${adminEmail}`);
  }
}

main()
  .catch((err) => {
    console.error('Production seed failed:', err.message);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

