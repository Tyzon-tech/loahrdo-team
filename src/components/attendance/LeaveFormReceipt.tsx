import { LEAVE_TYPES, leaveStatusLabel, type LeaveRequest } from "@/lib/leaves";
import { fmtDate, fmtDateTime } from "@/lib/format";

export function LeaveFormReceipt({ request: r }: { request: LeaveRequest }) {
  const isOther = !["V", "S", "B", "E"].includes(r.code);
  const creditedMark = r.credited === 1 ? "✓" : "";
  const notCreditedMark = r.credited === 0 ? "✓" : "";
  const shownBalances = r.balances ?? r.profile_balances ?? null;

  return (
    <article
      id="leave-print"
      className="mx-auto max-w-[820px] space-y-3.5 bg-white p-5 font-sans text-black sm:p-8"
    >
      <style>{`@media print { body * { visibility:hidden } #leave-print, #leave-print * { visibility:visible } #leave-print { position:absolute;inset:0;max-width:none;padding:10mm;font-size:11px } @page { size:A4; margin:0 } }`}</style>

      <LeaveFormHeader />
      <LeaveNotes />

      {/* Employee Info */}
      <div className="space-y-2 pt-1 text-sm">
        <div className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
          <div className="flex min-w-[260px] flex-1 items-baseline gap-2">
            <span className="shrink-0">Employee Name:</span>
            <span className="flex-1 border-b border-black px-1.5 font-medium">
              {r.employee_name}
            </span>
          </div>
          <div className="flex w-full items-baseline gap-2 sm:w-56">
            <span className="shrink-0">Date of filing:</span>
            <span className="flex-1 border-b border-black px-1.5 font-medium">
              {fmtDate(r.created_at)}
            </span>
          </div>
        </div>
        <div className="flex items-baseline gap-2 sm:max-w-[66%]">
          <span className="shrink-0">Department:</span>
          <span className="flex-1 border-b border-black px-1.5 font-medium">{r.department}</span>
        </div>
      </div>

      {/* Reason for Leave */}
      <LeaveBand>REASON FOR LEAVE</LeaveBand>
      <div className="space-y-3 px-1 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          {(["V", "S", "B", "E"] as const).map((code) => (
            <span key={code} className="inline-flex items-center gap-2">
              <PaperCheck checked={r.code === code} />
              <span>{LEAVE_TYPES[code]}</span>
            </span>
          ))}
          <span className="inline-flex items-center gap-2">
            <PaperCheck checked={isOther} />
            <span>Others:</span>
            <span className="inline-block min-w-20 border-b border-black px-1 text-center font-medium">
              {isOther ? LEAVE_TYPES[r.code] : ""}
            </span>
          </span>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="shrink-0 font-bold">REASON:</span>
          <span className="flex-1 whitespace-pre-wrap border-b border-black px-1 pb-0.5">
            {r.reason}
          </span>
        </div>
      </div>

      {/* Leave Requested */}
      <LeaveBand>LEAVE REQUESTED</LeaveBand>
      <div className="space-y-4 px-1 text-sm">
        <div className="flex flex-wrap items-baseline justify-center gap-x-5 gap-y-2">
          <span className="inline-flex items-baseline gap-1.5">
            <span>From</span>
            <span className="inline-block min-w-32 border-b border-black px-2 text-center font-medium">
              {fmtDate(r.dates[0]!)}
            </span>
          </span>
          <span className="inline-flex items-baseline gap-1.5">
            <span>to:</span>
            <span className="inline-block min-w-32 border-b border-black px-2 text-center font-medium">
              {fmtDate(r.dates.at(-1)!)}
            </span>
          </span>
          <span className="inline-flex items-baseline gap-1.5">
            <span>Total Number of Days Requested:</span>
            <span className="inline-block min-w-14 border-b border-black px-2 text-center font-medium">
              {r.dates.length}
            </span>
          </span>
        </div>
        {r.dates.length > 1 && (
          <p className="text-center text-xs text-neutral-700">
            Working dates: {r.dates.map((date) => fmtDate(date)).join(", ")}
          </p>
        )}
        <div className="mx-auto flex max-w-md flex-col items-center">
          <div className="flex w-full items-end gap-2">
            <span className="shrink-0 pb-0.5 text-sm">Employee&apos;s Signature:</span>
            <div className="flex-1 border-b border-black pb-0.5 text-center">
              {r.employee_signature ? (
                <img
                  src={r.employee_signature}
                  alt="Employee's Signature"
                  className="mx-auto h-11 max-w-full object-contain"
                />
              ) : (
                <div className="h-9" />
              )}
            </div>
          </div>
          <span className="mt-0.5 text-xs text-neutral-700">{r.employee_name}</span>
        </div>
      </div>

      {/* Recommending Approval */}
      <LeaveBand>RECOMMENDING APPROVAL</LeaveBand>
      <div className="grid gap-8 px-4 pt-1 sm:grid-cols-2">
        <SignatureLine
          image={!r.president_required ? r.recommender_signature : null}
          name={!r.president_required ? r.recommender_name : ""}
          label="Department Head/ Immediate Supervisor"
        />
        <SignatureLine
          image={r.president_required ? r.recommender_signature : null}
          name={r.president_required ? r.recommender_name : ""}
          label="President / CEO"
        />
      </div>

      {/* For HR USE ONLY */}
      <LeaveBand centered>For HR USE ONLY</LeaveBand>
      <div className="mx-auto max-w-md pt-1 text-center text-sm">
        <div className="flex items-end gap-2">
          <span className="shrink-0 pb-0.5">Received by:</span>
          <div className="flex-1 border-b border-black pb-0.5">
            {r.hr_signature ? (
              <img
                src={r.hr_signature}
                alt="Human Resources Development Office signature"
                className="mx-auto h-11 max-w-full object-contain"
              />
            ) : (
              <div className="h-9" />
            )}
            {r.hr_name && <p className="text-xs font-medium">{r.hr_name}</p>}
          </div>
        </div>
        <p className="mt-1 text-xs">Human Resources Development Office</p>
      </div>

      <div className="grid border border-black text-xs sm:grid-cols-2">
        <div className="space-y-1.5 border-b border-black px-3 py-2.5 sm:border-b-0 sm:border-r">
          <p className="flex flex-wrap items-baseline gap-x-1.5">
            <span>Utilized Leave/s:</span>
            <Blank value={shownBalances?.usedSl} />
            <span>Sick leave</span>
            <Blank value={shownBalances?.usedVl} />
            <span>Vacation Leave</span>
          </p>
          <p className="flex flex-wrap items-baseline gap-x-1.5">
            <span>Remaining Leave/s:</span>
            <Blank value={shownBalances?.remainingSl} />
            <span>Sick leave</span>
            <Blank value={shownBalances?.remainingVl} />
            <span>Vacation Leave</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-1.5 px-3 py-2.5">
          <span className="inline-flex items-baseline gap-1">
            <span className="inline-block w-10 border-b border-black text-center font-bold">
              {creditedMark}
            </span>
            <span>Credited</span>
          </span>
          <span className="inline-flex items-baseline gap-1">
            <span className="inline-block w-10 border-b border-black text-center font-bold">
              {notCreditedMark}
            </span>
            <span>not credited</span>
          </span>
        </div>
      </div>

      {(r.note || r.decided_at || (r.status === "approved" && !shownBalances)) && (
        <p className="text-[11px] text-neutral-700">
          <strong>{leaveStatusLabel(r.status, r.president_required)}</strong>
          {r.decided_at ? ` · ${fmtDateTime(r.decided_at)}` : ""}
          {r.note ? ` · ${r.note}` : ""}
          {r.status === "approved" && !shownBalances
            ? r.credited === 0
              ? " · Not credited (no SL/VL deduction)."
              : " · Leave balances appear after Excel sync completes."
            : ""}
        </p>
      )}

      <LeaveFormFooter reference={r.id} />
    </article>
  );
}

