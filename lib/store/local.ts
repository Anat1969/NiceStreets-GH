import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { QUARTERS, STREET_ASSIGNMENTS } from "../city";
import type { StatusKey, TypologyKey } from "../city";
import type {
  Photo,
  PhotoSource,
  PhotoStatus,
  Quarter,
  Report,
  ReportKind,
  Street,
  StreetSidewalk,
  StreetSectionRecord,
  StreetStatus,
  Vote,
  VoteInput,
} from "../types";
import type { DataStore } from "./types";
import { buildDemoVotes } from "./demo";

interface Snapshot {
  version: 1;
  /** Quarter boxes the staff placed on the real map, by quarter id. */
  quarterGeometry?: Record<string, { center: [number, number]; polygon: [number, number][] }>;
  streets: Street[];
  votes: Vote[];
  photos: Photo[];
  statuses: StreetStatus[];
  /** דיווחים לעירייה והצעות רחוב. ראו createReport. */
  reports?: Report[];
  /** תמונות תוכן, לפי מפתח המקום. */
  contentImages?: Record<string, { contentType: string; dataBase64: string; alt: string }>;
}

/**
 * Where the JSON store lives. On a serverless host the project directory is
 * read-only, so fall back to the writable temp directory there. That storage
 * is ephemeral — connect Supabase before opening the app to the public.
 */
const DATA_DIR = process.env.LOCAL_DATA_DIR
  ? path.resolve(process.env.LOCAL_DATA_DIR)
  : process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
    ? path.join(os.tmpdir(), "good-streets")
    : path.join(process.cwd(), ".data");
const FILE = path.join(DATA_DIR, "store.json");
const PHOTO_DIR = path.join(DATA_DIR, "photos");
const REPORT_DIR = path.join(DATA_DIR, "reports");

function emptySnapshot(): Snapshot {
  // Streets are created from the national registry the first time someone
  // votes on them, so nothing is seeded here.
  return { version: 1, streets: [], votes: [], photos: [], statuses: [] };
}

let cache: Snapshot | null = null;
let queue: Promise<unknown> = Promise.resolve();

/** Serialise all reads/writes so concurrent requests cannot interleave. */
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function load(): Promise<Snapshot> {
  if (cache) return cache;
  try {
    const raw = await fs.readFile(FILE, "utf8");
    cache = JSON.parse(raw) as Snapshot;
  } catch {
    cache = emptySnapshot();
    await persist(cache);
  }
  return cache;
}

async function persist(snapshot: Snapshot): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(snapshot, null, 2), "utf8");
  await fs.rename(tmp, FILE);
  cache = snapshot;
}

