import Agenda from 'agenda';
import mongoose from 'mongoose';
import MailerSchedule from '../models/MailerSchedule.js';
import MailerHistory from '../models/MailerHistory.js';
import ActivityLog from '../models/ActivityLog.js';
import User from '../models/User.js';
import { sendEmailsSequential } from './mailerService.js';
import { sendBirthdayEmails } from './birthdayEmail.js';
import NotificationSchedule from '../models/NotificationSchedule.js';
import NotificationHistory from '../models/NotificationHistory.js';
import { sendNotificationPayload } from './notificationService.js';

let agendaInstance = null;

const computeStatus = (totalRecipients, failedCount) => {
  if (failedCount === 0) {
    return 'completed';
  }
  return 'failed';
};

const updateHistoryAfterSend = async ({
  history,
  failedRecipients
}) => {
  history.failedRecipients = failedRecipients;
  history.completedAt = new Date();
  history.status = computeStatus(history.totalRecipients, failedRecipients.length);
  await history.save();
};

const updateScheduleAfterSend = async ({
  schedule,
  failedRecipients
}) => {
  schedule.failedRecipients = failedRecipients;
  schedule.completedAt = new Date();
  schedule.status = computeStatus(schedule.totalRecipients, failedRecipients.length);
  await schedule.save();
};

const logScheduledEmailActivity = async ({ schedule, action, description, status }) => {
  try {
    const user = await User.findOne({ registerId: schedule.senderRegisterId })
      .select('name')
      .lean();

    await ActivityLog.create({
      action,
      entityType: 'Mailer',
      entityId: schedule._id.toString(),
      registerId: schedule.senderRegisterId,
      userName: user?.name || 'NA',
      changes: {
        before: null,
        after: {
          subject: schedule.subject,
          scheduledAt: schedule.scheduledAt,
          status,
          totalRecipients: schedule.totalRecipients
        }
      },
      description
    });
  } catch (error) {
    console.error('Failed to log scheduled email activity:', error.message);
  }
};

const defineJobs = (agenda) => {
  agenda.define('send-immediate-email', { concurrency: 1, lockLifetime: 60 * 60 * 1000 }, async (job) => {
    const { historyId } = job.attrs.data || {};
    if (!historyId) return;

    const history = await MailerHistory.findById(historyId);
    if (!history || history.status === 'completed') return;

    history.sentAt = history.sentAt || new Date();
    history.status = 'pending';
    await history.save();

    const { failedRecipients } = await sendEmailsSequential({
      recipients: history.recipients,
      subject: history.subject,
      body: history.body,
      bodyFormat: history.bodyFormat,
      footer: history.footer
    });

    await updateHistoryAfterSend({ history, failedRecipients });
  });

  agenda.define('send-scheduled-email', { concurrency: 1, lockLifetime: 60 * 60 * 1000 }, async (job) => {
    const { scheduleId } = job.attrs.data || {};
    if (!scheduleId) return;

    const schedule = await MailerSchedule.findById(scheduleId);
    if (!schedule || schedule.status === 'completed') return;

    schedule.sendStartedAt = new Date();
    schedule.status = 'pending';
    await schedule.save();

    await logScheduledEmailActivity({
      schedule,
      action: 'UPDATE',
      status: 'pending',
      description: `Scheduled email sending started: ${schedule.subject}`
    });

    const { failedRecipients } = await sendEmailsSequential({
      recipients: schedule.recipients,
      subject: schedule.subject,
      body: schedule.body,
      bodyFormat: schedule.bodyFormat,
      footer: schedule.footer
    });

    const history = await MailerHistory.create({
      senderRegisterId: schedule.senderRegisterId,
      subject: schedule.subject,
      body: schedule.body,
      bodyFormat: schedule.bodyFormat,
      footer: schedule.footer,
      targetType: schedule.targetType,
      recipients: schedule.recipients,
      totalRecipients: schedule.totalRecipients,
      failedRecipients,
      sentAt: schedule.sendStartedAt,
      completedAt: new Date(),
      scheduleId: schedule._id,
      status: computeStatus(schedule.totalRecipients, failedRecipients.length),
      source: 'scheduled'
    });

    schedule.historyId = history._id;
    await updateScheduleAfterSend({ schedule, failedRecipients });

    await logScheduledEmailActivity({
      schedule,
      action: 'UPDATE',
      status: schedule.status,
      description: `Scheduled email sending completed: ${schedule.subject}`
    });
  });

  agenda.define('send-birthday-emails', { concurrency: 1, lockLifetime: 60 * 60 * 1000 }, async () => {
    await sendBirthdayEmails();
  });

  agenda.define('send-scheduled-notification', { concurrency: 1, lockLifetime: 60 * 60 * 1000 }, async (job) => {
    const { scheduleId } = job.attrs.data || {};
    if (!scheduleId) return;

    const schedule = await NotificationSchedule.findById(scheduleId);
    if (!schedule || schedule.status === 'completed') return;

    schedule.sendStartedAt = new Date();
    schedule.status = 'pending';
    await schedule.save();

    const recipients = schedule.recipients;
    await NotificationHistory.create({
      title: schedule.title,
      body: schedule.message,
      link: schedule.link || '',
      recipients,
      sentBy: schedule.createdBy,
      scheduleId: schedule._id,
      source: 'scheduled'
    });

    const { failedRecipients } = await sendNotificationPayload({
      title: schedule.title,
      body: schedule.message,
      link: schedule.link,
      target: schedule.target,
      registerId: schedule.registerId,
      recipientRegisterIds: recipients
    });

    schedule.totalRecipients = recipients.length;
    schedule.failedRecipients = failedRecipients;
    schedule.completedAt = new Date();
    schedule.status = failedRecipients.length ? 'failed' : 'completed';
    await schedule.save();
  });

  agenda.define('send-immediate-notification', { concurrency: 1, lockLifetime: 60 * 60 * 1000 }, async (job) => {
    const { historyId } = job.attrs.data || {};
    if (!historyId) return;

    const history = await NotificationHistory.findOneAndUpdate(
      { _id: historyId, status: 'pending' },
      { $set: { status: 'sending' } },
      { returnDocument: 'after' }
    );
    if (!history) return;

    try {
      const { failedRecipients } = await sendNotificationPayload({
        title: history.title,
        body: history.body,
        link: history.link,
        recipientRegisterIds: history.recipients
      });

      history.failedRecipients = failedRecipients;
      history.status = failedRecipients.length ? 'failed' : 'completed';
      await history.save();

      await ActivityLog.create({
        action: 'CREATE',
        entityType: 'Notification',
        entityId: history._id.toString(),
        registerId: history.sentBy,
        userName: history.sentBy,
        changes: {
          before: null,
          after: {
            title: history.title,
            body: history.body,
            link: history.link,
            recipientCount: history.recipients.length,
            failedCount: failedRecipients.length
          }
        },
        description: `Notification "${history.title}" sent to ${history.recipients.length} recipients by ${history.sentBy}`
      });
    } catch (error) {
      await NotificationHistory.updateOne(
        { _id: history._id },
        { $set: { status: 'failed' } }
      );
      throw error;
    }
  });
};

