import { Resend } from "resend";

const resend = new Resend(
  process.env.RESEND_API_KEY
);


interface PaymentConfirmationEmailData {
  email: string;
  fullName: string;
  bookingReference: string;
  registrationUrl: string;
  loginUrl: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };

    return entities[character];
  });
}
interface AdminPaymentNotificationData {
  fullName: string;
  email: string;
  amount: number;
  paymentReference: string;
  paymentType: string;
}

export async function sendAdminPaymentNotificationEmail({
  fullName,
  email,
  amount,
  paymentReference,
  paymentType,
}: AdminPaymentNotificationData) {
  const adminEmail = process.env.ADMIN_PAYMENT_EMAIL;

  if (!adminEmail) {
    throw new Error("ADMIN_PAYMENT_EMAIL is not configured.");
  }

  const safeName = escapeHtml(fullName);
  const safeEmail = escapeHtml(email);
  const safeReference = escapeHtml(paymentReference);
  const safePaymentType = escapeHtml(paymentType);

  const formattedAmount = new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency: "NGN",
  }).format(amount);

  const { error } = await resend.emails.send({
    from: "Sculpt LAB <enquiriess@sculptlab.com.ng>",
    to: adminEmail,
    subject: `New Sculpt LAB payment received — ${paymentReference}`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#222;">
        <h2>New Payment Received</h2>

        <p>A payment has been successfully verified by Sculpt LAB.</p>

        <p><strong>Customer:</strong> ${safeName}</p>
        <p><strong>Email:</strong> ${safeEmail}</p>
        <p><strong>Amount:</strong> ${formattedAmount}</p>
        <p><strong>Payment type:</strong> ${safePaymentType}</p>
        <p><strong>Payment reference:</strong> ${safeReference}</p>

        <p>Sculpt LAB Payment Notifications</p>
      </div>
    `,
  });

  if (error) {
    console.error("Admin payment notification email error:", error);
    throw new Error("Unable to send admin payment notification.");
  }
}

export async function sendPaymentConfirmationEmail({
  email,
  fullName,
  bookingReference,
  registrationUrl,
  loginUrl,
}: PaymentConfirmationEmailData) {
  const safeName = escapeHtml(fullName);
  const safeReference = escapeHtml(bookingReference);
  const safeRegistrationUrl = escapeHtml(registrationUrl);
  const safeLoginUrl = escapeHtml(loginUrl);

  const { error } = await resend.emails.send({
   from: "Sculpt LAB <enquiriess@sculptlab.com.ng>",
    to: email,
    subject: "Your Sculpt LAB payment confirmation",
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#222;">
        <h2>Payment received, ${safeName}!</h2>

        <p>Your payment for Sculpt LAB has been confirmed.</p>

        <p>
          <strong>Booking reference:</strong>
          ${safeReference}
        </p>

        <p>
          Create an account or log in to continue your booking.
          If you have already registered, you do not need to create
          another account.
        </p>

        <p>
          <a href="${safeRegistrationUrl}"
             style="display:inline-block;padding:12px 20px;background:#000;color:#fff;text-decoration:none;border-radius:6px;">
            Create Your Account
          </a>
        </p>

        <p>
          <a href="${safeLoginUrl}"
             style="color:#000;text-decoration:underline;">
            Already registered? Log in
          </a>
        </p>

        <p>
          If you have forgotten your password, use the Forgot Password
          option on the login page.
        </p>

        <p>
          Your payment is confirmed. Complete the account and booking
          steps to finish activating your membership.
        </p>

        <p>Sculpt LAB</p>
      </div>
    `,
  });

  if (error) {
    console.error("Payment confirmation email error:", error);
    throw new Error("Unable to send payment confirmation email.");
  }
}

// =====================================================================
// PURCHASE CONFIRMATION EMAILS (customer)
// =====================================================================
//
// Sent once per verified purchase (see
// src/notifications/customer-confirmation.service.ts):
//   - membership: NEW (guest or signed in), RENEWAL, UPGRADE;
//   - standalone class (Mat Pilates), once its booking is confirmed.
// Never for an ordinary booking paid with membership credits.

const FROM_ADDRESS = "Sculpt LAB <enquiriess@sculptlab.com.ng>";

/** Links for a customer without an account yet, or for a member. */
export type ConfirmationLinks =
  | { kind: "guest"; registrationUrl: string; loginUrl: string }
  | { kind: "member"; dashboardUrl: string }
  | { kind: "website"; websiteUrl: string }
  /** A guest's class booking: appears in their account once they register or log in. */
  | { kind: "guestClass"; registrationUrl: string; loginUrl: string };