export function LeaveFormHeader() {
  return (
    <header className="grid grid-cols-[72px_1fr] border border-black text-black sm:grid-cols-[118px_1fr_164px]">
      <div className="flex items-center justify-center border-r border-black p-2">
        <img
          src="/loa-logo.png"
          alt="Lyceum of Alabang seal"
          className="h-16 w-16 object-contain sm:h-24 sm:w-24"
        />
      </div>
      <div className="flex flex-col text-center">
        <div className="border-b border-black px-3 py-2.5">
          <h2 className="text-lg font-bold tracking-wide sm:text-2xl">LYCEUM OF ALABANG</h2>
          <p className="text-[11px] font-medium tracking-wide sm:text-xs">
            ISO 9001:2015 CERTIFIED
          </p>
        </div>
        <div className="flex flex-1 flex-col justify-center px-3 py-2">
          <p className="text-[11px] font-bold tracking-wide sm:text-xs">
            HUMAN RESOURCE DEVELOPMENT OFFICE
          </p>
          <h3 className="mt-1 text-lg font-bold tracking-wide sm:text-2xl">LEAVE FORM</h3>
        </div>
      </div>
      <dl className="col-span-2 grid grid-cols-2 border-t border-black text-[11px] sm:col-span-1 sm:block sm:border-l sm:border-t-0">
        {[
          ["Document No:", "LOA-HRDO-LF-034"],
          ["Revision No.:", "01"],
          ["Effective Date:", "August 20, 2025"],
          ["Page No.:", "1 of 1"],
        ].map(([label, value]) => (
          <div
            key={label}
            className="border-b border-black px-2 py-1 last:border-b-0 sm:px-2.5 sm:py-1"
          >
            <dt className="text-[10px] leading-tight">{label}</dt>
            <dd className="text-center text-xs font-semibold leading-snug">{value}</dd>
          </div>
        ))}
      </dl>
    </header>
  );
}

