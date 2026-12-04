import { todayISO as validationTodayISO } from "./validation";

const DATE_FORMAT = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
});

const TIME_FORMAT = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

function parseDate(value: string | undefined): Date | null {
  if (!value) return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const [, y, m, d] = dateOnly.map(Number);
    const parsed = new Date(y!, m! - 1, d!);
    return parsed.getFullYear() === y && parsed.getMonth() === m! - 1 && parsed.getDate() === d
      ? parsed
      : null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Formatters never throw: empty or invalid input renders as "—". */
export const fmtDate = (d?: string) => {
  const p = parseDate(d);
  return p ? DATE_FORMAT.format(p) : "—";
};

export const fmtDateTime = (d?: string) => {
  const p = parseDate(d);
  return p ? `${DATE_FORMAT.format(p)} · ${TIME_FORMAT.format(p)}` : "—";
};

export const fmtTime = (t?: string) => {
  if (!t) return "—";
  const [h, m] = t.split(":").map(Number);
  if (h == null || m == null || Number.isNaN(h) || Number.isNaN(m)) return "—";
  return TIME_FORMAT.format(new Date(2000, 0, 1, h, m));
};

export const fmtRange = (a: string, b: string) =>
  !a || !b || a === b ? fmtDate(a || b) : `${fmtDate(a)} – ${fmtDate(b)}`;

export const todayISO = () => validationTodayISO();