function id(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function decodeDataUrl(
  dataUrl: string,
): { body: Buffer; ext: string; mime: string } | null {
  const match = /^data:(image\/(png|jpe?g|webp));base64,(.+)$/i.exec(dataUrl);
  if (!match) return null;
  const ext = match[2].toLowerCase().startsWith("jp") ? "jpg" : match[2].toLowerCase();
  return { body: Buffer.from(match[3], "base64"), ext, mime: match[1].toLowerCase() };
}

const MAX_PHOTO_BYTES = 3 * 1024 * 1024;

export class LocalStore implements DataStore {
  readonly kind = "local" as const;

  async listQuarters(): Promise<Quarter[]> {
    const snapshot = await withLock(load);
    const placed = snapshot.quarterGeometry ?? {};
    return QUARTERS.map((quarter) => {
      const override = placed[quarter.id];
      return override
        ? { ...quarter, ...override, schematic: false, centerSource: "staff" as const }
        : { ...quarter };
    });
  }

  async setQuarterGeometry(input: {
    quarterId: string;
    center: [number, number];
    polygon: [number, number][];
  }): Promise<Quarter> {
    return withLock(async () => {
      const snapshot = await load();
      const base = QUARTERS.find((q) => q.id === input.quarterId);
      if (!base) throw new Error("QUARTER_NOT_FOUND");
      snapshot.quarterGeometry = {
        ...(snapshot.quarterGeometry ?? {}),
        [input.quarterId]: { center: input.center, polygon: input.polygon },
      };
      await persist(snapshot);
      return { ...base, center: input.center, polygon: input.polygon, schematic: false };
    });
  }

  async listStreets(): Promise<Street[]> {
    const snapshot = await withLock(load);
    return snapshot.streets.map((s) => ({ ...s }));
  }

  async getStreet(streetId: string): Promise<Street | null> {
    const snapshot = await withLock(load);
    return snapshot.streets.find((s) => s.id === streetId) ?? null;
  }

  /** הפיתוח המקומי לא מחובר למאגר המרכזי, ולכן אין בו נתוני מדרכות. */
  async getSidewalk(code: string): Promise<StreetSidewalk | null> {
    void code;
    return null;
  }

  async createStreet(input: {
    code: string;
    name: string;
    quarterId?: string;
  }): Promise<Street> {
    return withLock(async () => {
      const snapshot = await load();
      const existing = snapshot.streets.find((s) => s.code === input.code);
      if (existing) return { ...existing };

      const assignment = STREET_ASSIGNMENTS[input.code] ?? {};
      const street: Street = {
        id: id("s"),
        name: input.name,
        code: input.code,
        quarterId: input.quarterId ?? assignment.quarterId ?? null,
        typology: assignment.typology ?? null,
        line: assignment.line ?? null,
        center: null,
        centerSource: null,
        gis: assignment.gis ?? null,
        verified: true,
        createdAt: new Date().toISOString(),
      };
      snapshot.streets.push(street);
      await persist(snapshot);
      return { ...street };
    });
  }

  async setStreetCenter(
    streetId: string,
    center: [number, number],
    source: "osm" | "municipal" | "staff",
  ): Promise<void> {
    await withLock(async () => {
      const snapshot = await load();
      const street = snapshot.streets.find((s) => s.id === streetId);
      if (!street) return;
      street.center = center;
      street.centerSource = source;
      await persist(snapshot);
    });
  }

  async setStreetSection(streetId: string, section: StreetSectionRecord): Promise<Street> {
    return withLock(async () => {
      const snapshot = await load();
      const index = snapshot.streets.findIndex((s) => s.id === streetId);
      if (index < 0) throw new Error("STREET_NOT_FOUND");
      const street = { ...snapshot.streets[index] };
      street.gis = { ...(street.gis ?? {}), section };
      snapshot.streets[index] = street;
      await persist(snapshot);
      return { ...street };
    });
  }

  async setStreetAssignment(input: {
    streetId: string;
    quarterId?: string | null;
    typology?: TypologyKey | null;
  }): Promise<Street> {
    return withLock(async () => {
      const snapshot = await load();
      const index = snapshot.streets.findIndex((s) => s.id === input.streetId);
      if (index < 0) throw new Error("STREET_NOT_FOUND");
      const street = { ...snapshot.streets[index] };
      if (input.quarterId !== undefined) street.quarterId = input.quarterId;
      if (input.typology !== undefined) street.typology = input.typology;
      snapshot.streets[index] = street;
      await persist(snapshot);
      return { ...street };
    });
  }

  async listContentImageSlots(): Promise<string[]> {
    const snapshot = await withLock(load);
    return Object.keys(snapshot.contentImages ?? {});
  }

  async readContentImage(
    slot: string,
  ): Promise<{ body: Buffer; contentType: string } | null> {
    const snapshot = await withLock(load);
    const row = snapshot.contentImages?.[slot];
    if (!row) return null;
    return {
      body: Buffer.from(row.dataBase64, "base64"),
      contentType: row.contentType,
    };
  }

  async setContentImage(input: {
    slot: string;
    dataUrl: string;
    alt?: string;
  }): Promise<void> {
    return withLock(async () => {
      const snapshot = await load();
      const decoded = decodeDataUrl(input.dataUrl);
      if (!decoded) throw new Error("PHOTO_FORMAT");
      if (decoded.body.byteLength > MAX_PHOTO_BYTES) throw new Error("PHOTO_TOO_LARGE");
      snapshot.contentImages = {
        ...(snapshot.contentImages ?? {}),
        [input.slot]: {
          contentType: decoded.mime,
          dataBase64: decoded.body.toString("base64"),
          alt: input.alt ?? "",
        },
      };
      await persist(snapshot);
    });
  }

  async deleteContentImage(slot: string): Promise<void> {
    return withLock(async () => {
      const snapshot = await load();
      if (snapshot.contentImages) delete snapshot.contentImages[slot];
      await persist(snapshot);
    });
  }

  async upsertVote(input: VoteInput): Promise<Vote> {
    return withLock(async () => {
      const snapshot = await load();
      const street = snapshot.streets.find((s) => s.id === input.streetId);
      if (!street) throw new Error("STREET_NOT_FOUND");

      const now = new Date().toISOString();
      const existing = snapshot.votes.find(
        (v) => v.userId === input.userId && v.streetId === input.streetId,
      );

      let photoId: string | null = existing?.photoId ?? null;
      if (input.photo?.dataUrl) {
        const decoded = decodeDataUrl(input.photo.dataUrl);
        if (!decoded) throw new Error("PHOTO_FORMAT");
        if (decoded.body.byteLength > MAX_PHOTO_BYTES) throw new Error("PHOTO_TOO_LARGE");
        await fs.mkdir(PHOTO_DIR, { recursive: true });
        // תמונה אחת לכל קול: שליחה חוזרת מחליפה ולא מוסיפה. ראו
        // supabase/migrations/20261001150000_one_photo_per_vote.sql.
        if (existing) {
          const stale = snapshot.photos.filter((p) => p.voteId === existing.id);
          snapshot.photos = snapshot.photos.filter((p) => p.voteId !== existing.id);
          for (const photo of stale) {
            await fs
              .unlink(path.join(PHOTO_DIR, photo.storagePath))
              .catch(() => undefined);
          }
        }
        const newPhotoId = id("p");
        const storagePath = `${newPhotoId}.${decoded.ext}`;
        await fs.writeFile(path.join(PHOTO_DIR, storagePath), decoded.body);
        snapshot.photos.push({
          id: newPhotoId,
          voteId: existing?.id ?? "",
          streetId: input.streetId,
          storagePath,
          status: "pending",
          source: "resident",
          createdAt: now,
          isDemo: false,
        });
        photoId = newPhotoId;
      }

      const vote: Vote = existing
        ? {
            ...existing,
            scores: input.scores,
            reason: input.reason,
            typologySuggestion: input.typologySuggestion ?? existing.typologySuggestion,
            quarterId: street.quarterId,
            typology: street.typology,
            photoId,
            updatedAt: now,
          }
        : {
            id: id("v"),
            streetId: input.streetId,
            quarterId: street.quarterId,
            typology: street.typology,
            typologySuggestion: input.typologySuggestion ?? null,
            scores: input.scores,
            reason: input.reason,
            photoId,
            userId: input.userId,
            createdAt: now,
            updatedAt: now,
            isDemo: false,
          };

      if (existing) {
        snapshot.votes = snapshot.votes.map((v) => (v.id === vote.id ? vote : v));
      } else {
        snapshot.votes.push(vote);
      }
      if (photoId) {
        snapshot.photos = snapshot.photos.map((p) =>
          p.id === photoId ? { ...p, voteId: vote.id } : p,
        );
      }
      await persist(snapshot);
      return { ...vote };
    });
  }

  async getUserVote(userId: string, streetId: string): Promise<Vote | null> {
    const snapshot = await withLock(load);
    return snapshot.votes.find((v) => v.userId === userId && v.streetId === streetId) ?? null;
  }

  async listVotes(filter?: { streetId?: string }): Promise<Vote[]> {
    const snapshot = await withLock(load);
    return snapshot.votes
      .filter((v) => !filter?.streetId || v.streetId === filter.streetId)
      .map((v) => ({ ...v }));
  }

  /** Admin upload: stored already published. See the Supabase store for why. */
  async createPhoto(input: {
    streetId: string;
    dataUrl: string;
    source: PhotoSource;
    status?: PhotoStatus;
  }): Promise<Photo> {
    return withLock(async () => {
      const snapshot = await load();
      const decoded = decodeDataUrl(input.dataUrl);
      if (!decoded) throw new Error("PHOTO_FORMAT");
      if (decoded.body.byteLength > MAX_PHOTO_BYTES) throw new Error("PHOTO_TOO_LARGE");
      await fs.mkdir(PHOTO_DIR, { recursive: true });
      const photoId = id("p");
      const storagePath = `${photoId}.${decoded.ext}`;
      await fs.writeFile(path.join(PHOTO_DIR, storagePath), decoded.body);
      const photo: Photo = {
        id: photoId,
        voteId: "",
        streetId: input.streetId,
        storagePath,
        status: input.status ?? "approved",
        source: input.source,
        createdAt: new Date().toISOString(),
        isDemo: input.source === "test",
      };
      snapshot.photos.push(photo);
      await persist(snapshot);
      return { ...photo };
    });
  }

  async listPhotos(filter?: { streetId?: string; status?: PhotoStatus }): Promise<Photo[]> {
    const snapshot = await withLock(load);
    return snapshot.photos
      .filter((p) => !filter?.streetId || p.streetId === filter.streetId)
      .filter((p) => !filter?.status || p.status === filter.status)
      .map((p) => ({ ...p }));
  }

  async readPhoto(photoId: string): Promise<{ body: Buffer; contentType: string } | null> {
    const snapshot = await withLock(load);
    const photo = snapshot.photos.find((p) => p.id === photoId);
    if (!photo) return null;
    try {
      const body = await fs.readFile(path.join(PHOTO_DIR, photo.storagePath));
      const ext = photo.storagePath.split(".").pop();
      return { body, contentType: ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg" };
    } catch {
      return null;
    }
  }

  async setPhotoStatus(photoId: string, status: PhotoStatus): Promise<void> {
    await withLock(async () => {
      const snapshot = await load();
      snapshot.photos = snapshot.photos.map((p) => (p.id === photoId ? { ...p, status } : p));
      await persist(snapshot);
    });
  }

  async createReport(input: {
    kind: ReportKind;
    streetId?: string | null;
    streetName: string;
    quarterId?: string | null;
    body: string;
    userId: string;
    dataUrl: string;
  }): Promise<Report> {
    return withLock(async () => {
      const snapshot = await load();
      const decoded = decodeDataUrl(input.dataUrl);
      if (!decoded) throw new Error("PHOTO_FORMAT");
      if (decoded.body.byteLength > MAX_PHOTO_BYTES) throw new Error("PHOTO_TOO_LARGE");
      await fs.mkdir(REPORT_DIR, { recursive: true });
      const reportId = id("r");
      await fs.writeFile(
        path.join(REPORT_DIR, `${reportId}.${decoded.ext}`),
        decoded.body,
      );
      const report: Report = {
        id: reportId,
        kind: input.kind,
        streetId: input.streetId ?? null,
        streetName: input.streetName,
        quarterId: input.quarterId ?? null,
        body: input.body,
        userId: input.userId,
        handled: false,
        createdAt: new Date().toISOString(),
      };
      snapshot.reports = [...(snapshot.reports ?? []), report];
      await persist(snapshot);
      return { ...report };
    });
  }

  async listReports(filter?: { kind?: ReportKind; handled?: boolean }): Promise<Report[]> {
    const snapshot = await withLock(load);
    return (snapshot.reports ?? [])
      .filter((r) => !filter?.kind || r.kind === filter.kind)
      .filter((r) => filter?.handled === undefined || r.handled === filter.handled)
      .map((r) => ({ ...r }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async readReportPhoto(
    reportId: string,
  ): Promise<{ body: Buffer; contentType: string } | null> {
    for (const ext of ["jpg", "png", "webp"]) {
      try {
        const body = await fs.readFile(path.join(REPORT_DIR, `${reportId}.${ext}`));
        return {
          body,
          contentType:
            ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg",
        };
      } catch {
        // הסיומת הבאה.
      }
    }
    return null;
  }

  async setReportHandled(reportId: string, handled: boolean): Promise<void> {
    await withLock(async () => {
      const snapshot = await load();
      snapshot.reports = (snapshot.reports ?? []).map((r) =>
        r.id === reportId ? { ...r, handled } : r,
      );
      await persist(snapshot);
    });
  }

  async listStreetStatuses(): Promise<StreetStatus[]> {
    const snapshot = await withLock(load);
    return snapshot.statuses.map((s) => ({ ...s }));
  }

  async setStreetStatus(input: {
    streetId: string;
    status: StatusKey;
    publicNote: string;
    updatedBy: string;
  }): Promise<StreetStatus> {
    return withLock(async () => {
      const snapshot = await load();
      const record: StreetStatus = {
        streetId: input.streetId,
        status: input.status,
        publicNote: input.publicNote,
        updatedBy: input.updatedBy,
        updatedAt: new Date().toISOString(),
      };
      const index = snapshot.statuses.findIndex((s) => s.streetId === input.streetId);
      if (index >= 0) snapshot.statuses[index] = record;
      else snapshot.statuses.push(record);
      await persist(snapshot);
      return record;
    });
  }

  async seedDemo(): Promise<number> {
    return withLock(async () => {
      const snapshot = await load();
      if (snapshot.votes.some((v) => v.isDemo)) return 0;
      const votes = buildDemoVotes(snapshot.streets);
      snapshot.votes.push(...votes);
      const statusKeys: StatusKey[] = ["under_review", "done"];
      snapshot.streets.slice(0, 8).forEach((street, index) => {
        if (snapshot.statuses.some((s) => s.streetId === street.id)) return;
        snapshot.statuses.push({
          streetId: street.id,
          status: statusKeys[index % statusKeys.length],
          publicNote: "נתוני הדגמה — לא עדכון עירוני אמיתי.",
          updatedBy: "demo",
          updatedAt: new Date().toISOString(),
        });
      });
      await persist(snapshot);
      return votes.length;
    });
  }

  async clearDemo(): Promise<number> {
    return withLock(async () => {
      const snapshot = await load();
      const before = snapshot.votes.length;
      snapshot.votes = snapshot.votes.filter((v) => !v.isDemo);
      // Test uploads are demo data by another name, and go with it.
      snapshot.photos = snapshot.photos.filter((p) => !p.isDemo && p.source !== "test");
      snapshot.statuses = snapshot.statuses.filter((s) => s.updatedBy !== "demo");
      await persist(snapshot);
      return before - snapshot.votes.length;
    });
  }
}
