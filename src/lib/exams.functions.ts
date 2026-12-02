import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { assertPeriodOpen, loadRules } from "@/lib/academic-calendar.server";
import { assertLearningRead, loadLearnerRecords, requireStudentEnrollment } from "@/lib/learning-access.server";
import { canReadLearningRecord, assertAttemptOwner, assertAnswerSet } from "@/lib/learning-access";
import { activeAssessmentTypes } from "@/lib/academic-rules";
import { assertTeaches, loadTeachingScope } from "@/lib/teaching.server";
import {
  examIdSchema,
  examInputSchema,
  gradeSubmissionSchema,
  submitExamSchema,
  syncToAssessmentSchema,
  isExamActiveWindow,
  evaluateAnswerCorrectness,
} from "@/lib/exams.schemas";

/** List exams accessible to current user (admins see all, teachers see scope, students see class exams). */
export const listExams = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);
    let q = context.supabase
      .from("exams_quizzes")
      .select("*, exam_questions(count), exam_submissions(id, student_id, status, total_score)")
      .order("created_at", { ascending: false });

    const learners = scope.isAdmin || scope.role === "staff" ? [] : await loadLearnerRecords(context.supabase, context.userId);
    if (!scope.isAdmin) {
      const classes = scope.role === "staff" ? scope.classes : learners.map((l) => l.class_admitted);
      if (!classes.length) return [];
      q = q.in("class_name", classes);
      if (scope.role !== "staff") q = q.in("status", ["published", "closed", "archived"]);
    }

    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return (data ?? []).filter((exam) => canReadLearningRecord(scope, learners, exam, ["published", "closed", "archived"]));
  });

/** Fetch full details of an exam, including questions and existing submission if any. */
export const getExamDetails = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => examIdSchema.parse(d))
  .handler(async ({ data, context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);

    const { data: exam, error } = await context.supabase
      .from("exams_quizzes")
      .select("*")
      .eq("id", data.id)
      .single();

    if (error || !exam) throw new Error("Exam not found.");

    await assertLearningRead(context.supabase, context.userId, scope, exam, ["published", "closed", "archived"]);

    // Fetch existing submission
    const { data: submission } = await context.supabase
      .from("exam_submissions")
      .select("*, exam_answers(*)")
      .eq("exam_id", exam.id)
      .eq("student_id", context.userId)
      .maybeSingle();

    if (!exam.school_id) throw new Error("Exam has no school.");
    const isStudent = !scope.isAdmin && scope.role !== "staff";
    const revealAnswers = !isStudent || (submission?.status === "graded" && exam.show_results_immediately);
    // Questions are privileged: the browser must never query answer-key columns directly.
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: rawQuestions, error: questionsError } = await supabaseAdmin.from("exam_questions")
      .select(revealAnswers ? "*" : "id, question_text, question_type, points, options, order_index")
      .eq("school_id", exam.school_id).eq("exam_id", exam.id).order("order_index");
    if (questionsError) throw new Error("Could not read exam questions.");

    // Map questions to camelCase for UI compatibility and sanitize for students
    const questions = (rawQuestions ?? []).map((raw) => {
      const q = raw as any;
      const questionObj = {
        id: q.id,
        questionText: q.question_text || "",
        questionType: q.question_type || "multiple_choice",
        points: Number(q.points ?? 1),
        options: Array.isArray(q.options) ? q.options : [],
        correctAnswer: q.correct_answer || "",
        explanation: q.explanation || "",
        orderIndex: q.order_index ?? 0,
      };

      if (!revealAnswers) {
        questionObj.correctAnswer = "";
        questionObj.explanation = "";
      }
      return questionObj;
    });

    return {
      ...exam,
      questions,
      userSubmission: submission && !revealAnswers ? { ...submission, total_score: null, exam_answers: [] } : submission ?? null,
    };
  });

