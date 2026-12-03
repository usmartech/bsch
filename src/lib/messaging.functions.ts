import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { resolveProvisionedSchool } from "@/lib/school.server";
import { loadOpsRules } from "@/lib/operations-rules.server";
import { getRoles, assertStaffOrAdmin } from "@/lib/admin.server";
import { loadLearnerRecords } from "@/lib/learning-access.server";
import { loadTeachingScope } from "@/lib/teaching.server";
import { assertPeriodOpen } from "@/lib/academic-calendar.server";
import { assertAnnouncementPolicy, extractMessagingPolicies, validateMessageLength, isAnnouncementActive, isUserInAnnouncementAudience } from "./messaging";
import {
  announcementSchema,
  createConversationSchema,
  sendDirectMessageSchema,
} from "./messaging.schemas";
import { z } from "zod";

async function assertParticipant(supabase: any, userId: string, conversationId: string) {
  const school = await resolveProvisionedSchool(supabase);
  if (!school) throw new Error("School context unavailable.");
  const { data, error } = await supabase.from("messaging_conversation_participants").select("user_id")
    .eq("school_id", school.id).eq("conversation_id", conversationId).eq("user_id", userId).maybeSingle();
  if (error || !data) throw new Error("Only conversation participants can access this thread.");
}

async function announcementAccess(supabase: any, userId: string) {
  const roles = await getRoles(supabase, userId);
  const scope = await loadTeachingScope(supabase, userId);
  const learners = await loadLearnerRecords(supabase, userId);
  const names = [...scope.classes, ...learners.map((l) => l.class_admitted)];
  const { data: classes, error } = await supabase.from("school_classes").select("id, name").in("name", names);
  if (error) throw new Error("Could not verify announcement class scope.");
  const ids: (string | null)[] = [null, ...(classes ?? []).map((c: any) => c.id)];
  const policies = extractMessagingPolicies(await loadOpsRules(supabase));
  return (announcement: any) => scope.isAdmin || (announcement.status === "published" &&
    isAnnouncementActive(announcement.publish_at, announcement.expire_at, policies.announcementVisibilityDays) &&
    roles.some((role) => ids.some((id) => isUserInAnnouncementAudience(role, id, announcement))));
}

// ----------------------------------------------------------------------
// CONFIGURATION & RULES
// ----------------------------------------------------------------------

export const getMessagingConfigAndRules = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, role, full_name, email")
      .eq("id", userId)
      .single();
    if (profileError || !profile) throw new Error("Unable to load caller profile.");

    const [opsRules, { data: schoolClasses }] = await Promise.all([
      loadOpsRules(supabase),
      supabase.from("school_classes").select("id, name, code, level_code").order("name"),
    ]);

    const policies = extractMessagingPolicies(opsRules);

    return {
      policies,
      profile: {
        id: profile.id,
        role: (await getRoles(supabase, userId))[0] ?? "",
        fullName: profile.full_name || profile.email,
        email: profile.email,
      },
      classes: schoolClasses || [],
    };
  });

// ----------------------------------------------------------------------
// ANNOUNCEMENTS
// ----------------------------------------------------------------------

export const getAnnouncements = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, role, full_name, email")
      .eq("id", userId)
      .single();
    if (profileError || !profile) throw new Error("Unable to load caller profile.");

    const { data, error } = await supabase
      .from("messaging_announcements")
      .select(
        `
        *,
        messaging_announcement_reads(id, user_id, read_at)
      `,
      )
      .order("is_pinned", { ascending: false })
      .order("publish_at", { ascending: false });

    if (error) throw new Error(`Failed to load announcements: ${error.message}`);

    const canView = await announcementAccess(supabase, userId);
    const formatted = (data || []).filter(canView).map((ann: any) => {
      const reads = ann.messaging_announcement_reads || [];
      const userHasRead = reads.some((r: any) => r.user_id === profile.id);
      return {
        ...ann,
        user_has_read: userHasRead,
        read_count: reads.length,
      };
    });

    return formatted;
  });

