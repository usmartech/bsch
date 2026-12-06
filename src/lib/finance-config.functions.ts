import { createServerFn } from "@tanstack/react-start";
import { resolveProvisionedSchool } from "@/lib/school.server";
import type { Json } from "@/integrations/supabase/types";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { assertAdmin, assertSuperAdmin } from "@/lib/admin.server";
import {
  STATUS_TRANSITIONS,
  getSection,
  type ConfigStatus,
} from "@/lib/finance-config";
import {
  deleteSchema,
  referenceItemSchema,
  ruleSchema,
  saveSectionSchema,
  schoolScope,
  sectionStatusSchema,
} from "@/lib/finance-config.schemas";

type Ctx = { supabase: any; userId: string };

async function audit(
  { supabase, userId }: Ctx,
  schoolId: string | null,
  sectionKey: string,
  action: string,
  description: string,
  details: Record<string, unknown> = {},
) {
  const { data: actor } = await supabase.from("profiles").select("email").eq("id", userId).maybeSingle();
  await supabase.from("finance_config_audit").insert({
    school_id: schoolId,
    section_key: sectionKey,
    action,
    description,
    actor_id: userId,
    actor_email: actor?.email ?? null,
    details,
  });
}

/** Everything the Financial Configuration module needs for one school. */
export const getFinanceConfiguration = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => schoolScope.partial().parse(d ?? {}))
  .handler(async ({ data, context }) => {
    const { supabase } = context;
    await assertAdmin(supabase, context.userId);

    const { data: schools, error: sErr } = await supabase
      .from("schools")
      .select("id, name, code, currency, locale, active")
      .order("active", { ascending: false })
      .order("created_at");
    if (sErr) throw new Error(sErr.message);

    const schoolId = data.schoolId ?? schools?.[0]?.id ?? null;
    if (!schoolId) {
      return { schools: schools ?? [], schoolId: null, sections: [], items: [], rules: [], audit: [] };
    }
    

    const [sections, items, rules, auditRows] = await Promise.all([
      supabase
        .from("finance_config_sections")
        .select("*")
        .eq("school_id", schoolId)
        .order("section_key")
        .order("version", { ascending: false }),
      supabase
        .from("finance_reference_items")
        .select("*")
        .eq("school_id", schoolId)
        .order("list_key")
        .order("sort_order"),
      supabase
        .from("finance_rules")
        .select("*")
        .eq("school_id", schoolId)
        .order("rule_key")
        .order("priority"),
      supabase
        .from("finance_config_audit")
        .select("id, section_key, action, description, actor_email, created_at")
        .eq("school_id", schoolId)
        .order("created_at", { ascending: false })
        .limit(200),
    ]);

    const failure = sections.error ?? items.error ?? rules.error;
    if (failure) throw new Error(failure.message);

    return {
      schools: schools ?? [],
      schoolId,
      sections: sections.data ?? [],
      items: items.data ?? [],
      rules: rules.data ?? [],
      audit: auditRows.data ?? [],
    };
  });

/**
 * The read path every other financial module uses: only what is in force
 * today. Any signed-in user may read it, because it drives pickers and
 * labels across the finance screens.
 */
export const getActiveFinanceConfig = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase } = context;
    const today = new Date().toISOString().slice(0, 10);

    const school = await resolveProvisionedSchool(supabase);
    if (!school)
      return {
        schoolId: null as string | null,
        currencyFallback: { code: "GHS", locale: "en-GH" },
        settings: {} as Record<string, Record<string, Json>>,
        items: [],
        rules: [],
      };
    

    const [sections, items, rules] = await Promise.all([
      supabase
        .from("finance_config_sections")
        .select("section_key, payload, effective_from, version")
        .eq("school_id", school.id)
        .eq("status", "active")
        .order("version", { ascending: false }),
      supabase
        .from("finance_reference_items")
        .select("*")
        .eq("school_id", school.id)
        .eq("active", true)
        .order("sort_order"),
      supabase
        .from("finance_rules")
        .select("*")
        .eq("school_id", school.id)
        .eq("active", true)
        .order("priority"),
    ]);

    const settings: Record<string, Record<string, Json>> = {};
    for (const row of sections.data ?? []) {
      if (row.effective_from && row.effective_from > today) continue;
      if (!settings[row.section_key])
        settings[row.section_key] = (row.payload ?? {}) as Record<string, Json>;
    }

    return {
      schoolId: school.id as string | null,
      currencyFallback: { code: school.currency, locale: school.locale },
      settings,
      items: items.data ?? [],
      rules: rules.data ?? [],
    };
  });

/* --------------------------- settings sections --------------------------- */

