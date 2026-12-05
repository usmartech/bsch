import { createServerFn } from "@tanstack/react-start";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { RULES_FEATURE_KEY, parseRules } from "@/lib/academic-rules";
import { loadTeachingScope } from "@/lib/teaching.server";
import { loadLearnerRecords } from "@/lib/learning-access.server";
import { readSchoolSettings } from "@/lib/school.server";
import { assertPeriodOpen, loadRules } from "@/lib/academic-calendar.server";
import {
  broadsheetQuerySchema,
  studentTranscriptQuerySchema,
  updatePublicationSchema,
} from "./results.schemas";
import {
  calculateBroadsheetMatrix,
  generatePrincipalRemark,
  isResultVisibleToLearner,
  StudentScoreRecord,
} from "./results";

async function loadResultMatrix(supabase: SupabaseClient<Database>, term: string, className: string, admissionIds: string[]) {
    // Fetch class students, active subjects for this class, and score records
    const [studentsRes, subjectsRes, scoresRes, pubRes, settingsRes] = await Promise.all([
      supabase
        .from("admissions")
        .select("id, student_name, admission_number, class_admitted")
        .eq("class_admitted", className)
        .in("id", admissionIds)
        .order("student_name"),
      supabase.from("subjects").select("name").eq("active", true),
      supabase
        .from("student_assessments")
        .select("admission_id, subject, assessment_type, score, out_of")
        .eq("class_name", className)
        .in("admission_id", admissionIds)
        .eq("term", term),
      supabase
        .from("result_publications")
        .select("status, withheld_student_ids")
        .eq("term", term)
        .eq("class_name", className)
        .maybeSingle(),
      readSchoolSettings(supabase).then((data) => ({ data })),
    ]);

    if (studentsRes.error) throw new Error(studentsRes.error.message);
    if (subjectsRes.error) throw new Error(subjectsRes.error.message);
    if (scoresRes.error) throw new Error(scoresRes.error.message);

    const rules = parseRules((settingsRes.data?.features as Record<string, unknown> | null)?.[RULES_FEATURE_KEY]);

    // Extract subjects recorded in scores as well as subjects defined in subject master list
    const subjectsSet = new Set<string>();
    (subjectsRes.data ?? []).forEach((s) => subjectsSet.add(s.name));
    (scoresRes.data ?? []).forEach((s) => subjectsSet.add(s.subject));
    const subjectList = [...subjectsSet].sort();

    // Transform scores into StudentScoreRecord format
    const studentMap = new Map((studentsRes.data ?? []).map((s) => [s.id, s]));
    const scores: StudentScoreRecord[] = (scoresRes.data ?? [])
      .map((sc) => {
        const student = studentMap.get(sc.admission_id);
        if (!student) return null;
        return {
          admissionId: sc.admission_id,
          studentName: student.student_name,
          admissionNumber: student.admission_number,
          subject: sc.subject,
          assessmentType: sc.assessment_type,
          score: Number(sc.score),
          outOf: Number(sc.out_of || 100),
        };
      })
      .filter((s): s is StudentScoreRecord => s !== null);

    const publication = pubRes.data
      ? {
          status: pubRes.data.status as any,
          withheldStudentIds: (pubRes.data.withheld_student_ids as string[]) ?? [],
        }
      : null;

    const broadsheet = calculateBroadsheetMatrix(
      term,
      className,
      studentsRes.data ?? [],
      subjectList,
      scores,
      rules,
      publication,
    );

    return broadsheet;
}

/**
 * Retrieves the publication state and student withholding list for a class and term.
 */
export const getResultsPublicationStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => broadsheetQuerySchema.parse(d))
  .handler(async ({ data, context }) => {
    const { supabase } = context;
    const scope = await loadTeachingScope(supabase, context.userId);
    if (!scope.isAdmin && (scope.role !== "staff" || !scope.classes.includes(data.className))) throw new Error("Results publication details are restricted to assigned staff.");
    const { data: pub, error } = await supabase
      .from("result_publications")
      .select("status, withheld_student_ids, published_at, notes")
      .eq("term", data.term)
      .eq("class_name", data.className)
      .maybeSingle();

    if (error && error.code !== "PGRST116") {
      throw new Error(error.message);
    }

    return {
      term: data.term,
      className: data.className,
      status: (pub?.status as "draft" | "published" | "withheld") ?? "published",
      withheldStudentIds: (pub?.withheld_student_ids as string[]) ?? [],
      publishedAt: pub?.published_at ?? null,
      notes: pub?.notes ?? "",
    };
  });

/**
 * Creates or updates publication status and withheld student list.
 * Restricted to super_admin, school_manager, or staff assigned to the class.
 */
