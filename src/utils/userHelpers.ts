import { z } from 'zod';
import { EmployeeProfile, Role, StudentProfile, Track, User, UserTrack } from '@prisma/client';
import { computeProfileCompletion } from '../services/profileCompletion.js';

export interface UserSettings {
  emailReminders: boolean;
  newSessionAlerts: boolean;
  soundEnabled: boolean;
  defaultLanding: string;
  timeFormat: '12h' | '24h';
}

export const DEFAULT_USER_SETTINGS: UserSettings = {
  emailReminders: true,
  newSessionAlerts: true,
  soundEnabled: true,
  defaultLanding: '/dashboard',
  timeFormat: '12h',
};

export function normalizeSettings(raw: unknown): UserSettings {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    emailReminders: typeof obj.emailReminders === 'boolean' ? obj.emailReminders : true,
    newSessionAlerts: typeof obj.newSessionAlerts === 'boolean' ? obj.newSessionAlerts : true,
    soundEnabled: typeof obj.soundEnabled === 'boolean' ? obj.soundEnabled : true,
    defaultLanding:
      typeof obj.defaultLanding === 'string' && obj.defaultLanding.startsWith('/')
        ? obj.defaultLanding
        : '/dashboard',
    timeFormat: obj.timeFormat === '24h' ? '24h' : '12h',
  };
}

export function formatRoleLabel(role: Role): string {
  switch (role) {
    case Role.ADMIN:
      return 'Admin';
    case Role.EMPLOYEE:
      return 'Staff';
    case Role.MAIN_TRAINER:
      return 'Main Trainer';
    case Role.TRAINER:
      return 'Trainer';
    case Role.STUDENT:
      return 'Student';
  }
}

export function formatPersonLabel(person?: {
  name?: string | null;
  designation?: string | null;
  role?: Role | string | null;
  deletedAt?: Date | string | null;
} | null): string {
  if (!person || !person.name) return 'Unknown User';
  if (person.deletedAt) {
    return `${person.name} (deleted)`;
  }
  const roleFallback = person.role ? formatRoleLabel(person.role as Role) : 'Staff';
  const label = person.designation?.trim() || roleFallback;
  return `${person.name} (${label})`;
}

export const strongPasswordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password is too long')
  .regex(/[A-Z]/, 'Password must include at least one uppercase letter')
  .regex(/[a-z]/, 'Password must include at least one lowercase letter')
  .regex(/[0-9]/, 'Password must include at least one number')
  .regex(/[^A-Za-z0-9]/, 'Password must include at least one special character');

type HydratedUser = User & {
  profile?: EmployeeProfile | null;
  studentProfile?: StudentProfile | null;
  tracks?: Array<UserTrack & { track: Track }>;
};

export function serializeAuthUser(user: HydratedUser) {
  const tracks = (user.tracks || []).map((ut) => ({
    id: ut.track.id,
    name: ut.track.name,
    slug: ut.track.slug,
  }));
  const designation = user.designation?.trim() || formatRoleLabel(user.role);

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    designation,
    roleLabel: designation,
    displayName: formatPersonLabel(user),
    status: user.status,
    isDemo: user.isDemo,
    photoUrl: user.profile?.photoUrl ?? user.studentProfile?.photoUrl ?? null,
    bio: user.profile?.bio ?? null,
    tracks,
    trackId: user.studentProfile?.trackId ?? tracks[0]?.id ?? null,
    batchId: user.studentProfile?.batchId ?? null,
    profileCompletion:
      user.role === Role.STUDENT ? 100 : computeProfileCompletion(user.profile),
    settings: normalizeSettings(user.settings),
  };
}