export interface ConfirmationSession {
  className: string;
  sessionDate: Date;
  startTime: string;
  endTime: string;
  tutorName: string | null;
}

export interface MembershipConfirmationEmailData {
  to: string;
  fullName: string;
  purchaseType: "NEW" | "RENEWAL" | "UPGRADE";
  membershipName: string;
  amount: number;
  paymentReference: string;
  /** Classes on the new membership; null = unlimited. */
  credits: number | null;
  startDate: Date | null;
  expiryDate: Date | null;
  /** UPGRADE: the plan it replaced. */
  previousMembershipName?: string | null;
  /** UPGRADE: unused classes carried over from the previous plan. */
  carriedCredits?: number;
  /**
   * NEW with a selected first class: whether it is BOOKED now, will be
   * booked once the guest creates an account (PENDING_ACCOUNT), or could
   * not be booked (NOT_BOOKED). Omitted when no class was selected.
   */
  firstClass?: (ConfirmationSession & { status: "BOOKED" | "PENDING_ACCOUNT" | "NOT_BOOKED" }) | null;
  links: ConfirmationLinks;
}

export interface ClassPurchaseConfirmationEmailData {
  to: string;
  fullName: string;
  session: ConfirmationSession;
  amount: number;
  paymentReference: string;
  links: ConfirmationLinks;
}

const naira = (amount: number) =>
  new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", maximumFractionDigits: 0 }).format(amount);

const lagosDate = (date: Date) =>
  new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Africa/Lagos",
  }).format(date);

function sessionLine(session: ConfirmationSession) {
  const tutor = session.tutorName ? ` with ${escapeHtml(session.tutorName)}` : "";
  return `${escapeHtml(session.className)}, ${escapeHtml(lagosDate(session.sessionDate))}, ${escapeHtml(session.startTime)}–${escapeHtml(session.endTime)} (WAT)${tutor}`;
}

const detail = (label: string, value: string) => `<p><strong>${label}:</strong> ${value}</p>`;

const button = (href: string, label: string) =>
  `<p><a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 20px;background:#000;color:#fff;text-decoration:none;border-radius:6px;">${label}</a></p>`;

function linksHtml(links: ConfirmationLinks, memberLabel: string) {
  if (links.kind === "guest") {
    return `
      <p>Create your Sculpt LAB account to manage your membership and book classes. If you already have an account, log in instead; you don't need another one.</p>
      ${button(links.registrationUrl, "Create Your Account")}
      <p><a href="${escapeHtml(links.loginUrl)}" style="color:#000;text-decoration:underline;">Already registered? Log in</a></p>`;
  }
  if (links.kind === "guestClass") {
    return `
      <p>New to Sculpt LAB? Create your account with this email address. If you already have an account, simply log in. Your booking will then appear under My Bookings.</p>
      ${button(links.registrationUrl, "Create Your Account")}
      <p><a href="${escapeHtml(links.loginUrl)}" style="color:#000;text-decoration:underline;">Already registered? Log in</a></p>`;
  }
  if (links.kind === "member") {
    return button(links.dashboardUrl, memberLabel);
  }
  return button(links.websiteUrl, "Visit Sculpt LAB");
}

function wrap(heading: string, body: string) {
  return `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#222;">
        <h2>${heading}</h2>
        ${body}
        <p>Sculpt LAB</p>
      </div>`;
}

