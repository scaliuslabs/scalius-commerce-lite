// Emails the dashboard sends to staff: invite, password reset, sign-in code
// and the password-changed notice. They carry the store's display name
// (`readStoreName`), never the product brand, and the sender name is the store too.

import type { Database } from "@scalius/database/client";
import { escapeHtml } from "@scalius/shared/html-escape";
import { joinPlatformUrl, type IdentityHandoffConfig } from "@scalius/shared/platform-config";
import { sendFailureOf, type AppProviders } from "../integrations/provider-port";
import { readStoreName } from "../modules/notifications";
import type { StaffLanguage } from "../modules/settings";

export const STAFF_INVITE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const PASSWORD_RESET_TTL_SECONDS = 60 * 60;

export interface StaffEmail {
  subject: string;
  html: string;
  text: string;
}

interface Layout {
  store: string | null;
  heading: string;
  greeting: string;
  lines: string[];
  code?: string;
  action?: { label: string; href: string };
  after?: string[];
  footer: string;
  /** What the words are in; English. */
  language?: StaffLanguage;
}

const OR_OPEN = { en: "Or open this link:", bn: "অথবা এই লিংকটি খুলুন:" } as const satisfies Record<StaffLanguage, string>;

function render(subject: string, layout: Layout): StaffEmail {
  const paragraph = (text: string) => `<p style="margin:0 0 16px;">${escapeHtml(text)}</p>`;
  const html = `<!doctype html><html lang="${layout.language ?? "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;background:#ffffff;">
<div role="main" style="max-width:560px;margin:0 auto;padding:24px 20px;overflow-wrap:anywhere;color:#202124;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;">
${layout.store ? `<p style="margin:0 0 20px;font-size:18px;font-weight:600;">${escapeHtml(layout.store)}</p>` : ""}
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;">${escapeHtml(layout.heading)}</h1>
${paragraph(layout.greeting)}
${layout.lines.map(paragraph).join("\n")}
${layout.code ? `<p style="margin:0 0 16px;font-size:32px;font-weight:600;letter-spacing:6px;font-family:Menlo,Consolas,monospace;">${escapeHtml(layout.code)}</p>` : ""}
${layout.action ? `<p style="margin:24px 0;"><a href="${escapeHtml(layout.action.href)}" style="display:inline-block;padding:12px 20px;background:#202124;color:#ffffff;text-decoration:none;border-radius:6px;">${escapeHtml(layout.action.label)}</a></p>
<p style="margin:0 0 16px;color:#5f6368;font-size:14px;">${OR_OPEN[layout.language ?? "en"]} <span style="word-break:break-all;">${escapeHtml(layout.action.href)}</span></p>` : ""}
${(layout.after ?? []).map(paragraph).join("\n")}
<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #dadce0;color:#5f6368;font-size:14px;">${escapeHtml(layout.footer)}</p>
</div></body></html>`;
  const text = [
    layout.store,
    layout.heading,
    layout.greeting,
    ...layout.lines,
    layout.code,
    layout.action ? `${layout.action.label}: ${layout.action.href}` : null,
    ...(layout.after ?? []),
    layout.footer,
  ].filter(Boolean).join("\n\n");
  return { subject: subject.replace(/[\r\n]+/g, " "), html, text };
}

export function staffInviteEmail(input: {
  store: string | null;
  inviterName: string | null;
  name: string;
  link: string;
}): StaffEmail {
  const place = input.store ?? "the store dashboard";
  const heading = input.inviterName ? `${input.inviterName} invited you to ${place}` : `You're invited to ${place}`;
  return render(heading, {
    store: input.store,
    heading,
    greeting: `Hi ${input.name},`,
    lines: [`You've been added as staff. Set up your account to start working in ${place}.`],
    action: { label: "Accept invite", href: input.link },
    after: ["This invite expires in 7 days. After you choose a password, you'll turn on two-step verification."],
    footer: "If you weren't expecting this invite, you can ignore this email.",
  });
}

export function staffPasswordResetEmail(input: { store: string | null; name: string; link: string }): StaffEmail {
  const subject = input.store ? `Reset your ${input.store} password` : "Reset your password";
  return render(subject, {
    store: input.store,
    heading: "Reset your password",
    greeting: `Hi ${input.name},`,
    lines: [`We got a request to reset the password for your staff account${input.store ? ` at ${input.store}` : ""}.`],
    action: { label: "Reset password", href: input.link },
    after: ["This link works once and expires in 1 hour."],
    footer: "If you didn't ask for this, you can ignore this email. Your password won't change.",
  });
}

