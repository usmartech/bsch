DROP POLICY IF EXISTS "authenticated view timetable" ON public.timetable_slots;
CREATE POLICY "authenticated view timetable" ON public.timetable_slots FOR SELECT TO authenticated USING (school_id = private.current_school_id());
DROP POLICY IF EXISTS "all authenticated users read publications" ON public.result_publications;
CREATE POLICY "all authenticated users read publications" ON public.result_publications FOR SELECT TO authenticated USING (school_id = private.current_school_id());
DROP POLICY IF EXISTS "everyone views group members" ON public.assignment_group_members;
CREATE POLICY "everyone views group members" ON public.assignment_group_members FOR SELECT TO authenticated USING (school_id = private.current_school_id());