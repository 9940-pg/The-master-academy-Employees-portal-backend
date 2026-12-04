import nodemailer from 'nodemailer';
import { prisma } from '../lib/prisma.js';
import { formatIst } from './time.js';
import { logger } from './logger.js';

const FRONTEND_URL = (process.env.FRONTEND_URL || 'http://localhost:5173').split(',')[0].trim();
const SMTP_FROM =
  process.env.SMTP_FROM || '"The Master Academy" <no-reply@themasteracademy.com>';
const EMAIL_DAILY_LIMIT = Number(process.env.EMAIL_DAILY_LIMIT || 100);

function createTransporter() {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (host && user && pass) {
    return nodemailer.createTransport({
      host,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user, pass },
    });
  }

  return nodemailer.createTransport({ jsonTransport: true });
}

const transporter = createTransporter();

function wrapEmailHtml(bodyHtml: string): string {
  return `
    <div style="font-family: 'Inter', 'Space Grotesk', Arial, sans-serif; background:#0e0b1a; color:#f3f0ff; padding:32px; border-radius:16px;">
      <div style="margin-bottom:20px;">
        <img src="${FRONTEND_URL}/logo.png" alt="The Master Academy" height="40" style="display:block; height:40px; width:auto;" />
      </div>
      ${bodyHtml}
    </div>
  `;
}

export async function sendMail(options: {
  to: string;
  subject: string;
  html: string;
  text: string;
}) {
  const dateKey = formatIst(new Date(), 'yyyy-MM-dd');
  try {
    const sentToday = await prisma.emailDispatchLog
      .count({ where: { dateKey, status: 'SENT' } })
      .catch(() => 0);

    if (sentToday >= EMAIL_DAILY_LIMIT && (process.env.RESEND_API_KEY || process.env.SMTP_HOST)) {
      await prisma.emailDispatchLog
        .create({ data: { dateKey, recipient: options.to, subject: options.subject, status: 'SKIPPED_CAP' } })
        .catch(() => {});
      logger.warn({ to: options.to, subject: options.subject, sentToday, limit: EMAIL_DAILY_LIMIT }, 'Email daily cap reached; relying on in-app notification.');
      return null;
    }

    if (process.env.RESEND_API_KEY) {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: SMTP_FROM,
          to: [options.to],
          subject: options.subject,
          html: options.html,
          text: options.text,
        }),
      });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        throw new Error(`Resend HTTP ${resp.status}: ${errBody}`);
      }
      await prisma.emailDispatchLog
        .create({ data: { dateKey, recipient: options.to, subject: options.subject, status: 'SENT' } })
        .catch(() => {});
      return await resp.json();
    }

    const info = await transporter.sendMail({
      from: SMTP_FROM,
      to: options.to,
      subject: options.subject,
      html: options.html,
      text: options.text,
    });

    const hasSmtp = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
    await prisma.emailDispatchLog
      .create({
        data: {
          dateKey,
          recipient: options.to,
          subject: options.subject,
          status: hasSmtp ? 'SENT' : 'PREVIEW',
        },
      })
      .catch(() => {});

    if (!hasSmtp) {
      logger.debug({ to: options.to, subject: options.subject }, 'Email fallback preview generated');
    }
    return info;
  } catch (err) {
    await prisma.emailDispatchLog
      .create({ data: { dateKey, recipient: options.to, subject: options.subject, status: 'FAILED' } })
      .catch(() => {});
    logger.error({ err, to: options.to, subject: options.subject }, 'Failed to send email');
    return null;
  }
}

export async function sendWelcomeSetPasswordEmail(params: {
  to: string;
  name: string;
  roleLabel: string;
  token: string;
}) {
  const firstName = params.name.split(' ')[0];
  const link = `${FRONTEND_URL}/set-password?token=${encodeURIComponent(params.token)}`;
  const subject = `Welcome to The Master Academy, ${firstName}`;
  const html = wrapEmailHtml(`
    <h2 style="margin:0 0 12px; font-family:'Space Grotesk', Arial, sans-serif; color:#f3f0ff;">Welcome to The Master Academy, ${firstName}</h2>
    <p style="color:#a49ec0; line-height:1.6;">
      Your ${params.roleLabel.toLowerCase()} account is ready. Set your password to log in and view your portal.
    </p>
    <div style="margin:24px 0;">
      <a href="${link}" style="display:inline-block; background:linear-gradient(90deg,#8749df,#a542d7); color:#ffffff; text-decoration:none; font-weight:700; padding:12px 28px; border-radius:9999px;">
        Set password &rarr;
      </a>
    </div>
    <p style="color:#a49ec0; font-size:12px;">Or copy this link: ${link}</p>
  `);
  const text = `Welcome to The Master Academy, ${firstName}\nYour ${params.roleLabel.toLowerCase()} account is ready. Set your password here: ${link}`;
  return sendMail({ to: params.to, subject, html, text });
}

export async function sendForgotPasswordEmail(params: {
  to: string;
  name: string;
  token: string;
}) {
  const link = `${FRONTEND_URL}/set-password?token=${encodeURIComponent(params.token)}&mode=reset`;
  const subject = 'Reset your Master Academy Portal password';
  const html = wrapEmailHtml(`
    <h2 style="margin:0 0 12px; font-family:'Space Grotesk', Arial, sans-serif; color:#f3f0ff;">Password reset request</h2>
    <p style="color:#a49ec0; line-height:1.6;">Hi ${params.name}, click the button below to set a new password for your account. This link expires in 1 hour.</p>
    <div style="margin:24px 0;">
      <a href="${link}" style="display:inline-block; background:linear-gradient(90deg,#8749df,#a542d7); color:#ffffff; text-decoration:none; font-weight:700; padding:12px 28px; border-radius:9999px;">
        Reset password &rarr;
      </a>
    </div>
    <p style="color:#a49ec0; font-size:12px;">Link: ${link}</p>
  `);
  const text = `Hi ${params.name}, reset your password using this link (valid for 1 hour): ${link}`;
  return sendMail({ to: params.to, subject, html, text });
}

