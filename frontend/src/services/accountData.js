import { getSupabaseClient } from "../auth/supabaseClient.js";
import { isExplicitGuestMode } from "../auth/selectedMode.js";

export async function getOptionalAccountClient(clientProvider = getSupabaseClient) {
  if (isExplicitGuestMode()) return null;
  const client = await clientProvider();
  if (!client) {
    return null;
  }

  const { data, error } = await client.auth.getSession();
  if (error) {
    throw new Error("Could not verify the account session. Account data was not loaded.");
  }
  return data?.session?.user?.id ? client : null;
}

export async function getAccountClient() {
  const client = await getOptionalAccountClient();
  if (!client) throw new Error("A signed-in account is required to access synchronized data.");
  return client;
}

export async function getAccountUserId(client) {
  const { data, error } = await client.auth.getSession();
  throwIfSupabaseError(error, "verify account session");
  const userId = data?.session?.user?.id;
  if (!userId) throw new Error("A signed-in account is required to access synchronized data.");
  return userId;
}

export async function loadAccountPreferences(expectedUserId) {
  const client = await getAccountClient();
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before preferences could be loaded.");
  }
  const { data, error } = await client
    .from("account_preferences")
    .select("theme,appearance,top_k")
    .eq("owner_id", ownerId)
    .maybeSingle();
  throwIfSupabaseError(error, "load account preferences");
  return {
    theme: data?.theme === "light" ? "light" : "dark",
    appearance: data?.appearance && typeof data.appearance === "object"
      ? data.appearance
      : {},
    topK: Number.isInteger(data?.top_k) ? data.top_k : 0,
  };
}

export async function saveAccountPreferences(preferences, expectedUserId) {
  const client = await getAccountClient();
  const { data: sessionData, error: sessionError } = await client.auth.getSession();
  throwIfSupabaseError(sessionError, "verify account session");
  const ownerId = sessionData?.session?.user?.id;
  if (!ownerId) throw new Error("A signed-in account is required to save preferences.");
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The account changed before preferences could be saved.");
  }

  const updates = {};
  if (preferences.theme === "dark" || preferences.theme === "light") {
    updates.theme = preferences.theme;
  }
  if (preferences.appearance && typeof preferences.appearance === "object") {
    updates.appearance = preferences.appearance;
  }
  if (Number.isInteger(preferences.topK) && preferences.topK >= 0 && preferences.topK <= 20) {
    updates.top_k = preferences.topK;
  }
  if (!Object.keys(updates).length) return;

  const { data: existing, error: readError } = await client
    .from("account_preferences")
    .select("owner_id")
    .eq("owner_id", ownerId)
    .maybeSingle();
  throwIfSupabaseError(readError, "check account preferences");

  if (existing) {
    const { data: updated, error } = await client
      .from("account_preferences")
      .update(updates)
      .eq("owner_id", ownerId)
      .select("owner_id")
      .maybeSingle();
    throwIfSupabaseError(error, "save account preferences");
    if (updated?.owner_id !== ownerId) {
      throw new Error("Account preferences were not saved to the active account.");
    }
    return;
  }

  const { error: insertError } = await client
    .from("account_preferences")
    .insert({ owner_id: ownerId, ...updates });
  if (!insertError) return;

  const { data: updated, error: retryError } = await client
    .from("account_preferences")
    .update(updates)
    .eq("owner_id", ownerId)
    .select("owner_id")
    .maybeSingle();
  throwIfSupabaseError(retryError || insertError, "save account preferences");
  if (updated?.owner_id !== ownerId) {
    throw new Error("Account preferences were not saved to the active account.");
  }
}

export async function saveAccountImportJob(idempotencyKey, status, result) {
  const client = await getAccountClient();
  const { error } = await client.from("account_import_jobs").upsert(
    {
      idempotency_key: idempotencyKey,
      status,
      result,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "owner_id,idempotency_key" },
  );
  throwIfSupabaseError(error, "save guest import progress");
}

export function throwIfSupabaseError(error, operation) {
  if (error) {
    throw new Error(`Could not ${operation}. Account data was not changed.`);
  }
}
