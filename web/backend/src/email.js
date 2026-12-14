import { config } from './config.js';
import nodemailer from 'nodemailer';

let transporter;

export function emailDeliveryConfigured() {
  return Boolean(config.gmailUser && config.gmailAppPassword);
}

export async function sendEmail({ to, subject, text }) {
  if (!emailDeliveryConfigured()) throw new Error('Email delivery is not configured.');
  transporter ??= nodemailer.createTransport({
    service: 'gmail',
    auth: { user: config.gmailUser, pass: config.gmailAppPassword },
  });
  await transporter.sendMail({ from: `BESTBREW <${config.gmailUser}>`, to, subject, text });
}
