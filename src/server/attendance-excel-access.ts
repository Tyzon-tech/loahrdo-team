import { attendanceInstitutionalEmail } from "@/lib/attendance";
import { HRDO_BOOTSTRAP_ADMIN_EMAIL } from "@/lib/hrdo";

export type ExcelActorRow = {
  email: string;
  account_role: string;
  is_super_admin: number;
  profile_complete: number;
  must_change_password: number;
  hrdo_role: string | null;
  hrdo_external: number | null;
  hrdo_must_change_password: number | null;
};

export const excelActorColumns = `u.email,u.role AS account_role,u.is_super_admin,
  u.profile_complete,u.must_change_password,h.role AS hrdo_role,h.is_external AS hrdo_external,
  h.must_change_password AS hrdo_must_change_password`;

export function excelActorAllowed(row: ExcelActorRow) {
  const centralAdmin = row.is_super_admin === 1 || row.account_role === "admin";
  const admin =
    !row.hrdo_external &&
    (row.hrdo_role === "hrdo_admin" || row.email.toLowerCase() === HRDO_BOOTSTRAP_ADMIN_EMAIL);
  const staff = row.hrdo_role === "hrdo_staff" && row.hrdo_external === 0;
  return (
    (centralAdmin || attendanceInstitutionalEmail(row.email)) &&
    row.profile_complete === 1 &&
    row.must_change_password === 0 &&
    (!admin || !row.hrdo_must_change_password) &&
    (centralAdmin || admin || (staff && row.hrdo_must_change_password === 0))
  );
}
