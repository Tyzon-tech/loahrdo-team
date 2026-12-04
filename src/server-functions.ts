import { createServerFn } from "@tanstack/react-start";
import { runSafely } from "@/lib/errors";

export const leaveReportingLinesFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/leaves")).leaveReportingLines()),
);
export const saveLeaveReportingLineFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/leaves")).saveLeaveReportingLine(data)),
  );

export const getLeaveFn = createServerFn({ method: "GET" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/leaves")).getLeave(data)),
  );

export const listLeavesFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/leaves")).listLeaves()),
);
export const createLeaveFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/leaves")).createLeave(data)),
  );
export const decideLeaveFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/leaves")).decideLeave(data)),
  );
export const bootstrapFn = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const [
      { viewer },
      { hrdoViewer },
      { permissionViewer },
      { serverEnvOptional },
      { attendanceViewer },
    ] = await Promise.all([
      import("./server/auth"),
      import("./server/hrdo/auth"),
      import("./server/permission/auth"),
      import("./server/env"),
      import("./server/attendance-auth"),
    ]);
    return {
      viewer: await viewer(),
      hrdoViewer: await hrdoViewer(),
      permissionViewer: await permissionViewer(),
      attendanceViewer: await attendanceViewer(),
      analytics: { measurementId: serverEnvOptional("GA_MEASUREMENT_ID") ?? null },
    };
  } catch (error) {
    console.error(`[bootstrap] ${error instanceof Error ? error.message : "unknown"}`);
    return {
      viewer: null,
      hrdoViewer: null,
      permissionViewer: null,
      attendanceViewer: null,
      analytics: { measurementId: null },
    };
  }
});

export const loginFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) => runSafely(async () => (await import("./server/auth")).login(data)));

export const attendanceLoginFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/attendance-auth")).attendanceLogin(data)),
  );
export const attendanceLogoutFn = createServerFn({ method: "POST" }).handler(async () =>
  runSafely(async () => (await import("./server/attendance-auth")).attendanceLogout()),
);
export const completeAttendanceProfileFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-auth")).completeAttendanceProfile(data),
    ),
  );
export const changeAttendancePasswordFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-auth")).changeAttendancePassword(data),
    ),
  );

export const hrdoLoginFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/auth")).hrdoLogin(data)),
  );

export const requestHrdoPasswordRecoveryFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/auth")).requestHrdoPasswordRecovery(data)),
  );

export const resetHrdoPasswordWithRecoveryCodeFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/hrdo/auth")).resetHrdoPasswordWithRecoveryCode(data),
    ),
  );

export const requestRegistrationOtpFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/auth")).requestRegistrationOtp(data)),
  );

export const verifyRegistrationOtpFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/auth")).verifyRegistrationOtp(data)),
  );

export const requestPasswordRecoveryFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/auth")).requestPasswordRecovery(data)),
  );

export const resetPasswordWithRecoveryCodeFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/auth")).resetPasswordWithRecoveryCode(data)),
  );

export const logoutFn = createServerFn({ method: "POST" }).handler(async () =>
  runSafely(async () => (await import("./server/auth")).logout()),
);

export const permissionLoginFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/permission/auth")).permissionLogin(data)),
  );

export const permissionLogoutFn = createServerFn({ method: "POST" }).handler(async () =>
  runSafely(async () => (await import("./server/permission/auth")).permissionLogout()),
);

export const permissionUpdateProfileFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/permission/auth")).permissionUpdateProfile(data)),
  );

export const permissionChangePasswordFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/permission/auth")).permissionChangePassword(data),
    ),
  );

export const submitPermissionSlipFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/permission")).submitPermissionSlip(data)),
  );

export const listPermissionSignatoriesFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/permission")).listPermissionSignatories()),
);

export const listPermissionSignatoryCandidatesFn = createServerFn({ method: "GET" }).handler(
  async () =>
    runSafely(async () =>
      (await import("./server/permission")).listPermissionSignatoryCandidates(),
    ),
);

export const assignPermissionSignatoryFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/permission")).assignPermissionSignatory(data)),
  );

export const createPermissionSignatoryFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/permission")).createPermissionSignatory(data)),
  );

export const removePermissionSignatoryFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/permission")).removePermissionSignatory(data)),
  );

export const listMyPermissionSlipsFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/permission")).listMyPermissionSlips()),
);

export const listPendingPermissionSlipsFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/permission")).listPendingPermissionSlips()),
);

export const getPermissionSlipFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/permission")).getPermissionSlip(data)),
  );

export const approvePermissionSlipFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/permission")).approvePermissionSlip(data)),
  );