/** Subject and HTML of a membership purchase/renewal/upgrade confirmation. */
export function buildMembershipConfirmationEmail(data: MembershipConfirmationEmailData) {
  const name = escapeHtml(data.fullName);
  const plan = escapeHtml(data.membershipName);
  const classes = data.credits === null ? "Unlimited" : String(data.credits);
  const validity =
    data.startDate && data.expiryDate
      ? `${escapeHtml(lagosDate(data.startDate))} to ${escapeHtml(lagosDate(data.expiryDate))}`
      : data.expiryDate
        ? `until ${escapeHtml(lagosDate(data.expiryDate))}`
        : "Starts on the date of your first class";

  const payment = `${detail("Amount paid", naira(data.amount))}${detail("Payment reference", escapeHtml(data.paymentReference))}`;

  if (data.purchaseType === "RENEWAL") {
    return {
      subject: `Your Sculpt LAB membership renewal is confirmed — ${data.membershipName}`,
      html: wrap(
        `Membership renewed, ${name}!`,
        `<p>Thank you. Your payment has been received and your membership has been renewed.</p>
        ${detail("Membership", plan)}
        ${detail("Classes included", classes)}
        ${detail("Valid", validity)}
        ${payment}
        <p>Your renewed classes are ready to book.</p>
        ${linksHtml(data.links, "Go to your dashboard")}`
      ),
    };
  }

  if (data.purchaseType === "UPGRADE") {
    const carried = data.carriedCredits ? ` (including ${data.carriedCredits} carried over from your previous plan)` : "";
    return {
      subject: `Your Sculpt LAB membership upgrade is confirmed — ${data.membershipName}`,
      html: wrap(
        `Membership upgraded, ${name}!`,
        `<p>Thank you. Your payment has been received and your membership has been upgraded.</p>
        ${data.previousMembershipName ? detail("Previous membership", escapeHtml(data.previousMembershipName)) : ""}
        ${detail("New membership", plan)}
        ${detail("Classes available", `${classes}${carried}`)}
        ${detail("Valid", validity)}
        ${payment}
        ${linksHtml(data.links, "Go to your dashboard")}`
      ),
    };
  }

  // NEW membership, with or without a selected first class.
  let firstClass = "";
  if (data.firstClass?.status === "BOOKED") {
    firstClass = `<p><strong>Your first class is booked:</strong> ${sessionLine(data.firstClass)}.</p>`;
  } else if (data.firstClass?.status === "PENDING_ACCOUNT") {
    firstClass = `<p><strong>Your selected first class:</strong> ${sessionLine(data.firstClass)}. It will be booked for you when you create your account or log in using the link below.</p>`;
  } else if (data.firstClass?.status === "NOT_BOOKED") {
    firstClass = `<p><strong>Your selected first class:</strong> ${sessionLine(data.firstClass)}. We couldn't book it automatically. Your membership is active: you can book a class from your dashboard, or contact us and we'll help.</p>`;
  }

  return {
    subject: `Your Sculpt LAB membership is confirmed — ${data.membershipName}`,
    html: wrap(
      `Welcome to Sculpt LAB, ${name}!`,
      `<p>Thank you. Your payment has been received and your membership is confirmed.</p>
        ${detail("Membership", plan)}
        ${detail("Classes included", classes)}
        ${detail("Valid", validity)}
        ${payment}
        ${firstClass}
        ${linksHtml(data.links, "Go to your dashboard")}`
    ),
  };
}

/** Subject and HTML of a standalone class (e.g. Mat Pilates) booking confirmation. */
export function buildClassPurchaseConfirmationEmail(data: ClassPurchaseConfirmationEmailData) {
  const name = escapeHtml(data.fullName);
  const session = data.session;
  return {
    subject: `Your ${session.className} class is booked — Sculpt LAB`,
    html: wrap(
      `You're booked, ${name}!`,
      `<p>Thank you. Your payment has been received and your ${escapeHtml(session.className)} class is confirmed.</p>
        ${detail("Class", escapeHtml(session.className))}
        ${detail("Date", escapeHtml(lagosDate(session.sessionDate)))}
        ${detail("Time", `${escapeHtml(session.startTime)}–${escapeHtml(session.endTime)} (WAT)`)}
        ${session.tutorName ? detail("Instructor", escapeHtml(session.tutorName)) : ""}
        ${detail("Amount paid", naira(data.amount))}
        ${detail("Payment reference", escapeHtml(data.paymentReference))}
        ${detail("Booking", "Confirmed")}
        <p>Please keep this email for your records.</p>
        ${linksHtml(data.links, "View My Bookings")}`
    ),
  };
}

async function sendBuilt(to: string, built: { subject: string; html: string }, failureLabel: string) {
  const { error } = await resend.emails.send({ from: FROM_ADDRESS, to, subject: built.subject, html: built.html });
  if (error) {
    console.error(`${failureLabel} email error:`, error);
    throw new Error(`Unable to send ${failureLabel.toLowerCase()} email.`);
  }
}

export async function sendMembershipConfirmationEmail(data: MembershipConfirmationEmailData) {
  await sendBuilt(data.to, buildMembershipConfirmationEmail(data), "Membership confirmation");
}

export async function sendClassPurchaseConfirmationEmail(data: ClassPurchaseConfirmationEmailData) {
  await sendBuilt(data.to, buildClassPurchaseConfirmationEmail(data), "Class confirmation");
}


export async function sendPasswordResetEmail(
  email: string,
  fullName: string,
  resetUrl: string
) {
  const { error } = await resend.emails.send({
    from: "Sculpt Lab <onboarding@resend.dev>",
    to: email,
    subject: "Reset your Sculpt Lab password",
    html: `
      <div style="font-family: Arial, sans-serif; line-height: 1.6;">
        <h2>Password Reset</h2>

        <p>Hello ${fullName},</p>

        <p>
          We received a request to reset your Sculpt Lab password.
        </p>

        <p>
          <a
            href="${resetUrl}"
            style="
              display:inline-block;
              padding:12px 20px;
              background:#000;
              color:#fff;
              text-decoration:none;
              border-radius:6px;
            "
          >
            Reset Password
          </a>
        </p>

        <p>
          This link will expire in 15 minutes.
        </p>

        <p>
          If you did not request this reset, you can safely ignore this email.
        </p>
      </div>
    `,
  });

  if (error) {
    console.error("Password reset email error:", error);
    throw new Error("Unable to send password reset email.");
  }
}


