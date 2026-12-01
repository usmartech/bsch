import type { TeachingScope } from "@/lib/teaching.server";

export interface LearnerRecord {
  id: string;
  class_admitted: string;
  student_name: string;
}

/** Only protected role assignments and canonical enrollment links grant access. */
export function canReadLearningRecord(
  scope: TeachingScope,
  learners: LearnerRecord[],
  record: { class_name: string; subject: string; status?: string },
  visibleStatuses?: readonly string[],
) {
  if (scope.isAdmin) return true;
  if (scope.role === "staff") {
    return scope.pairs.some((p) => p.class_name === record.class_name && p.subject === record.subject);
  }
  if (scope.role !== "student" && scope.role !== "parent") return false;
  return learners.some((l) => l.class_admitted === record.class_name) &&
    (!visibleStatuses || visibleStatuses.includes(record.status ?? ""));
}

export function assertAttemptOwner(
  attempt: { exam_id: string; student_id: string; status: string },
  userId: string,
  examId: string,
) {
  if (attempt.student_id !== userId || attempt.exam_id !== examId || attempt.status !== "in_progress") {
    throw new Error("Only your own active attempt can be submitted.");
  }
}

export function assertAnswerSet(questionIds: string[], answerIds: string[]) {
  if (new Set(answerIds).size !== answerIds.length || answerIds.some((id) => !questionIds.includes(id))) {
    throw new Error("Answers must reference distinct questions from this exam.");
  }
}