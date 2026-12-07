"use client";

import { useEffect, useRef, useState } from "react";
import { prettyPhone, toE164US } from "@/lib/notifications/phone";

/**
 * "Call the customer" for the driver app. Drivers work from iPads that can't
 * place ordinary calls, so a bare tel: link often does nothing. Tapping the
 * phone icon (Jobs list) or the number (job page) opens a sheet with the number
 * in large digits, a Copy number button, and a Call link for devices that can
 * dial. Drivers then call from their own phones.
 *
 * Bottom sheet on a phone, centred box from sm up (iPad portrait and
 * landscape). Close, Esc or a tap outside closes it; focus goes back to the
 * button that opened it. Focus is not trapped.
 *
 * The number stays in the page: it is never logged and never sent anywhere.
 * With no usable number this renders nothing, so the sheet can't open.
 */

/** "(614) 555-0123" for US numbers; anything else is shown as stored. */
export function displayPhone(raw: string): string {
  const e164 = toE164US(raw);
  const pretty = e164 ? prettyPhone(e164) : null;
  return pretty && pretty !== e164 ? pretty : raw.trim();
}

/** The tel: target: E.164 when we can tell, otherwise the stored digits. */
export function telHref(raw: string): string {
  const e164 = toE164US(raw);
  return `tel:${e164 ?? raw.replace(/[^\d+]/g, "")}`;
}

const hasDigits = (raw: string | null | undefined): raw is string => !!raw && /\d/.test(raw);

/** Clipboard API first; the old select-and-copy for browsers that refuse it. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the old way */
  }
  try {
    if (typeof document === "undefined") return false;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

const PhoneIcon = ({ size }: { size: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
    <path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.4-1.2a2 2 0 0 1 2.1-.5c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2Z" />
  </svg>
);

type CopyState = "idle" | "copied" | "failed";

export function CallCustomer({
  phone,
  name,
  variant,
  copy = copyText,
}: {
  phone: string | null | undefined;
  name: string;
  /** "icon": the square button on a Jobs row. "number": the number itself, on the job page. */
  variant: "icon" | "number";
  /** Tests replace this; the app uses the default. */
  copy?: (text: string) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const trigger = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (copyState === "idle") return;
    const t = setTimeout(() => setCopyState("idle"), 2000);
    return () => clearTimeout(t);
  }, [copyState]);

  if (!hasDigits(phone)) return null;

  const shown = displayPhone(phone);
  const headingId = "call-customer-heading";

  const show = () => {
    setCopyState("idle");
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const doCopy = () =>
    copy(shown).then(
      (ok) => setCopyState(ok ? "copied" : "failed"),
      () => setCopyState("failed"),
    );

  return (
    <>
      {variant === "icon" ? (
        <button
          ref={trigger}
          type="button"
          onClick={show}
          aria-label="Call customer"
          aria-haspopup="dialog"
          className="cl-btn grid w-12 flex-none place-items-center border-2 border-ink text-ink hover:bg-tint"
        >
          <PhoneIcon size={18} />
        </button>
      ) : (
        <button
          ref={trigger}
          type="button"
          onClick={show}
          aria-haspopup="dialog"
          className="cl-btn mt-1 inline-flex min-h-11 items-center gap-2 cl-nums text-[15px] font-bold text-teal-tint-ink underline"
        >
          <PhoneIcon size={16} />
          {shown}
        </button>
      )}

      {open && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-[rgba(6,8,11,0.72)] sm:items-center sm:p-3"
          onClick={(e) => {
            if (e.target === e.currentTarget) close();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") close();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={headingId}
            className="w-full border-t-2 border-line-strong bg-surface pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl sm:max-w-md sm:border-2 sm:pb-0"
          >
            <div className="flex items-center justify-between gap-3 border-b-2 border-line-strong px-4 py-3">
              <div className="min-w-0">
                <div className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink-3">Call customer</div>
                <div id={headingId} className="truncate text-[16px] font-extrabold tracking-[-0.01em]">
                  {name}
                </div>
              </div>
              <button
                type="button"
                onClick={close}
                autoFocus
                className="cl-btn min-h-11 border-2 border-ink px-4 text-[13px] font-extrabold hover:bg-tint"
              >
                Close
              </button>
            </div>

            <div className="flex flex-col gap-3 px-4 py-5">
              <div
                data-testid="call-customer-number"
                className="cl-nums select-all text-center text-[34px] font-extrabold leading-none tracking-[-0.01em] text-ink sm:text-[40px]"
              >
                {shown}
              </div>
              <p className="text-center text-[13px] text-ink-2">Call from your phone. Copy the number, or dial it.</p>

              <button
                type="button"
                onClick={doCopy}
                className={`cl-btn min-h-14 px-4 text-[16px] font-extrabold ${
                  copyState === "copied" ? "bg-teal text-white" : "bg-ink text-surface"
                }`}
              >
                {copyState === "copied" ? "✓ Copied" : "Copy number"}
              </button>
              <p role="status" aria-live="polite" className="min-h-[1.25em] text-center text-[13px] font-bold text-ink-2">
                {copyState === "copied"
                  ? "Number copied."
                  : copyState === "failed"
                    ? "Couldn't copy. Press and hold the number to copy it."
                    : ""}
              </p>

              <a
                href={telHref(phone)}
                className="cl-btn flex min-h-14 items-center justify-center gap-2 border-2 border-ink px-4 text-[16px] font-extrabold text-ink hover:bg-tint"
              >
                <PhoneIcon size={18} />
                Call (on a phone)
              </a>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
