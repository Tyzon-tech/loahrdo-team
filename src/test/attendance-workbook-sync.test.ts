import { describe, expect, it } from "vitest";
import {
  detectWorkbookSyncChanges,
  detectWorkbookSyncConflicts,
  mapWorkbookEmployees,
  prepareApprovedLeaveWorkbookPlan,
  prepareWorkbookSyncPlan,
  workbookSyncSnapshotSchema,
  workbookSyncPayloadHash,
  type WorkbookSyncSnapshot,
} from "@/lib/attendance-workbook-sync";

const employee = (overrides: Partial<WorkbookSyncSnapshot["employees"][number]> = {}) => ({
  sheetRowNumber: 8,
  fullName: "DOE, JANE",
  cycleStart: "2026-01-01",
  cycleEnd: "2026-12-31",
  balances: {
    leavesThisMonth: 0,
    leavesThisYear: 1,
    remainingEl: 5,
    remainingSl: 4,
    remainingVl: 3,
    remainingBl: 1,
  },
  incidents: [],
  ...overrides,
});

const snapshot = (
  employees: WorkbookSyncSnapshot["employees"] = [employee()],
  version = "a".repeat(64),
): WorkbookSyncSnapshot => ({
  group: "BASIC_ED",
  version,
  capturedAt: "2026-12-01T00:00:00.000Z",
  employees,
});

