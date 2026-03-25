import Bull from 'bull';
import nodemailer from 'nodemailer';
import { config } from '../config';
import { prisma } from '../config/prisma';
import { renderTemplate, TemplateName } from './emailTemplates';

export interface EmailJobData {
  emailLogId: string;
  tenantId: string;
  recipient: string;
  template: TemplateName;
  templateVars: Record<string, unknown>;
}

let transporter: nodemailer.Transporter | null = null;

async function getTransporter(): Promise<nodemailer.Transporter> {
  if (transporter) return transporter;

  if (config.SMTP_USER && config.SMTP_PASS) {
    transporter = nodemailer.createTransport({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: false,
      auth: {
        user: config.SMTP_USER,
        pass: config.SMTP_PASS,
      },
    });
  } else {
    // Auto-create Ethereal test account
    const testAccount = await nodemailer.createTestAccount();
    console.log('📧 Ethereal test account created:', testAccount.user);

    transporter = nodemailer.createTransport({
      host: 'smtp.ethereal.email',
      port: 587,
      secure: false,
      auth: {
        user: testAccount.user,
        pass: testAccount.pass,
      },
    });
  }

  return transporter;
}

let emailQueue: Bull.Queue<EmailJobData> | null = null;

export function getEmailQueue(): Bull.Queue<EmailJobData> {
  if (!emailQueue) {
    emailQueue = new Bull<EmailJobData>('email', config.REDIS_URL, {
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 2000, // 2s, 4s, 8s
        },
        removeOnComplete: 100, // keep last 100 completed
        removeOnFail: false,   // keep failed for dead letter inspection
      },
    });

    registerEmailWorker(emailQueue);
  }

  return emailQueue;
}

function registerEmailWorker(queue: Bull.Queue<EmailJobData>): void {
  queue.process(async (job) => {
    const { emailLogId, recipient, template, templateVars } = job.data;

    // Update attempt count
    await prisma.emailLog.update({
      where: { id: emailLogId },
      data: {
        attemptCount: { increment: 1 },
        status: 'PENDING',
      },
    });

    try {
      const rendered = renderTemplate(template, templateVars as unknown as Parameters<typeof renderTemplate>[1]);
      const smtp = await getTransporter();

      const info = await smtp.sendMail({
        from: config.EMAIL_FROM,
        to: recipient,
        subject: rendered.subject,
        text: rendered.body,
      });

      const previewUrl = nodemailer.getTestMessageUrl(info) || undefined;

      if (previewUrl) {
        console.log(`📧 Preview URL: ${previewUrl}`);
      }

      // Mark as sent
      await prisma.emailLog.update({
        where: { id: emailLogId },
        data: {
          status: 'SENT',
          previewUrl: previewUrl || null,
          lastError: null,
        },
      });

      return { previewUrl };
    } catch (err) {
      const error = err as Error;
      // Update error (will retry due to Bull config)
      await prisma.emailLog.update({
        where: { id: emailLogId },
        data: { lastError: error.message },
      });
      throw err; // Re-throw so Bull handles retry
    }
  });

  // Handle permanently failed jobs (after max retries) -> Dead Letter Queue
  queue.on('failed', async (job, err) => {
    if (job.attemptsMade >= (job.opts.attempts ?? 3)) {
      console.error(`💀 Email job ${job.id} moved to DLQ after ${job.attemptsMade} attempts:`, err.message);

      await prisma.emailLog.update({
        where: { id: job.data.emailLogId },
        data: {
          status: 'DEAD_LETTERED',
          lastError: err.message,
        },
      });
    }
  });

  queue.on('completed', (job) => {
    console.log(`✅ Email job ${job.id} completed`);
  });

  queue.on('error', (err) => {
    console.error('Email queue error:', err);
  });
}

export async function enqueueEmail(data: Omit<EmailJobData, 'emailLogId'> & { jobId?: string }): Promise<string> {
  const queue = getEmailQueue();

  // Create delivery log entry
  const emailLog = await prisma.emailLog.create({
    data: {
      tenantId: data.tenantId,
      recipient: data.recipient,
      template: data.template,
      status: 'PENDING',
    },
  });

  const job = await queue.add(
    { ...data, emailLogId: emailLog.id },
    { jobId: data.jobId }
  );

  // Store job ID reference
  await prisma.emailLog.update({
    where: { id: emailLog.id },
    data: { jobId: String(job.id) },
  });

  return emailLog.id;
}

export async function getQueueStats(): Promise<{
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
}> {
  const queue = getEmailQueue();
  const [waiting, active, completed, failed, delayed] = await Promise.all([
    queue.getWaitingCount(),
    queue.getActiveCount(),
    queue.getCompletedCount(),
    queue.getFailedCount(),
    queue.getDelayedCount(),
  ]);

  return { waiting, active, completed, failed, delayed };
}
