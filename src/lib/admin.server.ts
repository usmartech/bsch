import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveProvisionedSchool } from "@/lib/school.server";

const ADMIN_ROLES = new Set(["super_admin", "school_manager"]);

/**
 * Reads the caller's roles. The role-check helpers live in a private schema and
 * are not exposed through the API, so we read the role rows directly (the
 * caller can always read their own roles under RLS). Profile fields are never
 * an authorization source. Missing protected role rows grant no privileges.
 */
export async function getRoles(supabase: SupabaseClient, userId: string): Promise<string[]> {
  const roles = new Set<string>();

  // Suspended or inactive accounts hold no role powers, even with a live session.
  const { data: profile, error: profileError } = await supabase.from("profiles").select("status").eq("id", userId).maybeSingle();
  if (profileError) throw new Error("Could not verify account permissions.");
  if (!profile || profile.status !== "active") return [];

  const { data: roleRows, error } = await supabase.from("user_roles").select("role").eq("user_id", userId);
  if (error) throw new Error("Could not verify account permissions.");
  for (const row of roleRows ?? []) {
    if (row?.role) roles.add(row.role as string);
  }

  return [...roles];
}

export async function isSuperAdmin(supabase: SupabaseClient, userId: string) {
  return (await getRoles(supabase, userId)).includes("super_admin");
}

export async function isAdmin(supabase: SupabaseClient, userId: string) {
  return (await getRoles(supabase, userId)).some((r) => ADMIN_ROLES.has(r));
}

export async function assertAdmin(supabase: SupabaseClient, userId: string) {
  if (!(await isAdmin(supabase, userId))) {
    throw new Error("Forbidden: administrator access required.");
  }
}

/** Shared operational staff gate; protected role rows are the sole authority. */
export async function isStaffOrAdmin(supabase: SupabaseClient, userId: string) {
  return (await getRoles(supabase, userId)).some((role) => ADMIN_ROLES.has(role) || role === "staff");
}

export async function assertStaffOrAdmin(supabase: SupabaseClient, userId: string) {
  if (!(await isStaffOrAdmin(supabase, userId))) throw new Error("Staff or administrator access required.");
}

export async function assertSuperAdmin(supabase: SupabaseClient, userId: string) {
  if (!(await isSuperAdmin(supabase, userId))) {
    throw new Error("Forbidden: Super Admin access required.");
  }
}

/**
 * Guards account administration against privilege escalation: a School
 * Manager may manage ordinary accounts, but only a Super Admin may modify,
 * suspend, or reset the password of an account that holds an administrator
 * role. Super Admins pass unconditionally.
 */
export async function assertCanManageAccount(
  supabase: SupabaseClient,
  callerId: string,
  targetUserId: string,
) {
  if (await isSuperAdmin(supabase, callerId)) return;
  const targetRoles = await getRoles(supabase, targetUserId);
  if (targetRoles.some((r) => ADMIN_ROLES.has(r))) {
    throw new Error("Forbidden: only a Super Admin can modify an administrator account.");
  }
}

/**
 * School scope for account administration: a global Super Admin manages every
 * school (null), everyone else only their own active school membership.
 */
export async function managedSchoolScope(supabase: SupabaseClient, userId: string): Promise<string | null> {
  if (await isSuperAdmin(supabase, userId)) return null;
  const school = await resolveProvisionedSchool(supabase);
  if (!school) throw new Error("School ownership is required.");
  return school.id;
}

/** Rejects a target account outside the caller's school (reported as not found). */
export async function assertAccountInScope(admin: SupabaseClient | any, scope: string | null, targetUserId: string) {
  if (scope === null) return;
  const { data, error } = await admin.from("profiles").select("school_id").eq("id", targetUserId).maybeSingle();
  if (error) throw new Error("Could not verify the account's school.");
  if (!data || data.school_id !== scope) throw new Error("Account not found.");
}

/** Emails of accounts in a school, used to scope reset requests (which carry no school). */
export async function schoolAccountEmails(admin: SupabaseClient | any, scope: string, emails: string[]) {
  if (emails.length === 0) return new Set<string>();
  const { data, error } = await admin.from("profiles").select("email").eq("school_id", scope).in("email", emails);
  if (error) throw new Error("Could not verify the account's school.");
  return new Set((data ?? []).map((r: { email: string | null }) => (r.email ?? "").toLowerCase()));
}

export async function logAudit(
  supabase: SupabaseClient,
  actorId: string,
  entry: {
    action: string;
    description: string;
    targetUserId?: string | null;
    targetEmail?: string | null;
    details?: Record<string, unknown>;
  },
) {
  const { data: actor } = await supabase
    .from("profiles")
    .select("email")
    .eq("id", actorId)
    .maybeSingle();

  await supabase.from("audit_logs").insert({
    action: entry.action,
    description: entry.description,
    actor_id: actorId,
    actor_email: (actor as { email?: string } | null)?.email ?? null,
    target_user_id: entry.targetUserId ?? null,
    target_email: entry.targetEmail ?? null,
    details: entry.details ?? {},
  });
}

export const ACCOUNT_COLUMNS =
  "id, full_name, email, username, role, access_level, status, gender, department, class_name, two_factor_enabled, permissions, force_password_change, last_login, created_at, phone, position, employee_id, admission_number, salary, start_date";
