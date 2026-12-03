/**
 * The rule for counting protected mailboxes, used for the usage figures of the
 * dashboards, the tenant pages and the integration API (for example for a
 * provider's billing). Nothing limits or enforces the number.
 *
 * A mailbox in this count is an actively protected Exchange Online mailbox
 * (user, shared and resource mailboxes alike) or an IMAP account. A user's
 * OneDrive is protected together with their mailbox and never counts a second
 * time; only a OneDrive whose owner has no actively protected mailbox counts
 * once, on its own. Excluded and orphaned objects do not count: they are no
 * longer protected, and their backups stay restorable regardless.
 *
 * SharePoint sites never count. Like the OneDrive, a site is covered by the
 * users who work in it (the per-user model Microsoft 365 backup products
 * use); counting sites as mailboxes would bill one team site like a person.
 * Group mailboxes of Microsoft 365 groups and teams (calendar and
 * conversations) never count either, for the same reason.
 */

/** The fields of a protected object the counting rule looks at. */
export interface MailboxCountable {
  kind: "mailbox" | "onedrive" | "imap" | "site" | "group";
  status: "active" | "excluded" | "orphaned";
  /** Directory user the object belongs to; null for IMAP accounts and unmatched objects. */
  userId: string | null;
  /**
   * The Microsoft 365 account cannot sign in (shared and resource mailboxes, blocked accounts):
   * such objects do not count towards a licence's mailbox limit ({@link countLicensedMailboxes}).
   */
  signInDisabled?: boolean;
}

/**
 * Protected mailboxes among `objects`, which must all belong to one tenant
 * (directory user ids are tenant-scoped).
 */
export function countProtectedMailboxes(objects: Iterable<MailboxCountable>): number {
  const active = [...objects].filter((object) => object.status === "active");
  const ownersWithMailbox = new Set(
    active
      .filter((object) => object.kind === "mailbox" && object.userId !== null)
      .map((object) => object.userId),
  );
  return active.filter(
    (object) =>
      object.kind !== "site" &&
      object.kind !== "group" &&
      (object.kind !== "onedrive" ||
        object.userId === null ||
        !ownersWithMailbox.has(object.userId)),
  ).length;
}

/**
 * Mailboxes that count towards a licence's mailbox limit (docs/LICENSING.md "Limits"): the
 * protected mailboxes of {@link countProtectedMailboxes} whose account can sign in. Shared and
 * resource mailboxes (rooms, equipment) and blocked accounts cannot, so they never count, nor
 * does the OneDrive of such an account. IMAP accounts always count: their kind is not known.
 */
export function countLicensedMailboxes(objects: Iterable<MailboxCountable>): number {
  return countProtectedMailboxes([...objects].filter((object) => object.signInDisabled !== true));
}
