import { resolveProvisionedSchool } from "@/lib/school.server";
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { assertPeriodOpen } from "@/lib/academic-calendar.server";
import { assertTeaches, loadTeachingScope } from "@/lib/teaching.server";
import {
  completeLessonSchema,
  lessonIdSchema,
  lessonInputSchema,
} from "@/lib/lessons.schemas";
import { assertLearningRead, assertQuizLink, loadLearnerRecords, requireStudentEnrollment } from "@/lib/learning-access.server";
import { canReadLearningRecord } from "@/lib/learning-access";
import { parseVideoUrl } from "@/lib/lessons";

/** List accessible lessons filtered by teaching scope for staff/admin or class enrollment for students. */
export const listLessons = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);

    let q = context.supabase
      .from("lessons")
      .select("*, exams_quizzes(id, title, pass_mark, total_marks, status), lesson_completions(*)")
      .order("order_index", { ascending: true })
      .order("created_at", { ascending: false });

    const learners = scope.isAdmin || scope.role === "staff" ? [] : await loadLearnerRecords(context.supabase, context.userId);
    if (!scope.isAdmin) {
      const classes = scope.role === "staff" ? scope.classes : learners.map((l) => l.class_admitted);
      if (!classes.length) return [];
      q = q.in("class_name", classes);
      if (scope.role !== "staff") q = q.in("status", ["published", "archived"]);
    }

    const { data, error } = await q;
    if (error) throw new Error(error.message);

    return (data ?? []).filter((lesson) => canReadLearningRecord(scope, learners, lesson, ["published", "archived"])).map((lesson: any) => {
      const completions = lesson.lesson_completions || [];
      const userCompletion = completions.find((c: any) => c.student_id === context.userId);
      return {
        ...lesson,
        videoMeta: parseVideoUrl(lesson.intro_video_url),
        isCompleted: !!userCompletion,
        userCompletion: userCompletion ?? null,
      };
    });
  });

/** List available quizzes for a subject & class to allow selecting an existing quiz for a lesson. */
export const listAvailableQuizzes = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    typeof d === "object" && d !== null
      ? (d as { className?: string; subject?: string })
      : {},
  )
  .handler(async ({ data, context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);
    if (!scope.isAdmin && scope.role !== "staff") return [];
    let q = context.supabase
      .from("exams_quizzes")
      .select("id, title, description, class_name, subject, total_marks, pass_mark, status")
      .eq("exam_type", "quiz")
      .order("created_at", { ascending: false });

    if (data.className) {
      q = q.eq("class_name", data.className);
    }
    if (data.subject) {
      q = q.eq("subject", data.subject);
    }

    const { data: quizzes, error } = await q;
    if (error) throw new Error(error.message);
    return (quizzes ?? []).filter((quiz) => canReadLearningRecord(scope, [], quiz));
  });

/** Fetch full details of a specific lesson, including attached quiz details. */
export const getLessonDetails = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => lessonIdSchema.parse(d))
  .handler(async ({ data, context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);

    const { data: lesson, error } = await context.supabase
      .from("lessons")
      .select("*, exams_quizzes(id, title, pass_mark, total_marks, status)")
      .eq("id", data.id)
      .single();

    if (error || !lesson) throw new Error("Lesson not found.");

    await assertLearningRead(context.supabase, context.userId, scope, lesson, ["published", "archived"]);

    // Fetch student completion status
    const { data: completion } = await context.supabase
      .from("lesson_completions")
      .select("*")
      .eq("lesson_id", lesson.id)
      .eq("student_id", context.userId)
      .maybeSingle();

    // Fetch student quiz submission if attached
    let quizSubmission = null;
    if (lesson.quiz_id) {
      const { data: sub } = await context.supabase
        .from("exam_submissions")
        .select("*, exam_answers(*)")
        .eq("exam_id", lesson.quiz_id)
        .eq("student_id", context.userId)
        .maybeSingle();
      quizSubmission = sub ?? null;
    }

    return {
      ...lesson,
      videoMeta: parseVideoUrl(lesson.intro_video_url),
      isCompleted: !!completion,
      userCompletion: completion ?? null,
      userQuizSubmission: quizSubmission,
    };
  });

