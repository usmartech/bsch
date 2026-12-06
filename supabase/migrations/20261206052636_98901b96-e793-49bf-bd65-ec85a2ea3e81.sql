CREATE POLICY intervention_staff_scope ON public.interventions AS RESTRICTIVE FOR ALL TO authenticated USING(private.is_admin(auth.uid()) OR (private.has_role(auth.uid(),'staff') AND private.staff_teaches_admission(admission_id))) WITH CHECK(private.is_admin(auth.uid()) OR (private.has_role(auth.uid(),'staff') AND private.staff_teaches_admission(admission_id)));
CREATE POLICY private_conversation_reads ON public.messaging_conversations AS RESTRICTIVE FOR SELECT TO authenticated USING(private.is_conversation_participant(id,auth.uid()));
CREATE POLICY private_message_reads ON public.messaging_direct_messages AS RESTRICTIVE FOR SELECT TO authenticated USING(private.is_conversation_participant(conversation_id,auth.uid()));
CREATE POLICY private_participant_reads ON public.messaging_conversation_participants AS RESTRICTIVE FOR SELECT TO authenticated USING(private.is_conversation_participant(conversation_id,auth.uid()));
REVOKE INSERT,UPDATE,DELETE ON public.messaging_conversations FROM authenticated;
REVOKE INSERT,UPDATE,DELETE ON public.messaging_direct_messages FROM authenticated;
REVOKE INSERT,UPDATE,DELETE ON public.messaging_conversation_participants FROM authenticated;
GRANT UPDATE(last_read_at) ON public.messaging_conversation_participants TO authenticated;