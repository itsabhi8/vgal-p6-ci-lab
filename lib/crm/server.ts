// Production wiring for the CRM route handlers: per-request Supabase client, user identity from verified JWT
// claims (getClaims validates the token's signature, while getSession only decodes the cookie), and the
// supabase-js store.
import { createSupabaseServerClient } from "../supabase/server";
import { createCrmHandlers } from "./handlers";
import { createSupabaseStore } from "./supabase-store";

export const crm = createCrmHandlers(async () => {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.getClaims();
  const userId =
    !error && typeof data?.claims?.sub === "string" ? data.claims.sub : null;
  return { userId, store: createSupabaseStore(supabase) };
});