export const upsertAnnouncement = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((d: unknown) => announcementSchema.parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, role, full_name, email")
      .eq("id", userId)
      .single();
    if (profileError || !profile) throw new Error("Unable to load caller profile.");
    await assertStaffOrAdmin(supabase, userId);

    const school = await resolveProvisionedSchool(supabase);

    const policies = extractMessagingPolicies(await loadOpsRules(supabase));
    assertAnnouncementPolicy(data, policies);
    await assertPeriodOpen(supabase, { date: data.publishAt });
    if (data.targetClassId) {
      const scope = await loadTeachingScope(supabase, userId);
      const { data: target, error } = await supabase.from("school_classes").select("name").eq("id", data.targetClassId).eq("school_id", school?.id ?? "").single();
      if (error || !target || (!scope.isAdmin && !scope.classes.includes(target.name))) throw new Error("That class is outside your announcement scope.");
    }
    const payload = {
      title: data.title,
      summary: data.summary,
      content: data.content,
      audience: data.audience,
      target_role: data.targetRole || "",
      target_class_id: data.targetClassId || null,
      priority: data.priority,
      channels: data.channels,
      attachment_url: data.attachmentUrl || "",
      attachment_name: data.attachmentName || "",
      is_pinned: data.isPinned,
      publish_at: data.publishAt,
      expire_at: data.expireAt || null,
      status: data.status,
      created_by: profile.id,
      school_id: school?.id || null,
    };

    if (data.id) {
      const { data: updated, error } = await supabase
        .from("messaging_announcements")
        .update(payload)
        .eq("id", data.id)
        .select()
        .single();
      if (error) throw new Error(error.message);
      return updated;
    } else {
      const { data: inserted, error } = await supabase
        .from("messaging_announcements")
        .insert(payload)
        .select()
        .single();
      if (error) throw new Error(error.message);
      return inserted;
    }
  });

export const deleteAnnouncement = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((d: unknown) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, role, full_name, email")
      .eq("id", userId)
      .single();
    if (profileError || !profile) throw new Error("Unable to load caller profile.");
    await assertStaffOrAdmin(supabase, userId);

    const { error } = await supabase.from("messaging_announcements").delete().eq("id", data.id);
    if (error) throw new Error(error.message);
    return { success: true };
  });

export const markAnnouncementRead = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((d: unknown) => z.object({ announcementId: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, role, full_name, email")
      .eq("id", userId)
      .single();
    if (profileError || !profile) throw new Error("Unable to load caller profile.");

    const { data: announcement, error: readError } = await supabase.from("messaging_announcements").select("*").eq("id", data.announcementId).maybeSingle();
    if (readError || !announcement || !(await announcementAccess(supabase, userId))(announcement)) throw new Error("Announcement is not available to your account.");
    const { error } = await supabase.from("messaging_announcement_reads").upsert(
      {
        announcement_id: data.announcementId,
        user_id: profile.id,
        read_at: new Date().toISOString(),
      },
      { onConflict: "announcement_id,user_id" },
    );

    if (error) throw new Error(error.message);
    return { success: true };
  });

// ----------------------------------------------------------------------
// DIRECT MESSAGES & CONVERSATIONS
// ----------------------------------------------------------------------

export const getConversations = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, role, full_name, email")
      .eq("id", userId)
      .single();
    if (profileError || !profile) throw new Error("Unable to load caller profile.");

    // Load conversations caller is participant in
    const { data: participantRows, error: partError } = await supabase
      .from("messaging_conversation_participants")
      .select("conversation_id, last_read_at")
      .eq("user_id", profile.id);

    if (partError) throw new Error(`Failed to load user conversations: ${partError.message}`);

    const convIds = (participantRows || []).map((p: any) => p.conversation_id);
    if (!convIds.length) return [];

    const { data: convs, error: convError } = await supabase
      .from("messaging_conversations")
      .select(
        `
        *,
        messaging_conversation_participants(
          user_id,
          role,
          last_read_at,
          profiles:user_id(id, full_name, email, role)
        )
      `,
      )
      .in("id", convIds)
      .order("last_message_at", { ascending: false });

    if (convError) throw new Error(`Failed to load conversation details: ${convError.message}`);

    const result = (convs || []).map((c: any) => {
      const myPart = participantRows.find((p: any) => p.conversation_id === c.id);
      const lastRead = myPart?.last_read_at ? new Date(myPart.last_read_at).getTime() : 0;
      const lastMsg = c.last_message_at ? new Date(c.last_message_at).getTime() : 0;
      const unread = lastMsg > lastRead ? 1 : 0;

      const participants = (c.messaging_conversation_participants || []).map((p: any) => ({
        id: p.user_id,
        role: p.role,
        fullName: p.profiles?.full_name || p.profiles?.email || "Unknown User",
        email: p.profiles?.email,
        userRole: p.profiles?.role,
      }));

      return {
        id: c.id,
        title: c.title,
        is_group: c.is_group,
        last_message_at: c.last_message_at,
        last_message_preview: c.last_message_preview,
        unread_count: unread,
        participants,
      };
    });

    return result;
  });

