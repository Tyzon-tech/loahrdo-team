import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { LoadingPanel } from "@/components/app/LoadingPanel";
import { unwrap } from "@/lib/api";
import type { Role } from "@/lib/types";
import { ROLE_TITLES } from "@/lib/workflow";
import { listSystemAccessUsersFn, setSystemAccessAssignmentFn } from "@/server-functions";

type AccessSystem = "super_admin" | "permission_slip_admin";
const PAGE_SIZE = 25;

export function SystemAccessSettings({ currentUserId }: { currentUserId: string }) {
  const queryClient = useQueryClient();
  const updateLock = useRef(false);
  const [isSaving, setIsSaving] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: ["system-access-users"],
    queryFn: () => unwrap(listSystemAccessUsersFn()),
  });

  async function updateAccess(
    user: NonNullable<typeof query.data>[number],
    system: AccessSystem,
    enabled: boolean,
  ) {
    if (updateLock.current) return;
    if (
      system === "super_admin" &&
      enabled &&
      !window.confirm(`Grant Super Admin access to ${user.name} (${user.email})?`)
    ) {
      return;
    }

    updateLock.current = true;
    setIsSaving(true);
    try {
      await unwrap(
        setSystemAccessAssignmentFn({
          data: { userId: user.id, system, enabled },
        }),
      );
      await queryClient.invalidateQueries({ queryKey: ["system-access-users"] });
      toast.success(enabled ? "System access granted." : "System access removed.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "We couldn't update system access.");
    } finally {
      updateLock.current = false;
      setIsSaving(false);
    }
  }

  if (query.isPending) return <LoadingPanel label="Loading system access" />;

  if (query.isError) {
    return (
      <div role="alert" className="rounded-md border border-destructive/40 p-4">
        <p className="font-medium">We couldn't load system access.</p>
        <p className="mt-1 text-sm text-muted-foreground">
          {query.error instanceof Error ? query.error.message : "Please try again."}
        </p>
        <button
          type="button"
          className="mt-3 min-h-11 rounded-md border px-3 text-sm font-medium hover:bg-accent"
          onClick={() => void query.refetch()}
        >
          Try again
        </button>
      </div>
    );
  }

  const users = query.data ?? [];
  const superAdminCount = users.filter((user) => user.isSuperAdmin).length;
  const permissionAdminCount = users.filter((user) => user.isPermissionSlipAdmin).length;
  const term = search.trim().toLowerCase();
  const visible = term
    ? users.filter(
        (user) => user.name.toLowerCase().includes(term) || user.email.toLowerCase().includes(term),
      )
    : users;
  const totalPages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = visible.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  return (
    <section className="space-y-3" aria-label="System access">
      <p className="max-w-3xl text-sm text-muted-foreground">
        Super Admins can manage access across the system. Permission Slip Admins can view the
        pending queue, but only assigned signatories can approve or reject requests.
      </p>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm">
          <span className="font-semibold tabular-nums">{superAdminCount}</span> Super Admin
          {superAdminCount === 1 ? "" : "s"} ·{" "}
          <span className="font-semibold tabular-nums">{permissionAdminCount}</span> Permission Slip
          Admin{permissionAdminCount === 1 ? "" : "s"} ·{" "}
          <span className="tabular-nums">{users.length}</span> accounts
        </p>
        <Input
          type="search"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(1);
          }}
          placeholder="Search name or email"
          aria-label="Search accounts"
          className="h-11 sm:max-w-xs"
        />
      </div>
      {pageItems.length ? (
        <ul className="divide-y rounded-md border bg-background">
          {pageItems.map((user) => {
            const selfRoot = user.id === currentUserId && user.isSuperAdmin;
            const lastSuperAdmin = user.isSuperAdmin && superAdminCount <= 1;
            return (
              <li
                key={user.id}
                className="flex min-w-0 flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">{user.name}</p>
                  <p className="break-all text-sm text-muted-foreground">{user.email}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {ROLE_TITLES[user.role as Role] ?? user.role}
                  </p>
                </div>
                <fieldset className="grid min-w-0 gap-3 sm:grid-cols-2">
                  <legend className="sr-only">Access for {user.name}</legend>
                  <label className="flex min-h-11 items-center gap-2 text-sm">
                    <Checkbox
                      checked={user.isSuperAdmin}
                      disabled={selfRoot || lastSuperAdmin || isSaving}
                      onCheckedChange={(checked) =>
                        void updateAccess(user, "super_admin", checked === true)
                      }
                      aria-label={`Super Admin access for ${user.name}${
                        selfRoot
                          ? " (self-removal disabled)"
                          : lastSuperAdmin
                            ? " (last Super Admin)"
                            : ""
                      }`}
                    />
                    <span>
                      Super Admin{selfRoot && <span className="text-muted-foreground"> (you)</span>}
                      {!selfRoot && lastSuperAdmin && (
                        <span className="text-muted-foreground"> (last one)</span>
                      )}
                    </span>
                  </label>
                  <label className="flex min-h-11 items-center gap-2 text-sm">
                    <Checkbox
                      checked={user.isPermissionSlipAdmin}
                      disabled={isSaving}
                      onCheckedChange={(checked) =>
                        void updateAccess(user, "permission_slip_admin", checked === true)
                      }
                      aria-label={`Permission Slip Admin access for ${user.name}`}
                    />
                    <span className="flex flex-col">
                      Permission Slip Admin
                      <span className="text-xs text-muted-foreground">View-only queue</span>
                    </span>
                  </label>
                </fieldset>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="rounded-md border bg-background p-4 text-sm text-muted-foreground">
          {term
            ? `No accounts match "${search.trim()}".`
            : "No institutional accounts are available to assign."}
        </p>
      )}
      {totalPages > 1 && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>
            Showing {(safePage - 1) * PAGE_SIZE + 1}–
            {Math.min(safePage * PAGE_SIZE, visible.length)} of {visible.length}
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
    </section>
  );
}
