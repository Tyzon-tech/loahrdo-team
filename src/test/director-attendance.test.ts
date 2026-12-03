import { beforeEach, expect, it, vi } from "vitest";
import { all } from "@/server/db";
import { attendanceViewer } from "@/server/attendance-auth";
import { listDirectorAttendance } from "@/server/late-absences";

vi.mock("@/server/db", () => ({ all: vi.fn(), run: vi.fn() }));
vi.mock("@/server/attendance-auth", () => ({ attendanceViewer: vi.fn() }));
vi.mock("@/server/attendance", () => ({
  getMyAttendance: vi.fn(),
  getAttendanceAdmin: vi.fn(),
  requireAttendanceEmployee: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(attendanceViewer).mockResolvedValue({
    id: "director",
    accountRole: "director",
    role: "EMPLOYEE",
    mustChangePassword: false,
    needsProfileCompletion: false,
  } as NonNullable<Awaited<ReturnType<typeof attendanceViewer>>>);
});

it("returns the selected group's monthly usage from the aggregate query", async () => {
  vi.mocked(all).mockImplementation(async (sql) => {
    if (String(sql).includes("COUNT(*) AS employee_count")) {
      expect(sql).toContain("SUM(p.leaves_this_month) AS leaves_this_month");
      return [{ staff_group: "COLLEGE", leaves_this_month: "2.5" }] as never;
    }
    return [] as never;
  });
  const result = await listDirectorAttendance({ staffGroup: "COLLEGE" });
  expect(result.balances[0]?.["leaves_this_month"]).toBe("2.5");
  expect(vi.mocked(all).mock.calls[1]?.[1]).toEqual(["COLLEGE"]);
});

it("rejects a non-director before reading attendance", async () => {
  vi.mocked(attendanceViewer).mockResolvedValue(null);
  await expect(listDirectorAttendance({})).rejects.toThrow("Only directors");
  expect(all).not.toHaveBeenCalled();
});
