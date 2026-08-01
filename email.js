// ============================================================================
// 08_email_service.js — Transactional email sending
//
// RECOMMENDATION: Resend (resend.com). Clean REST API, generous free tier,
// good deliverability out of the box, first-class React Email templates if
// you want richer HTML later. Swap-friendly by design — everything below
// goes through `sendEmail()`, so switching to SendGrid/Postmark/SES later
// means rewriting one function, not every call site.
// ============================================================================

const RESEND_API_URL = 'https://api.resend.com/emails';

/**
 * Low-level send — swap this implementation to change providers.
 */
async function sendEmail({ to, subject, html }) {
  const res = await fetch(RESEND_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM_ADDRESS, // e.g. "Campus Connect <hello@campusconnect.app>"
      to,
      subject,
      html,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Email send failed (${res.status}): ${body}`);
  }
  return res.json();
}

/**
 * Sends the 6-digit verification code email.
 */
async function sendVerificationEmail({ to, name, code }) {
  return sendEmail({
    to,
    subject: 'Your Campus Connect verification code',
    html: verificationEmailTemplate({ name, code }),
  });
}

function verificationEmailTemplate({ name, code }) {
  const safeName = escapeHtml(name || 'there');
  return `
  <div style="font-family: -apple-system, Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px;">
    <h1 style="font-size: 20px; color: #111827;">Hi ${safeName},</h1>
    <p style="font-size: 15px; color: #374151; line-height: 1.5;">
      Use this code to verify your email and finish setting up your account:
    </p>
    <div style="font-size: 32px; font-weight: 700; letter-spacing: 8px; color: #e11d48; text-align: center; padding: 20px 0;">
      ${code}
    </div>
    <p style="font-size: 13px; color: #6b7280;">
      This code expires in 10 minutes. If you didn't request this, you can safely ignore this email.
    </p>
  </div>`;
}

// Minimal HTML-escaping for the one piece of user-supplied text we interpolate.
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

module.exports = { sendEmail, sendVerificationEmail };

// ----------------------------------------------------------------------------
// Alternatives, if you're already committed to another provider:
//   - SendGrid: `@sendgrid/mail`, similar single sendEmail() wrapper
//   - AWS SES: use `@aws-sdk/client-sesv2`, good if you're already on AWS
//   - Postmark: excellent deliverability reputation specifically for
//     transactional (non-marketing) email — worth it if verification-email
//     spam-foldering becomes a problem
// All of them slot into the same `sendEmail({ to, subject, html })` shape.
// ----------------------------------------------------------------------------