describe("engine-independent workbook sync planning", () => {
  it("maps only the same row with the same normalized identity", () => {
    const incoming = [
      employee({ sheetRowNumber: 8 }),
      employee({ sheetRowNumber: 9 }),
      employee({ sheetRowNumber: 10 }),
    ];
    const result = mapWorkbookEmployees("BASIC_ED", incoming, [
      {
        group: "BASIC_ED",
        profileId: "profile-8",
        sheetRowNumber: 8,
        normalizedFullName: "DOE, JANE",
      },
      {
        group: "BASIC_ED",
        profileId: "profile-9",
        sheetRowNumber: 9,
        normalizedFullName: "DOE, DIFFERENT",
      },
      {
        group: "BASIC_ED",
        profileId: "profile-duplicate",
        sheetRowNumber: 20,
        normalizedFullName: "DOE, JANE",
      },
    ]);

    expect(result.mappings).toEqual([
      { sheetRowNumber: 8, profileId: "profile-8", status: "MATCHED" },
      { sheetRowNumber: 9, profileId: null, status: "IDENTITY_CHANGED" },
      { sheetRowNumber: 10, profileId: null, status: "NEW_ROW_REQUIRES_HR_MAPPING" },
    ]);
    expect(result.duplicateNameRows).toEqual([[8, 9, 10]]);
    expect(() =>
      mapWorkbookEmployees("BASIC_ED", incoming, [
        {
          group: "COLLEGE",
          profileId: "college-profile",
          sheetRowNumber: 8,
          normalizedFullName: "DOE, JANE",
        },
      ]),
    ).toThrow("must belong to the incoming staff group");
  });

  it("detects employee balance and incident edits without mutating either snapshot", () => {
    const before = snapshot();
    const after = snapshot([
      employee({
        balances: { ...employee().balances, remainingEl: 4 },
        incidents: [{ date: "2026-06-02", code: "S", creditedDays: 1 }],
      }),
    ]);

    expect(detectWorkbookSyncChanges(before, after).map((change) => change.key)).toEqual([
      "employee:8:balance:remainingEl",
      "incident:8:2026-06-02:code",
      "incident:8:2026-06-02:creditedDays",
    ]);
    expect(before.employees[0]!.balances.remainingEl).toBe(5);

    const paddedName = snapshot([employee({ fullName: "DOE, JANE " })]);
    expect(detectWorkbookSyncChanges(before, paddedName).map((change) => change.key)).toContain(
      "employee:8:fullName",
    );
    expect(workbookSyncPayloadHash(before)).not.toBe(workbookSyncPayloadHash(paddedName));
  });

  it("plans incident additions, corrections, and removals as explicit changes", () => {
    const current = snapshot([
      employee({
        incidents: [
          { date: "2026-06-02", code: "S", creditedDays: 1 },
          { date: "2026-06-03", code: "V", creditedDays: 1 },
        ],
      }),
    ]);
    const incoming = snapshot([
      employee({
        incidents: [
          { date: "2026-06-02", code: "V", creditedDays: 1 },
          { date: "2026-06-04", code: "E", creditedDays: 0.5 },
        ],
      }),
    ]);

    expect(detectWorkbookSyncChanges(current, incoming)).toEqual([
      { key: "incident:8:2026-06-02:code", before: "S", after: "V", kind: "INCIDENT" },
      {
        key: "incident:8:2026-06-03:code",
        before: "V",
        after: undefined,
        kind: "INCIDENT",
      },
      {
        key: "incident:8:2026-06-03:creditedDays",
        before: 1,
        after: undefined,
        kind: "INCIDENT",
      },
      {
        key: "incident:8:2026-06-04:code",
        before: undefined,
        after: "E",
        kind: "INCIDENT",
      },
      {
        key: "incident:8:2026-06-04:creditedDays",
        before: undefined,
        after: 0.5,
        kind: "INCIDENT",
      },
    ]);
  });

  it("reports divergent concurrent field edits but permits disjoint changes", () => {
    const baseline = snapshot();
    const current = snapshot([employee({ balances: { ...employee().balances, remainingEl: 4 } })]);
    const disjointIncoming = snapshot([employee({ fullName: "DOE, JANET" })]);
    expect(detectWorkbookSyncConflicts(baseline, current, disjointIncoming)).toEqual([]);

    const conflictingIncoming = snapshot([
      employee({ balances: { ...employee().balances, remainingEl: 3 } }),
    ]);
    expect(detectWorkbookSyncConflicts(baseline, current, conflictingIncoming)).toEqual([
      {
        key: "employee:8:balance:remainingEl",
        base: 5,
        current: 4,
        incoming: 3,
      },
    ]);
  });

  it("blocks plans until HR confirms calendar mapping and logs only metadata", () => {
    const incoming = snapshot();
    const plan = prepareWorkbookSyncPlan({
      operationId: "123e4567-e89b-42d3-a456-426614174000",
      actorId: "123e4567-e89b-42d3-a456-426614174001",
      expectedTargetVersion: "b".repeat(64),
      currentTargetVersion: "b".repeat(64),
      baseline: incoming,
      current: incoming,
      incoming,
      profiles: [
        {
          group: "BASIC_ED",
          profileId: "profile-8",
          sheetRowNumber: 8,
          normalizedFullName: "DOE, JANE",
        },
      ],
    });

    expect(plan.status).toBe("BLOCKED");
    expect(plan.blockers).toEqual(
      expect.arrayContaining([
        "HR_CALENDAR_VALIDATION_REQUIRED",
        "ATTENDANCE_SOURCE_ARBITRATION_REQUIRED",
        "HR_LEAVE_CALCULATION_FRESHNESS_REQUIRED",
      ]),
    );
    expect(plan.auditEvent).toMatchObject({
      eventKey: `plan:${"b".repeat(16)}`,
      eventType: "BLOCKED",
      rowsSeen: 1,
      changesDetected: 0,
    });
    expect(JSON.stringify(plan.auditEvent)).not.toContain("DOE, JANE");
  });

  it("keeps ingestion blocked while source arbitration is unapproved", () => {
    const incoming = snapshot();
    const plan = prepareWorkbookSyncPlan({
      operationId: "123e4567-e89b-42d3-a456-426614174003",
      actorId: null,
      expectedTargetVersion: "b".repeat(64),
      currentTargetVersion: "b".repeat(64),
      baseline: incoming,
      current: incoming,
      incoming,
      calendarMappingValidated: true,
      leaveCalculationFreshnessValidated: true,
      profiles: [
        {
          group: "BASIC_ED",
          profileId: "00000000-0000-4000-8000-000000000099",
          sheetRowNumber: 8,
          normalizedFullName: "DOE, JANE",
        },
      ],
    });

    expect(plan.status).toBe("BLOCKED");
    expect(plan.blockers).toEqual(["ATTENDANCE_SOURCE_ARBITRATION_REQUIRED"]);
  });

  it("does not accept cached leave balances without explicit freshness validation", () => {
    const incoming = snapshot();
    const plan = prepareWorkbookSyncPlan({
      operationId: "123e4567-e89b-42d3-a456-426614174004",
      actorId: null,
      expectedTargetVersion: incoming.version,
      currentTargetVersion: incoming.version,
      baseline: incoming,
      current: incoming,
      incoming,
      calendarMappingValidated: true,
      profiles: [
        {
          group: "BASIC_ED",
          profileId: "00000000-0000-4000-8000-000000000099",
          sheetRowNumber: 8,
          normalizedFullName: "DOE, JANE",
        },
      ],
    });

    expect(plan.blockers).toEqual(
      expect.arrayContaining([
        "HR_LEAVE_CALCULATION_FRESHNESS_REQUIRED",
        "ATTENDANCE_SOURCE_ARBITRATION_REQUIRED",
      ]),
    );
  });

  it("only opens the validated synthetic plan when every test-only hold is explicitly satisfied", () => {
    const incoming = snapshot([
      employee({ balances: { ...employee().balances, remainingBl: null } }),
    ]);
    const input = {
      operationId: "123e4567-e89b-42d3-a456-426614174005",
      actorId: null,
      expectedTargetVersion: incoming.version,
      currentTargetVersion: incoming.version,
      baseline: incoming,
      current: incoming,
      incoming,
      profiles: [
        {
          group: "BASIC_ED" as const,
          profileId: "00000000-0000-4000-8000-000000000099",
          sheetRowNumber: 8,
          normalizedFullName: "DOE, JANE",
        },
      ],
    };

    expect(prepareWorkbookSyncPlan(input).blockers).toEqual(
      expect.arrayContaining([
        "HR_CALENDAR_VALIDATION_REQUIRED",
        "ATTENDANCE_SOURCE_ARBITRATION_REQUIRED",
        "HR_LEAVE_CALCULATION_FRESHNESS_REQUIRED",
        "HR_BIRTHDAY_BALANCE_VALIDATION_REQUIRED",
      ]),
    );
    expect(
      prepareWorkbookSyncPlan({
        ...input,
        calendarMappingValidated: true,
        sourceArbitrationValidated: true,
        leaveCalculationFreshnessValidated: true,
        preserveUnknownBirthdayBalance: true,
      }).status,
    ).toBe("READY");
  });

  it("plans finalized leave for dynamic cycles but never creates cell writes", () => {
    for (const [index, group] of (["BASIC_ED", "COLLEGE", "NON_TEACHING"] as const).entries()) {
      const plan = prepareApprovedLeaveWorkbookPlan({
        requestId: `00000000-0000-4000-8000-00000000000${index + 1}`,
        status: "approved",
        credited: true,
        group,
        profileId: "00000000-0000-4000-8000-000000000099",
        sheetRowNumber: 8 + index,
        leaveCode: "V",
        dates: ["2028-02-29"],
        cycle: {
          cycleId: `00000000-0000-4000-8000-00000000001${index}`,
          startsOn: "2028-01-01",
          endsOn: "2028-12-31",
          workbookId: `00000000-0000-4000-8000-00000000002${index}`,
          latestVersionId: `00000000-0000-4000-8000-00000000003${index}`,
          latestVersionHash: "a".repeat(64),
          group,
        },
      });
      expect(plan).toMatchObject({
        group,
        dates: ["2028-02-29"],
        status: "BLOCKED",
        blockers: ["HR_CALENDAR_VALIDATION_REQUIRED", "ATTENDANCE_SOURCE_ARBITRATION_REQUIRED"],
        workbookCells: null,
      });
    }
  });

  it("rejects approved-leave dates outside the registered cycle", () => {
    expect(() =>
      prepareApprovedLeaveWorkbookPlan({
        requestId: "00000000-0000-4000-8000-000000000001",
        status: "approved",
        credited: true,
        group: "COLLEGE",
        profileId: "00000000-0000-4000-8000-000000000099",
        sheetRowNumber: 8,
        leaveCode: "V",
        dates: ["2029-01-01"],
        cycle: {
          cycleId: "00000000-0000-4000-8000-000000000010",
          startsOn: "2028-01-01",
          endsOn: "2028-12-31",
          workbookId: "00000000-0000-4000-8000-000000000020",
          latestVersionId: "00000000-0000-4000-8000-000000000030",
          latestVersionHash: "a".repeat(64),
          group: "COLLEGE",
        },
      }),
    ).toThrow("fall within the registered cycle");
  });

  it("blocks unmapped rows, detects target-version conflicts, and hashes snapshots canonically", () => {
    const first = snapshot([employee(), employee({ sheetRowNumber: 9 })]);
    const sameContentDifferentOrder = snapshot([employee({ sheetRowNumber: 9 }), employee()]);
    expect(workbookSyncPayloadHash(first)).toBe(workbookSyncPayloadHash(sameContentDifferentOrder));

    const plan = prepareWorkbookSyncPlan({
      operationId: "123e4567-e89b-42d3-a456-426614174002",
      actorId: null,
      expectedTargetVersion: "b".repeat(64),
      currentTargetVersion: "c".repeat(64),
      baseline: first,
      current: first,
      incoming: first,
      profiles: [],
    });
    expect(plan.status).toBe("CONFLICT");
    expect(plan.blockers).toContain("HR_EMPLOYEE_MAPPING_REQUIRED");
    expect(plan.conflicts[0]?.key).toBe("target:version");
  });

  it("rejects invalid dates, duplicate source rows, and out-of-cycle incidents", () => {
    expect(() =>
      workbookSyncSnapshotSchema.parse(snapshot([employee({ sheetRowNumber: 7 })])),
    ).toThrow();
    expect(() =>
      workbookSyncSnapshotSchema.parse(
        snapshot([employee(), employee({ sheetRowNumber: 8, fullName: "ANOTHER, PERSON" })]),
      ),
    ).toThrow();
    expect(() =>
      workbookSyncSnapshotSchema.parse(
        snapshot([
          employee({
            incidents: [{ date: "2027-01-01", code: "S", creditedDays: 1 }],
          }),
        ]),
      ),
    ).toThrow();
  });
});
