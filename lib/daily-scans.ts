import { randomUUID } from "node:crypto";

import { supabase } from "./supabase";

export type DailyScanRecord = {
  id: string;
  userId: string;
  dayNumber: number;
  capturedAt: string;
  dateKey: string;
  farmStartDate?: string;
  timezone?: string;
  imageFile: string;
  crop?: string;
  notes?: string;
  location?: {
    latitude: number;
    longitude: number;
    city?: string;
    district?: string;
    state?: string;
    country?: string;
    displayName?: string;
  };
  analysis: Record<string, unknown>;
};

function dateKeyFor(iso: string, timezone = "UTC") {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(iso));

    const map = Object.fromEntries(
      parts.map((p) => [p.type, p.value]),
    );

    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    return new Date(iso).toISOString().slice(0, 10);
  }
}

function dayDifference(a: string, b: string) {
  const ms =
    Date.parse(`${a}T00:00:00Z`) -
    Date.parse(`${b}T00:00:00Z`);

  return Math.round(ms / 86400000);
}

function normalizeRecord(record: any): DailyScanRecord {
  const timezone = record.timezone || "UTC";
  const capturedAt =
    record.capturedAt || new Date().toISOString();

  const dateKey =
    record.dateKey ||
    dateKeyFor(capturedAt, timezone);

  return {
    ...record,
    capturedAt,
    dateKey,
    timezone,
  };
}

function mapDatabaseRow(row: any): DailyScanRecord {
  return normalizeRecord({
    id: row.id,
    userId: row.user_id,
    dayNumber: row.day_number,
    capturedAt: row.captured_at,
    dateKey: row.date_key,
    farmStartDate: row.farm_start_date || undefined,
    timezone: row.timezone || "UTC",
    imageFile: row.image_file,
    crop: row.crop || undefined,
    notes: row.notes || undefined,
    location:
      row.latitude !== null && row.longitude !== null
        ? {
            latitude: row.latitude,
            longitude: row.longitude,
            city: row.city || undefined,
            district: row.district || undefined,
            state: row.state || undefined,
            country: row.country || undefined,
            displayName: row.display_name || undefined,
          }
        : undefined,
    analysis: row.analysis || {},
  });
}

export async function readDailyScans(
  userId: string,
): Promise<DailyScanRecord[]> {
  const { data, error } = await supabase
    .from("daily_scans")
    .select("*")
    .eq("user_id", userId)
    .order("captured_at", {
      ascending: true,
    });

  if (error) {
    throw new Error(
      `Unable to read daily scans: ${error.message}`,
    );
  }

  return (data || []).map(mapDatabaseRow);
}

type DailyScanInput = {
  capturedAt?: string;
  timezone?: string;
  farmStartDate?: string;
  crop?: string;
  notes?: string;
  location?: DailyScanRecord["location"];
  analysis: Record<string, unknown>;
};

export async function saveDailyScan(
  userId: string,
  file: File,
  record: DailyScanInput,
) {
  const scans = await readDailyScans(userId);

  const timezone = record.timezone || "UTC";

  const capturedAt =
    record.capturedAt ||
    new Date().toISOString();

  const dateKey = dateKeyFor(
    capturedAt,
    timezone,
  );

  // Day numbers come from the calendar date,
  // not the number of uploaded scans.
  const existingStart = scans.find(
    (s) => s.farmStartDate,
  )?.farmStartDate;

  const firstDate =
    record.farmStartDate ||
    existingStart ||
    (scans.length
      ? [...scans]
          .map((s) => normalizeRecord(s))
          .sort((a, b) =>
            a.dateKey.localeCompare(b.dateKey),
          )[0].dateKey
      : dateKey);

  const dayNumber = Math.max(
    1,
    dayDifference(dateKey, firstDate) + 1,
  );

  const extension =
    (
      file.name.split(".").pop() || "jpg"
    )
      .replace(/[^a-zA-Z0-9]/g, "")
      .toLowerCase() || "jpg";

  const filename =
    `obs-${dateKey}-${Date.now()}.${extension}`;

  /*
   * Store the image in Supabase Storage.
   */
  const storagePath =
    `${userId}/${filename}`;

  const fileBuffer = Buffer.from(
    await file.arrayBuffer(),
  );

  const { error: uploadError } =
    await supabase.storage
      .from("crop-images")
      .upload(storagePath, fileBuffer, {
        contentType:
          file.type || "image/jpeg",
        upsert: false,
      });

  if (uploadError) {
    throw new Error(
      `Unable to upload crop image: ${uploadError.message}`,
    );
  }

  const id =
    `${userId}-${Date.now()}-${randomUUID().slice(0, 8)}`;

  const location = record.location;

  const { error: insertError } =
    await supabase
      .from("daily_scans")
      .insert({
        id,
        user_id: userId,
        day_number: dayNumber,
        captured_at: capturedAt,
        date_key: dateKey,
        farm_start_date: firstDate,
        timezone,
        image_file: filename,
        crop: record.crop || null,
        notes: record.notes || null,

        latitude:
          location?.latitude ?? null,

        longitude:
          location?.longitude ?? null,

        city:
          location?.city || null,

        district:
          location?.district || null,

        state:
          location?.state || null,

        country:
          location?.country || null,

        display_name:
          location?.displayName || null,

        analysis: record.analysis || {},
      });

  if (insertError) {
    // If database insertion fails after the image upload,
    // remove the uploaded image so we don't leave an orphan.
    await supabase.storage
      .from("crop-images")
      .remove([storagePath]);

    throw new Error(
      `Unable to save daily scan: ${insertError.message}`,
    );
  }

  return {
    ...record,
    id,
    userId,
    dayNumber,
    capturedAt,
    dateKey,
    timezone,
    farmStartDate: firstDate,
    imageFile: filename,
  } satisfies DailyScanRecord;
}

/**
 * Returns the Supabase Storage path for a scan image.
 */
export function getDailyScanImagePath(
  userId: string,
  filename: string,
) {
  return `${userId}/${filename}`;
}