export const updateResultPublication = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => updatePublicationSchema.parse(d))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const scope = await loadTeachingScope(supabase, userId);

    if (!scope.isAdmin) {
      if (!scope.classes.some((c) => c.toLowerCase() === data.className.toLowerCase())) {
        throw new Error("You do not have permission to manage results publication for this class.");
      }
    }

    await assertPeriodOpen(supabase, { period: data.term });
    const payload = {
      term: data.term,
      class_name: data.className,
      status: data.status,
      published_by: userId,
      published_at: new Date().toISOString(),
      withheld_student_ids: data.withheldStudentIds,
      notes: data.notes,
    };

    const { error } = await supabase
      .from("result_publications")
      .upsert(payload, { onConflict: "term,class_name" });

    if (error) throw new Error(error.message);

    return { success: true };
  });

/**
 * Retrieves student list, subjects, assessment scores, academic rules, and publication
 * settings, returning the full broadsheet matrix and class summary statistics.
 */
export const getBroadsheetData = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => broadsheetQuerySchema.parse(d))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;

    // Load caller role and teaching scope
    const scope = await loadTeachingScope(supabase, userId);

    if (!scope.isAdmin && scope.role !== "staff") {
      throw new Error("Access denied: Broadsheet data is restricted to staff and administrators.");
    }

    if (!scope.isAdmin && scope.role === "staff") {
      if (!scope.classes.some((c) => c.toLowerCase() === data.className.toLowerCase())) {
        throw new Error("Access denied: You are not assigned to teach this class.");
      }
    }

    const { data: students, error } = await supabase.from("admissions").select("id").eq("class_admitted", data.className);
    if (error) throw new Error(error.message);
    const broadsheet = await loadResultMatrix(supabase, data.term, data.className, (students ?? []).map((student) => student.id));

    // If caller is staff and not admin, restrict broadsheet rows if needed or pass through scope info
    return {
      broadsheet,
      teachingScope: {
        isAdmin: scope.isAdmin,
        userRole: scope.role,
      },
    };
  });

/**
 * Retrieves official transcript / result card for a single student in a given term,
 * checking publication rules for student and parent callers.
 */
export const getStudentTranscript = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => studentTranscriptQuerySchema.parse(d))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;

    const scope = await loadTeachingScope(supabase, userId);
    const userRole = scope.role;

    // Fetch target student admission record
    const { data: student, error: studentErr } = await supabase
      .from("admissions")
      .select("id, student_name, admission_number, class_admitted, student_profile_id, parent_profile_id, dob, gender")
      .eq("id", data.admissionId)
      .single();

    if (studentErr || !student) throw new Error(studentErr?.message || "Student record not found.");

    if (!scope.isAdmin) {
      if (scope.role === "staff") {
        if (!scope.classes.includes(student.class_admitted)) throw new Error("This student is outside your assigned classes.");
      } else {
        const learners = await loadLearnerRecords(supabase, userId);
        if (!learners.some((learner) => learner.id === student.id)) throw new Error("You can only view your own or your linked child's transcript.");
      }
    }

    // Check publication state
    const { data: pub } = await supabase
      .from("result_publications")
      .select("status, withheld_student_ids")
      .eq("term", data.term)
      .eq("class_name", student.class_admitted)
      .maybeSingle();

    const publicationStatus = (pub?.status as any) ?? "published";
    const withheldStudentIds = (pub?.withheld_student_ids as string[]) ?? [];

    const isVisible = isResultVisibleToLearner(
      publicationStatus,
      withheldStudentIds,
      student.id,
      userRole,
    );

    if (!isVisible) {
      return {
        accessible: false,
        reason:
          publicationStatus !== "published"
            ? "Results for this term have not yet been published by the administration."
            : "Your result for this term is currently withheld. Please contact the administration.",
        student: {
          studentName: student.student_name,
          admissionNumber: student.admission_number,
          className: student.class_admitted,
        },
      };
    }

    // Learners receive only their authorized row; no other learner's marks are fetched.
    const broadsheet = await loadResultMatrix(supabase, data.term, student.class_admitted, [student.id]);
    const broadsheetResult = { broadsheet };
    const studentRow = broadsheetResult.broadsheet.students.find(
      (s) => s.admissionId === student.id,
    );

    const principalRemark = studentRow
      ? generatePrincipalRemark(studentRow.overallAverage)
      : "";

    return {
      accessible: true,
      reason: null,
      term: data.term,
      className: student.class_admitted,
      student: {
        id: student.id,
        studentName: student.student_name,
        admissionNumber: student.admission_number,
        className: student.class_admitted,
        dob: student.dob ?? null,
        gender: student.gender ?? null,
      },
      result: studentRow ? { ...studentRow, position: 0, subjects: Object.fromEntries(Object.entries(studentRow.subjects).map(([name, result]) => [name, { ...result, position: 0 }])) } : null,
      subjectStats: {},
      classAverage: null,
      totalStudents: null,
      publicationStatus,
      gradeBands: broadsheetResult.broadsheet.gradeBands,
      principalRemark,
    };
  });
