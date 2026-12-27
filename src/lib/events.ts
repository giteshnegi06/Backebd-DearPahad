import { emailEnabled } from "../config/env.js";
import { type Db, transaction } from "../db/pool.js";
import { rooms, send, type ServerEvents } from "../realtime/socket.js";

export type NewNotification = {
  type: string;
  title: string;
  body: string;
  /** Page to open: a path of the shop for customers, a path of the admin panel for staff. */
  link?: string;
  data?: Record<string, unknown>;
};
type Saved = { id: string; userId: string; data: unknown };

/**
 * What the outside world learns about a change. Notifications and emails are saved in the same
 * transaction as the change itself, so neither can exist without the other. Sockets hear of it after.
 */
export class Events {
  private notifications: (NewNotification & { userId: string | null })[] = [];
  private emails: { to: string; subject: string; html: string }[] = [];
  private afterCommit: (() => void)[] = [];
  private saved: Saved[] = [];

  /** Customers without an account have no notifications. */
  notifyUser(userId: string | null, notification: NewNotification) {
    if (userId) this.notifications.push({ ...notification, userId });
  }
  notifyStaff(notification: NewNotification) {
    this.notifications.push({ ...notification, userId: null });
  }
  /** Customers who only gave a mobile number have no email address. */
  email(to: string | null, subject: string, html: string) {
    if (to) this.emails.push({ to, subject, html });
  }
  emit<E extends keyof ServerEvents>(room: string, event: E, ...payload: Parameters<ServerEvents[E]>) {
    this.after(() => send(room, event, ...payload));
  }
  after(action: () => void) {
    this.afterCommit.push(action);
  }

  async save(tx: Db) {
    const work: Promise<unknown>[] = [];
    if (this.notifications.length)
      work.push(
        tx
          .rows<Saved>(
            `INSERT INTO notifications (user_id, type, title, body, link, data)
             SELECT u.id, n.type, n.title, n.body, n.link, coalesce(n.data, '{}')
               FROM jsonb_to_recordset($1::jsonb) AS n("userId" uuid, type text, title text, body text, link text, data jsonb)
               JOIN users u ON u.status = 'active'
                AND (u.id = n."userId" OR (n."userId" IS NULL AND u.role IN ('staff','admin')))
             RETURNING id, user_id, type, title, body, link, data, read_at, created_at`,
            [JSON.stringify(this.notifications)],
          )
          .then((rows) => (this.saved = rows)),
      );
    if (this.emails.length)
      work.push(
        tx.rows(
          `INSERT INTO email_outbox (to_email, subject, html, status)
           SELECT e.to, e.subject, e.html, $2 FROM jsonb_to_recordset($1::jsonb) AS e("to" text, subject text, html text)`,
          [JSON.stringify(this.emails), emailEnabled ? "queued" : "skipped"],
        ),
      );
    await Promise.all(work);
  }

  send() {
    for (const { userId, ...notification } of this.saved) send(rooms.user(userId), "notification:new", notification);
    for (const action of this.afterCommit) action();
  }
}

/** A transaction whose notifications, emails and socket events go out only if it succeeds. */
export async function change<T>(work: (tx: Db, events: Events) => Promise<T>): Promise<T> {
  let events!: Events;
  const result = await transaction(async (tx) => {
    events = new Events();
    const value = await work(tx, events);
    await events.save(tx);
    return value;
  });
  events.send();
  return result;
}
