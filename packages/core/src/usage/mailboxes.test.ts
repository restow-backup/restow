import { describe, expect, it } from "vitest";
import {
  countLicensedMailboxes,
  countProtectedMailboxes,
  type MailboxCountable,
} from "./mailboxes.js";

function object(
  kind: MailboxCountable["kind"],
  userId: string | null,
  status: MailboxCountable["status"] = "active",
): MailboxCountable {
  return { kind, userId, status };
}

describe("countProtectedMailboxes", () => {
  it("counts every active mailbox and IMAP account once", () => {
    expect(
      countProtectedMailboxes([
        object("mailbox", "anna"),
        object("mailbox", "shared-sales"),
        object("imap", null),
        object("imap", null),
      ]),
    ).toBe(4);
  });

  it("does not count a OneDrive next to its owner's protected mailbox", () => {
    expect(countProtectedMailboxes([object("mailbox", "anna"), object("onedrive", "anna")])).toBe(
      1,
    );
  });

  it("counts a OneDrive once when its owner has no protected mailbox", () => {
    expect(
      countProtectedMailboxes([
        object("onedrive", "ben"),
        object("mailbox", "ben", "excluded"),
        object("onedrive", null),
      ]),
    ).toBe(2);
  });

  it("never counts SharePoint sites", () => {
    expect(
      countProtectedMailboxes([
        object("mailbox", "anna"),
        object("site", null),
        object("site", null),
      ]),
    ).toBe(1);
  });

  it("never counts Microsoft 365 group mailboxes", () => {
    expect(
      countProtectedMailboxes([
        object("mailbox", "anna"),
        object("group", null),
        object("group", null),
      ]),
    ).toBe(1);
  });

  it("ignores excluded and orphaned objects", () => {
    expect(
      countProtectedMailboxes([
        object("mailbox", "anna", "excluded"),
        object("mailbox", "carl", "orphaned"),
        object("imap", null, "excluded"),
        object("onedrive", "carl", "orphaned"),
      ]),
    ).toBe(0);
  });

  it("counts two mailboxes of one directory user separately", () => {
    expect(countProtectedMailboxes([object("mailbox", "anna"), object("mailbox", "anna")])).toBe(2);
  });

  it("is zero for no objects", () => {
    expect(countProtectedMailboxes([])).toBe(0);
  });
});

describe("countLicensedMailboxes (docs/LICENSING.md, Limits) [LICENSE-014]", () => {
  it("leaves out mailboxes and OneDrives of accounts that cannot sign in, counts IMAP", () => {
    expect(
      countLicensedMailboxes([
        { kind: "mailbox", status: "active", userId: "u1" },
        { kind: "onedrive", status: "active", userId: "u1" },
        { kind: "mailbox", status: "active", userId: "shared", signInDisabled: true },
        { kind: "onedrive", status: "active", userId: "blocked", signInDisabled: true },
        { kind: "mailbox", status: "active", userId: "room", signInDisabled: true },
        { kind: "imap", status: "active", userId: null },
        { kind: "mailbox", status: "excluded", userId: "u2" },
      ]),
    ).toBe(2);
  });
});