/** Create or update an exam and its questions. */
export const saveExam = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => examInputSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertPeriodOpen(context.supabase, { period: data.term });
    const scope = await loadTeachingScope(context.supabase, context.userId);
    assertTeaches(scope, data.className, data.subject);

    const examRow = {
      title: data.title,
      description: data.description,
      exam_type: data.examType,
      class_name: data.className,
      subject: data.subject,
      term: data.term,
      duration_minutes: data.durationMinutes,
      total_marks: data.totalMarks,
      pass_mark: data.passMark,
      shuffle_questions: data.shuffleQuestions,
      show_results_immediately: data.showResultsImmediately,
      status: data.status,
      start_time: data.startTime ? new Date(data.startTime).toISOString() : null,
      end_time: data.endTime ? new Date(data.endTime).toISOString() : null,
      created_by: context.userId,
    };

    let examId = data.id;

    if (examId) {
      const { data: existing, error: readError } = await context.supabase.from("exams_quizzes")
        .select("class_name, subject, term").eq("id", examId).maybeSingle();
      if (readError || !existing) throw new Error("Exam not found.");
      assertTeaches(scope, existing.class_name, existing.subject);
      await assertPeriodOpen(context.supabase, { period: existing.term });
      const { error } = await context.supabase
        .from("exams_quizzes")
        .update(examRow)
        .eq("id", examId);
      if (error) throw new Error(error.message);
    } else {
      const { data: inserted, error } = await context.supabase
        .from("exams_quizzes")
        .insert(examRow)
        .select("id")
        .single();
      if (error) throw new Error(error.message);
      examId = inserted.id;
    }

    // Save questions
    if (data.questions && data.questions.length > 0) {
      if (data.id) {
        await context.supabase.from("exam_questions").delete().eq("exam_id", examId);
      }

      const questionRows = data.questions.map((q, idx) => ({
        exam_id: examId,
        question_text: q.questionText,
        question_type: q.questionType,
        points: q.points,
        options: q.options,
        correct_answer: q.correctAnswer,
        explanation: q.explanation,
        order_index: idx,
      }));

      const { error: qErr } = await context.supabase.from("exam_questions").insert(questionRows);
      if (qErr) throw new Error(qErr.message);
    }

    return { id: examId, success: true };
  });

/** Delete an exam. */
export const deleteExam = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => examIdSchema.parse(d))
  .handler(async ({ data, context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);
    const { data: existing } = await context.supabase
      .from("exams_quizzes")
      .select("class_name, subject, term")
      .eq("id", data.id)
      .maybeSingle();

    if (!existing) throw new Error("Exam not found.");
    await assertPeriodOpen(context.supabase, { period: existing.term });
    assertTeaches(scope, existing.class_name, existing.subject);

    const { error } = await context.supabase.from("exams_quizzes").delete().eq("id", data.id);
    if (error) throw new Error(error.message);
    return { success: true };
  });

/** Start an exam attempt for a student. */
export const startExamAttempt = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => examIdSchema.parse(d))
  .handler(async ({ data, context }) => {
    const { data: exam, error } = await context.supabase
      .from("exams_quizzes")
      .select("status, term, start_time, end_time, class_name")
      .eq("id", data.id)
      .single();

    if (error || !exam) throw new Error("Exam not found.");
    if (exam.status !== "published") throw new Error("This exam is not active.");

    await assertPeriodOpen(context.supabase, { period: exam.term });

    const timeWindow = isExamActiveWindow(exam.start_time, exam.end_time);
    if (!timeWindow.isActive) {
      if (timeWindow.reason === "not_started") {
        throw new Error("This exam has not opened yet.");
      }
      if (timeWindow.reason === "ended") {
        throw new Error("This exam window has closed.");
      }
    }

    const admission = await requireStudentEnrollment(context.supabase, context.userId, exam.class_name);

    // Check for existing attempt
    const { data: existing } = await context.supabase
      .from("exam_submissions")
      .select("id, status")
      .eq("exam_id", data.id)
      .eq("student_id", context.userId)
      .maybeSingle();

    if (existing) {
      return { submissionId: existing.id, status: existing.status };
    }

    const { data: inserted, error: subErr } = await context.supabase
      .from("exam_submissions")
      .insert({
        exam_id: data.id,
        student_id: context.userId,
        admission_id: admission.id,
        started_at: new Date().toISOString(),
        status: "in_progress",
      })
      .select("id")
      .single();

    if (subErr) throw new Error(subErr.message);
    return { submissionId: inserted.id, status: "in_progress" };
  });

