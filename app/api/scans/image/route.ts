import { NextResponse } from "next/server";

import { supabase } from "../../../../lib/supabase";
import { getSessionUser } from "../../../../lib/session";
import { getDailyScanImagePath } from "../../../../lib/daily-scans";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

export async function GET(request: Request) {
  const user = await getSessionUser();

  if (!user) {
    return new NextResponse("Authentication required.", {
      status: 401,
    });
  }

  const filename =
    new URL(request.url).searchParams.get("file") || "";

  const safe = filename.replace(
    /[^a-zA-Z0-9._-]/g,
    "",
  );

  if (
    !filename ||
    filename !== safe ||
    filename.includes("..")
  ) {
    return new NextResponse(
      "Invalid image filename.",
      { status: 400 },
    );
  }

  try {
    const storagePath = await getDailyScanImagePath(
      user.id,
      filename,
    );

    const { data, error } = await supabase.storage
      .from("crop-images")
      .download(storagePath);

    if (error || !data) {
      return new NextResponse("Image not found.", {
        status: 404,
      });
    }

    const ext =
      filename.split(".").pop()?.toLowerCase() || "";

    return new NextResponse(data, {
      headers: {
        "Content-Type":
          MIME[ext] || "application/octet-stream",
        "Cache-Control":
          "private, max-age=3600",
      },
    });
  } catch (error) {
    console.error("Image retrieval error:", error);

    return new NextResponse(
      "Image not found.",
      { status: 404 },
    );
  }
}
