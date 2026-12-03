import { OPS_FEATURE_KEY, parseOpsRules } from "./operations-rules";
import { readSchoolSettings } from "./school.server";

/** All operations modules read the same authenticated school configuration. */
export async function loadOpsRules(supabase: any) {
  const settings = await readSchoolSettings(supabase);
  return parseOpsRules(settings?.features?.[OPS_FEATURE_KEY]);
}