import nodemailer from 'nodemailer';
import config from '../config';

export const sendEmail = async (to: string, subject: string, html: string, from?: string) => {
  console.log(to);
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com.',
    port: 587,
    // Port 587 starts plain and upgrades with STARTTLS; `secure: true` is only for port 465.
    // Tying it to NODE_ENV broke every email (OTP, reset) in production.
    secure: false,
    requireTLS: true,
    auth: {
      // TODO: replace `user` and `pass` values from <https://forwardemail.net>
      user: config.nodemailer_host_email,
      pass: config.nodemailer_host_pass,
    },
  });

  await transporter.sendMail({
    from: from || config.nodemailer_host_email, // sender address
    to, // list of receivers
    subject,
    text: '', // plain text body
    html, // html body
  });
};