export async function sendVerificationEmail(
  email: string,
  fullName: string,
  verificationUrl: string
) {
  const safeName = escapeHtml(fullName);
  const safeUrl = escapeHtml(verificationUrl);

  const { error } = await resend.emails.send({
    from: "Sculpt LAB <enquiriess@sculptlab.com.ng>",
    to: email,
    subject: "Complete your Sculpt LAB registration",
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#222;max-width:600px;margin:auto;">
        <h2>Welcome to Sculpt LAB, ${safeName}!</h2>

        <p>Thank you for completing your registration form.</p>

        <p>Click below to verify your email address and complete your registration.</p>

        <p>
          <a href="${safeUrl}"
             style="display:inline-block;padding:12px 20px;background:#000;color:#fff;text-decoration:none;border-radius:6px;">
            Verify My Email
          </a>
        </p>

        <p>This link expires after one hour.</p>

        <p>If you have already completed registration, you can ignore this email and proceed to login.</p>

        <p>Sculpt LAB</p>
      </div>
    `,
  });

  if (error) {
    console.error("Verification email error:", error);
    throw new Error("Unable to send verification email.");
  }
}


/** "jane.doe@example.com" becomes "j***@example.com". */
function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "***";
  return `${local.slice(0, 1)}***@${domain}`;
}

interface EmailChangeCodeEmailData {
  to: string;
  fullName: string;
  code: string;
  // "current": proves the member still owns the account's current email.
  // "new": proves the member owns the email they are changing to.
  purpose: "current" | "new";
  newEmail: string;
  expiresInMinutes: number;
}

export async function sendEmailChangeCodeEmail({
  to,
  fullName,
  code,
  purpose,
  newEmail,
  expiresInMinutes,
}: EmailChangeCodeEmailData) {
  const safeName = escapeHtml(fullName);
  const safeCode = escapeHtml(code);
  const safeNewEmail = escapeHtml(newEmail);

  const intro =
    purpose === "current"
      ? `<p>We received a request to change the email address on your Sculpt LAB account to <strong>${safeNewEmail}</strong>.</p>
         <p>Enter this code to confirm it's you:</p>`
      : `<p>Enter this code to confirm this email address for your Sculpt LAB account:</p>`;

  const warning =
    purpose === "current"
      ? `<p>If you didn't ask for this, don't share this code. Your email has not been changed. We recommend changing your password.</p>`
      : `<p>If you didn't ask for this, you can ignore this email.</p>`;

  const { error } = await resend.emails.send({
    from: "Sculpt LAB <enquiriess@sculptlab.com.ng>",
    to,
    subject:
      purpose === "current"
        ? "Confirm your Sculpt LAB email change"
        : "Verify your new Sculpt LAB email address",
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#222;max-width:600px;margin:auto;">
        <p>Hello ${safeName},</p>

        ${intro}

        <p style="font-size:28px;font-weight:bold;letter-spacing:6px;">${safeCode}</p>

        <p>This code expires in ${expiresInMinutes} minutes and can only be used once.</p>

        ${warning}

        <p>Sculpt LAB</p>
      </div>
    `,
  });

  if (error) {
    console.error("Email change code email error:", error);
    throw new Error("Unable to send email change code.");
  }
}

export async function sendEmailChangedNoticeEmail({
  to,
  fullName,
  newEmail,
}: {
  to: string;
  fullName: string;
  newEmail: string;
}) {
  const safeName = escapeHtml(fullName);
  const safeNewEmail = escapeHtml(maskEmail(newEmail));

  const { error } = await resend.emails.send({
    from: "Sculpt LAB <enquiriess@sculptlab.com.ng>",
    to,
    subject: "Your Sculpt LAB email address was changed",
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#222;max-width:600px;margin:auto;">
        <p>Hello ${safeName},</p>

        <p>The email address on your Sculpt LAB account was changed to <strong>${safeNewEmail}</strong>. You'll now sign in with the new address.</p>

        <p>If you didn't make this change, please contact Sculpt LAB immediately.</p>

        <p>Sculpt LAB</p>
      </div>
    `,
  });

  if (error) {
    console.error("Email changed notice error:", error);
    throw new Error("Unable to send email changed notice.");
  }
}
