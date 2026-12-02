DROP POLICY IF EXISTS "students manage own submissions" ON public.exam_submissions;
CREATE POLICY "students read own submissions" ON public.exam_submissions FOR SELECT TO authenticated
  USING (student_id = auth.uid() OR private.owns_admission(admission_id));
CREATE POLICY "students start own attempt" ON public.exam_submissions FOR INSERT TO authenticated
  WITH CHECK (student_id = auth.uid() AND status = 'in_progress' AND total_score IS NULL AND private.owns_admission(admission_id));
DROP POLICY IF EXISTS "students manage answers via submission" ON public.exam_answers;
CREATE POLICY "students read own answers" ON public.exam_answers FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.exam_submissions s WHERE s.id = submission_id AND (s.student_id = auth.uid() OR private.owns_admission(s.admission_id))));
CREATE UNIQUE INDEX IF NOT EXISTS exam_submissions_one_attempt ON public.exam_submissions(exam_id, student_id);
CREATE UNIQUE INDEX IF NOT EXISTS exam_answers_one_per_question ON public.exam_answers(submission_id, question_id);

CREATE OR REPLACE FUNCTION public.persist_exam_result(_submission_id uuid, _student_id uuid, _exam_id uuid, _school_id uuid, _answers jsonb, _status text, _score numeric)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF _status NOT IN ('submitted','graded') OR jsonb_typeof(_answers) <> 'array' THEN RAISE EXCEPTION 'Invalid exam result.'; END IF;
  UPDATE public.exam_submissions SET submitted_at = now(), status = _status, total_score = _score
   WHERE id = _submission_id AND student_id = _student_id AND exam_id = _exam_id AND school_id = _school_id AND status = 'in_progress';
  IF NOT FOUND THEN RAISE EXCEPTION 'Attempt is not open.'; END IF;
  INSERT INTO public.exam_answers(submission_id, question_id, answer_text, is_correct, points_awarded, school_id)
  SELECT _submission_id, a.question_id, a.answer_text, a.is_correct, COALESCE(a.points_awarded,0), _school_id
  FROM jsonb_to_recordset(_answers) AS a(question_id uuid, answer_text text, is_correct boolean, points_awarded numeric)
  JOIN public.exam_questions q ON q.id = a.question_id AND q.exam_id = _exam_id AND q.school_id = _school_id;
END $$;
REVOKE ALL ON FUNCTION public.persist_exam_result(uuid,uuid,uuid,uuid,jsonb,text,numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.persist_exam_result(uuid,uuid,uuid,uuid,jsonb,text,numeric) TO service_role;