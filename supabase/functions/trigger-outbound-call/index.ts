import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

// กำหนด CORS Headers เพื่อให้ระบบและเว็บภายนอกเรียกใช้งาน Edge Function นี้ข้ามโดเมนได้
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  // จัดการกับการตรวจสอบความปลอดภัย (CORS Preflight request) ด้วยเมธอด OPTIONS
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    // -------------------------------------------------------------
    // ดึงข้อมูล Request Payload (รหัสการสนทนา และ เบอร์โทรศัพท์ลูกค้า)
    // -------------------------------------------------------------
    const { conversationId, phone } = await req.json();

    if (!conversationId || !phone) {
      return new Response(JSON.stringify({ error: "conversationId and phone are required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    // โหลดตัวแปรสภาพแวดล้อมเชื่อมต่อฐานข้อมูล Supabase และสร้างบิลด้วย Service Role Key
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE);

    // -------------------------------------------------------------
    // 1. ค้นหารายละเอียดบทสนทนาเพื่อระบุชื่อลูกค้าและรหัสเจ้าของห้องแชต
    // -------------------------------------------------------------
    const { data: conv, error: convError } = await admin
      .from("conversations")
      .select("customer_name, user_id")
      .eq("id", conversationId)
      .maybeSingle();

    if (convError || !conv) {
      console.error("Failed to fetch conversation:", convError);
      return new Response(JSON.stringify({ error: "Conversation not found", details: convError }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const customerName = conv.customer_name;
    const userId = conv.user_id;

    // -------------------------------------------------------------
    // 2. ตรวจสอบค่าคอนฟิกเพื่อเข้าใช้งานบริการ Retell AI (API Key / Agent ID)
    // -------------------------------------------------------------    
    const RETELL_API_KEY = Deno.env.get("RETELL_API_KEY");
    const RETELL_AGENT_ID = Deno.env.get("RETELL_AGENT_ID");
    const RETELL_FROM_NUMBER = Deno.env.get("RETELL_FROM_NUMBER");

    if (!RETELL_API_KEY || !RETELL_AGENT_ID || !RETELL_FROM_NUMBER) {
      console.error("Missing Retell configuration variables.");
      return new Response(JSON.stringify({ error: "Retell AI configuration missing in environment" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // -------------------------------------------------------------
    // ปรับรูปแบบเบอร์โทรศัพท์ให้อยู่ในมาตรฐานสากล E.164 (เช่น 0812345678 -> +66812345678)
    // -------------------------------------------------------------
    let formattedPhone = phone.trim();
    if (formattedPhone.startsWith("0")) {
      formattedPhone = "+66" + formattedPhone.slice(1);
    } else if (!formattedPhone.startsWith("+")) {
      formattedPhone = "+" + formattedPhone;
    }

    console.log(`Triggering outbound call from ${RETELL_FROM_NUMBER} to ${formattedPhone} for customer ${customerName}`);

    // -------------------------------------------------------------
    // ยิง API เรียกขอให้ Retell AI ทำการโทรออกไปยังเบอร์โทรศัพท์ลูกค้า (Create Phone Call)
    // -------------------------------------------------------------    
    const retellRes = await fetch("https://api.retellai.com/v2/create-phone-call", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${RETELL_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from_number: RETELL_FROM_NUMBER,
        to_number: formattedPhone,
        override_agent_id: RETELL_AGENT_ID,
        retell_llm_dynamic_variables: {
          customer_name: customerName,
        },
      }),
    });

    if (!retellRes.ok) {
      const errText = await retellRes.text();
      console.error("Retell API failed:", errText);
      return new Response(JSON.stringify({ error: "Retell AI API call failed", details: errText }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const retellData = await retellRes.json();
    const callId = retellData.call_id;

    if (!callId) {
      console.error("No call_id returned from Retell AI:", retellData);
      return new Response(JSON.stringify({ error: "Failed to obtain call ID from Retell AI" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(`Outbound call registered successfully. Call ID: ${callId}`);

    // -------------------------------------------------------------
    // 3. บันทึกข้อมูลประวัติการโทรเริ่มต้นลงในตาราง outbound_calls ด้วยสถานะ initiated
    // -------------------------------------------------------------    
    const { error: insertError } = await admin
      .from("outbound_calls")
      .insert({
        conversation_id: conversationId,
        user_id: userId,
        call_sid: callId,
        status: "initiated",
      });

    if (insertError) {
      console.error("Database insert failed for outbound_call logs:", insertError);
    }


    // -------------------------------------------------------------
    // ส่งข้อมูลตอบกลับสถานะการดำเนินงานพร้อมรหัสการโทร (Call ID)
    // -------------------------------------------------------------

    return new Response(JSON.stringify({ success: true, callId }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    console.error("trigger-outbound-call error:", e);
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