const SIGN_IN_SERVICE_COPY = {
  en: {
    subject: (place: string) => `How to open ${place}`,
    greeting: (name: string) => `Hi ${name},`,
    place: "your store",
    named: {
      heading: (service: string) => `You sign in with ${service}`,
      line: (place: string, service: string) => `You open ${place} with ${service}. You have no separate password for the store, so there is nothing to reset here.`,
      forgot: (service: string) => `Forgot your ${service} password? Change it at ${service}.`,
      action: (service: string) => `Sign in with ${service}`,
    },
    unnamed: {
      heading: "You don't need a password here",
      line: (place: string) => `You open ${place} from another sign-in page, with the account you have there. You have no separate password for the store, so there is nothing to reset here.`,
      forgot: "Forgot the password of that account? Change it there.",
      action: "Go to the sign-in page",
    },
    footer: "If you didn't ask for this, you can ignore this email. Nothing has changed.",
  },
  bn: {
    subject: (place: string) => `${place} যেভাবে খুলবেন`,
    greeting: (name: string) => `হ্যালো ${name},`,
    place: "আপনার স্টোর",
    named: {
      heading: (service: string) => `আপনি ${service} দিয়ে সাইন ইন করেন`,
      line: (place: string, service: string) => `${place} আপনি ${service} দিয়ে খোলেন। স্টোরের আলাদা কোনো পাসওয়ার্ড আপনার নেই, তাই এখানে রিসেট করার কিছু নেই।`,
      forgot: (service: string) => `${service}-এর পাসওয়ার্ড ভুলে গেছেন? সেটি ${service}-এ গিয়ে বদলান।`,
      action: (service: string) => `${service} দিয়ে সাইন ইন করুন`,
    },
    unnamed: {
      heading: "এখানে আপনার পাসওয়ার্ড লাগে না",
      line: (place: string) => `${place} আপনি অন্য একটি সাইন-ইন পেজ থেকে, সেখানকার অ্যাকাউন্ট দিয়ে খোলেন। স্টোরের আলাদা কোনো পাসওয়ার্ড আপনার নেই, তাই এখানে রিসেট করার কিছু নেই।`,
      forgot: "সেই অ্যাকাউন্টের পাসওয়ার্ড ভুলে গেছেন? সেখানে গিয়ে বদলান।",
      action: "সাইন-ইন পেজে যান",
    },
    footer: "আপনি এটি না চেয়ে থাকলে ইমেইলটি উপেক্ষা করুন। কিছুই বদলায়নি।",
  },
} as const;

/**
 * "Forgot password?" from somebody whose password is at the sign-in service:
 * how they get in, and no link that would make a second password.
 */
export function staffSignInServiceEmail(input: {
  store: string | null;
  name: string;
  service: Pick<IdentityHandoffConfig, "name" | "signInUrl">;
  language: StaffLanguage | null;
}): StaffEmail {
  const language = input.language ?? "en";
  const copy = SIGN_IN_SERVICE_COPY[language];
  const place = input.store ?? copy.place;
  const { name: service, signInUrl } = input.service;
  const label = service ? copy.named.action(service) : copy.unnamed.action;
  return render(copy.subject(place), {
    store: input.store,
    language,
    heading: service ? copy.named.heading(service) : copy.unnamed.heading,
    greeting: copy.greeting(input.name),
    lines: [service ? copy.named.line(place, service) : copy.unnamed.line(place)],
    action: signInUrl ? { label, href: signInUrl } : undefined,
    after: [service ? copy.named.forgot(service) : copy.unnamed.forgot],
    footer: copy.footer,
  });
}

/**
 * Why a two-step code was sent: to finish signing in, to turn two-step
 * verification on, or to confirm turning it off or changing its method.
 */
export type StaffTwoStepCodePurpose = "sign_in" | "turn_on" | "change";

const TWO_STEP_CODE_COPY: Record<StaffTwoStepCodePurpose, { line: string; footer: string }> = {
  sign_in: {
    line: "Enter this code to finish signing in:",
    footer: "If you didn't try to sign in, change your password right away.",
  },
  turn_on: {
    line: "Enter this code to turn on two-step verification for your staff account:",
    footer: "If you didn't try to turn on two-step verification, change your password right away and tell the store owner.",
  },
  change: {
    line: "Enter this code to confirm the change to two-step verification on your staff account:",
    footer: "If you didn't try to change two-step verification, change your password right away and tell the store owner.",
  },
};

export function staffTwoStepCodeEmail(input: { store: string | null; name: string; code: string; purpose: StaffTwoStepCodePurpose }): StaffEmail {
  const subject = input.store ? `Your ${input.store} verification code` : "Your verification code";
  const copy = TWO_STEP_CODE_COPY[input.purpose];
  return render(subject, {
    store: input.store,
    heading: "Your verification code",
    greeting: `Hi ${input.name},`,
    lines: [copy.line],
    code: input.code,
    after: ["It expires in 5 minutes. Don't share it with anyone."],
    footer: copy.footer,
  });
}

