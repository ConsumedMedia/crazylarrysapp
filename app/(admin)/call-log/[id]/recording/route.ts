import { type NextRequest } from "next/server";
import { RecordingError, streamRecordingPart } from "@/lib/call-log/recordings";
import { recordingDeps } from "@/lib/call-log/recordings-server";

export const dynamic = "force-dynamic";

/**
 * GET /call-log/<id>/recording?part=N — the audio for the popup's player.
 * Office staff only. The audio comes from Quo through this route, so Quo's
 * link never reaches the browser; the browser's Range header is passed on so
 * seeking works. Never cached.
 */
export async function GET(request: NextRequest, { params }: { params: { id: string } }) {
  try {
    const r = await streamRecordingPart(
      params.id,
      request.nextUrl.searchParams.get("part"),
      request.headers.get("range"),
      recordingDeps(),
    );
    return new Response(r.body, { status: r.status, headers: r.headers });
  } catch (e) {
    const err = e instanceof RecordingError ? e : new RecordingError("upstream_failed", 502);
    console.error(`[call-log recording] audio failed: ${err.code}`);
    return new Response(null, { status: err.status, headers: { "cache-control": "private, no-store" } });
  }
}
