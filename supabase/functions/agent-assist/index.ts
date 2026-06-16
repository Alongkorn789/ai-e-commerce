import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const { conversationId, adminPrompt } = await req.json();

    if (!conversationId || !adminPrompt) {
      return new Response(JSON.stringify({ error: "conversationId and adminPrompt are required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE);

    // Fetch conversation details
    const { data: conv } = await admin
      .from("conversations")
      .select("user_id, customer_name, channel")
      .eq("id", conversationId)
      .maybeSingle();

    if (!conv) {
      return new Response(JSON.stringify({ error: "Conversation not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const ownerId = conv.user_id;
    const customerName = conv.customer_name;

    // Fetch training docs context
    const { data: docs } = await admin
      .from("training_documents")
      .select("title, doc_type, content")
      .eq("user_id", ownerId)
      .limit(10);

    // Fetch products catalog
    const { data: products } = await admin
      .from("products")
      .select("name, price, stock, category")
      .eq("user_id", ownerId)
      .eq("status", "active")
      .limit(20);

    // Fetch orders history for the customer
    const { data: orders } = await admin
      .from("orders")
      .select("product_name, amount, status, created_at")
      .eq("user_id", ownerId)
      .ilike("customer_name", customerName)
      .order("created_at", { ascending: false })
      .limit(10);

    // Fetch recent messages history
    const { data: msgs } = await admin
      .from("messages")
      .select("sender, content")
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: true })
      .limit(20);

    // Build context strings
    const historyText = (msgs || [])
      .map((m: any) => `${m.sender === "customer" ? "Customer" : m.sender === "ai" ? "AI Bot" : "Human Operator"}: ${m.content}`)
      .join("\n");

    const catalogText = (products || [])
      .map((p: any) => `- ${p.name} | Price: ฿${p.price} | Stock: ${p.stock}`)
      .join("\n");

    const ordersText = (orders || [])
      .map((o: any) => `- ${o.product_name} | Price: ฿${o.amount} | Status: ${o.status} | Date: ${o.created_at}`)
      .join("\n");

    const docsText = (docs || [])
      .map((d: any) => `### ${d.title}\n${d.content}`)
      .join("\n\n");

    // System prompt setup
    const systemPrompt = `You are a helpful admin assistant for an E-commerce store.
Your goal is to assist the human operator by drafting responses or analyzing customer order history/catalog data based on the admin's custom instructions.
DO NOT use greetings. DO NOT end sentences with polite particles like "ค่ะ/คะ". Reply concisely, directly, and focus on the data/tasks requested by the admin.
Keep your output professional and to the point.

CONTEXT DATA:
[CUSTOMER INFO]
Name: ${customerName}
Channel: ${conv.channel}

[LIVE PRODUCT CATALOG]
${catalogText || "(No catalog available)"}

[CUSTOMER PURCHASE HISTORY]
${ordersText || "(No purchase history)"}

[KNOWLEDGE BASE]
${docsText || "(No training docs)"}

[RECENT CONVERSATION HISTORY]
${historyText || "(No message history)"}`;

    // Invoke Gemini AI via Lovable AI gateway
    const LOVABLE_API_KEY = Deno.env.get("LOVABLE_API_KEY");
    if (!LOVABLE_API_KEY) {
      return new Response(JSON.stringify({ error: "LOVABLE_API_KEY missing" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const aiRes = await fetch("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${LOVABLE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gemini-2.5-flash",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: adminPrompt },
        ],
      }),
    });

    if (!aiRes.ok) {
      const errText = await aiRes.text();
      console.error("Gemini Error:", errText);
      return new Response(JSON.stringify({ error: "Gemini API error", details: errText }), {
        status: aiRes.status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const aiJson = await aiRes.json();
    const reply = aiJson.choices?.[0]?.message?.content?.trim() || "";

    return new Response(JSON.stringify({ reply }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    console.error("agent-assist error:", e);
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
