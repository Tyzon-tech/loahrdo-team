import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Copy, Download, KeyRound, LockOpen, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LoadingPanel } from "@/components/app/LoadingPanel";
import { unwrap } from "@/lib/api";
import { DEPARTMENT_LABELS } from "@/lib/attendance";
import type { Role } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ROLE_TITLES } from "@/lib/workflow";
import { buildXlsxWorkbook, type XlsxRow, type XlsxSheet } from "@/lib/xlsx-export";
import {
  createRegisteredAccountFn,
  listRegisteredAccountsFn,
  resetUserPasswordFn,
  unlockUserAccountFn,
} from "@/server-functions";

const PAGE_SIZE = 25;

type GroupFilter = "ALL" | "NON_TEACHING" | "BASIC_ED" | "COLLEGE" | "OTHER";
type StatusFilter = "all" | "active" | "locked" | "must_change";

const GROUP_FILTERS: Array<{ value: GroupFilter; label: string }> = [
  { value: "ALL", label: "All" },
  { value: "NON_TEACHING", label: "Non-Teaching" },
  { value: "BASIC_ED", label: "Basic Education" },
  { value: "COLLEGE", label: "College" },
  { value: "OTHER", label: "Other / Admin" },
];

export function RegisteredAccountsSettings({
  currentUserId,
  isSuperAdmin,
}: {
  currentUserId: string;
  isSuperAdmin: boolean;
}) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [groupFilter, setGroupFilter] = useState<GroupFilter>("ALL");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState({ name: "", email: "", department: "" });
  const [addError, setAddError] = useState("");
  const [adding, setAdding] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [issuedPassword, setIssuedPassword] = useState<{
    userId: string;
    name: string;
    email: string;
    temporaryPassword: string;
  } | null>(null);

  const query = useQuery({
    queryKey: ["registered-accounts"],
    queryFn: () => unwrap(listRegisteredAccountsFn()),
  });

  if (query.isPending) return <LoadingPanel label="Loading registered accounts" />;

  if (query.isError) {
    return (
      <div role="alert" className="rounded-md border border-destructive/40 p-4">
        <p className="font-medium">Registered accounts could not be loaded.</p>
        <p className="mt-1 text-sm text-muted-foreground">
          {query.error instanceof Error ? query.error.message : "Please try again."}
        </p>
        <Button
          type="button"
          variant="outline"
          className="mt-3"
          onClick={() => void query.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  }

  const accounts = query.data ?? [];
  const selected = selectedId ? (accounts.find((a) => a.id === selectedId) ?? null) : null;

  const groupCounts: Record<GroupFilter, number> = {
    ALL: accounts.length,
    NON_TEACHING: accounts.filter((a) => a.attendanceGroup === "NON_TEACHING").length,
    BASIC_ED: accounts.filter((a) => a.attendanceGroup === "BASIC_ED").length,
    COLLEGE: accounts.filter((a) => a.attendanceGroup === "COLLEGE").length,
    OTHER: accounts.filter((a) => !a.attendanceGroup).length,
  };

  const term = search.trim().toLowerCase();
  const filtered = accounts.filter((account) => {
    if (groupFilter === "OTHER") {
      if (account.attendanceGroup) return false;
    } else if (groupFilter !== "ALL" && account.attendanceGroup !== groupFilter) {
      return false;
    }
    if (statusFilter === "active" && account.isLocked) return false;
    if (statusFilter === "locked" && !account.isLocked) return false;
    if (statusFilter === "must_change" && !account.mustChangePassword) return false;
    if (!term) return true;
    return (
      account.name.toLowerCase().includes(term) ||
      account.email.toLowerCase().includes(term) ||
      account.department.toLowerCase().includes(term) ||
      (ROLE_TITLES[account.role as Role] ?? account.role).toLowerCase().includes(term)
    );
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const slice = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  function canResetAccount(account: (typeof accounts)[number]) {
    if (account.id === currentUserId) return false;
    if (account.isSuperAdmin) return false;
    return isSuperAdmin || account.role !== "admin";
  }

  function canUnlockAccount(account: (typeof accounts)[number]) {
    if (!account.isLocked) return false;
    return isSuperAdmin || (!account.isSuperAdmin && account.role !== "admin");
  }

  async function handleResetPassword(account: (typeof accounts)[number]) {
    if (busyId) return;
    if (
      !window.confirm(
        `Reset password for ${account.name} (${account.email})? Active sessions will be signed out and a temporary password will be issued.`,
      )
    ) {
      return;
    }
    setBusyId(account.id);
    setIssuedPassword(null);
    try {
      const result = await unwrap(resetUserPasswordFn({ data: { userId: account.id } }));
      await queryClient.invalidateQueries({ queryKey: ["registered-accounts"] });
      if (result.temporaryPassword) {
        setIssuedPassword({
          userId: account.id,
          name: account.name,
          email: result.email,
          temporaryPassword: result.temporaryPassword,
        });
        toast.success(`Temporary password issued for ${result.email}.`);
      } else {
        toast.success(`Password reset email sent to ${result.email}.`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Password reset failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleUnlock(account: (typeof accounts)[number]) {
    if (busyId) return;
    setBusyId(account.id);
    try {
      await unwrap(unlockUserAccountFn({ data: { userId: account.id } }));
      await queryClient.invalidateQueries({ queryKey: ["registered-accounts"] });
      toast.success(`Unlocked ${account.email}.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not unlock account.");
    } finally {
      setBusyId(null);
    }
  }

  async function copyIssuedPassword() {
    if (!issuedPassword) return;
    try {
      await navigator.clipboard.writeText(issuedPassword.temporaryPassword);
      toast.success("Temporary password copied.");
    } catch {
      toast.error("Copy failed. Select and copy the password manually.");
    }
  }

  function groupLabelFor(group: string | null) {
    if (group && group in DEPARTMENT_LABELS) {
      return DEPARTMENT_LABELS[group as keyof typeof DEPARTMENT_LABELS];
    }
    return "Other / Admin";
  }

  async function handleAddAccount(event: React.FormEvent) {
    event.preventDefault();
    if (adding) return;
    setAdding(true);
    setAddError("");
    try {
      const created = await unwrap(createRegisteredAccountFn({ data: addForm }));
      await queryClient.invalidateQueries({ queryKey: ["registered-accounts"] });
      setAddForm({ name: "", email: "", department: "" });
      setAddOpen(false);
      toast.success(`Added ${created.name} (${created.email}).`);
    } catch (error) {
      setAddError(error instanceof Error ? error.message : "Could not add account.");
    } finally {
      setAdding(false);
    }
  }

  async function handleExportExcel() {
    if (exporting || filtered.length === 0) return;
    setExporting(true);
    try {
      const headers = [
        "NAME",
        "INSTITUTIONAL EMAIL",
        "DEPARTMENT / OFFICE",
        "ROLE",
        "STATUS",
        "SIGN-IN METHOD",
        "COE ACCESS",
        "LATE & ABSENCES",
      ];
      const minWidths = [38, 38, 30, 18, 16, 20, 15, 17];

      const sheetGroups: Array<{
        key: string;
        sheetName: string;
        items: typeof filtered;
      }> = [
        {
          key: "NON_TEACHING",
          sheetName: "NON TEACHING",
          items: filtered.filter((a) => a.attendanceGroup === "NON_TEACHING"),
        },
        {
          key: "BASIC_ED",
          sheetName: "BASIC EDUCATION",
          items: filtered.filter((a) => a.attendanceGroup === "BASIC_ED"),
        },
        {
          key: "COLLEGE",
          sheetName: "COLLEGE",
          items: filtered.filter((a) => a.attendanceGroup === "COLLEGE"),
        },
        {
          key: "OTHER",
          sheetName: "OTHER & ADMIN",
          items: filtered.filter((a) => !a.attendanceGroup),
        },
      ].filter((g) => g.items.length > 0);

      const sheets: XlsxSheet[] = sheetGroups.map((group) => {
        const byDept = new Map<string, typeof filtered>();
        for (const account of group.items) {
          const dept = (account.department || "GENERAL").trim().toUpperCase();
          const list = byDept.get(dept) ?? [];
          list.push(account);
          byDept.set(dept, list);
        }
        const sortedDepts = [...byDept.entries()].sort(([a], [b]) => a.localeCompare(b));
        const rows: XlsxRow[] = [];
        sortedDepts.forEach(([dept, members], idx) => {
          if (idx > 0) rows.push({ kind: "spacer" });
          rows.push({ kind: "section", label: dept });
          const sortedMembers = [...members].sort((a, b) => a.name.localeCompare(b.name));
          for (const account of sortedMembers) {
            rows.push({
              kind: "data",
              cells: [
                account.name,
                account.email,
                account.department || "General",
                account.isSuperAdmin
                  ? "Super Admin"
                  : (ROLE_TITLES[account.role as Role] ?? account.role),
                account.isLocked
                  ? "Locked"
                  : account.mustChangePassword
                    ? "Temp password pending"
                    : "Active",
                account.hasPassword ? "Password & Google" : "Google Sign-In",
                account.hasCoeAccess ? "Yes" : "No",
                account.attendanceGroup ? "Yes" : "No",
              ],
            });
          }
        });
        return { name: group.sheetName, headers, minWidths, rows };
      });

      const bytes = await buildXlsxWorkbook(sheets);
      const blob = new Blob([bytes.buffer as ArrayBuffer], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      const dateStamp = new Date().toISOString().slice(0, 10);
      anchor.download = `loa-registered-accounts-${groupFilter.toLowerCase()}-${dateStamp}.xlsx`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      toast.success(`Exported ${filtered.length} account(s) across ${sheets.length} sheet(s).`);
    } catch {
      toast.error("Could not export Excel file.");
    } finally {
      setExporting(false);
    }
  }

  return (
    <section className="space-y-4" aria-label="Registered accounts">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter by classification">
          {GROUP_FILTERS.map((item) => {
            const active = groupFilter === item.value;
            return (
              <button
                key={item.value}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setGroupFilter(item.value);
                  setPage(1);
                }}
                className={cn(
                  "inline-flex min-h-9 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition-colors",
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-foreground hover:bg-muted/60",
                )}
              >
                <span>{item.label}</span>
                <span
                  className={cn(
                    "tabular-nums",
                    active ? "text-primary-foreground/85" : "text-muted-foreground",
                  )}
                >
                  {groupCounts[item.value]}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-9"
            disabled={exporting || filtered.length === 0}
            onClick={() => void handleExportExcel()}
          >
            <Download className="mr-1.5 h-4 w-4" aria-hidden />
            {exporting ? "Exporting..." : "Export Excel"}
          </Button>
          <Button
            type="button"
            size="sm"
            className="min-h-9"
            onClick={() => {
              setAddError("");
              setAddOpen(true);
            }}
          >
            <UserPlus className="mr-1.5 h-4 w-4" aria-hidden />
            Add account
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <Input
          type="search"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(1);
          }}
          placeholder="Search name, email, or office"
          aria-label="Search registered accounts"
          className="h-10 sm:max-w-sm"
        />
        <select
          aria-label="Filter by account status"
          className="h-10 rounded-md border border-input bg-background px-3 text-sm sm:w-56"
          value={statusFilter}
          onChange={(event) => {
            setStatusFilter(event.target.value as StatusFilter);
            setPage(1);
          }}
        >
          <option value="all">All statuses</option>
          <option value="active">Active</option>
          <option value="locked">Locked</option>
          <option value="must_change">Temporary password pending</option>
        </select>
      </div>

      {slice.length ? (
        <div className="overflow-x-auto rounded-md border bg-background">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Name &amp; Institutional Email
                </th>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Classification &amp; Office
                </th>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Role &amp; Status
                </th>
                <th scope="col" className="px-4 py-2.5 text-right font-medium">
                  Profile
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {slice.map((account) => (
                <tr
                  key={account.id}
                  onClick={() => setSelectedId(account.id)}
                  className="cursor-pointer transition-colors hover:bg-muted/40"
                >
                  <td className="px-4 py-2.5">
                    <p className="font-medium text-foreground">{account.name}</p>
                    <p className="break-all text-xs text-muted-foreground">{account.email}</p>
                  </td>
                  <td className="px-4 py-2.5">
                    <p className="text-foreground">{groupLabelFor(account.attendanceGroup)}</p>
                    <p className="text-xs text-muted-foreground">
                      {account.department || "General"}
                    </p>
                  </td>
                  <td className="px-4 py-2.5">
                    <p className="text-foreground">
                      {account.isSuperAdmin
                        ? "Super Admin"
                        : (ROLE_TITLES[account.role as Role] ?? account.role)}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {account.isLocked
                        ? "Locked"
                        : account.mustChangePassword
                          ? "Temp password pending"
                          : account.hasPassword
                            ? "Password & Google"
                            : "Google Sign-In"}
                    </p>
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        setSelectedId(account.id);
                      }}
                      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      Open
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="rounded-md border bg-background p-4 text-sm text-muted-foreground">
          No registered accounts match your current filters.
        </p>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>
            Showing {(safePage - 1) * PAGE_SIZE + 1}–
            {Math.min(safePage * PAGE_SIZE, filtered.length)} of {filtered.length}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              Previous
            </Button>
            <span className="tabular-nums">
              Page {safePage} of {totalPages}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              Next
            </Button>
          </div>
        </div>
      )}

      <Dialog
        open={addOpen}
        onOpenChange={(open) => {
          setAddOpen(open);
          if (!open) setAddError("");
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Add institutional account</DialogTitle>
            <DialogDescription>
              Creates access for Vehicle Trip Ticket, Internal COE, Permission Slip, and Late &amp;
              Absences using an official @lyceumalabang.edu.ph address.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-3.5" onSubmit={handleAddAccount}>
            <div>
              <Label htmlFor="new-account-name">Full name</Label>
              <Input
                id="new-account-name"
                className="mt-1"
                required
                maxLength={120}
                placeholder="e.g. Angelyn Ramos"
                value={addForm.name}
                onChange={(event) => setAddForm({ ...addForm, name: event.target.value })}
              />
            </div>
            <div>
              <Label htmlFor="new-account-email">Institutional email</Label>
              <Input
                id="new-account-email"
                type="email"
                className="mt-1"
                required
                maxLength={190}
                placeholder="name@lyceumalabang.edu.ph"
                value={addForm.email}
                onChange={(event) => setAddForm({ ...addForm, email: event.target.value })}
              />
            </div>
            <div>
              <Label htmlFor="new-account-dept">Department / Office</Label>
              <Input
                id="new-account-dept"
                className="mt-1"
                required
                maxLength={190}
                placeholder="e.g. Library, HRDO, Accountancy"
                value={addForm.department}
                onChange={(event) => setAddForm({ ...addForm, department: event.target.value })}
              />
            </div>
            {addError && (
              <p role="alert" className="text-sm text-destructive">
                {addError}
              </p>
            )}
            <DialogFooter className="gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                disabled={adding}
                onClick={() => setAddOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={adding}>
                {adding ? "Adding..." : "Add account"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedId(null);
            setIssuedPassword(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-lg">
          {selected && (
            <>
              <DialogHeader>
                <DialogTitle>{selected.name}</DialogTitle>
                <DialogDescription className="break-all">{selected.email}</DialogDescription>
              </DialogHeader>

              <dl className="grid grid-cols-2 gap-3 border-y py-4 text-sm">
                <div>
                  <dt className="text-xs text-muted-foreground">Classification</dt>
                  <dd className="mt-0.5 font-medium">{groupLabelFor(selected.attendanceGroup)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Department / Office</dt>
                  <dd className="mt-0.5 font-medium">{selected.department || "General"}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Account Role</dt>
                  <dd className="mt-0.5 font-medium">
                    {selected.isSuperAdmin
                      ? "Super Admin"
                      : (ROLE_TITLES[selected.role as Role] ?? selected.role)}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Sign-in Status</dt>
                  <dd className="mt-0.5 font-medium">
                    {selected.isLocked
                      ? "Locked"
                      : selected.mustChangePassword
                        ? "Temporary password pending"
                        : selected.hasPassword
                          ? "Active (Password & Google)"
                          : "Active (Google Sign-In)"}
                  </dd>
                </div>
              </dl>

              <div className="space-y-1.5 text-xs">
                <p className="font-medium text-muted-foreground">Institutional Module Access</p>
                <ul className="grid grid-cols-2 gap-1.5 text-foreground">
                  <li className="flex items-center gap-1.5">
                    <Check className="h-3.5 w-3.5 text-primary" aria-hidden />
                    Vehicle Trip Ticket
                  </li>
                  <li className="flex items-center gap-1.5">
                    <Check className="h-3.5 w-3.5 text-primary" aria-hidden />
                    Permission Slip
                  </li>
                  <li className="flex items-center gap-1.5">
                    <Check
                      className={cn(
                        "h-3.5 w-3.5",
                        selected.hasCoeAccess ? "text-primary" : "text-muted-foreground/40",
                      )}
                      aria-hidden
                    />
                    {selected.hasCoeAccess ? "COE (Internal)" : "COE (Not provisioned)"}
                  </li>
                  <li className="flex items-center gap-1.5">
                    <Check
                      className={cn(
                        "h-3.5 w-3.5",
                        selected.attendanceGroup ? "text-primary" : "text-muted-foreground/40",
                      )}
                      aria-hidden
                    />
                    {selected.attendanceGroup ? "Late & Absences" : "Late & Absences (Unlinked)"}
                  </li>
                </ul>
              </div>

              {issuedPassword && issuedPassword.userId === selected.id && (
                <div role="status" className="space-y-2 rounded-md border bg-muted/40 p-3 text-xs">
                  <p className="font-medium text-foreground">Temporary password issued</p>
                  <div className="flex items-center justify-between gap-2">
                    <code className="break-all font-mono text-foreground">
                      {issuedPassword.temporaryPassword}
                    </code>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void copyIssuedPassword()}
                    >
                      <Copy className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                      Copy
                    </Button>
                  </div>
                  <p className="text-muted-foreground">
                    Share this once; the user must set a new password on next sign-in.
                  </p>
                </div>
              )}

              <DialogFooter className="gap-2 sm:justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  {canUnlockAccount(selected) && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busyId !== null}
                      onClick={() => void handleUnlock(selected)}
                    >
                      <LockOpen className="mr-1.5 h-4 w-4" aria-hidden />
                      Unlock account
                    </Button>
                  )}
                  {canResetAccount(selected) ? (
                    <Button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => void handleResetPassword(selected)}
                    >
                      <KeyRound className="mr-1.5 h-4 w-4" aria-hidden />
                      {busyId === selected.id ? "Resetting..." : "Reset password"}
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {selected.id === currentUserId
                        ? "Change your own password under My Profile."
                        : "Protected administrator account."}
                    </span>
                  )}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setSelectedId(null);
                    setIssuedPassword(null);
                  }}
                >
                  Close
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
