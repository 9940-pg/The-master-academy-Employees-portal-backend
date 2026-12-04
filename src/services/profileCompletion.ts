import { EmployeeProfile } from '@prisma/client';

export function computeProfileCompletion(profile?: EmployeeProfile | null): number {
  if (!profile) return 10;
  const docs = Array.isArray(profile.documents) ? profile.documents : [];
  const checks = [
    Boolean(profile.phone?.trim()),
    Boolean(profile.address?.trim()),
    Boolean(profile.qualification?.trim()),
    Boolean(profile.skills?.trim()),
    Boolean(profile.workingElsewhere?.trim()),
    Boolean(profile.emergencyContact?.trim()),
    docs.length > 0,
  ];
  // Base 10% for name/email/joining date set by admin + up to 90% from 7 trainer fields
  const completed = checks.filter(Boolean).length;
  return Math.round(10 + (completed / checks.length) * 90);
}

