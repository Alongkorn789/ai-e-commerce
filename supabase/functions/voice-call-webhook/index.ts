import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  // จัดการกับการตรวจสอบความปลอดภัย (CORS Preflight request) ด้วยเมธอด OPTIONS
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    // -------------------------------------------------------------
    // รับข้อมูล Webhook Payload จากผู้ให้บริการภายนอก (Retell AI)
    // -------------------------------------------------------------
    const payload = await req.json();
    const event = payload.event;

    console.log(`Received Retell AI webhook event: ${event}`);

    // -------------------------------------------------------------
    // 1. ตรวจรับเฉพาะอีเวนต์ประเภท "call_analyzed" เท่านั้น (การคุยสายสิ้นสุดและวิเคราะห์ผลเสร็จสิ้น)
    // -------------------------------------------------------------
    if (event !== "call_analyzed") {
      return new Response(JSON.stringify({ message: `Ignored event: ${event}` }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const callData = payload.call;
    if (!callData) {
      return new Response(JSON.stringify({ error: "Missing call object in payload" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const callId = callData.call_id;
    const callStatus = callData.call_status;
    const callSummary = callData.call_analysis?.call_summary || "";
    const customAnalysisData = callData.call_analysis?.custom_analysis_data || {};

    if (!callId) {
      return new Response(JSON.stringify({ error: "Missing call_id" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(`Processing call_analyzed for Call ID: ${callId}, Status: ${callStatus}`);

    // กำหนดค่าและสร้าง Supabase Admin Client
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE);

    // -------------------------------------------------------------
    // 2. อัปเดตข้อมูลบันทึกผลลัพธ์การโทรลงในตาราง outbound_calls และดึงค่ารหัสแชตที่เกี่ยวข้องกลับมา
    // -------------------------------------------------------------    
    const { data: updatedCalls, error: updateError } = await admin
      .from("outbound_calls")
      .update({
        status: callStatus,
        summary: callSummary,
        extracted_data: customAnalysisData,
      })
      .eq("call_sid", callId)
      .select("conversation_id, user_id")
      .maybeSingle();

    if (updateError) {
      console.error("Database update failed for outbound_calls:", updateError);
      return new Response(JSON.stringify({ error: "Failed to update database record", details: updateError }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!updatedCalls) {
      console.warn(`No matching outbound_call record found for call_sid: ${callId}`);
      return new Response(JSON.stringify({ message: "No matching call record found in database" }), {
        status: 200,  // ส่งตอบกลับ 200 เพื่อยืนยันรับเรื่องกับ Retell AI
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { conversation_id: conversationId, user_id: userId } = updatedCalls;

    // -------------------------------------------------------------
    // 3. เรียบเรียงและแปลงข้อความสรุปผลรายการสินค้าและรายละเอียดการโอนสายเป็นภาษาไทย
    // -------------------------------------------------------------
    const hasOrderData = customAnalysisData && Object.keys(customAnalysisData).length > 0;

    if (conversationId && userId && hasOrderData) {
      // ประกอบโครงร่างข้อความสรุปการคุยสายภาษาไทยอย่างเป็นมิตร
      let summaryText = `📞 สรุปผลการคุยสาย (Voice AI ผู้ช่วยฝ่ายขาย):\n\n`;

      // การระบุสรุปการโทรเบื้องต้น
      if (callSummary) {
        summaryText += `📝 รายละเอียดการสนทนา: ${callSummary}\n\n`;
      }

      // การดึงข้อมูลสรุปรายการสินค้าที่ลูกค้าระบุซื้อทางโทรศัพท์
      summaryText += `🛍️ รายการสั่งซื้อสินค้า:\n`;

      // วนลูปสกัดคีย์ค่าของข้อมูลสินค้าที่สกัดได้
      let orderItemsStr = "";
      for (const [key, value] of Object.entries(customAnalysisData)) {
        if (value !== null && value !== undefined && value !== "") {
          // แปลงชื่อตัวแปรให้อ่านง่ายเป็นสากล
          const keyLabel = key
            .replace(/_/g, " ")
            .replace(/\b\w/g, (c) => c.toUpperCase());
          orderItemsStr += `- ${keyLabel}: ${value}\n`;
        }
      }

      if (orderItemsStr) {
        summaryText += orderItemsStr;
      } else {
        summaryText += `(ไม่มีรายละเอียดรายการเฉพาะเจาะจง)\n`;
      }

      // แนบข้อความเชิญชวนขอที่อยู่จัดส่งทางแชตเพื่อตัดยอดบิล
      summaryText += `\n💬 *หากรายการถูกต้อง รบกวนพิมพ์แจ้ง ชื่อ-ที่อยู่ และเบอร์โทรศัพท์สำหรับจัดส่ง ในแชทนี้ได้เลยนะครับ เพื่อให้ระบบสรุปยอดชำระเงินต่อไปครับ*`;

      // ทำการจัดส่งข้อความผลลัพธ์ดังกล่าวบันทึกเข้าตาราง messages โดยระบุตัวส่งเป็นบอท AI
      const { error: insertError } = await admin
        .from("messages")
        .insert({
          conversation_id: conversationId,
          user_id: userId,
          sender: "ai",
          content: summaryText,
        });

      if (insertError) {
        console.error("Failed to insert call summary message to DB:", insertError);
      } else {
        // อัปเดตข้อมูลข้อความล่าสุดลงในตารางหลัก conversations เพื่อให้หน้าจอดึงข้อมูลสดใหม่ไปแสดง
        const { error: convUpdateErr } = await admin
          .from("conversations")
          .update({
            last_message: summaryText,
            last_message_at: new Date().toISOString(),
          })
          .eq("id", conversationId);
        if (convUpdateErr) {
          console.error("Failed to update conversations table last message:", convUpdateErr);
        }
      }

      // -------------------------------------------------------------
      // 4. ดึงข้อมูล LINE User ID และส่งแจ้งข้อความสรุปกลับไปยัง LINE OA ของลูกค้า
      // -------------------------------------------------------------
      try {
        const { data: convData, error: convQueryError } = await admin
          .from("conversations")
          .select("external_id, channel")
          .eq("id", conversationId)
          .maybeSingle();

        if (convQueryError) {
          console.error("Failed to fetch conversation details for LINE push:", convQueryError);
        } else if (convData && convData.channel === "line_oa" && convData.external_id) {
          const lineUserId = convData.external_id;

          // ตรวจสอบและระบุใช้งาน Access Token สำหรับ LINE API
          let accessToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN");
          if (!accessToken && userId) {
            const { data: integ } = await admin
              .from("integrations")
              .select("config")
              .eq("user_id", userId)
              .eq("provider", "line_oa")
              .maybeSingle();

            if (integ?.config) {
              accessToken = (integ.config as any)?.access_token || accessToken;
            }
          }

          if (accessToken) {
            console.log(`Pushing summary message to LINE user: ${lineUserId}`);

            // ยิงเรียก API ย่อยส่งข้อความออกไปยัง LINE ของผู้ใช้งานจริง
            const lineRes = await fetch("https://api.line.me/v2/bot/message/push", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${accessToken}`,
              },
              body: JSON.stringify({
                to: lineUserId,
                messages: [
                  {
                    type: "text",
                    text: summaryText,
                  },
                ],
              }),
            });

            if (!lineRes.ok) {
              const errText = await lineRes.text();
              console.error(`LINE Push API error (status ${lineRes.status}):`, errText);
            } else {
              console.log("Successfully sent LINE push message to customer.");
            }
          } else {
            console.warn("LINE Channel Access Token not found; skipped sending push notification.");
          }
        }
      } catch (lineErr) {
        console.error("Error occurred while pushing message to LINE:", lineErr);
      }
    }

    // ส่งคืนข้อมูล Response ยืนยันกระบวนการทำงานเสร็จสิ้นสมบูรณ์
    return new Response(JSON.stringify({ success: true, conversationId }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    console.error("voice-call-webhook error:", e);
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
