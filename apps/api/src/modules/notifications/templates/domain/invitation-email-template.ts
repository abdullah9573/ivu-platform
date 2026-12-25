import { templateKey, type EmailTemplateContent } from './template-content.js';

// The staff invitation email (Milestone 2 task 3; SRS OPS-05; migration
// 20270121000100). The invitee is not a person yet, so the message is email
// only (no in-app notice). It carries the one-time invitation code to type
// in, made at send time and never stored or logged; no link, so the code
// never sits in a URL or a browser history (threat model IDN-12). It names
// no tenant, person or role.

/** The invitation template versions, merged into EMAIL_TEMPLATES. */
export const INVITATION_EMAIL_TEMPLATES: Readonly<Record<string, EmailTemplateContent>> = {
  [templateKey('identity.invitation', 1, 'en')]: {
    code: 'identity.invitation',
    versionNo: 1,
    locale: 'en',
    subject: 'You are invited to join IVU',
    text:
      'Hello,\n\n' +
      'You have been invited to join a team at IVU.\n\n' +
      'To accept, sign in to IVU with this email address (create an account first if you ' +
      'have none) and enter this invitation code when asked:\n\n' +
      '{{invitationCode}}\n\n' +
      'The code works once, only for this email address, and only until the invitation ' +
      'expires 7 days after it was made. If you did not expect this invitation, ignore ' +
      'this message.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['invitationCode'],
  },
};
