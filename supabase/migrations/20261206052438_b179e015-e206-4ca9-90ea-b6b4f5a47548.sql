ALTER TABLE public.student_fees ADD COLUMN IF NOT EXISTS billing_academic_year text;
UPDATE public.student_fees f SET billing_academic_year=r.academic_year FROM public.finance_billing_runs r WHERE f.billing_run_id=r.id AND f.billing_academic_year IS NULL;
DROP INDEX IF EXISTS public.billed_student_period_unique;
CREATE UNIQUE INDEX billed_student_period_unique ON public.student_fees(school_id,admission_id,billing_academic_year,term) WHERE billing_run_id IS NOT NULL;
CREATE OR REPLACE FUNCTION public.persist_billing_run(_school_id uuid,_year text,_period text,_scope text,_target text,_fees jsonb,_notes text,_actor uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE run public.finance_billing_runs%ROWTYPE; billed integer; total numeric;
BEGIN
 PERFORM 1 FROM public.schools WHERE id=_school_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Unknown school.'; END IF;
 SELECT * INTO run FROM public.finance_billing_runs WHERE school_id=_school_id AND academic_year=_year AND period=_period AND target_scope=_scope AND COALESCE(lower(btrim(target_value)),'')=COALESCE(lower(btrim(_target)),'');
 IF run.id IS NOT NULL THEN RETURN jsonb_build_object('success',true,'studentsBilled',run.student_count,'totalBilled',run.total_amount_billed,'replayed',true); END IF;
 IF jsonb_typeof(_fees) IS DISTINCT FROM 'array' OR EXISTS(SELECT 1 FROM jsonb_to_recordset(_fees) f(admission_id uuid,amount_due numeric) LEFT JOIN public.admissions a ON a.id=f.admission_id AND a.school_id=_school_id WHERE a.id IS NULL OR f.amount_due IS NULL OR f.amount_due<=0) THEN RAISE EXCEPTION 'Invalid billing contract.'; END IF;
 INSERT INTO public.finance_billing_runs(school_id,academic_year,period,target_scope,target_value,created_by,notes) VALUES(_school_id,_year,_period,_scope,_target,_actor,_notes) RETURNING * INTO run;
 INSERT INTO public.student_fees(school_id,admission_id,term,amount_due,amount_paid,due_date,status,billing_run_id,billing_academic_year)
 SELECT _school_id,f.admission_id,_period,f.amount_due,0,f.due_date,'pending',run.id,_year FROM jsonb_to_recordset(_fees) f(admission_id uuid,amount_due numeric,due_date date) ON CONFLICT(school_id,admission_id,billing_academic_year,term) WHERE billing_run_id IS NOT NULL DO NOTHING;
 SELECT count(*),COALESCE(sum(amount_due),0) INTO billed,total FROM public.student_fees WHERE billing_run_id=run.id;
 UPDATE public.finance_billing_runs SET student_count=billed,total_amount_billed=total WHERE id=run.id;
 INSERT INTO public.audit_logs(school_id,actor_id,action,description,details) VALUES(_school_id,_actor,'billing_run_executed','Completed billing run',jsonb_build_object('run_id',run.id,'student_count',billed,'total_billed',total));
 RETURN jsonb_build_object('success',true,'studentsBilled',billed,'totalBilled',total,'replayed',false);
END $$;

CREATE OR REPLACE FUNCTION public.persist_conversation(_school uuid,_actor uuid,_participants uuid[],_title text,_group boolean) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE conversation public.messaging_conversations%ROWTYPE; participant uuid;
BEGIN
 PERFORM 1 FROM public.schools WHERE id=_school FOR UPDATE;
 IF NOT (_actor=ANY(_participants)) OR cardinality(_participants)<2 OR EXISTS(SELECT 1 FROM unnest(_participants) u LEFT JOIN public.profiles p ON p.id=u AND p.school_id=_school AND p.status='active' WHERE p.id IS NULL) THEN RAISE EXCEPTION 'Every participant must be an active member of this school.'; END IF;
 IF NOT _group AND cardinality(_participants)=2 THEN
  SELECT c.* INTO conversation FROM public.messaging_conversations c WHERE c.school_id=_school AND NOT c.is_group AND (SELECT array_agg(p.user_id ORDER BY p.user_id) FROM public.messaging_conversation_participants p WHERE p.conversation_id=c.id)=(SELECT array_agg(u ORDER BY u) FROM unnest(_participants) u) LIMIT 1;
  IF conversation.id IS NOT NULL THEN RETURN to_jsonb(conversation); END IF;
 END IF;
 INSERT INTO public.messaging_conversations(school_id,title,is_group,created_by) VALUES(_school,_title,_group,_actor) RETURNING * INTO conversation;
 FOREACH participant IN ARRAY _participants LOOP INSERT INTO public.messaging_conversation_participants(school_id,conversation_id,user_id,role) VALUES(_school,conversation.id,participant,CASE WHEN participant=_actor THEN 'owner' ELSE 'member' END); END LOOP;
 RETURN to_jsonb(conversation);
END $$;
REVOKE ALL ON FUNCTION public.persist_conversation(uuid,uuid,uuid[],text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.persist_conversation(uuid,uuid,uuid[],text,boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.persist_direct_message(_school uuid,_actor uuid,_conversation uuid,_content text,_attachment_url text,_attachment_name text,_preview text) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE message public.messaging_direct_messages%ROWTYPE;
BEGIN
 PERFORM 1 FROM public.messaging_conversations WHERE id=_conversation AND school_id=_school FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.messaging_conversation_participants WHERE school_id=_school AND conversation_id=_conversation AND user_id=_actor) THEN RAISE EXCEPTION 'Only conversation participants can send messages.'; END IF;
 INSERT INTO public.messaging_direct_messages(school_id,conversation_id,sender_id,content,attachment_url,attachment_name) VALUES(_school,_conversation,_actor,_content,_attachment_url,_attachment_name) RETURNING * INTO message;
 UPDATE public.messaging_conversations SET last_message_at=message.created_at,last_message_preview=_preview WHERE id=_conversation;
 UPDATE public.messaging_conversation_participants SET last_read_at=message.created_at WHERE conversation_id=_conversation AND user_id=_actor;
 RETURN to_jsonb(message);
END $$;
REVOKE ALL ON FUNCTION public.persist_direct_message(uuid,uuid,uuid,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.persist_direct_message(uuid,uuid,uuid,text,text,text,text) TO service_role;

CREATE OR REPLACE FUNCTION public.append_intervention_note(_id uuid,_note jsonb) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
BEGIN
 IF auth.uid() IS NULL OR _note->>'authorId' IS DISTINCT FROM auth.uid()::text THEN RAISE EXCEPTION 'Verified note author required.'; END IF;
 UPDATE public.interventions SET progress_notes=COALESCE(progress_notes,'[]'::jsonb)||jsonb_build_array(_note) WHERE id=_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'Intervention unavailable.'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.append_intervention_note(uuid,jsonb) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.append_intervention_note(uuid,jsonb) TO authenticated,service_role;

CREATE OR REPLACE FUNCTION public.delete_finance_version(_id uuid,_school uuid,_actor uuid) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE row public.finance_config_sections%ROWTYPE;
BEGIN
 PERFORM 1 FROM public.schools WHERE id=_school FOR UPDATE;
 SELECT * INTO row FROM public.finance_config_sections WHERE id=_id AND school_id=_school FOR UPDATE;
 IF row.id IS NULL THEN RAISE EXCEPTION 'Configuration unavailable.'; END IF;
 IF row.status NOT IN ('draft','archived') THEN RAISE EXCEPTION 'Archive this version before deleting it.'; END IF;
 DELETE FROM public.finance_config_sections WHERE id=_id;
 INSERT INTO public.finance_config_audit(school_id,section_key,action,description,actor_id) VALUES(_school,row.section_key,'config_deleted','Deleted finance version',_actor);
END $$;
REVOKE ALL ON FUNCTION public.delete_finance_version(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.delete_finance_version(uuid,uuid,uuid) TO service_role;