export function LeaveBand({
  children,
  centered = false,
}: {
  children: React.ReactNode;
  centered?: boolean;
}) {
  return (
    <h4
      className={`border border-black bg-neutral-100 px-2.5 py-0.5 text-xs font-bold tracking-wide text-black ${
        centered ? "text-center" : "text-left"
      }`}
    >
      {children}
    </h4>
  );
}

export function LeaveFormFooter({ reference }: { reference?: string }) {
  return (
    <footer className="border-t border-black pt-1.5 text-right text-[10px] leading-snug text-black">
      <p className="font-medium">ISO 9001:2015 QMS Document</p>
      <p>
        This is a controlled document and is subject to revision control requirement. Users should
        verify latest revision.
      </p>
      {reference && <p className="mt-0.5 text-neutral-600">Ref: {reference}</p>}
    </footer>
  );
}

export function PaperCheck({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className="inline-flex h-4 w-5 shrink-0 items-center justify-center rounded-[3px] border border-black text-xs font-bold leading-none"
    >
      {checked ? "✓" : ""}
    </span>
  );
}

function Blank({ value }: { value: number | null | undefined }) {
  return (
    <span className="inline-block min-w-8 border-b border-black px-1 text-center font-semibold tabular-nums">
      {value ?? ""}
    </span>
  );
}

function SignatureLine({
  image,
  name,
  label,
}: {
  image: string | null;
  name: string;
  label: string;
}) {
  return (
    <div className="text-center text-xs">
      <div className="flex h-12 items-end justify-center pb-0.5">
        {image ? (
          <img src={image} alt={`${label} signature`} className="max-h-11 object-contain" />
        ) : null}
      </div>
      <div className="border-t border-black pt-1">
        {name && <p className="font-medium">{name}</p>}
        <p>{label}</p>
      </div>
    </div>
  );
}

export function LeaveNotes() {
  return (
    <div className="border border-black px-3 py-2 text-[11px] leading-snug text-black">
      <p className="font-bold">NOTE:</p>
      <ol className="ml-4 list-decimal space-y-0.5">
        <li>
          Employees who go on sick leave for two consecutive days and beyond should attach his/her
          medical certificate. Sick leaves made upon doctor&apos;s advice should likewise be
          supported by a medical certificate to that effect.
        </li>
        <li>
          Application for sick leaves should be filed on the{" "}
          <strong className="underline">date of reporting back to work.</strong>
        </li>
        <li>
          In cases of <strong className="underline">vacation and other leaves</strong>, the employee
          must state the reason for going on such leave and the corresponding application shall be
          filed <strong>five days before the start of leave applied for.</strong>
        </li>
      </ol>
    </div>
  );
}