/** Submit student answers for auto-grading (MCQ / True-False) and manual grading queue. */
export const submitExamAnswers = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => submitExamSchema.parse(d))
  .handler(async ({ data, context }) => {
    const { data: attempt, error: attemptError } = await context.supabase.from("exam_submissions")
      .select("*, exams_quizzes(*)").eq("id", data.submissionId).maybeSingle();
    if (attemptError || !attempt?.exams_quizzes) throw new Error("Exam attempt not found.");
    if (!attempt.school_id || !attempt.student_id) throw new Error("Exam attempt is incomplete.");
    assertAttemptOwner({ ...attempt, student_id: attempt.student_id }, context.userId, data.examId);
    const exam = attempt.exams_quizzes;
    await requireStudentEnrollment(context.supabase, context.userId, exam.class_name, attempt.admission_id);
    await assertPeriodOpen(context.supabase, { period: exam.term });
    if (exam.status !== "published" || !isExamActiveWindow(exam.start_time, exam.end_time).isActive) {
      throw new Error("The exam is not open for submission.");
    }
    if (Date.now() > Date.parse(attempt.started_at) + Number(exam.duration_minutes) * 60_000) {
      throw new Error("The time allowed for this exam has expired.");
    }
    // Auto-grading needs hidden answer keys; elevated access follows ownership and tenant validation.
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: questions, error: questionError } = await supabaseAdmin.from("exam_questions")
      .select("*").eq("school_id", attempt.school_id).eq("exam_id", data.examId);
    if (questionError || !questions) throw new Error("Questions not found.");
    assertAnswerSet(questions.map((q) => q.id), data.answers.map((a) => a.questionId));

    let calculatedTotalScore = 0;
    let requiresManualGrading = false;

    const answerRows = data.answers
      .map((ans) => {
        const q = questions.find((item) => item.id === ans.questionId);
        if (!q) return null;

        const evalResult = evaluateAnswerCorrectness(
          q.question_type,
          q.correct_answer,
          ans.answerText,
        );

        let isCorrect: boolean | null = null;
        let pointsAwarded = 0;

        if (evalResult.isAutoGraded) {
          isCorrect = evalResult.isCorrect;
          pointsAwarded = isCorrect ? Number(q.points) : 0;
          calculatedTotalScore += pointsAwarded;
        } else {
          requiresManualGrading = true;
        }

        return {
          submission_id: data.submissionId,
          question_id: ans.questionId,
          answer_text: ans.answerText,
          is_correct: isCorrect,
          points_awarded: pointsAwarded,
        };
      })
      .filter(Boolean);

    const submissionStatus = requiresManualGrading ? "submitted" : "graded";
    const { error: saveError } = await supabaseAdmin.rpc("persist_exam_result", {
      _submission_id: data.submissionId,
      _student_id: context.userId,
      _exam_id: data.examId,
      _school_id: attempt.school_id,
      _answers: answerRows as any,
      _status: submissionStatus,
      _score: calculatedTotalScore,
    });
    if (saveError) throw new Error("Could not save the exam result; the attempt may already have been submitted.");
    return { success: true, status: submissionStatus, score: exam.show_results_immediately ? calculatedTotalScore : null };

  });