export async function sendClassReminderEmail(params: {
  to: string;
  trainerLabel: string;
  courseTitle: string;
  batchName: string;
  dateIst: string;
  timeRangeIst: string;
  topicTitle: string;
  studentsCount: number;
  joinUrl: string;
  minutesBefore: 30 | 5 | 0;
}) {
  const lead =
    params.minutesBefore === 0
      ? 'Starting now'
      : `Reminder · ${params.minutesBefore} min`;
  const subject =
    params.minutesBefore === 0
      ? `Starting now: ${params.batchName} (${params.timeRangeIst})`
      : `Reminder (${params.minutesBefore} min): ${params.batchName} at ${params.timeRangeIst}`;

  const html = wrapEmailHtml(`
    <p style="margin:0 0 6px; color:#a49ec0; font-size:13px;">${lead}</p>
    <h2 style="margin:0 0 16px; font-family:'Space Grotesk', Arial, sans-serif; color:#f3f0ff;">Today's class: ${params.batchName}</h2>
    <p style="margin:4px 0; color:#c4b5fd;"><strong>Course:</strong> ${params.courseTitle}</p>
    <p style="margin:4px 0; color:#a49ec0;">Trainer: ${params.trainerLabel}</p>
    <p style="margin:4px 0; color:#a49ec0;">Date: ${params.dateIst}</p>
    <p style="margin:4px 0; color:#a49ec0;">Time: ${params.timeRangeIst}</p>
    <p style="margin:4px 0; color:#a49ec0;">Topic: ${params.topicTitle}</p>
    <p style="margin:4px 0 20px; color:#a49ec0;">Students enrolled: ${params.studentsCount}</p>
    <a href="${params.joinUrl}" style="display:inline-block; background:linear-gradient(90deg,#8749df,#a542d7); color:#ffffff; text-decoration:none; font-weight:700; padding:12px 28px; border-radius:9999px;">
      Join Class &rarr;
    </a>
  `);

  const text = `${lead}: ${params.batchName}\nCourse: ${params.courseTitle}\nTrainer: ${params.trainerLabel}\nDate: ${params.dateIst}\nTime: ${params.timeRangeIst}\nTopic: ${params.topicTitle}\nJoin Class: ${params.joinUrl}`;

  return sendMail({ to: params.to, subject, html, text });
}

export async function sendClassChangedEmail(params: {
  to: string;
  recipientName: string;
  kind: 'CANCELLED' | 'RESCHEDULED';
  courseTitle: string;
  batchName: string;
  dateIst: string;
  timeRangeIst: string;
  oldTimeIst?: string;
  reason?: string | null;
  actorLabel: string;
}) {
  const isCancel = params.kind === 'CANCELLED';
  const subject = isCancel
    ? `Class cancelled: ${params.batchName} (${params.dateIst})`
    : `Class rescheduled: ${params.batchName} (${params.dateIst})`;

  const html = wrapEmailHtml(`
    <h2 style="margin:0 0 12px; font-family:'Space Grotesk', Arial, sans-serif; color:#f3f0ff;">
      ${isCancel ? 'Class Cancelled' : 'Class Rescheduled'}
    </h2>
    <p style="color:#a49ec0;">Hi ${params.recipientName},</p>
    <p style="margin:6px 0; color:#c4b5fd;"><strong>${params.courseTitle} — ${params.batchName}</strong></p>
    ${params.oldTimeIst ? `<p style="margin:4px 0; color:#a49ec0;">Previous slot: ${params.oldTimeIst}</p>` : ''}
    <p style="margin:4px 0; color:#f3f0ff;">${isCancel ? 'Scheduled slot' : 'New slot'}: ${params.dateIst} · ${params.timeRangeIst}</p>
    ${params.reason ? `<p style="margin:8px 0; color:#a49ec0;">Reason: ${params.reason}</p>` : ''}
    <p style="margin:8px 0 0; color:#a49ec0; font-size:12px;">Updated by ${params.actorLabel}</p>
  `);

  const text = `${subject}\n${params.courseTitle} - ${params.batchName}\n${params.oldTimeIst ? `Previous: ${params.oldTimeIst}\n` : ''}${isCancel ? 'Slot' : 'New slot'}: ${params.dateIst} ${params.timeRangeIst}\n${params.reason ? `Reason: ${params.reason}\n` : ''}Updated by ${params.actorLabel}`;
  return sendMail({ to: params.to, subject, html, text });
}

export async function sendNoticePostedEmail(params: {
  to: string;
  studentName: string;
  title: string;
  message: string;
  authorLabel: string;
  priority: string;
}) {
  const subject = `[Notice] ${params.title}`;
  const html = wrapEmailHtml(`
    <h2 style="margin:0 0 10px; font-family:'Space Grotesk', Arial, sans-serif; color:#f3f0ff;">${params.title}</h2>
    <p style="margin:0 0 12px; color:#c4b5fd; font-size:12px;">Priority: ${params.priority} · Posted by ${params.authorLabel}</p>
    <p style="color:#f3f0ff; line-height:1.6;">${params.message}</p>
  `);
  const text = `Hi ${params.studentName},\n\n${params.title} (${params.priority})\nPosted by ${params.authorLabel}\n\n${params.message}`;
  return sendMail({ to: params.to, subject, html, text });
}
