import { getRoles } from "@/lib/admin.server";
import { resolveProvisionedSchool } from "@/lib/school.server";
import { canReadLearningRecord, type LearnerRecord } from "@/lib/learning-access";
import type { TeachingScope } from "@/lib/teaching.server";

/** Admission ownership never comes from names, phone numbers or email addresses. */
export async function loadLearnerRecords(supabase: any, userId: string, studentOnly = false): Promise<LearnerRecord[]> {
  const roles = await getRoles(supabase, userId);
  const column = roles.includes("student") ? "student_profile_id" :
    !studentOnly && roles.includes("parent") ? "parent_profile_id" : null;
  if (!column) return [];
  const school = await resolveProvisionedSchool(supabase);
  if (!school) throw new Error("School membership is unavailable.");
  const { data, error } = await supabase.from("admissions")
    .select("id, class_admitted, student_name").eq("school_id", school.id).eq(column, userId);
  if (error) throw new Error("Could not verify student enrollment.");
  return data ?? [];
}

export async function requireStudentEnrollment(supabase: any, userId: string, className: string, admissionId?: string | null) {
  const learners = await loadLearnerRecords(supabase, userId, true);
  const matching = learners.filter((l) => l.class_admitted === className && (!admissionId || l.id === admissionId));
  if (matching.length !== 1) throw new Error("A linked student enrollment in this class is required.");
  const learner = matching[0];
  if (!learner) throw new Error("Student enrollment is unavailable.");
  return learner;
}

export async function assertLearningRead(supabase: any, userId: string, scope: TeachingScope,
  record: { class_name: string; subject: string; status?: string }, visibleStatuses?: readonly string[]) {
  const learners = scope.isAdmin || scope.role === "staff" ? [] : await loadLearnerRecords(supabase, userId);
  if (!canReadLearningRecord(scope, learners, record, visibleStatuses)) throw new Error("This learning record is not available to your account.");
  return learners;
}

export async function assertQuizLink(supabase: any, quizId: string, target: { className: string; subject: string; term: string }) {
  const { data: quiz, error } = await supabase.from("exams_quizzes")
    .select("class_name, subject, term, exam_type").eq("id", quizId).maybeSingle();
  if (error || !quiz || quiz.exam_type !== "quiz" || quiz.class_name !== target.className ||
      quiz.subject !== target.subject || quiz.term !== target.term) {
    throw new Error("The linked quiz must belong to the same class, subject and academic period.");
  }
}