export const startAgenda = async () => {
  if (agendaInstance) return agendaInstance;

  agendaInstance = new Agenda({
    db: { address: process.env.MONGODB_URI, collection: 'agendaJobs' },
    processEvery: '5 minutes'
  });

  defineJobs(agendaInstance);

  await agendaInstance.start();
  await agendaInstance.every(
    '0 0 * * *',
    'send-birthday-emails',
    {},
    { timezone: 'Asia/Kolkata' }
  );

  try {
    await sendBirthdayEmails();
  } catch (error) {
    console.error('Birthday email catch-up failed during Agenda startup:', error.message);
  }

  return agendaInstance;
};

export const scheduleImmediateEmail = async (historyId) => {
  if (!agendaInstance) {
    throw new Error('Agenda is not started');
  }
  await agendaInstance.now('send-immediate-email', { historyId });
};

export const scheduleEmailAtExactTime = async (scheduleId, scheduledAt) => {
  if (!agendaInstance) {
    throw new Error('Agenda is not started');
  }
  await agendaInstance.schedule(scheduledAt, 'send-scheduled-email', { scheduleId });
};

export const cancelScheduledEmail = async (scheduleId) => {
  if (!agendaInstance) {
    throw new Error('Agenda is not started');
  }
  await agendaInstance.cancel({
    name: 'send-scheduled-email',
    'data.scheduleId': {
      $in: [
        scheduleId,
        ...(mongoose.Types.ObjectId.isValid(scheduleId)
          ? [new mongoose.Types.ObjectId(scheduleId)]
          : [])
      ]
    }
  });
};

export const scheduleNotificationAtExactTime = async (scheduleId, scheduledAt) => {
  if (!agendaInstance) {
    throw new Error('Agenda is not started');
  }
  await agendaInstance.schedule(scheduledAt, 'send-scheduled-notification', { scheduleId });
};

export const scheduleImmediateNotification = async (data) => {
  if (!agendaInstance) {
    throw new Error('Agenda is not started');
  }
  await agendaInstance.now('send-immediate-notification', data);
};

export const cancelScheduledNotification = async (scheduleId) => {
  if (!agendaInstance) {
    throw new Error('Agenda is not started');
  }
  await agendaInstance.cancel({
    name: 'send-scheduled-notification',
    'data.scheduleId': {
      $in: [
        scheduleId,
        ...(mongoose.Types.ObjectId.isValid(scheduleId)
          ? [new mongoose.Types.ObjectId(scheduleId)]
          : [])
      ]
    }
  });
};

export const clearAllAgendaJobs = async () => {
  if (!agendaInstance) {
    throw new Error('Agenda is not started');
  }

  await agendaInstance.cancel({});
};

export const clearAgendaJobsByName = async (name) => {
  if (!agendaInstance) {
    throw new Error('Agenda is not started');
  }

  await agendaInstance.cancel({ name });
};
