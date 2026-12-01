/**
 * The explorer search of 0.6.0 against Postgres: hits newest first before a page is cut (a
 * search with many hits used to keep the first ones by path and only then sort them, so older
 * mail never showed and the last date looked like a limit of the backup), pages with a total, a
 * date window with or without text, and a search across the restore points of a period that
 * also finds what was deleted in between.
 *
 * Runs when RESTOW_TEST_DATABASE_URL points at a Postgres server (the database
 * `restow_api_search_period_test` is recreated there and dropped after).
 */
import { randomUUID } from "node:crypto";
import { createDb, type Database, protectedObjects, snapshots } from "@restow/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Viewer } from "./access.js";
import { listSnapshotsQuerySchema, searchQuerySchema } from "./schemas.js";
import {
  listObjects,
  listSnapshots,
  type SnapshotReader,
  search,
  snapshotSummary,
} from "./service.js";
import {
  createExplorerFixture,
  dropDatabase,
  type ExplorerFixture,
  recreateDatabase,
  testDatabaseAdminUrl,
} from "./testing/explorer-fixture.js";
import { insertManifestRows } from "./testing/manifest-rows.js";

const DATABASE = "restow_api_search_period_test";
const reader = (viewer: Viewer): SnapshotReader => ({ ...viewer, ip: "198.51.100.9" });
const day = (n: number) => new Date(Date.UTC(2026, 0, n, 8, 0, 0));