/** Grade subjective answers and finalize total submission score. */
export const gradeSubmission = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => gradeSubmissionSchema.parse(d))
  .handler(async ({ data, context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);

    const { data: sub } = await context.supabase
      .from("exam_submissions")
      .select("*, exams_quizzes(class_name, subject, term)")
      .eq("id", data.submissionId)
      .single();

    if (!sub) throw new Error("Submission not found.");

    const examInfo = sub.exams_quizzes as any;
    assertTeaches(scope, examInfo.class_name, examInfo.subject);
    await assertPeriodOpen(context.supabase, { period: examInfo.term });
    const { data: ownedAnswers, error: answerError } = await context.supabase.from("exam_answers")
      .select("id, exam_questions(points)").eq("submission_id", data.submissionId);
    if (answerError || !ownedAnswers) throw new Error("Could not verify submission answers.");
    assertAnswerSet(ownedAnswers.map((a) => a.id), data.gradedAnswers.map((a) => a.answerId));
    for (const grade of data.gradedAnswers) {
      const owned = ownedAnswers.find((a) => a.id === grade.answerId);
      if (!owned?.exam_questions || grade.pointsAwarded > Number(owned.exam_questions.points)) {
        throw new Error("Awarded points cannot exceed the saved question maximum.");
      }
    }

    for (const g of data.gradedAnswers) {
      const { error: updateError } = await context.supabase
        .from("exam_answers")
        .update({
          points_awarded: g.pointsAwarded,
          is_correct: g.isCorrect,
          feedback: g.feedback,
        })
        .eq("id", g.answerId).eq("submission_id", data.submissionId);
      if (updateError) throw new Error("Could not save the awarded points.");
    }

    const { data: allAnswers } = await context.supabase
      .from("exam_answers")
      .select("points_awarded")
      .eq("submission_id", data.submissionId);

    const totalScore = (allAnswers || []).reduce((acc, curr) => acc + Number(curr.points_awarded), 0);

    const { error } = await context.supabase
      .from("exam_submissions")
      .update({
        status: "graded",
        total_score: totalScore,
        feedback: data.overallFeedback,
      })
      .eq("id", data.submissionId);

    if (error) throw new Error(error.message);

    return { success: true, totalScore };
  });

/** Sync exam score directly into central student_assessments table. */
export const syncExamToAssessment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => syncToAssessmentSchema.parse(d))
  .handler(async ({ data, context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);

    const { data: sub } = await context.supabase
      .from("exam_submissions")
      .select("*, exams_quizzes(*)")
      .eq("id", data.submissionId)
      .single();

    if (!sub || !sub.admission_id) throw new Error("Valid student admission required for sync.");

    const exam = sub.exams_quizzes as any;
    assertTeaches(scope, exam.class_name, exam.subject);
    await assertPeriodOpen(context.supabase, { period: exam.term });

    if (sub.status !== "graded") throw new Error("Only a graded exam can be recorded as an assessment.");
    const rules = await loadRules(context.supabase);
    const assessmentType = activeAssessmentTypes(rules).find((name) => name.toLowerCase() === exam.exam_type.toLowerCase());
    if (!assessmentType) throw new Error("Activate this exam type in Academic Configuration before recording the assessment.");

    const { error } = await context.supabase.from("student_assessments").insert({
      admission_id: sub.admission_id,
      class_name: exam.class_name,
      term: exam.term,
      subject: exam.subject,
      assessment_type: assessmentType,
      score: sub.total_score,
      out_of: exam.total_marks,
      remark: `${exam.title} (${assessmentType})`,
    });

    if (error) throw new Error(error.message);
    return { success: true };
  });

/** List all student submissions for an exam. */
export const listSubmissions = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => examIdSchema.parse(d))
  .handler(async ({ data, context }) => {
    const scope = await loadTeachingScope(context.supabase, context.userId);

    const { data: exam } = await context.supabase
      .from("exams_quizzes")
      .select("class_name, subject")
      .eq("id", data.id)
      .single();

    if (!exam) throw new Error("Exam not found.");
    assertTeaches(scope, exam.class_name, exam.subject);

    const { data: submissions, error } = await context.supabase
      .from("exam_submissions")
      .select("*, admissions(student_name, admission_number), profiles(full_name), exam_answers(*, exam_questions(*))")
      .eq("exam_id", data.id)
      .order("submitted_at", { ascending: false });

    if (error) throw new Error(error.message);
    return submissions ?? [];
  });