export const saveFinanceSection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => saveSectionSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context.supabase, context.userId);
    const { supabase } = context;
    const entry = getSection(data.sectionKey);
    if (!entry) throw new Error("Unknown configuration section.");

    const school = await resolveProvisionedSchool(supabase);
    if (!school || school.id !== data.schoolId) throw new Error("Select your active school before editing finance settings.");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: saved, error } = await supabaseAdmin.rpc("persist_finance_draft", {
      _school_id: school.id, _area: entry.area.key, _section: data.sectionKey,
      _payload: data.payload as NonNullable<Json>, _notes: data.notes, ... (data.effectiveFrom ? { _effective: data.effectiveFrom } : {}),
      _new_version: data.newVersion, _expected_version: data.expectedVersion,
      ... (data.expectedUpdatedAt ? { _expected_updated: data.expectedUpdatedAt } : {}), _actor: context.userId,
    });
    if (error) throw new Error(error.message);
    return saved as { id: string; version: number };
  });

export const setFinanceSectionStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => sectionStatusSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context.supabase, context.userId);
    const { supabase } = context;

    const { data: row, error: rErr } = await supabase
      .from("finance_config_sections")
      .select("*")
      .eq("id", data.id)
      .maybeSingle();
    if (rErr) throw new Error(rErr.message);
    if (!row) throw new Error("That configuration version no longer exists.");

    const school = await resolveProvisionedSchool(supabase);
    if (!school || row.school_id !== school.id) throw new Error("That configuration belongs to another school.");
    const from = row.status as ConfigStatus;
    if (from !== data.expectedStatus) throw new Error("These settings were changed by someone else. Reload and try again.");
    if (!STATUS_TRANSITIONS[from]?.includes(data.status)) throw new Error(`A ${from} version cannot move straight to ${data.status}.`);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin.rpc("persist_finance_status", {
      _id: row.id, _school_id: school.id, _expected_status: from, _status: data.status, _actor: context.userId,
    });
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/* ----------------------------- reference lists ----------------------------- */

export const saveFinanceItem = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => referenceItemSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context.supabase, context.userId);
    const row = {
      school_id: data.schoolId,
      list_key: data.listKey,
      code: data.code,
      name: data.name,
      description: data.description,
      parent_code: data.parentCode ?? null,
      sort_order: data.sortOrder,
      active: data.active,
      metadata: data.metadata as Json,
    };

    const query = data.id
      ? context.supabase.from("finance_reference_items").update(row as never).eq("id", data.id)
      : context.supabase.from("finance_reference_items").insert(row as never);
    const { error } = await query;
    if (error) {
      if (error.code === "23505") throw new Error("That code already exists in this list.");
      throw new Error(error.message);
    }
    await audit(
      context as Ctx,
      data.schoolId,
      data.listKey,
      data.id ? "config_item_updated" : "config_item_added",
      `${data.id ? "Updated" : "Added"} ${data.name}`,
    );
    return { ok: true };
  });

export const saveFinanceRule = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => ruleSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context.supabase, context.userId);
    const row = {
      school_id: data.schoolId,
      rule_key: data.ruleKey,
      name: data.name,
      description: data.description,
      priority: data.priority,
      conditions: data.conditions as Json,
      actions: data.actions as Json,
      effective_from: data.effectiveFrom,
      effective_to: data.effectiveTo,
      active: data.active,
    };

    const query = data.id
      ? context.supabase.from("finance_rules").update(row as never).eq("id", data.id)
      : context.supabase.from("finance_rules").insert(row as never);
    const { error } = await query;
    if (error) {
      if (error.code === "23505") throw new Error("A rule with that name already exists here.");
      throw new Error(error.message);
    }
    await audit(
      context as Ctx,
      data.schoolId,
      data.ruleKey,
      data.id ? "config_rule_updated" : "config_rule_added",
      `${data.id ? "Updated" : "Added"} rule ${data.name}`,
    );
    return { ok: true };
  });

export const deleteFinanceConfigRow = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => deleteSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context.supabase, context.userId);
    if (data.kind === "section") {
      const school = await resolveProvisionedSchool(context.supabase);
      if (!school) throw new Error("School context unavailable.");
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { error } = await supabaseAdmin.rpc("delete_finance_version", { _id: data.id, _school: school.id, _actor: context.userId });
      if (error) throw new Error(error.message);
      return { ok: true };
    }
    const table =
      data.kind === "item"
        ? "finance_reference_items"
        : data.kind === "rule"
          ? "finance_rules"
          : "finance_config_sections";
    const { error } = await context.supabase.from(table as never).delete().eq("id", data.id);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

