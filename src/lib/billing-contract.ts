import { findPeriod, writeBlockReason, type AcademicCalendar } from "./academic-calendar";

/** New billing uses a real year/period from the authoritative calendar, unlike historic reads. */
export function assertBillingCalendar(calendar: AcademicCalendar, target: { academicYear: string; period: string }) {
  if (target.academicYear !== calendar.academicYear || !findPeriod(calendar, target.period)) {
    throw new Error("Select the academic year and period configured for this school.");
  }
  const reason = writeBlockReason(calendar, { period: target.period });
  if (reason) throw new Error(reason);
}