export const rejectPermissionSlipFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/permission")).rejectPermissionSlip(data)),
  );

export const persistPermissionSlipReceiptFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/permission")).persistPermissionSlipReceipt(data)),
  );

export const hrdoLogoutFn = createServerFn({ method: "POST" }).handler(async () =>
  runSafely(async () => (await import("./server/hrdo/auth")).hrdoLogout()),
);

export const changePasswordFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/auth")).changePassword(data)),
  );

export const hrdoChangePasswordFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/auth")).hrdoChangePassword(data)),
  );

export const updateProfileFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/auth")).updateProfile(data)),
  );

export const completeProfileNameFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/auth")).completeProfileName(data)),
  );

export const hrdoUpdateProfileFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/auth")).hrdoUpdateProfile(data)),
  );

export const hrdoCompleteProfileNameFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/auth")).hrdoCompleteProfileName(data)),
  );

export const submitCoeRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).submitCoeRequest(data)),
  );

export const listMyCoeRequestsFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/hrdo/coe")).listMyCoeRequests()),
);

export const listAllCoeRequestsFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/hrdo/coe")).listAllCoeRequests()),
);

export const searchStaffCoeRequestsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).searchStaffCoeRequests(data)),
  );

export const getCoeRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).getCoeRequest(data)),
  );

export const resubmitCoeRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).resubmitCoeRequest(data)),
  );

export const listCoeHistoryFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/hrdo/coe")).listCoeHistory()),
);

export const verifyCoeRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).verifyCoeRequest(data)),
  );

export const markCoeViewedFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).markCoeViewed(data)),
  );

export const startCoeProcessingFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).startCoeProcessing(data)),
  );

export const requestCoeCorrectionFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).requestCoeCorrection(data)),
  );

export const rejectCoeRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).rejectCoeRequest(data)),
  );

export const uploadCoeDocumentFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).uploadCoeDocument(data)),
  );

export const generateCoeTemplateFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).generateCoeTemplate(data)),
  );

export const sendCoeTemplateFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).sendCoeTemplate(data)),
  );

export const uploadCoeManualDeliveryFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).uploadCoeManualDelivery(data)),
  );

export const markCoeReadyFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).markCoeReady(data)),
  );

export const releaseCoeDocumentFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).releaseCoeDocument(data)),
  );

export const getCoeDocumentFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/coe")).getCoeDocument(data)),
  );

export const listRequestsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).listRequests(data)),
  );

export const getDestinationSuggestionsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).getDestinationSuggestions(data)),
  );

export const getRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).getRequestDetail(data)),
  );

export const getPrintableRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).getPrintableRequestDetail(data)),
  );

export const submitRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).submitRequest(data)),
  );

export const approveRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).approveRequest(data)),
  );

export const rejectRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).rejectRequest(data)),
  );

export const resubmitRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).resubmitRequest(data)),
  );

export const updatePendingRequestFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).updatePendingRequest(data)),
  );

export const sendTripTicketFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).sendTripTicket(data)),
  );

export const getSignatoryAssistantsFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/signatories")).getSignatoryAssistants()),
);

export const getPhoneDirectoryFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/signatories")).getPhoneDirectory()),
);

export const saveSignatoryPhoneNumberFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/signatories")).saveSignatoryPhoneNumber(data)),
  );

export const saveSignatoryAssistantsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/signatories")).saveSignatoryAssistants(data)),
  );

export const saveMainSignatoriesFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/signatories")).saveMainSignatories(data)),
  );

export const createAssistantAccountFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/signatories")).createAssistantAccount(data)),
  );

export const createMainSignatoryAccountFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/signatories")).createMainSignatoryAccount(data)),
  );

export const listHrdoProcessorAccountsFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/hrdo/admin")).listHrdoProcessorAccounts()),
);

export const listSystemAccessUsersFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/system-access")).listSystemAccessUsers()),
);

export const listSuperAdminOverviewFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/system-access")).listSuperAdminOverview()),
);

export const listAdminOperationsOverviewFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/system-access")).listAdminOperationsOverview()),
);

export const listAdminReceiptsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/admin-receipts")).listAdminReceipts(data)),
  );

export const getAdminReceiptPreviewFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/admin-receipts")).getAdminReceiptPreview(data)),
  );

export const bulkDownloadAdminReceiptsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/admin-receipts")).bulkDownloadAdminReceipts(data),
    ),
  );

export const setSystemAccessAssignmentFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/system-access")).setSystemAccessAssignment(data)),
  );

export const getHrdoCoeAnalyticsFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/hrdo/analytics")).getCoeAnalytics()),
);

export const createHrdoProcessorAccountFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/admin")).createHrdoProcessorAccount(data)),
  );

export const resetHrdoProcessorPasswordFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/hrdo/admin")).resetHrdoProcessorPassword(data)),
  );

export const resetUserPasswordFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/signatories")).resetUserPassword(data)),
  );

export const dashboardStatsFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/requests")).dashboardStats()),
);

export const listVehiclesFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/requests")).listVehicles()),
);

export const addVehicleFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).addVehicle(data)),
  );

export const deleteVehicleFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).deleteVehicle(data)),
  );

export const updateVehicleFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/requests")).updateVehicle(data)),
  );

export const listNotificationsFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/notifications")).listNotifications()),
);

export const notificationImageFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/notifications")).notificationImage(data)),
  );

export const officialTripTicketImageFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/notifications")).officialTripTicketImage(data)),
  );

export const markNotificationReadFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/notifications")).markNotificationRead(data)),
  );

export const markApprovalNoticeReadFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/notifications")).markApprovalNoticeRead(data)),
  );

export const recordPageViewFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/analytics")).recordPageView(data)),
  );

export const getTripArchiveFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/analytics")).getTripArchive(data)),
  );

export const listMyAttendanceFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/late-absences")).listMyAttendance()),
);

export const submitAttendanceClaimFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/attendance")).submitAttendanceClaim(data)),
  );

export const approveAttendanceClaimFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/attendance")).approveAttendanceClaim(data)),
  );

export const respondToAttendanceIncidentFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/attendance")).respondToAttendanceIncident(data)),
  );

export const listAttendanceAdminFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/late-absences")).listAttendanceAdmin(data)),
  );

export const loadAttendanceWorkbookFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-workbooks")).loadAttendanceWorkbook(data),
    ),
  );

export const listAttendanceWorkbookRegistryFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async () =>
    runSafely(async () =>
      (await import("./server/attendance-workbook-registry")).listAttendanceWorkbookRegistry(),
    ),
  );

export const previewAttendanceEmployeeReconciliationFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async () =>
    runSafely(async () =>
      (
        await import("./server/attendance-employee-reconciliation")
      ).previewAttendanceEmployeeReconciliation(),
    ),
  );

export const applyHrEmployeeMappingActionFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-employee-mapping")).applyHrEmployeeMappingAction(data),
    ),
  );

export const listAttendanceTrackersFn = createServerFn({ method: "POST" }).handler(async () =>
  runSafely(async () =>
    (await import("./server/attendance-workbook-registry")).listAttendanceTrackers(),
  ),
);

export const attendanceExcelBrowserFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-excel-devices")).attendanceExcelBrowser(data),
    ),
  );

export const attendanceExcelDeviceAdminFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-excel-devices")).attendanceExcelDeviceAdmin(data),
    ),
  );

export const registerAttendanceWorkbookFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-workbook-registry")).registerAttendanceWorkbook(data),
    ),
  );

export const issueAttendanceWorkbookConnectorFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-workbook-registry")).issueAttendanceWorkbookConnector(
        data,
      ),
    ),
  );

export const createAttendanceWorkbookLaunchFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => {
      const { uri } = await (
        await import("./server/attendance-workbook-registry")
      ).createAttendanceWorkbookLaunch(data);
      return { uri };
    }),
  );

export const revokeAttendanceWorkbookConnectorFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-workbook-registry")).revokeAttendanceWorkbookConnector(
        data,
      ),
    ),
  );

export const loadRegisteredAttendanceWorkbookFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-workbook-registry")).loadRegisteredAttendanceWorkbook(
        data,
      ),
    ),
  );

export const saveAttendanceWorkbookFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/attendance-workbooks")).saveAttendanceWorkbook(data),
    ),
  );

export const listDirectorAttendanceFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/late-absences")).listDirectorAttendance(data)),
  );

export const syncAttendanceGroupFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/late-absences")).syncStaffGroup(data)),
  );

export const saveAttendanceMappingFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/late-absences")).saveAttendanceMapping(data)),
  );

export const createAttendanceFlagFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/late-absences")).createAttendanceFlag(data)),
  );

export const resolveAttendanceFlagFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () => (await import("./server/late-absences")).resolveAttendanceFlag(data)),
  );

export const listAttendanceNotificationsFn = createServerFn({ method: "GET" }).handler(async () =>
  runSafely(async () => (await import("./server/late-absences")).listAttendanceNotifications()),
);

export const markAttendanceNotificationReadFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runSafely(async () =>
      (await import("./server/late-absences")).markAttendanceNotificationRead(data),
    ),
  );
