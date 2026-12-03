import { createTransport, type Transporter } from 'nodemailer';
import type { EmailMessage, EmailSender } from './email.port.js';

/** SMTP delivery (any transactional email provider). AWAITING CREDENTIALS. */
export class SmtpEmailSender implements EmailSender {
  readonly name = 'smtp';
  private readonly transport: Transporter;

  constructor(
    url: string,
    private readonly from: string,
  ) {
    this.transport = createTransport(url);
  }

  async send(m: EmailMessage): Promise<{ messageId?: string }> {
    const info = (await this.transport.sendMail({
      from: this.from,
      to: m.to,
      subject: m.subject,
      text: m.text,
      html: m.html,
    })) as { messageId?: string };
    return { messageId: info.messageId };
  }
}
