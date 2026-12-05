DROP INDEX IF EXISTS public.finance_section_version_unique;
CREATE OR REPLACE FUNCTION public.persist_finance_draft(_school_id uuid,_area text,_section text,_payload jsonb,_notes text,_effective date DEFAULT NULL,_new_version boolean DEFAULT false,_expected_version integer DEFAULT 0,_expected_updated timestamptz DEFAULT NULL,_actor uuid DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE latest integer; draft public.finance_config_sections%ROWTYPE; result public.finance_config_sections%ROWTYPE;
BEGIN
 IF _actor IS NULL THEN RAISE EXCEPTION 'Verified actor required.'; END IF;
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

UPDATE public.tenant_settings SET features=jsonb_set(COALESCE(features,'{}'),'{__academic_rules}',COALESCE(features->'__academic_rules','{}') || jsonb_build_object('performance',jsonb_build_array(
 jsonb_build_object('key','academic-min-score','label','Minimum academic proficiency','value',COALESCE(features->'__performance_risk_rules'->'academicMinScore','50'::jsonb),'unit','%'),
 jsonb_build_object('key','attendance-min-percent','label','Minimum attendance','value',COALESCE(features->'__performance_risk_rules'->'attendanceMinPercent','75'::jsonb),'unit','%'),
 jsonb_build_object('key','engagement-max-missing','label','Maximum missing assignments','value',COALESCE(features->'__performance_risk_rules'->'engagementMaxMissing','20'::jsonb),'unit','%'),
 jsonb_build_object('key','progress-max-decline','label','Maximum performance decline','value',COALESCE(features->'__performance_risk_rules'->'progressMaxDecline','10'::jsonb),'unit','%'),
 jsonb_build_object('key','small-group-disclosure-limit','label','Minimum group size for statistics','value',COALESCE(features->'__performance_risk_rules'->'smallGroupDisclosureLimit','3'::jsonb))),
 'interventionStrategies','["Targeted remedial lessons","Small-group instruction","Individual tutoring","Additional practice assignments","Revision exercises","Attendance follow-up","Parent or guardian engagement","Peer-supported learning","Referral to authorized student-support personnel"]'::jsonb,
 'version',COALESCE((features->'__academic_rules'->>'version')::integer,0)+1))-'__performance_risk_rules' WHERE NOT (COALESCE(features->'__academic_rules','{}') ? 'performance');

UPDATE public.tenant_settings SET features=jsonb_set(COALESCE(features,'{}'),'{__operations_rules}','{"version":0,"requiredDocuments":["Birth certificate","Passport photo","Previous school report"],"genders":["Male","Female","Other"],"messagingChannels":["In-app","Email","SMS"],"audiences":["Everyone","Staff","Parents","Students"],"admissions":[{"key":"min-age","label":"Minimum age at admission","value":2,"unit":"years"},{"key":"require-documents","label":"Require all listed documents","value":false},{"key":"parent-email-required","label":"Require a parent email","value":true}],"library":[{"key":"loan-days","label":"Loan period","value":14,"unit":"days"},{"key":"max-loans","label":"Books per borrower","value":3},{"key":"renewals","label":"Renewals allowed","value":1},{"key":"fine-per-day","label":"Late fine per day","value":1,"unit":"currency"}],"messaging":[{"key":"direct-messages","label":"Allow direct messages","value":true},{"key":"max-length","label":"Maximum message length","value":2000,"unit":"chars"},{"key":"announcement-days","label":"Announcements stay visible for","value":30,"unit":"days"}],"publicity":[{"key":"notice-retention-days","label":"Notices stay on the notice board for","value":90,"unit":"days"},{"key":"max-banner-slides","label":"Maximum landing page banner slides","value":10},{"key":"show-gallery","label":"Show the media gallery on the landing page","value":true}]}'::jsonb) WHERE NOT (COALESCE(features,'{}') ? '__operations_rules');

CREATE OR REPLACE FUNCTION private.ops_rule(_school uuid,_section text,_key text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$ SELECT r->'value' FROM public.tenant_settings t CROSS JOIN LATERAL jsonb_array_elements(COALESCE(t.features->'__operations_rules'->_section,'[]')) r WHERE t.school_id=_school AND r->>'key'=_key LIMIT 1 $$;
REVOKE ALL ON FUNCTION private.ops_rule(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.ops_rule(uuid,text,text) TO anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.is_public_school(_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$ SELECT _school=(SELECT id FROM public.schools WHERE active ORDER BY created_at LIMIT 1) $$;
REVOKE ALL ON FUNCTION private.is_public_school(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_public_school(uuid) TO anon,authenticated,service_role;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['publicity_notices','publicity_circulars','publicity_banners','publicity_articles','publicity_media_gallery'] LOOP EXECUTE format('CREATE POLICY public_school_boundary ON public.%I AS RESTRICTIVE FOR SELECT TO anon USING(private.is_public_school(school_id))',t); END LOOP; END $$;
CREATE POLICY publicity_notice_lifecycle ON public.publicity_notices AS RESTRICTIVE FOR SELECT TO anon,authenticated USING(
 (auth.uid() IS NOT NULL AND (private.is_admin(auth.uid()) OR private.has_role(auth.uid(),'staff'))) OR
 (publish_at<=now() AND (expire_at IS NULL OR expire_at>now()) AND (private.ops_rule(school_id,'publicity','notice-retention-days') IS NULL OR publish_at+((private.ops_rule(school_id,'publicity','notice-retention-days')#>>'{}')::numeric*interval '1 day')>now())));
CREATE POLICY publicity_gallery_visibility ON public.publicity_media_gallery AS RESTRICTIVE FOR SELECT TO anon,authenticated USING(
 (auth.uid() IS NOT NULL AND (private.is_admin(auth.uid()) OR private.has_role(auth.uid(),'staff'))) OR private.ops_rule(school_id,'publicity','show-gallery') IS DISTINCT FROM 'false'::jsonb);
DROP POLICY IF EXISTS "public read publicity_circulars" ON public.publicity_circulars;
CREATE POLICY "public read publicity_circulars" ON public.publicity_circulars FOR SELECT TO anon,authenticated USING(status='published' AND visibility='public');

CREATE OR REPLACE FUNCTION private.enforce_operation_policy() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE rules jsonb; maximum jsonb; enabled jsonb;
BEGIN
 SELECT features->'__operations_rules' INTO rules FROM public.tenant_settings WHERE school_id=NEW.school_id;
 IF TG_TABLE_NAME='publicity_banners' THEN
  maximum:=private.ops_rule(NEW.school_id,'publicity','max-banner-slides');
  IF maximum IS NOT NULL AND jsonb_array_length(NEW.slides)>(maximum#>>'{}')::numeric THEN RAISE EXCEPTION 'Banner exceeds configured slide limit.'; END IF;
 ELSIF TG_TABLE_NAME='messaging_announcements' THEN
  IF rules IS NOT NULL AND (NOT (rules->'audiences' ? NEW.audience) OR EXISTS(SELECT 1 FROM unnest(NEW.channels) channel WHERE NOT (rules->'messagingChannels' ? channel))) THEN RAISE EXCEPTION 'Announcement audience or channel is not configured.'; END IF;
  maximum:=private.ops_rule(NEW.school_id,'messaging','max-length');
  IF maximum IS NOT NULL AND length(btrim(NEW.content))>(maximum#>>'{}')::numeric THEN RAISE EXCEPTION 'Message exceeds configured length.'; END IF;
 ELSIF TG_TABLE_NAME IN ('messaging_direct_messages','messaging_conversations') THEN
  enabled:=private.ops_rule(NEW.school_id,'messaging','direct-messages');
  IF enabled='false'::jsonb THEN RAISE EXCEPTION 'Direct messaging is disabled.'; END IF;
  IF TG_TABLE_NAME='messaging_direct_messages' THEN
   maximum:=private.ops_rule(NEW.school_id,'messaging','max-length');
   IF maximum IS NOT NULL AND length(btrim(NEW.content))>(maximum#>>'{}')::numeric THEN RAISE EXCEPTION 'Message exceeds configured length.'; END IF;
  END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.enforce_operation_policy() FROM PUBLIC,anon,authenticated;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['publicity_banners','messaging_announcements','messaging_direct_messages','messaging_conversations'] LOOP EXECUTE format('CREATE TRIGGER zz_operation_policy BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION private.enforce_operation_policy()',t); END LOOP; END $$;

CREATE OR REPLACE FUNCTION private.can_read_announcement(_school uuid,_status text,_audience text,_target_role text,_class uuid,_published timestamptz,_expires timestamptz) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
DECLARE allowed boolean; days jsonb;
BEGIN
 IF _school IS DISTINCT FROM private.current_school_id() THEN RETURN false; END IF;
 IF private.is_admin(auth.uid()) THEN RETURN true; END IF;
 IF _status<>'published' OR _published>now() OR (_expires IS NOT NULL AND _expires<=now()) THEN RETURN false; END IF;
 days:=private.ops_rule(_school,'messaging','announcement-days');
 IF _expires IS NULL AND days IS NOT NULL AND _published+((days#>>'{}')::numeric*interval '1 day')<=now() THEN RETURN false; END IF;
 SELECT EXISTS(SELECT 1 FROM public.user_roles r WHERE r.user_id=auth.uid() AND r.school_id=_school AND (_target_role IS NULL OR _target_role='' OR r.role::text=_target_role) AND (lower(_audience)='everyone' OR lower(_audience)=r.role::text OR (lower(_audience)='students' AND r.role='student') OR (lower(_audience)='parents' AND r.role='parent'))) INTO allowed;
 IF NOT allowed THEN RETURN false; END IF;
 IF _class IS NULL THEN RETURN true; END IF;
 RETURN EXISTS(SELECT 1 FROM public.school_classes c JOIN public.admissions a ON a.class_admitted=c.name AND a.school_id=c.school_id WHERE c.id=_class AND c.school_id=_school AND (a.student_profile_id=auth.uid() OR a.parent_profile_id=auth.uid())) OR EXISTS(SELECT 1 FROM public.school_classes c JOIN public.teaching_assignments ta ON ta.class_name=c.name AND ta.school_id=c.school_id WHERE c.id=_class AND ta.teacher_id=auth.uid());
END $$;
REVOKE ALL ON FUNCTION private.can_read_announcement(uuid,text,text,text,uuid,timestamptz,timestamptz) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION private.can_read_announcement(uuid,text,text,text,uuid,timestamptz,timestamptz) TO authenticated,service_role;
CREATE POLICY announcement_audience_boundary ON public.messaging_announcements AS RESTRICTIVE FOR SELECT TO authenticated USING(private.can_read_announcement(school_id,status,audience,target_role,target_class_id,publish_at,expire_at) OR (created_by=auth.uid() AND private.has_role(auth.uid(),'staff')));
