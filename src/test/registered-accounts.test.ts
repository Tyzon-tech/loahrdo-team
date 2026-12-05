import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  all: vi.fn(),
  run: vi.fn(),
  withTransaction: vi.fn(),
  requireViewer: vi.fn(),
  revokeAccountSessions: vi.fn(),
  sendTemporaryPasswordEmail: vi.fn(),
}));

vi.mock("@/server/db", () => ({
  all: mocks.all,
  run: mocks.run,
  withTransaction: mocks.withTransaction,
  getPool: vi.fn(),
}));
vi.mock("@/server/auth", () => ({
  requireViewer: mocks.requireViewer,
}));
vi.mock("@/server/sessions", () => ({
  revokeAccountSessions: mocks.revokeAccountSessions,
}));
vi.mock("@/server/gmail", () => ({
  sendTemporaryPasswordEmail: mocks.sendTemporaryPasswordEmail,
}));

import JSZip from "jszip";
import { buildXlsxBlob, buildXlsxWorkbook } from "@/lib/xlsx-export";
import { DUMMY_HASH } from "@/server/password";
import {
  createRegisteredAccount,
  listRegisteredAccounts,
  unlockUserAccount,
} from "@/server/system-access";
import { resetUserPassword } from "@/server/signatories";

const employeeId = "11111111-1111-4111-8111-111111111111";
const adminViewer = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "PFMO Admin",
  email: "admin@loa.edu.ph",
  role: "admin" as const,
  department: "PFMO",
  mustChangePassword: false,
  needsProfileCompletion: false,
  isSuperAdmin: false,
};
const superAdminViewer = {
  ...adminViewer,
  id: "33333333-3333-4333-8333-333333333333",
  email: "superadmin@lyceumalabang.edu.ph",
  isSuperAdmin: true,
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.withTransaction.mockImplementation(async (fn: (conn: unknown) => Promise<unknown>) =>
    fn({}),
  );
  mocks.sendTemporaryPasswordEmail.mockResolvedValue({ sent: false, reason: "not-configured" });
});