export const getDirectMessages = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((d: unknown) => z.object({ conversationId: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    const { supabase } = context;

    await assertParticipant(supabase, context.userId, data.conversationId);
    const { data: messages, error } = await supabase
      .from("messaging_direct_messages")
      .select(
        `
        *,
        sender:sender_id(id, full_name, email, role)
      `,
      )
      .eq("conversation_id", data.conversationId)
      .order("created_at", { ascending: true });

    if (error) throw new Error(`Failed to load messages: ${error.message}`);
    return messages || [];
  });

export const startConversation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((d: unknown) => createConversationSchema.parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, role, full_name, email")
      .eq("id", userId)
      .single();
    if (profileError || !profile) throw new Error("Unable to load caller profile.");

    // Enforce Operations Configuration rule for direct messages
    const policies = extractMessagingPolicies(await loadOpsRules(supabase));

    if (!policies.directMessagesEnabled) {
      throw new Error("Direct messaging is currently disabled by Operations Configuration policy.");
    }

    const allUserIds = Array.from(new Set([profile.id, ...data.participantUserIds]));

    const schoolContext = await resolveProvisionedSchool(supabase);
    if (!schoolContext) throw new Error("School context unavailable.");
    const { data: recipients, error: recipientError } = await supabase.from("profiles").select("id")
      .eq("school_id", schoolContext.id).eq("status", "active").in("id", allUserIds);
    if (recipientError || recipients?.length !== allUserIds.length) throw new Error("Every participant must be an active member of your school.");
    // Check for existing 1-on-1 thread deduplication when not creating an explicit group
    if (!data.isGroup && allUserIds.length === 2) {
      const recipientId = allUserIds.find((id) => id !== profile.id);
      if (recipientId) {
        const { data: myConvs } = await supabase
          .from("messaging_conversation_participants")
          .select("conversation_id")
          .eq("user_id", profile.id);

        const convIds = (myConvs || []).map((c: any) => c.conversation_id);
        if (convIds.length > 0) {
          const { data: otherConvs } = await supabase
            .from("messaging_conversation_participants")
            .select("conversation_id")
            .eq("user_id", recipientId)
            .in("conversation_id", convIds);

          const sharedConvIds = (otherConvs || []).map((c: any) => c.conversation_id);
          if (sharedConvIds.length > 0) {
            const { data: directConvs } = await supabase
              .from("messaging_conversations")
              .select("*")
              .in("id", sharedConvIds)
              .eq("is_group", false)
              .limit(1);

            if (directConvs && directConvs.length > 0) {
              return directConvs[0];
            }
          }
        }
      }
    }

    const school = await resolveProvisionedSchool(supabase);

    // Create conversation record
    const { data: conv, error: convErr } = await supabase
      .from("messaging_conversations")
      .insert({
        school_id: school?.id || null,
        title: data.title || "",
        is_group: data.isGroup || false,
        created_by: profile.id,
      })
      .select()
      .single();

    if (convErr) throw new Error(`Failed to create conversation: ${convErr.message}`);

    // Add current user + requested recipients as participants
    const participantsPayload = allUserIds.map((uid) => ({
      conversation_id: conv.id,
      user_id: uid,
      role: uid === profile.id ? "owner" : "member",
    }));

    const { error: partErr } = await supabase
      .from("messaging_conversation_participants")
      .insert(participantsPayload);

    if (partErr) throw new Error(`Failed to add participants: ${partErr.message}`);

    return conv;
  });

