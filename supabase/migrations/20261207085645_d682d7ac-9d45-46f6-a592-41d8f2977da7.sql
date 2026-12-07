CREATE OR REPLACE FUNCTION private.has_role(_user_id uuid, _role app_role)
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $function$
 SELECT EXISTS(
   SELECT 1 FROM public.user_roles r JOIN public.profiles p ON p.id = r.user_id
   WHERE r.user_id=_user_id AND r.role=_role AND p.status='active'
     AND ((_role='super_admin' AND r.school_id IS NULL) OR r.school_id=private.current_school_id()))
$function$;

DROP POLICY IF EXISTS "finance config read" ON public.finance_config_sections;
CREATE POLICY "finance config read" ON public.finance_config_sections FOR SELECT TO authenticated
  USING (status = 'active' OR private.is_admin(auth.uid()));

DROP POLICY IF EXISTS "students manage own completions" ON public.lesson_completions;
CREATE POLICY "students read own completions" ON public.lesson_completions FOR SELECT TO authenticated
  USING (student_id = auth.uid() OR private.owns_admission(admission_id));

DROP POLICY IF EXISTS "students submit own regrade requests" ON public.assignment_regrade_requests;
CREATE POLICY "students submit own regrade requests" ON public.assignment_regrade_requests FOR INSERT TO authenticated
  WITH CHECK (student_id = auth.uid() AND status = 'pending' AND teacher_response IS NULL AND reviewed_by IS NULL AND reviewed_at IS NULL);

DROP POLICY IF EXISTS "students submit assignments" ON public.assignment_submissions;
CREATE POLICY "students submit assignments" ON public.assignment_submissions FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid() AND raw_score IS NULL AND final_score IS NULL AND feedback IS NULL
    AND graded_at IS NULL AND graded_by IS NULL AND COALESCE(late_penalty_applied, 0) = 0);

CREATE OR REPLACE FUNCTION public.prevent_self_payroll() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NEW.staff_id = auth.uid() THEN
    RAISE EXCEPTION 'Another administrator must record your own payroll entry.';
  END IF;
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS prevent_self_payroll ON public.finance_payroll;
CREATE TRIGGER prevent_self_payroll BEFORE INSERT OR UPDATE ON public.finance_payroll
  FOR EACH ROW EXECUTE FUNCTION public.prevent_self_payroll();

CREATE OR REPLACE FUNCTION public.prevent_self_library_loan() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.issued_by IS NOT NULL AND NEW.borrower_type = 'staff' AND NEW.borrower_profile_id = NEW.issued_by THEN
    RAISE EXCEPTION 'Another staff member must issue a loan to you.';
  END IF;
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS prevent_self_library_loan ON public.library_loans;
CREATE TRIGGER prevent_self_library_loan BEFORE INSERT ON public.library_loans
  FOR EACH ROW EXECUTE FUNCTION public.prevent_self_library_loan();