import 'dotenv/config';
import { sendWelcomeSetPasswordEmail } from '../src/utils/mailer.js';
import { logger } from '../src/utils/logger.js';

async function main() {
  const recipient = process.env.TEST_EMAIL_TO || 'admin@themasteracademy.com';
  const result = await sendWelcomeSetPasswordEmail({
    to: recipient,
    name: 'Test Recipient',
    roleLabel: 'Trainer',
    token: 'test-token-not-for-auth',
  });
  logger.info(
    {
      recipient,
      provider: process.env.RESEND_API_KEY
        ? 'resend'
        : process.env.SMTP_HOST
          ? 'smtp'
          : 'json-preview',
      ok: Boolean(result),
    },
    'Welcome email test completed',
  );
  process.exit(0);
}

main().catch((err) => {
  logger.error({ err }, 'Welcome email test failed');
  process.exit(1);
});

