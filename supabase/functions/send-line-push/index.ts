import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const { to, message, ownerId } = await req.json();

    if (!to || !message) {
      return new Response(JSON.stringify({ error: "to and message are required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Default fallback to global environment variable
    let accessToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN");

    // If ownerId is provided, lookup the integration config in integrations table
    if (ownerId) {
      const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
      const adminClient = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
      const { data: integ } = await adminClient
        .from("integrations")
        .select("config")
        .eq("user_id", ownerId)
        .eq("provider", "line_oa")
        .maybeSingle();

      if (integ?.config) {
        accessToken = (integ.config as any)?.access_token || accessToken;
      }
    }

    if (!accessToken) {
      return new Response(JSON.stringify({ error: "LINE Channel Access Token not configured" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Call LINE Push Message API
    const lineRes = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        to: to,
        messages: [
          {
            type: "text",
            text: message,
          },
        ],
      }),
    });

    if (!lineRes.ok) {
      const errText = await lineRes.text();
      console.error("LINE Push API error:", errText);
      return new Response(JSON.stringify({ error: "Failed to push message to LINE", details: errText }), {
        status: lineRes.status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    console.error("send-line-push error:", e);
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
