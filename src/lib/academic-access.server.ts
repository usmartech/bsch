import { loadTeachingScope } from "./teaching.server";
import { resolveProvisionedSchool } from "./school.server";

/** Student-support staff are scoped by the authoritative teaching assignments. */
export async function loadAcademicStudentScope(supabase: any, userId: string) {
  const scope = await loadTeachingScope(supabase, userId);
  if (!scope.isAdmin && scope.role !== "staff") throw new Error("Staff or administrator access required.");
  const school = await resolveProvisionedSchool(supabase);
  if (!school) throw new Error("School context unavailable.");
  let query = supabase.from("admissions").select("id, class_admitted").eq("school_id", school.id);
  if (!scope.isAdmin) query = query.in("class_admitted", scope.classes);
  const { data, error } = await query;
  if (error) throw new Error("Could not verify student support scope.");
  return { schoolId: school.id, scope, ids: (data ?? []).map((student: { id: string }) => student.id) as string[] };
}

export async function assertAcademicStudentAccess(supabase: any, userId: string, admissionId: string) {
  const result = await loadAcademicStudentScope(supabase, userId);
  if (!result.ids.includes(admissionId)) throw new Error("This student is outside your assigned classes.");
  return result;
}