describe.skipIf(!testDatabaseAdminUrl)(
  "explorer search by date, in pages and across a period",
  () => {
    let db: Database;
    let f: ExplorerFixture;

    beforeAll(async () => {
      db = createDb(await recreateDatabase(testDatabaseAdminUrl as string, DATABASE));
      f = await createExplorerFixture(db);
    }, 60_000);

    afterAll(async () => {
      await db?.$client.end();
      await dropDatabase(testDatabaseAdminUrl as string, DATABASE);
    });

    it("orders every hit newest first before the page is cut, folders last", async () => {
      const all = await search(db, f.tenantId, reader(f.admin), {
        q: "mail/Inbox",
        objectId: f.annaMailbox,
        limit: 100,
      });
      // By path the first two would be "mail/Inbox" and "mail/Inbox/Big.cccc.json".
      expect(all.hits.map((hit) => hit.name)).toEqual([
        "Lunch.bbbb.eml",
        "Quarterly.aaaa.eml",
        "Kickoff.eeee.eml",
        "Big.cccc.json",
        "Inbox",
        "Projects",
      ]);
      expect(all).toMatchObject({ total: 6, offset: 0, hasMore: false, truncated: false });
      expect(all.hits[0]).toMatchObject({ snapshotId: f.mailbox.second, snapshotSequence: 2 });
    });

    it("pages through the hits with their total", async () => {
      const page = (offset: number) =>
        search(db, f.tenantId, reader(f.admin), {
          q: "mail/Inbox",
          objectId: f.annaMailbox,
          limit: 2,
          offset,
        });
      const first = await page(0);
      expect(first.hits.map((hit) => hit.name)).toEqual(["Lunch.bbbb.eml", "Quarterly.aaaa.eml"]);
      expect(first).toMatchObject({ total: 6, hasMore: true, truncated: true });
      const second = await page(2);
      expect(second.hits.map((hit) => hit.name)).toEqual(["Kickoff.eeee.eml", "Big.cccc.json"]);
      const past = await page(6);
      expect(past).toMatchObject({ hits: [], total: 6, hasMore: false });
    });

    it("narrows by a date window, with or without text, and leaves folders out", async () => {
      const window = await search(db, f.tenantId, reader(f.admin), {
        objectId: f.annaMailbox,
        from: day(2).toISOString(),
        to: day(4).toISOString(),
        limit: 100,
      });
      expect(window.query).toBeNull();
      expect(window.hits.map((hit) => hit.name)).toEqual([
        "Quarterly.aaaa.eml",
        "Kickoff.eeee.eml",
      ]);

      const withText = await search(db, f.tenantId, reader(f.admin), {
        q: "kickoff",
        objectId: f.annaMailbox,
        from: day(2).toISOString(),
        to: day(4).toISOString(),
        limit: 100,
      });
      expect(withText.hits.map((hit) => hit.name)).toEqual(["Kickoff.eeee.eml"]);
    });

    it("finds across the restore points of a period what the newest one no longer holds", async () => {
      const [mailbox] = await db
        .select({ sourceId: protectedObjects.sourceId })
        .from(protectedObjects)
        .where(eq(protectedObjects.id, f.annaMailbox));
      const [created] = await db
        .insert(protectedObjects)
        .values({
          tenantId: f.tenantId,
          sourceId: mailbox?.sourceId as string,
          kind: "mailbox",
          externalId: `period-${randomUUID().slice(0, 8)}@contoso.test`,
          displayName: "Period",
        })
        .returning();
      const objectId = created?.id as string;
      const restorePoint = async (sequence: number, completedAt: Date) => {
        const [row] = await db
          .insert(snapshots)
          .values({
            tenantId: f.tenantId,
            protectedObjectId: objectId,
            sequence,
            startedAt: completedAt,
            completedAt,
            manifestPath: `tenants/${f.tenantId}/manifests/${randomUUID()}`,
          })
          .returning();
        return row?.id as string;
      };
      // Restore points on Feb 1, Feb 10 and Mar 1; "Gone" was deleted before Feb 10.
      const feb1 = await restorePoint(1, new Date(Date.UTC(2026, 1, 1)));
      const feb10 = await restorePoint(2, new Date(Date.UTC(2026, 1, 10)));
      const mar1 = await restorePoint(3, new Date(Date.UTC(2026, 2, 1)));
      const mail = (snapshotId: string, name: string, itemId: string, received: Date) => ({
        tenantId: f.tenantId,
        snapshotId,
        protectedObjectId: objectId,
        kind: "mail" as const,
        path: `mail/Inbox/${name}`,
        name,
        parentPath: "mail/Inbox",
        size: 10,
        itemId,
        mtime: received,
        chunkRefs: [`chunk-${snapshotId}-${itemId}`],
        metadata: { subject: name, receivedDateTime: received.toISOString() },
      });
      const kept = new Date(Date.UTC(2026, 0, 20));
      const gone = new Date(Date.UTC(2026, 0, 25));
      const later = new Date(Date.UTC(2026, 1, 20));
      await insertManifestRows(db, [
        mail(feb1, "Kept.eml", "kept", kept),
        mail(feb1, "Gone.eml", "gone", gone),
        mail(feb10, "Kept.eml", "kept", kept),
        mail(mar1, "Kept.eml", "kept", kept),
        mail(mar1, "Later.eml", "later", later),
      ]);

      // The newest restore point alone: "Gone" is not there.
      const latest = await search(db, f.tenantId, reader(f.admin), {
        objectId,
        from: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        to: new Date(Date.UTC(2026, 2, 31)).toISOString(),
        limit: 100,
      });
      expect(latest.hits.map((hit) => hit.name)).toEqual(["Later.eml", "Kept.eml"]);

      // Across Feb 5 to Mar 5: the restore point in effect on Feb 5 (Feb 1) and the ones after.
      const period = await search(
        db,
        f.tenantId,
        reader(f.admin),
        searchQuerySchema.parse({
          objectId,
          from: new Date(Date.UTC(2026, 1, 5)).toISOString(),
          to: new Date(Date.UTC(2026, 2, 5)).toISOString(),
          across: "period",
        }),
      );
      expect(period.searchedSnapshots).toBe(3);
      // Only mail received inside the window: neither "Kept" (Jan 20) nor "Gone" (Jan 25).
      expect(period.hits.map((hit) => hit.name)).toEqual(["Later.eml"]);

      const wider = await search(
        db,
        f.tenantId,
        reader(f.admin),
        searchQuerySchema.parse({
          q: ".eml",
          objectId,
          from: new Date(Date.UTC(2026, 0, 1)).toISOString(),
          to: new Date(Date.UTC(2026, 2, 5)).toISOString(),
          across: "period",
        }),
      );
      // Each item once, from the newest restore point that holds it: "Gone" from Feb 1.
      expect(wider.hits.map((hit) => [hit.name, hit.snapshotSequence])).toEqual([
        ["Later.eml", 3],
        ["Gone.eml", 1],
        ["Kept.eml", 3],
      ]);
    });

    it("names the restore point in effect at a point in time", async () => {
      const at = (instant: Date) =>
        listSnapshots(
          db,
          f.tenantId,
          f.admin,
          listSnapshotsQuerySchema.parse({
            objectId: f.annaMailbox,
            before: instant.toISOString(),
            limit: "1",
          }),
        );
      // The fixture's mailbox restore points completed on Jan 1 and Jan 2, 08:00 UTC.
      expect((await at(new Date(Date.UTC(2026, 0, 2, 7, 59)))).map((s) => s.sequence)).toEqual([1]);
      expect((await at(new Date(Date.UTC(2026, 0, 2, 8, 0)))).map((s) => s.sequence)).toEqual([2]);
      expect(await at(new Date(Date.UTC(2025, 11, 31)))).toEqual([]);
    });

    it("sums a restore point per area and shows what the source reported", async () => {
      const before = await snapshotSummary(db, f.tenantId, f.admin, f.mailbox.second);
      expect(before.snapshot).toMatchObject({ id: f.mailbox.second, sequence: 2 });
      expect(before.areas).toEqual([
        { area: "calendar", items: 1, bytes: 100, deletedItems: 0, folders: 0 },
        // Quarterly, Big and Kickoff; Lunch was deleted at the source; no attachment counts.
        { area: "mail", items: 3, bytes: 300, deletedItems: 1, folders: 2 },
      ]);
      expect(before.source).toBeNull();

      const at = Date.UTC(2026, 0, 2, 7, 0);
      await db
        .update(snapshots)
        .set({
          sourceSignal: {
            service: "mailbox",
            before: { visibleItems: 4, hiddenItems: 1, folders: 2, at },
            after: null,
            archive: "present",
          },
        })
        .where(eq(snapshots.id, f.mailbox.second));
      const after = await snapshotSummary(db, f.tenantId, f.admin, f.mailbox.second);
      expect(after.source).toEqual({
        service: "mailbox",
        visibleItems: 4,
        hiddenItems: 1,
        archive: "present",
        rootBytes: null,
        quotaUsed: null,
        quotaDeleted: null,
        measuredAt: new Date(at).toISOString(),
      });

      // The worker keeps the figures on the row since 0.6.0; the summary and the account list
      // read them from there.
      await db
        .update(snapshots)
        .set({
          contentSummary: {
            version: 1,
            areas: { mail: { items: 7117, bytes: 1_520_000_000, deletedItems: 12, folders: 13 } },
            versions: { items: 0, bytes: 0 },
          },
        })
        .where(eq(snapshots.id, f.mailbox.second));
      const stored = await snapshotSummary(db, f.tenantId, f.admin, f.mailbox.second);
      expect(stored.areas).toEqual([
        { area: "mail", items: 7117, bytes: 1_520_000_000, deletedItems: 12, folders: 13 },
      ]);
      const objects = await listObjects(db, f.tenantId, f.admin);
      expect(objects.find((o) => o.id === f.annaMailbox)?.latestSize).toEqual({
        items: 7117,
        bytes: 1_520_000_000,
        areas: { mail: { items: 7117, bytes: 1_520_000_000 } },
      });
      // A restore point from before 0.6.0 has none.
      expect(objects.find((o) => o.kind === "onedrive")?.latestSize).toBeNull();

      const drive = await snapshotSummary(db, f.tenantId, f.admin, f.drive);
      // A drive is one area; OneDrive's own versions are not counted as files.
      expect(drive.areas).toEqual([
        { area: "files", items: 1, bytes: 100, deletedItems: 0, folders: 1 },
      ]);
      expect(drive.versions).toEqual({ items: 2, bytes: 200 });
      // Somebody else's mailbox stays hidden from an end user.
      await expect(snapshotSummary(db, f.tenantId, f.bob, f.mailbox.second)).rejects.toMatchObject({
        status: 404,
      });
    });

    it("refuses a search without text or date, and a period without an object or window", () => {
      expect(searchQuerySchema.safeParse({}).success).toBe(false);
      expect(searchQuerySchema.safeParse({ q: "a" }).success).toBe(false);
      expect(searchQuerySchema.safeParse({ from: "2026-01-01T00:00:00Z" }).success).toBe(true);
      expect(
        searchQuerySchema.safeParse({
          from: "2026-02-01T00:00:00Z",
          to: "2026-01-01T00:00:00Z",
        }).success,
      ).toBe(false);
      expect(
        searchQuerySchema.safeParse({ q: "abc", across: "period", from: "2026-01-01T00:00:00Z" })
          .success,
      ).toBe(false);
    });
  },
);
