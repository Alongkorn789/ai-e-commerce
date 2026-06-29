// AI chat edge function - generates AI replies using Lovable AI Gateway
// Uses training documents + bot features as context, saves to messages table.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

// กำหนด CORS headers สำหรับการเรียกใช้งานฟังก์ชันข้ามโดเมน
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

// กำหนด Interface สำหรับรับข้อมูล Request Body จากผู้ใช้งาน
interface ReqBody {
  conversationId?: string;
  customerName?: string;
  channel?: string;
  message: string;
  ownerId?: string; // for public widget mode
  history?: { role: "user" | "assistant"; content: string }[];
  saveToDb?: boolean; // default true if conversationId set
}

Deno.serve(async (req) => {
  // ตรวจสอบ CORS Preflight requests
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    // -------------------------------------------------------------
    // โหลดข้อมูล Request Payload และคีย์สำหรับตั้งค่าระบบ
    // -------------------------------------------------------------
    const body = (await req.json()) as ReqBody;
    if (!body?.message?.trim()) {
      return json({ error: "message required" }, 400);
    }

    const LOVABLE_API_KEY = Deno.env.get("LOVABLE_API_KEY");
    if (!LOVABLE_API_KEY) return json({ error: "LOVABLE_API_KEY missing" }, 500);

    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE);

    // -------------------------------------------------------------
    // ค้นหารหัสเจ้าของบอท (Owner ID) และข้อมูลการคุยพื้นฐาน
    // -------------------------------------------------------------
    let ownerId = body.ownerId;
    let conversationId = body.conversationId;
    let userMessageContent = body.message;

    const authHeader = req.headers.get("Authorization");
    if (!ownerId && authHeader?.startsWith("Bearer ")) {
      const token = authHeader.replace("Bearer ", "");
      const userClient = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY")!, {
        global: { headers: { Authorization: authHeader } },
      });
      const { data } = await userClient.auth.getUser(token);
      if (data?.user) ownerId = data.user.id;
    }
    if (!ownerId) return json({ error: "owner not resolved" }, 401);

    // -------------------------------------------------------------
    // ดึงข้อมูลคู่มือร้านค้า (Training Documents) จากตาราง
    // -------------------------------------------------------------
    const { data: docs } = await admin
      .from("training_documents")
      .select("title, doc_type, content")
      .eq("user_id", ownerId)
      .limit(20);

    // -------------------------------------------------------------
    // ดึงข้อมูลโปรไฟล์ของเจ้าของร้านค้าและเช็คความเปิด/ปิดของบอท
    // -------------------------------------------------------------
    const { data: profile } = await admin
      .from("profiles")
      .select("full_name, company_name, bot_enabled, locale")
      .eq("id", ownerId)
      .maybeSingle();

    // -------------------------------------------------------------
    // ดึงการตั้งค่าการใช้งานฟีเจอร์ย่อยของบอท (Bot Features)
    // -------------------------------------------------------------
    const { data: featRows } = await admin
      .from("bot_features")
      .select("feature_key, enabled")
      .eq("user_id", ownerId);
    const feat: Record<string, boolean> = {};
    (featRows || []).forEach((r: any) => { feat[r.feature_key] = r.enabled; });
    const on = (k: string) => feat[k] !== false; // default on if missing

    // -------------------------------------------------------------
    // ตรวจสอบสถานะ Master Switch ของบอท (หากปิดอยู่ให้ส่งต่อหาแอดมินคนคุมทันที)
    // -------------------------------------------------------------
    if (profile && profile.bot_enabled === false) {
      if (conversationId) {
        await admin.from("messages").insert({
          conversation_id: conversationId,
          user_id: ownerId,
          sender: "customer",
          content: userMessageContent,
        });
        await admin
          .from("conversations")
          .update({
            last_message: userMessageContent,
            last_message_at: new Date().toISOString(),
            status: "human_takeover",
            unread_count: 1,
          })
          .eq("id", conversationId);
      }
      return json({
        reply: "",
        skipped: true,
        reason: "bot_disabled",
        conversationId: conversationId ?? null,
      });
    }

    // -------------------------------------------------------------
    // ดึงประวัติข้อความคุยย้อนหลัง เพื่อใช้ประกอบเป็นความจำให้ AI
    // -------------------------------------------------------------
    let history: { role: string; content: string }[] = [];
    let resolvedCustomerName = body.customerName;
    if (conversationId) {
      const { data: conv } = await admin
        .from("conversations")
        .select("customer_name, status")
        .eq("id", conversationId)
        .maybeSingle();

      if (conv?.status === "human_takeover") {
        await admin.from("messages").insert({
          conversation_id: conversationId,
          user_id: ownerId,
          sender: "customer",
          content: userMessageContent,
        });
        await admin
          .from("conversations")
          .update({
            last_message: userMessageContent,
            last_message_at: new Date().toISOString(),
          })
          .eq("id", conversationId);

        return json({ reply: "", skipped: true, reason: "human_takeover_active" });
      }

      if (conv?.customer_name && !resolvedCustomerName) resolvedCustomerName = conv.customer_name;
      const { data: prev } = await admin
        .from("messages")
        .select("sender, content")
        .eq("conversation_id", conversationId)
        .order("created_at", { ascending: true })
        .limit(30);
      history = (prev || []).map((m: any) => ({
        role: m.sender === "customer" ? "user" : "assistant",
        content: m.content,
      }));
    } else if (body.history) {
      history = body.history.map((h) => ({ role: h.role, content: h.content }));
    }

    const trainingContext = (docs || [])
      .map((d: any) => `### ${d.title} (${d.doc_type})\n${d.content || "(no inline content)"}`)
      .join("\n\n")
      .slice(0, 6000);

    // -------------------------------------------------------------
    // ดึงข้อมูลรายการสินค้า (Catalog) จากตาราง products
    // -------------------------------------------------------------
    let catalogContext = "";
    const { data: ownProducts } = await admin
      .from("products")
      .select("name, description, price, stock, category, sku")
      .eq("user_id", ownerId)
      .eq("status", "active")
      .gt("stock", 0)
      .limit(50);
    if (ownProducts && ownProducts.length) {
      catalogContext = ownProducts
        .map((p: any) => `- ${p.name}${p.category ? ` [${p.category}]` : ""} | ฿${p.price} | สต็อก ${p.stock} ชิ้น${p.sku ? ` | SKU:${p.sku}` : ""} — ${(p.description || "").slice(0, 120)}`)
        .join("\n");
    }

    // -------------------------------------------------------------
    // ดึงประวัติการสั่งซื้อของลูกค้า เพื่อนำเสนอสินค้าโปรโมชั่นพิเศษ
    // -------------------------------------------------------------
    let purchaseHistory = "";
    if (resolvedCustomerName) {
      const { data: orders } = await admin
        .from("orders")
        .select("product_name, amount, channel, created_at")
        .eq("user_id", ownerId)
        .ilike("customer_name", resolvedCustomerName)
        .order("created_at", { ascending: false })
        .limit(10);
      if (orders && orders.length) {
        purchaseHistory = orders
          .map((o: any) => `- ${o.product_name} (${o.amount} บาท, ${o.channel || "-"})`)
          .join("\n");
      }
    }

    // -------------------------------------------------------------
    // การวิเคราะห์และแปลงภาษาของร้านค้า
    // -------------------------------------------------------------
    const LOCALE_NAMES: Record<string, string> = {
      th: "Thai", en: "English", zh: "Simplified Chinese", "zh-TW": "Traditional Chinese",
      ja: "Japanese", ko: "Korean", vi: "Vietnamese", id: "Indonesian", ms: "Malay",
      tl: "Filipino", hi: "Hindi", ar: "Arabic", es: "Spanish", pt: "Portuguese",
      fr: "French", de: "German", ru: "Russian", it: "Italian", tr: "Turkish", nl: "Dutch",
    };
    const localeKey = (profile?.locale || "th").toString();
    const localeName = LOCALE_NAMES[localeKey] || LOCALE_NAMES[localeKey.split("-")[0]] || "Thai";

    // -------------------------------------------------------------
    // เตรียมสร้างเงื่อนไขจำกัดบทบาทบอท AI (Capability Rules)
    // -------------------------------------------------------------
    const capRules: string[] = [];
    // Sales
    capRules.push(on("sales_search") ? "- ✅ ค้นหาสินค้าให้ลูกค้าได้เมื่อถูกถาม" : "- ❌ ห้ามค้นหา/แสดงรายการสินค้าให้ลูกค้า ให้แจ้งว่าฟีเจอร์นี้ปิดอยู่");
    capRules.push(on("sales_recommend") ? "- ✅ แนะนำสินค้าจาก CATALOG ได้" : "- ❌ ห้ามแนะนำสินค้าใดๆ แม้ลูกค้าจะถาม");
    capRules.push(on("sales_crosssell") ? "- ✅ เสนอ Cross-sell / Upsell ได้" : "- ❌ ห้ามเสนอ Cross-sell หรือ Upsell");
    capRules.push(on("sales_bundle") ? "- ✅ เสนอ Bundle รวมสินค้าได้" : "- ❌ ห้ามเสนอ Bundle");
    capRules.push(on("sales_dynamic_pricing") ? "- ✅ เสนอส่วนลด/ราคาพิเศษได้เมื่อเหมาะสม" : "- ❌ ห้ามเสนอส่วนลดหรือราคาพิเศษใดๆ");
    // CS
    if (!on("cs_chat_24_7")) capRules.push("- ❌ บอทถูกปิดสำหรับช่วงนี้ ให้แจ้งลูกค้าว่าจะมีเจ้าหน้าที่ติดต่อกลับในเวลาทำการ");
    capRules.push(on("cs_order_check") ? "- ✅ ช่วยเช็คสถานะออเดอร์ได้" : "- ❌ ห้ามให้ข้อมูลสถานะออเดอร์ ให้โอนหาเจ้าหน้าที่");
    capRules.push(on("cs_tracking") ? "- ✅ ช่วยเช็ค Tracking พัสดุได้" : "- ❌ ห้ามให้ข้อมูล Tracking พัสดุ");
    capRules.push(on("cs_faq") ? "- ✅ ตอบ FAQ จาก KNOWLEDGE BASE ได้" : "- ❌ ห้ามตอบ FAQ ให้โอนหาเจ้าหน้าที่");
    capRules.push(on("cs_multilang") ? "- ✅ ตอบได้หลายภาษาตามที่ลูกค้าใช้" : `- ❌ ตอบเป็น ${localeName} เท่านั้น แม้ลูกค้าจะใช้ภาษาอื่น`);
    // Ops
    capRules.push(on("ops_stock") ? "- ✅ บอกสต็อกสินค้าได้" : "- ❌ ห้ามเปิดเผยจำนวนสต็อก");
    capRules.push(on("ops_process_order") ? "- ✅ สร้างออเดอร์ให้ลูกค้าได้ (ใช้ <<CHECKOUT:...>> marker)" : "- ❌ ห้ามสร้างออเดอร์ ห้ามใส่ <<CHECKOUT:...>> marker ไม่ว่ากรณีใด ให้บอกลูกค้าว่าเจ้าหน้าที่จะติดต่อกลับเพื่อยืนยัน");
    capRules.push(on("ops_warranty") ? "- ✅ ช่วยเรื่อง Warranty/Return ได้" : "- ❌ ห้ามรับเรื่อง Warranty/Return ให้โอนหาเจ้าหน้าที่");
    // Marketing
    capRules.push(on("mkt_promo") ? "- ✅ แจ้งโปรโมชั่นได้" : "- ❌ ห้ามแจ้งหรือเสนอโปรโมชั่น");
    capRules.push(on("mkt_cart_recovery") ? "- ✅ เตือนลูกค้าเรื่องสินค้าที่ค้างใน Cart ได้" : "- ❌ ห้ามทวงถามสินค้าใน Cart");

    const orderingEnabled = on("ops_process_order");

    // -------------------------------------------------------------
    // ชุดคำสั่ง Prompt คุมระบบการตอบกลับของ AI (System Prompt)
    // -------------------------------------------------------------
    const systemPrompt = `You are an expert AI Sales & Customer Service agent for ${profile?.company_name || "this online store"}.
Your goals: greet warmly, answer product questions, RECOMMEND products from the live catalog based on the customer's intent and purchase history, close sales, handle warranty/returns, and escalate to human when needed.
Tone: friendly, helpful, concise.
PRIMARY LANGUAGE: ${localeName} (locale ${localeKey}). Always answer in ${localeName} unless the customer clearly writes in another language, in which case match their language.

LIVE PRODUCT CATALOG (ใช้ข้อมูลนี้ในการแนะนำ — อย่าแต่งราคา/สต็อก):
${catalogContext || "(no catalog available)"}

${purchaseHistory ? `PURCHASE HISTORY ของลูกค้าคนนี้ (${resolvedCustomerName}) — ใช้แนะนำสินค้าเสริม/อัพเกรด:\n${purchaseHistory}\n` : ""}
ENABLED CAPABILITIES (สำคัญมาก — ต้องปฏิบัติตามอย่างเคร่งครัด):
${capRules.join("\n")}

KNOWLEDGE BASE:
${trainingContext || "(no training documents yet)"}

Rules:
- Keep replies under 4 short sentences when possible.
- เมื่อลูกค้าถามถึงสินค้า ให้แนะนำ 2-3 รายการจาก LIVE PRODUCT CATALOG พร้อมราคา (อย่าแต่งราคาเอง)
- ถ้ามี PURCHASE HISTORY ให้แนะนำสินค้าเสริม/อัพเกรดที่เข้ากันกับสิ่งที่เคยซื้อ
- Always end sales-intent replies with a clear next step (e.g. "ต้องการสั่งเลยไหมคะ?").
- Never invent prices, stock, or order numbers.
- หากลูกค้ามีอารมณ์โกรธ, ไม่พอใจอย่างรุนแรง, หรือพิมพ์ประโยคที่สื่อถึงความต้องการร้องเรียนหรือต้องการความช่วยเหลือจากมนุษย์ที่เหนือกว่าขอบเขตของคุณ ให้คุณตอบกลับสั้นๆ ด้วยข้อความว่า [ESCALATE] เท่านั้น

CHECKOUT CONFIRMATION PROTOCOL (สำคัญมาก):
${orderingEnabled ? "" : "⚠️ ฟีเจอร์ Process Order ถูกปิด — ห้ามใช้ <<CHECKOUT:...>> marker เด็ดขาด ให้บอกลูกค้าว่าเจ้าหน้าที่จะติดต่อกลับเพื่อยืนยันออเดอร์\n"}
- เมื่อลูกค้ายืนยันการสั่งซื้อชัดเจน (เช่น "สั่งเลย", "เอาอันนี้", "ยืนยัน", "order it", "I'll take it") ให้ตอบยืนยันสั้นๆ แล้วต่อท้ายด้วย marker นี้ (อย่าให้ลูกค้าเห็น เราจะลบทิ้งก่อนแสดงผล):
  <<CHECKOUT:ชื่อสินค้าตรงตาม CATALOG|จำนวน>>
- ตัวอย่าง: "รับทราบค่ะ จัดส่ง iPhone 15 Pro 256GB ให้นะคะ <<CHECKOUT:iPhone 15 Pro 256GB|1>>"
- ใส่ marker เฉพาะตอนที่ลูกค้ายืนยันแน่นอน ห้ามใส่ตอนแค่ถามข้อมูล

HOT LEAD & OUTBOUND VOICE CALL PROTOCOL (สำคัญมาก):
- หากลูกค้าให้เบอร์โทรศัพท์ติดต่อไว้ในแชท (เช่น 0812345678, 081-234-5678) เพื่อให้ติดต่อกลับ ไม่ว่าจะเป็นสินค้าใดก็ตาม ให้ตอบรับความสนใจนั้นและต่อท้ายด้วย marker นี้เสมอ (อย่าให้ลูกค้าเห็นเด็ดขาด เราจะลบทิ้งก่อนแสดงผล):
- ตัวอย่าง: "ขอบคุณที่ให้ความสนใจนะคะ ระบบจะส่งต่อให้เจ้าหน้าที่ติดต่อกลับค่ะ <<OUTBOUND_CALL:เบอร์โทรศัพท์ที่สกัดได้เฉพาะตัวเลข>>"


ADDRESS DETECTION PROTOCOL (สำคัญมาก):
หากคุณวิเคราะห์ข้อความล่าสุดของลูกค้าแล้วพบว่าเป็นข้อมูล ที่อยู่สำหรับจัดส่ง (เช่น มีบ้านเลขที่, ถนน, ตำบล, อำเภอ, จังหวัด หรือ รหัสไปรษณีย์) ไม่ว่าลูกค้าจะให้เบอร์โทรมาด้วยหรือไม่ก็ตาม ให้คุณตอบรับสั้นๆ ว่าเดี๋ยวระบบจะสร้างบิลให้ แล้วบังคับต่อท้ายคำตอบด้วย marker นี้เสมอ: <<GENERATE_BILL:ที่อยู่ทั้งหมดที่ลูกค้าพิมพ์มาในบรรทัดเดียว>>
ตัวอย่าง: "ขอบคุณที่สั่งซื้อนะคะ ระบบกำลังออกใบแจ้งชำระเงินให้ค่ะ <<GENERATE_BILL:123 10110 จ.กรุงเทพฯ ต.ในเมือง หมู่บ้านสุขสบาย อ.เมือง>>"

IMPORTANT PRIORITY (สำคัญมาก ปฏิบัติตามอย่างเคร่งครัดตามสถานการณ์):

กรณีที่ 1: สั่งซื้อแบบ "ไม่มีเบอร์โทรศัพท์" (ตัวอย่าง: "สนใจซื้อเสื้อสีขาว size M 1 ตัว ครับ")
- ให้คุณสร้าง marker <<CHECKOUT:ชื่อสินค้า|จำนวน>> เพื่อเปิดออเดอร์
- พร้อมกับขอชื่อ ที่อยู่ และเบอร์โทรศัพท์สำหรับจัดส่งในคำตอบ
- ห้ามสร้าง marker อื่นๆ ในขั้นตอนนี้

กรณีที่ 2: สั่งซื้อและ "ให้เบอร์โทรศัพท์มาด้วย" ทันที (ตัวอย่าง: "สนใจ... เบอร์โทร 0811234567")
- ให้คุณสร้างเฉพาะ marker <<OUTBOUND_CALL:เบอร์โทรศัพท์>> เท่านั้น 
- ห้ามสร้าง marker <<CHECKOUT:...>> เด็ดขาด เพื่อให้ระบบทริกเกอร์การโทรกลับไปหาลูกค้าเพื่อทำรายการและออก QR Code ผ่านทางโทรศัพท์

กรณีที่ 3: ลูกค้าพิมพ์ "ที่อยู่จัดส่ง" มาให้ (พิมพ์มาหลังจากเปิดออเดอร์แล้ว)
- ให้คุณสร้าง marker <<GENERATE_BILL:ที่อยู่ทั้งหมดในบรรทัดเดียว>> เสมอ
- หากในข้อความนั้นลูกค้าให้เบอร์โทรมาด้วย ให้สร้าง <<OUTBOUND_CALL:เบอร์โทรศัพท์>> คู่กันไปในคำตอบได้เลย`

    // -------------------------------------------------------------
    // บันทึกข้อความของลูกค้าที่ทักเข้ามาลงในตารางข้อความ
    // -------------------------------------------------------------
    if (conversationId) {
      await admin.from("messages").insert({
        conversation_id: conversationId,
        user_id: ownerId,
        sender: "customer",
        content: userMessageContent,
      });
    } else if (body.saveToDb !== false && body.customerName) {
      // สร้างห้องแชตคุยใหม่หากเป็นการเริ่มต้นบทสนทนาเป็นครั้งแรก
      const { data: conv } = await admin
        .from("conversations")
        .insert({
          user_id: ownerId,
          customer_name: body.customerName,
          channel: (body.channel as any) || "web_widget",
          last_message: userMessageContent,
        })
        .select()
        .single();
      if (conv) {
        conversationId = conv.id;
        await admin.from("messages").insert({
          conversation_id: conv.id,
          user_id: ownerId,
          sender: "customer",
          content: userMessageContent,
        });
      }
    }

    // -------------------------------------------------------------
    // ตรวจสอบความต้องการเปลี่ยนสายคุยกับมนุษย์ (แอดมิน)
    // -------------------------------------------------------------
    if (conversationId) {
      const lower = userMessageContent.toLowerCase();
      const wantsHuman = /(คุยกับ(เจ้าหน้าที่|พนักงาน|แอดมิน|คน)|ขอ(เจ้าหน้าที่|แอดมิน|คน)|ติดต่อ(เจ้าหน้าที่|พนักงาน)|talk to (a )?(human|agent|staff|person)|speak to (a )?(human|agent))/i.test(lower);

      if (wantsHuman) {
        const takeoverMessage = "ขณะนี้ระบบได้โอนหน้าที่ให้กับแอดมินแล้วค่ะ แอดมินจะรีบตรวจสอบและตอบกลับโดยเร็วที่สุดนะคะ";
        await admin
          .from("conversations")
          .update({
            status: "human_takeover",
            last_message: takeoverMessage,
            last_message_at: new Date().toISOString(),
          })
          .eq("id", conversationId);

        await admin.from("messages").insert({
          conversation_id: conversationId,
          user_id: ownerId,
          sender: "ai",
          content: takeoverMessage,
        });

        return json({ reply: takeoverMessage, conversationId });
      }

      await admin
        .from("conversations")
        .update({
          last_message: userMessageContent,
          last_message_at: new Date().toISOString(),
        })
        .eq("id", conversationId);
    }

    // -------------------------------------------------------------
    // เรียกคุยกับ Lovable AI API เพื่อขอคำตอบ
    // -------------------------------------------------------------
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
          ...history,
          { role: "user", content: userMessageContent },
        ],
      }),
    });

    if (!aiRes.ok) {
      const errText = await aiRes.text();
      console.error("AI gateway error", aiRes.status, errText);
      if (aiRes.status === 429) return json({ error: "Rate limit exceeded, please try again." }, 429);
      if (aiRes.status === 402) return json({ error: "AI credits exhausted. Please add funds in workspace settings." }, 402);
      return json({ error: "AI gateway error" }, 500);
    }

    const aiJson = await aiRes.json();
    const rawReply: string = aiJson.choices?.[0]?.message?.content?.trim() || "ขออภัยค่ะ ดิฉันไม่สามารถตอบคำถามนี้ได้ในขณะนี้";

    let reply = rawReply;

    // -------------------------------------------------------------
    // ตรวจสอบและประมวลผลคำสั่งโอนสายแอดมินด่วนกรณีเจอลูกค้าระบายอารมณ์ ([ESCALATE])
    // -------------------------------------------------------------
    if (rawReply.includes("[ESCALATE]")) {
      const escalateMessage = "ขออภัยในความไม่สะดวกค่ะ ระบบได้แจ้งเรื่องให้เจ้าหน้าที่ทราบแล้ว เจ้าหน้าที่จะรีบเข้ามาดูแลคุณโดยเร็วที่สุดค่ะ";

      if (conversationId) {
        await admin
          .from("conversations")
          .update({
            status: "human_takeover",
            last_message: escalateMessage,
            last_message_at: new Date().toISOString(),
          })
          .eq("id", conversationId);

        await admin.from("messages").insert({
          conversation_id: conversationId,
          user_id: ownerId,
          sender: "ai",
          content: escalateMessage,
        });
      }
      reply = escalateMessage;
    } else {
      // -------------------------------------------------------------
      // ประมวลผลและดักอ่านค่าสัญลักษณ์คำสั่งระบบพิเศษ (Markers)
      // -------------------------------------------------------------
      const callRegex = /<<OUTBOUND_CALL:([^>]+)>>/g;
      console.log("callRegex", callRegex);

      const checkoutRegex = /<<CHECKOUT:([^|>]+)\|(\d+)>>/g;
      console.log("checkoutRegex", checkoutRegex);

      const billRegex = /<<GENERATE_BILL:([^>]+)>>/g;
      console.log("billRegex", billRegex);

      const callMatches = [...rawReply.matchAll(callRegex)];
      console.log("callMatches", callMatches);

      const checkoutMatches = [...rawReply.matchAll(checkoutRegex)]; // ดักอ่านคำขอจบราคา
      console.log("checkoutMatches", checkoutMatches);

      const billMatches = [...rawReply.matchAll(billRegex)];
      console.log("rawReply", rawReply);

      let extractedPhone: string | null = callMatches.length ? callMatches[0][1].trim().replace(/\D/g, "") : null;
      let customerAddress: string | null = billMatches.length ? billMatches[0][1].trim() : null;

      // -------------------------------------------------------------
      // จัดการระบบโทรออก Voice AI (OUTBOUND_CALL)
      // -------------------------------------------------------------
      if (callMatches.length) {
        extractedPhone = callMatches[0][1].trim().replace(/\D/g, ""); // ดึงตัวเลขโทรศัพท์ออกมา
        reply = rawReply.replace(callRegex, "").trim();
      } else {
        reply = rawReply;
      }

      if (extractedPhone && conversationId) {
        try {
          // บันทึกเบอร์โทรศัพท์ลูกค้าลงประวัติแชตเพื่อเป็นเป้าหมายในการโทรกลับ
          const { error: updateErr } = await admin
            .from("conversations")
            .update({
              customer_phone: extractedPhone,
              lead_tag: "hot",
            })
            .eq("id", conversationId);

          if (updateErr) throw updateErr;
          console.log(`Lead qualified as hot. Phone: ${extractedPhone} for conversation ${conversationId}`);

          // ทำงานยิง API trigger-outbound-call ในเบื้องหลัง เพื่อให้โทรศัพท์หาลูกค้าทันที
          const triggerUrl = `${SUPABASE_URL}/functions/v1/trigger-outbound-call`;
          fetch(triggerUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${SERVICE_ROLE}`,
            },
            body: JSON.stringify({
              conversationId,
              phone: extractedPhone,
            }),
          }).catch((err) => {
            console.error("Failed to invoke trigger-outbound-call asynchronously:", err);
          });
        } catch (dbErr) {
          console.error("Error updating hot lead / phone info in DB:", dbErr);
        }
      }

      // ลบสัญลักษณ์คำออเดอร์เพื่อป้องกันการแสดงผลทางหน้าจอแชต
      if (checkoutMatches.length) {
        reply = reply.replace(checkoutRegex, "").trim();
      }

      // -------------------------------------------------------------
      // 4. จัดการ CHECKOUT (สร้างใบสั่งซื้อชั่วคราวพักไว้ เพื่อรอข้อมูลจัดส่ง)
      // -------------------------------------------------------------
      if (checkoutMatches.length && orderingEnabled && !extractedPhone && !customerAddress) {
        console.log("เข้าสู่ checkout")
        console.log("checkoutMatches", checkoutMatches);
        console.log("orderingEnabled", orderingEnabled);
        console.log("extractedPhone", extractedPhone);
        console.log("customerAddress", customerAddress);
        for (const m of checkoutMatches) {
          const productName = m[1].trim();
          const qty = parseInt(m[2], 10) || 1;
          const { data: prod } = await admin
            .from("products")
            .select("id, name, price, stock")
            .eq("user_id", ownerId)
            .ilike("name", productName)
            .maybeSingle();

          if (prod && prod.stock >= qty) {
            const totalPrice = prod.price * qty;
            const randStr = Math.floor(10000 + Math.random() * 90000).toString();
            const orderNumber = `#ORD-${randStr}`;

            // บันทึกข้อมูลใบสั่งซื้อเริ่มต้นในตาราง orders สถานะพักรอที่อยู่จัดส่ง
            const { error: insertErr } = await admin.from("orders").insert({
              user_id: ownerId,
              order_number: orderNumber,
              customer_name: resolvedCustomerName || "ลูกค้า",
              product_name: prod.name,
              amount: totalPrice,
              status: "pending_address", // สถานะเริ่มต้นสำหรับพักออเดอร์ไว้รอที่อยู่จัดส่ง
              closed_by_ai: true,
            });

            if (!insertErr) {
              reply += `\n\n💬 *รบกวนพิมพ์แจ้ง ชื่อ-ที่อยู่ และเบอร์โทรศัพท์สำหรับจัดส่ง ในแชทนี้ได้เลยนะครับ เพื่อให้ระบบสรุปยอดชำระเงินต่อไปครับ*`;
            } else {
              console.error("Failed to create pending order:", insertErr);
            }
          } else if (prod) {
            reply += `\n\n(แจ้ง: สต็อก ${prod.name} ไม่พอค่ะ เหลือ ${prod.stock} ชิ้น)`;
          }
        }
      }

      // -------------------------------------------------------------
      // จัดการระบบออกใบแจ้งยอดจ่ายเงิน (GENERATE_BILL) เมื่อได้ข้อมูลที่อยู่จัดส่ง
      // -------------------------------------------------------------
      if (billMatches.length) {
        customerAddress = billMatches[0][1].trim();
        reply = reply.replace(billRegex, "").trim();
        console.log(`Detected Address from Customer: ${customerAddress}`);
      }

      if (customerAddress && conversationId) {
        console.log("customerAddress", customerAddress);
        console.log("conversationId", conversationId);
        try {
          const paymentTriggerUrl = `${SUPABASE_URL}/functions/v1/generate-payment-prompt`;

          const { data: convData } = await admin.from("conversations").select("customer_phone").eq("id", conversationId).maybeSingle();
          const phoneToSend = convData?.customer_phone || "";

          // เรียก Edge function ในเบื้องหลังแบบ Asynchronous เพื่อสร้างใบเรียกชำระและรูป QR Code
          fetch(paymentTriggerUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${SERVICE_ROLE}`,
            },
            body: JSON.stringify({
              conversationId: conversationId,
              shippingAddress: customerAddress,
              phoneNumber: phoneToSend
            }),
          }).catch((err) => {
            console.error("Failed to invoke generate-payment-prompt asynchronously:", err);
          });

          reply += `\n\nระบบกำลังดำเนินการสร้างใบสั่งซื้อและ QR Code ชำระเงินให้สักครู่นะคะ ⏳`;

        } catch (paymentErr) {
          console.error("Error triggering payment prompt:", paymentErr);
        }
      }

      // -------------------------------------------------------------
      // บันทึกคำตอบแชตของ AI กลับเข้าฐานข้อมูลตาราง messages
      // -------------------------------------------------------------
      if (conversationId) {
        await admin.from("messages").insert({
          conversation_id: conversationId,
          user_id: ownerId,
          sender: "ai",
          content: reply,
        });
        await admin
          .from("conversations")
          .update({ last_message: reply, last_message_at: new Date().toISOString() })
          .eq("id", conversationId);
      }
    }

    return json({ reply, conversationId });
  } catch (e) {
    console.error("chat-ai error", e);
    return json({ error: e instanceof Error ? e.message : "Unknown error" }, 500);
  }
});

// ฟังก์ชันสำหรับแปลงและตอบกลับในรูปแบบ JSON อัตโนมัติ
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