describe("registered accounts management for Admin and Super Admin", () => {
  it("lists registered accounts for Admin and Super Admin and blocks non-admins", async () => {
    const row = {
      id: employeeId,
      name: "DANILO V. AYAP",
      email: "d.ayap@lyceumalabang.edu.ph",
      department: "BOARD OF TRUSTEES",
      role: "requisitioner",
      password_hash: DUMMY_HASH,
      is_super_admin: 0,
      must_change_password: 0,
      is_locked: 1,
      created_at: "2026-12-05T03:00:00Z",
      has_coe_access: 1,
      attendance_group: "NON_TEACHING",
    };

    mocks.requireViewer.mockResolvedValueOnce(adminViewer);
    mocks.all.mockResolvedValueOnce([row]);
    const list = await listRegisteredAccounts();
    expect(list).toEqual([
      {
        id: employeeId,
        name: "DANILO V. AYAP",
        email: "d.ayap@lyceumalabang.edu.ph",
        department: "BOARD OF TRUSTEES",
        role: "requisitioner",
        isSuperAdmin: false,
        mustChangePassword: false,
        isLocked: true,
        hasPassword: false,
        hasCoeAccess: true,
        attendanceGroup: "NON_TEACHING",
        createdAt: "2026-12-05T03:00:00Z",
      },
    ]);

    mocks.requireViewer.mockResolvedValueOnce({ ...adminViewer, role: "requisitioner" });
    await expect(listRegisteredAccounts()).rejects.toThrow(/administrators/i);
  });

  it("unlocks employee accounts across users and hrdo_users and protects admin targets from non-superadmin", async () => {
    mocks.requireViewer.mockResolvedValueOnce(adminViewer);
    mocks.all.mockResolvedValueOnce([
      {
        id: employeeId,
        email: "d.ayap@lyceumalabang.edu.ph",
        role: "requisitioner",
        is_super_admin: 0,
      },
    ]);
    const res = await unlockUserAccount({ userId: employeeId });
    expect(res).toEqual({ email: "d.ayap@lyceumalabang.edu.ph", unlocked: true });
    expect(mocks.run).toHaveBeenCalledTimes(2);

    mocks.requireViewer.mockResolvedValueOnce(adminViewer);
    mocks.all.mockResolvedValueOnce([
      {
        id: superAdminViewer.id,
        email: superAdminViewer.email,
        role: "admin",
        is_super_admin: 1,
      },
    ]);
    await expect(unlockUserAccount({ userId: superAdminViewer.id })).rejects.toThrow(
      /Super Admin/i,
    );
  });

  it("resets employee password across users and internal hrdo_users for Admin and Super Admin", async () => {
    mocks.requireViewer.mockResolvedValueOnce(superAdminViewer);
    mocks.all.mockResolvedValueOnce([
      {
        id: employeeId,
        name: "DANILO V. AYAP",
        role: "requisitioner",
        email: "d.ayap@lyceumalabang.edu.ph",
        is_super_admin: 0,
      },
    ]);

    const res = await resetUserPassword({ userId: employeeId });
    expect(res.email).toBe("d.ayap@lyceumalabang.edu.ph");
    expect(res.temporaryPassword).toBeTruthy();
    expect(
      mocks.run.mock.calls.some(
        ([sql]) =>
          typeof sql === "string" &&
          sql.includes("UPDATE hrdo_users") &&
          sql.includes("is_external = 0"),
      ),
    ).toBe(true);
    expect(mocks.revokeAccountSessions).toHaveBeenCalledWith("d.ayap@lyceumalabang.edu.ph", {});
  });

  it("creates institutional accounts across users and internal hrdo_users and rejects invalid or duplicate emails", async () => {
    mocks.requireViewer.mockResolvedValueOnce(adminViewer);
    mocks.all.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const created = await createRegisteredAccount({
      name: "Angelyn Ramos",
      email: "a.ramos@lyceumalabang.edu.ph",
      department: "Library",
    });
    expect(created).toMatchObject({
      name: "Angelyn Ramos",
      email: "a.ramos@lyceumalabang.edu.ph",
      department: "Library",
    });
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(
      mocks.run.mock.calls.some(
        ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO hrdo_users"),
      ),
    ).toBe(true);

    mocks.requireViewer.mockResolvedValueOnce(adminViewer);
    await expect(
      createRegisteredAccount({
        name: "External User",
        email: "user@gmail.com",
        department: "Library",
      }),
    ).rejects.toThrow(/lyceumalabang\.edu\.ph/i);

    mocks.requireViewer.mockResolvedValueOnce(adminViewer);
    mocks.all.mockResolvedValueOnce([{ id: employeeId }]);
    await expect(
      createRegisteredAccount({
        name: "Duplicate User",
        email: "d.ayap@lyceumalabang.edu.ph",
        department: "Library",
      }),
    ).rejects.toThrow(/already exists/i);
  });

  it("builds a styled multi-sheet .xlsx export with column widths, section rows, and formula-injection neutralization", async () => {
    const bytes = await buildXlsxWorkbook([
      {
        name: "NON TEACHING",
        headers: ["NAME", "INSTITUTIONAL EMAIL"],
        minWidths: [38, 38],
        rows: [
          { kind: "section", label: "HRDO" },
          { kind: "data", cells: ['=HYPERLINK("http://evil")', "test@lyceumalabang.edu.ph"] },
          { kind: "spacer" },
        ],
      },
      {
        name: "COLLEGE",
        headers: ["NAME", "INSTITUTIONAL EMAIL"],
        rows: [{ kind: "data", cells: ["JOHN TITAN", "j.titan@lyceumalabang.edu.ph"] }],
      },
    ]);
    const zip = await JSZip.loadAsync(bytes);
    expect(zip.file("[Content_Types].xml")).not.toBeNull();
    expect(zip.file("xl/styles.xml")).not.toBeNull();
    expect(zip.file("xl/workbook.xml")).not.toBeNull();
    expect(zip.file("xl/worksheets/sheet2.xml")).not.toBeNull();
    const sheetXml = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
    expect(sheetXml).toContain('width="38.00"');
    expect(sheetXml).toContain("HRDO");
    expect(sheetXml).toContain("&apos;=HYPERLINK(&quot;http://evil&quot;)");
    expect(sheetXml).toContain("test@lyceumalabang.edu.ph");
    const single = await buildXlsxBlob("Accounts", ["Name"], [["Alice"]]);
    expect(single.length).toBeGreaterThan(100);
  });
});