/** Save (create or update) a lesson with support for inline quiz creation or existing quiz attachment. */
export const saveLesson = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => lessonInputSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertPeriodOpen(context.supabase, { period: data.term });
    const scope = await loadTeachingScope(context.supabase, context.userId);
    assertTeaches(scope, data.className, data.subject);

    if (data.id) {
      const { data: existing, error } = await context.supabase.from("lessons")
        .select("class_name, subject, term").eq("id", data.id).maybeSingle();
      if (error || !existing) throw new Error("Lesson not found.");
      assertTeaches(scope, existing.class_name, existing.subject);
      await assertPeriodOpen(context.supabase, { period: existing.term });
    }
    if (data.quizId) await assertQuizLink(context.supabase, data.quizId, data);
    let assignedQuizId = data.quizId ?? null;

    // Handle inline quiz creation if requested
    if (data.inlineQuiz) {
      const quizRow = {
        title: data.inlineQuiz.title,
        description: data.inlineQuiz.description,
        exam_type: "quiz",
        class_name: data.className,
        subject: data.subject,
        term: data.term,
        duration_minutes: data.inlineQuiz.durationMinutes,
        total_marks: data.inlineQuiz.totalMarks,
        pass_mark: data.inlineQuiz.passMark,
        shuffle_questions: data.inlineQuiz.shuffleQuestions,
        show_results_immediately: data.inlineQuiz.showResultsImmediately,
        status: "published",
        created_by: context.userId,
      };

      const { data: insertedQuiz, error: qErr } = await context.supabase
        .from("exams_quizzes")
        .insert(quizRow)
        .select("id")
        .single();

      if (qErr) throw new Error(qErr.message);
      assignedQuizId = insertedQuiz.id;

      // Insert quiz questions
      const questionRows = data.inlineQuiz.questions.map((q, idx) => ({
        exam_id: insertedQuiz.id,
        question_text: q.questionText,
        question_type: q.questionType,
        points: q.points,
        options: q.options,
        correct_answer: q.correctAnswer,
        explanation: q.explanation,
        order_index: idx,
      }));

      const { error: questErr } = await context.supabase.from("exam_questions").insert(questionRows);
      if (questErr) throw new Error(questErr.message);
    }

    const lessonRow = {
      title: data.title,
      description: data.description,
      content: data.content,
      class_name: data.className,
      subject: data.subject,
      term: data.term,
      intro_video_url: data.introVideoUrl,
      quiz_id: assignedQuizId,
      status: data.status,
      order_index: data.orderIndex,
      created_by: context.userId,
    };

    let lessonId = data.id;

    if (lessonId) {
      const { error } = await context.supabase
        .from("lessons")
        .update(lessonRow)
        .eq("id", lessonId);
      if (error) throw new Error(error.message);
    } else {
      const { data: inserted, error } = await context.supabase
        .from("lessons")
        .insert(lessonRow)
        .select("id")
        .single();
      if (error) throw new Error(error.message);
      lessonId = inserted.id;
    }

    return { id: lessonId, quizId: assignedQuizId, success: true };
  });

/** Delete a lesson. */
export const deleteLesson = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => lessonIdSchema.parse(d))
  .handler(async ({ data, context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);
    const { data: existing } = await context.supabase
      .from("lessons")
      .select("class_name, subject, term")
      .eq("id", data.id)
      .maybeSingle();

    if (!existing) throw new Error("Lesson not found.");
    await assertPeriodOpen(context.supabase, { period: existing.term });
    assertTeaches(scope, existing.class_name, existing.subject);

    const { error } = await context.supabase.from("lessons").delete().eq("id", data.id);
    if (error) throw new Error(error.message);

    return { success: true };
  });

/** Mark a lesson as completed for the authenticated student. */
/** Fetch current user's teaching scope (classes & subjects) for auto-populating teacher forms in UI. */
export const getMyTeachingScope = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);
    return {
      isAdmin: scope.isAdmin,
      role: scope.role,
      classes: scope.classes,
      subjects: scope.subjects,
      pairs: scope.pairs,
    };
  });

export const completeLesson = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => completeLessonSchema.parse(d))
  .handler(async ({ data, context }) => {
    const { data: lesson, error } = await context.supabase
      .from("lessons")
      .select("*, exams_quizzes(pass_mark)")
      .eq("id", data.lessonId)
      .single();

    if (error || !lesson) throw new Error("Lesson not found.");

    if (lesson.status !== "published") throw new Error("This lesson is not open for completion.");
    await assertPeriodOpen(context.supabase, { period: lesson.term });
    const admission = await requireStudentEnrollment(context.supabase, context.userId, lesson.class_name);
    let verifiedSubmissionId: string | null = null;

    // If lesson requires a completion quiz, check quiz submission & score
    if (lesson.quiz_id) {
      const { data: submission } = await context.supabase
        .from("exam_submissions")
        .select("id, status, total_score")
        .eq("exam_id", lesson.quiz_id)
        .eq("student_id", context.userId)
        .maybeSingle();

      if (!submission || submission.status !== "graded") {
        throw new Error("You must complete and pass the lesson quiz before marking this lesson as finished.");
      }

      if (lesson.exams_quizzes?.pass_mark == null) throw new Error("The lesson quiz has no saved pass mark.");
      verifiedSubmissionId = submission.id;
      if (data.quizSubmissionId && data.quizSubmissionId !== verifiedSubmissionId) throw new Error("Quiz attempt does not belong to this lesson.");
      const passMark = Number(lesson.exams_quizzes.pass_mark);
      if (Number(submission.total_score) < passMark) {
        throw new Error(`Your quiz score (${submission.total_score}) is below the pass mark (${passMark}). Please retake the quiz.`);
      }
    }

    // Completion is written only here, after the quiz checks above; learners have
    // no direct write access to completion rows.
    const school = await resolveProvisionedSchool(context.supabase);
    if (!school) throw new Error("School ownership is required.");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error: compErr } = await supabaseAdmin
      .from("lesson_completions")
      .upsert({
        school_id: school.id,
        lesson_id: data.lessonId,
        student_id: context.userId,
        admission_id: admission.id,
        quiz_submission_id: verifiedSubmissionId,
        completed_at: new Date().toISOString(),
      }, { onConflict: "lesson_id,student_id" });

    if (compErr) throw new Error(compErr.message);

    return { success: true };
  });
