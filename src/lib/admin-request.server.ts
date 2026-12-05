import { createClient } from "@supabase/supabase-js";

function envValue(name: string) {
  if (typeof process === "undefined" || !process.env) return "";
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function jsonError(status: number, error: string) {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
}

export function methodNotAllowed() {
  return jsonError(405, "Method not allowed");
}

function supabaseConfig() {
  const url = envValue("SUPABASE_URL") || envValue("VITE_SUPABASE_URL");
  const anonKey = envValue("SUPABASE_ANON_KEY") || envValue("VITE_SUPABASE_ANON_KEY");
  if (!url || !anonKey) return null;
  return { url, anonKey };
}

function bearerToken(request: Request) {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)/i.exec(header.trim());
  const token = match?.[1]?.trim() ?? "";
  return token || null;
}

export async function requireAdmin(
  request: Request,
): Promise<{ userId: string; token: string } | Response> {
  const token = bearerToken(request);
  if (!token) return jsonError(401, "Unauthorized");
  const supabaseEnv = supabaseConfig();
  if (!supabaseEnv) return jsonError(503, "Service unavailable");
  const client = createClient(supabaseEnv.url, supabaseEnv.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: userData, error: userError } = await client.auth.getUser(token);
  if (userError || !userData.user?.id) return jsonError(401, "Unauthorized");
  try {
    const { data, error } = await client.rpc("is_admin" as never);
    if (error || data !== true) return jsonError(403, "Forbidden");
  } catch {
    return jsonError(403, "Forbidden");
  }
  return { userId: userData.user.id, token };
}

export { jsonError };
