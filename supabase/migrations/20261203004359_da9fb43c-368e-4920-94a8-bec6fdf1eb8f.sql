ALTER TABLE public.student_fees ADD COLUMN IF NOT EXISTS billing_run_id uuid REFERENCES public.finance_billing_runs(id);
CREATE INDEX IF NOT EXISTS student_fees_billing_run_idx ON public.student_fees(billing_run_id);
CREATE UNIQUE INDEX IF NOT EXISTS billed_student_period_unique ON public.student_fees(school_id,admission_id,term) WHERE billing_run_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS billing_run_scope_unique ON public.finance_billing_runs(school_id,academic_year,period,target_scope,COALESCE(lower(btrim(target_value)),''));
CREATE UNIQUE INDEX IF NOT EXISTS finance_section_version_unique ON public.finance_config_sections(school_id,section_key,version);
REVOKE EXECUTE ON FUNCTION public.rls_auto_enable() FROM PUBLIC,anon,authenticated;
REVOKE INSERT,UPDATE,DELETE ON public.library_loans FROM authenticated;
REVOKE INSERT,UPDATE,DELETE ON public.finance_config_sections FROM authenticated;

CREATE OR REPLACE FUNCTION public.persist_finance_draft(_school_id uuid,_area text,_section text,_payload jsonb,_notes text,_effective date,_new_version boolean,_expected_version integer,_expected_updated timestamptz,_actor uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE latest integer; draft public.finance_config_sections%ROWTYPE; result public.finance_config_sections%ROWTYPE;
BEGIN
 PERFORM 1 FROM public.schools WHERE id=_school_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Unknown school.'; END IF;
 SELECT COALESCE(max(version),0) INTO latest FROM public.finance_config_sections WHERE school_id=_school_id AND section_key=_section;
 IF latest<>_expected_version THEN RAISE EXCEPTION 'These settings were changed by someone else. Reload and try again.' USING ERRCODE='40001'; END IF;
 SELECT * INTO draft FROM public.finance_config_sections WHERE school_id=_school_id AND section_key=_section AND status='draft' ORDER BY version DESC LIMIT 1;
 IF draft.id IS NOT NULL AND NOT _new_version THEN
  IF draft.updated_at IS DISTINCT FROM _expected_updated THEN RAISE EXCEPTION 'These settings were changed by someone else. Reload and try again.' USING ERRCODE='40001'; END IF;
  UPDATE public.finance_config_sections SET payload=_payload,notes=_notes,effective_from=_effective WHERE id=draft.id RETURNING * INTO result;
 ELSE
  INSERT INTO public.finance_config_sections(school_id,area_key,section_key,version,status,payload,notes,effective_from,created_by) VALUES(_school_id,_area,_section,latest+1,'draft',_payload,_notes,_effective,_actor) RETURNING * INTO result;
 END IF;
 INSERT INTO public.finance_config_audit(school_id,section_key,action,description,actor_id,actor_email) SELECT _school_id,_section,'config_draft_saved','Saved finance draft',_actor,email FROM public.profiles WHERE id=_actor;
 RETURN jsonb_build_object('id',result.id,'version',result.version);
END $$;
REVOKE ALL ON FUNCTION public.persist_finance_draft(uuid,text,text,jsonb,text,date,boolean,integer,timestamptz,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.persist_finance_draft(uuid,text,text,jsonb,text,date,boolean,integer,timestamptz,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.persist_finance_status(_id uuid,_school_id uuid,_expected_status text,_status text,_actor uuid) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE row public.finance_config_sections%ROWTYPE;
BEGIN
 PERFORM 1 FROM public.schools WHERE id=_school_id FOR UPDATE;
 SELECT * INTO row FROM public.finance_config_sections WHERE id=_id AND school_id=_school_id FOR UPDATE;
 IF row.id IS NULL OR row.status IS DISTINCT FROM _expected_status THEN RAISE EXCEPTION 'These settings were changed by someone else. Reload and try again.' USING ERRCODE='40001'; END IF;
 IF _status='active' THEN
  IF row.effective_from>current_date THEN RAISE EXCEPTION 'Future versions must remain scheduled until their effective date.'; END IF;
  UPDATE public.finance_config_sections SET status='superseded',effective_to=current_date WHERE school_id=row.school_id AND section_key=row.section_key AND status='active' AND id<>row.id;
 END IF;
 UPDATE public.finance_config_sections SET status=_status,approved_by=CASE WHEN _status='approved' THEN _actor ELSE approved_by END,approved_at=CASE WHEN _status='approved' THEN now() ELSE approved_at END,effective_from=CASE WHEN _status='active' THEN COALESCE(effective_from,current_date) ELSE effective_from END WHERE id=_id;
 INSERT INTO public.finance_config_audit(school_id,section_key,action,description,actor_id,actor_email) SELECT row.school_id,row.section_key,'config_'||_status,'Changed finance version status',_actor,email FROM public.profiles WHERE id=_actor;
END $$;
REVOKE ALL ON FUNCTION public.persist_finance_status(uuid,uuid,text,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.persist_finance_status(uuid,uuid,text,text,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.persist_billing_run(_school_id uuid,_year text,_period text,_scope text,_target text,_fees jsonb,_notes text,_actor uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE run public.finance_billing_runs%ROWTYPE; billed integer; total numeric;
BEGIN
 PERFORM 1 FROM public.schools WHERE id=_school_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Unknown school.'; END IF;
 SELECT * INTO run FROM public.finance_billing_runs WHERE school_id=_school_id AND academic_year=_year AND period=_period AND target_scope=_scope AND COALESCE(lower(btrim(target_value)),'')=COALESCE(lower(btrim(_target)),'');
 IF run.id IS NOT NULL THEN RETURN jsonb_build_object('success',true,'studentsBilled',run.student_count,'totalBilled',run.total_amount_billed,'replayed',true); END IF;
 IF jsonb_typeof(_fees) IS DISTINCT FROM 'array' OR EXISTS(SELECT 1 FROM jsonb_to_recordset(_fees) f(admission_id uuid,amount_due numeric) LEFT JOIN public.admissions a ON a.id=f.admission_id AND a.school_id=_school_id WHERE a.id IS NULL OR f.amount_due IS NULL OR f.amount_due<=0) THEN RAISE EXCEPTION 'Invalid billing contract.'; END IF;
 INSERT INTO public.finance_billing_runs(school_id,academic_year,period,target_scope,target_value,created_by,notes) VALUES(_school_id,_year,_period,_scope,_target,_actor,_notes) RETURNING * INTO run;
 INSERT INTO public.student_fees(school_id,admission_id,term,amount_due,amount_paid,due_date,status,billing_run_id)
 SELECT _school_id,f.admission_id,_period,f.amount_due,0,f.due_date,'pending',run.id FROM jsonb_to_recordset(_fees) f(admission_id uuid,amount_due numeric,due_date date) ON CONFLICT(school_id,admission_id,term) WHERE billing_run_id IS NOT NULL DO NOTHING;
 SELECT count(*),COALESCE(sum(amount_due),0) INTO billed,total FROM public.student_fees WHERE billing_run_id=run.id;
 UPDATE public.finance_billing_runs SET student_count=billed,total_amount_billed=total WHERE id=run.id;
 INSERT INTO public.audit_logs(school_id,actor_id,action,description,details) VALUES(_school_id,_actor,'billing_run_executed','Completed billing run',jsonb_build_object('run_id',run.id,'student_count',billed,'total_billed',total));
 RETURN jsonb_build_object('success',true,'studentsBilled',billed,'totalBilled',total,'replayed',false);
END $$;
REVOKE ALL ON FUNCTION public.persist_billing_run(uuid,text,text,text,text,jsonb,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.persist_billing_run(uuid,text,text,text,text,jsonb,text,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.persist_library_loan(_action text,_school_id uuid,_actor uuid,_payload jsonb,_max_loans numeric DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE loan public.library_loans%ROWTYPE; book public.library_books%ROWTYPE; active_count integer; loan_id uuid; new_count integer;
BEGIN
 PERFORM 1 FROM public.schools WHERE id=_school_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Unknown school.'; END IF;
 IF _action='issue' THEN
  SELECT * INTO book FROM public.library_books WHERE id=(_payload->>'book_id')::uuid AND school_id=_school_id FOR UPDATE;
  IF book.id IS NULL OR book.status<>'available' OR book.available_copies<1 THEN RAISE EXCEPTION 'Book is unavailable.'; END IF;
  SELECT count(*) INTO active_count FROM public.library_loans WHERE school_id=_school_id AND status IN ('issued','overdue') AND (CASE WHEN _payload->>'borrower_admission_id' IS NOT NULL THEN borrower_admission_id=(_payload->>'borrower_admission_id')::uuid ELSE borrower_profile_id=(_payload->>'borrower_profile_id')::uuid END);
  IF _max_loans IS NOT NULL AND active_count>=_max_loans THEN RAISE EXCEPTION 'Borrower has reached the configured loan limit.'; END IF;
  INSERT INTO public.library_loans(school_id,book_id,borrower_type,borrower_profile_id,borrower_admission_id,borrower_name,borrower_identifier,class_name,department,issue_date,due_date,status,notes,issued_by) VALUES(_school_id,book.id,_payload->>'borrower_type',(_payload->>'borrower_profile_id')::uuid,(_payload->>'borrower_admission_id')::uuid,_payload->>'borrower_name',_payload->>'borrower_identifier',COALESCE(_payload->>'class_name',''),COALESCE(_payload->>'department',''),(_payload->>'issue_date')::date,(_payload->>'due_date')::date,'issued',COALESCE(_payload->>'notes',''),_actor) RETURNING id INTO loan_id;
  UPDATE public.library_books SET available_copies=available_copies-1 WHERE id=book.id;
 ELSE
  SELECT * INTO loan FROM public.library_loans WHERE id=(_payload->>'id')::uuid AND school_id=_school_id FOR UPDATE;
  IF loan.id IS NULL THEN RAISE EXCEPTION 'Loan not found.'; END IF;
  loan_id:=loan.id;
  IF _action IN ('return','renew') AND loan.status NOT IN ('issued','overdue') THEN RAISE EXCEPTION 'Only active loans can be returned or renewed.'; END IF;
  IF _action='return' THEN
   IF (_payload->>'return_date')::date<loan.issue_date THEN RAISE EXCEPTION 'Return date precedes issue date.'; END IF;
   UPDATE public.library_loans SET status='returned',return_date=(_payload->>'return_date')::date,fine_amount=(_payload->>'fine_amount')::numeric,fine_paid=(_payload->>'fine_amount')::numeric<=0,notes=COALESCE(_payload->>'notes',notes) WHERE id=loan.id;
   UPDATE public.library_books SET available_copies=LEAST(total_copies,available_copies+1) WHERE id=loan.book_id;
  ELSIF _action='renew' THEN
   new_count:=(_payload->>'renewal_count')::integer;
   IF new_count IS DISTINCT FROM loan.renewal_count+1 THEN RAISE EXCEPTION 'Loan changed. Reload and try again.' USING ERRCODE='40001'; END IF;
   UPDATE public.library_loans SET renewal_count=new_count,due_date=(_payload->>'due_date')::date,status='issued' WHERE id=loan.id;
  ELSIF _action='fine' THEN UPDATE public.library_loans SET fine_paid=true WHERE id=loan.id;
  ELSE RAISE EXCEPTION 'Unknown library action.';
  END IF;
 END IF;
 INSERT INTO public.audit_logs(school_id,actor_id,action,description,details) VALUES(_school_id,_actor,'library_'||_action,'Completed library loan action',jsonb_build_object('loan_id',loan_id));
 RETURN jsonb_build_object('id',loan_id,'success',true);
END $$;
REVOKE ALL ON FUNCTION public.persist_library_loan(text,uuid,uuid,jsonb,numeric) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.persist_library_loan(text,uuid,uuid,jsonb,numeric) TO service_role;