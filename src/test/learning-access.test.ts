import { describe, expect, it } from "vitest";
import { assertAnswerSet, assertAttemptOwner, canReadLearningRecord } from "@/lib/learning-access";
import { timetableSlotInputSchema } from "@/lib/timetable.schemas";

const student = { isAdmin: false, role: "student", pairs: [], classes: [], subjects: [] };
const record = { class_name: "JHS 1", subject: "Maths", status: "published" };

describe("learning access", () => {
  it("students read only their enrolled class", () => {
    expect(canReadLearningRecord(student, [{ id: "a", class_admitted: "JHS 1", student_name: "Ama" }], record, ["published"])).toBe(true);
    expect(canReadLearningRecord(student, [{ id: "a", class_admitted: "JHS 2", student_name: "Ama" }], record, ["published"])).toBe(false);
  });
  it("unlinked students read nothing", () => expect(canReadLearningRecord(student, [], record)).toBe(false));
  it("staff need the exact class and subject", () => {
    expect(canReadLearningRecord({ ...student, role: "staff", pairs: [{ class_name: "JHS 1", subject: "English" }] }, [], record)).toBe(false);
  });
  it("another student's attempt is refused", () => {
    expect(() => assertAttemptOwner({ exam_id: "e", student_id: "other", status: "in_progress" }, "me", "e")).toThrow();
  });
  it("submitted attempts cannot be resubmitted", () => {
    expect(() => assertAttemptOwner({ exam_id: "e", student_id: "me", status: "graded" }, "me", "e")).toThrow();
  });
  it("answers outside the exam or duplicated are refused", () => {
    expect(() => assertAnswerSet(["q1"], ["q2"])).toThrow();
    expect(() => assertAnswerSet(["q1"], ["q1", "q1"])).toThrow();
  });
  it("timetable slots require an academic period", () => {
    expect(timetableSlotInputSchema.safeParse({ className: "JHS 1", subject: "Maths", dayOfWeek: "monday", startTime: "08:00", endTime: "09:00" }).success).toBe(false);
  });
});