function staffPasswordChangedEmail(input: {
  store: string | null;
  name: string;
  email: string;
  resetLink: string | null;
}): StaffEmail {
  const subject = input.store ? `Your ${input.store} password was changed` : "Your password was changed";
  return render(subject, {
    store: input.store,
    heading: "Your password was changed",
    greeting: `Hi ${input.name},`,
    lines: [
      `The password for your staff account (${input.email}) was just changed.`,
      "If this was you, there's nothing else to do.",
      "If this wasn't you, reset your password now and tell the store owner.",
    ],
    action: input.resetLink ? { label: "Reset password", href: input.resetLink } : undefined,
    footer: "This is a security notice about your staff account.",
  });
}

function staffTwoStepOffEmail(input: {
  store: string | null;
  name: string;
  email: string;
  resetLink: string | null;
}): StaffEmail {
  const subject = input.store ? `Two-step verification was turned off at ${input.store}` : "Two-step verification was turned off";
  return render(subject, {
    store: input.store,
    heading: "Two-step verification was turned off",
    greeting: `Hi ${input.name},`,
    lines: [
      `Two-step verification was just turned off for your staff account (${input.email}). Signing in now needs only your password.`,
      "If this was you, there's nothing else to do. You can turn it back on in My account.",
      "If this wasn't you, reset your password now and tell the store owner.",
    ],
    action: input.resetLink ? { label: "Reset password", href: input.resetLink } : undefined,
    footer: "This is a security notice about your staff account.",
  });
}

/** Links to the device list rather than a new password: that is where one device is signed out. */
function staffDeviceAllowedEmail(input: {
  store: string | null;
  name: string;
  email: string;
  appName: string;
  deviceName: string;
  devicesLink: string | null;
}): StaffEmail {
  const subject = input.store ? `A device was signed in to ${input.appName} at ${input.store}` : `A device was signed in to ${input.appName}`;
  return render(subject, {
    store: input.store,
    heading: "A device was signed in as you",
    greeting: `Hi ${input.name},`,
    lines: [
      `The device “${input.deviceName}” can now act as you (${input.email}) in the app ${input.appName}.`,
      "If this was you, there's nothing else to do.",
      "If this wasn't you, sign the device out in My account, change your password and tell the store owner.",
    ],
    action: input.devicesLink ? { label: "See signed-in devices", href: input.devicesLink } : undefined,
    footer: "This is a security notice about your staff account.",
  });
}

interface SecurityNoticeInput {
  db: Database;
  env: Record<string, unknown>;
  dashboardUrl: string | undefined;
  user: { name: string; email: string };
  /** The request's app providers, for an app sender the merchant chose. */
  appProviders?: AppProviders;
}

/** The security notice after a password change or reset. */
export function sendStaffPasswordChangedEmail(input: SecurityNoticeInput): Promise<void> {
  return sendSecurityNotice(input, staffPasswordChangedEmail, "Password-changed");
}

/** The security notice after two-step verification is turned off. */
export function sendStaffTwoStepOffEmail(input: SecurityNoticeInput): Promise<void> {
  return sendSecurityNotice(input, staffTwoStepOffEmail, "Two-step-off");
}

/** The security notice after a person let a device act as them in an app. */
export function sendStaffDeviceAllowedEmail(input: SecurityNoticeInput, device: { appName: string; deviceName: string }): Promise<void> {
  const devicesLink = input.dashboardUrl ? joinPlatformUrl(input.dashboardUrl, "/admin/account#sessions") : null;
  return sendSecurityNotice(input, ({ store, name, email }) => staffDeviceAllowedEmail({ store, name, email, ...device, devicesLink }), "Device-allowed");
}

/**
 * A security notice to the person whose account changed. It links only to the
 * forgot-password page (no token), and a delivery failure never undoes the change.
 */
async function sendSecurityNotice(
  input: SecurityNoticeInput,
  build: typeof staffPasswordChangedEmail,
  label: string,
): Promise<void> {
  try {
    const { sendEmail } = await import("../integrations/email");
    const message = build({
      store: await readStoreName(input.db),
      name: input.user.name,
      email: input.user.email,
      resetLink: input.dashboardUrl ? joinPlatformUrl(input.dashboardUrl, "/auth/forgot-password") : null,
    });
    await sendEmail({ purpose: "staff", startedBy: "staff", to: input.user.email, ...message }, {
      db: input.db,
      env: input.env,
      encryptionKey: input.env.CREDENTIAL_ENCRYPTION_KEY as string | undefined,
      appProviders: input.appProviders,
    });
  } catch (error) {
    console.warn(`[Auth] ${label} notice was not delivered`, { code: sendFailureOf(error).code });
  }
}
