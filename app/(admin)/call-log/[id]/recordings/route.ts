import { NextResponse, type NextRequest } from "next/server";
import { listRecordingParts, RecordingError, recordingErrorMessage } from "@/lib/call-log/recordings";
import { recordingDeps } from "@/lib/call-log/recordings-server";

export const dynamic = "force-dynamic";

/**
 * GET /call-log/<id>/recordings — the "Listen to call" popup's list of parts
 * (number, length, start). Office staff only. Never Quo's link.
 */
export async function GET(_request: NextRequest, { params }: { params: { id: string } }) {
  try {
    const parts = await listRecordingParts(params.id, recordingDeps());
    return NextResponse.json({ ok: true, parts }, { headers: { "cache-control": "private, no-store" } });
  } catch (e) {
    const err = e instanceof RecordingError ? e : new RecordingError("quo_unavailable", 502);
    console.error(`[call-log recording] list failed: ${err.code}`);
    return NextResponse.json(
      { ok: false, message: recordingErrorMessage(err.code) },
      { status: err.status, headers: { "cache-control": "private, no-store" } },
    );
  }
}