export const sendDirectMessage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((d: unknown) => sendDirectMessageSchema.parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, role, full_name, email")
      .eq("id", userId)
      .single();
    if (profileError || !profile) throw new Error("Unable to load caller profile.");

    // Load tenant rules to check direct-messages toggle & max-length limit
    const policies = extractMessagingPolicies(await loadOpsRules(supabase));

    if (!policies.directMessagesEnabled) {
      throw new Error("Direct messaging is currently disabled by Operations Configuration policy.");
    }

    const lengthCheck = validateMessageLength(data.content, policies.maxMessageLength);
    if (!lengthCheck.valid) {
      throw new Error(lengthCheck.error || "Message content length is invalid.");
    }

    await assertParticipant(supabase, userId, data.conversationId);
    // Insert message
    const { data: msg, error: msgErr } = await supabase
      .from("messaging_direct_messages")
      .insert({
        conversation_id: data.conversationId,
        sender_id: profile.id,
        content: data.content,
        attachment_url: data.attachmentUrl || "",
        attachment_name: data.attachmentName || "",
      })
      .select()
      .single();

    if (msgErr) throw new Error(`Failed to send message: ${msgErr.message}`);

    // Update conversation last message timestamp & preview
    const preview = data.content.length > 80 ? `${data.content.slice(0, 80)}...` : data.content;
    const nowIso = new Date().toISOString();

    await supabase
      .from("messaging_conversations")
      .update({
        last_message_at: nowIso,
        last_message_preview: preview,
      })
      .eq("id", data.conversationId);

    // Update current sender's last read timestamp
    await supabase
      .from("messaging_conversation_participants")
      .update({ last_read_at: nowIso })
      .eq("conversation_id", data.conversationId)
      .eq("user_id", profile.id);

    return msg;
  });

export const markConversationRead = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((d: unknown) => z.object({ conversationId: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, role, full_name, email")
      .eq("id", userId)
      .single();
    if (profileError || !profile) throw new Error("Unable to load caller profile.");

    await assertParticipant(supabase, userId, data.conversationId);
    const { error } = await supabase
      .from("messaging_conversation_participants")
      .update({ last_read_at: new Date().toISOString() })
      .eq("conversation_id", data.conversationId)
      .eq("user_id", profile.id);

    if (error) throw new Error(error.message);
    return { success: true };
  });

// ----------------------------------------------------------------------
// RECIPIENT DISCOVERY
// ----------------------------------------------------------------------

export const getEligibleRecipients = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, role, full_name, email")
      .eq("id", userId)
      .single();
    if (profileError || !profile) throw new Error("Unable to load caller profile.");

    const school = await resolveProvisionedSchool(supabase);
    if (!school) throw new Error("School context unavailable.");
    const { data: profiles, error } = await supabase
      .from("profiles")
      .select("id, full_name, email, role")
      .neq("id", profile.id)
      .eq("school_id", school.id)
      .eq("status", "active")
      .order("full_name", { ascending: true })
      .limit(100);

    if (error) throw new Error(`Failed to load eligible recipients: ${error.message}`);

    return (profiles || []).map((p: any) => ({
      id: p.id,
      fullName: p.full_name || p.email,
      email: p.email,
      role: p.role,
    }));
  });
