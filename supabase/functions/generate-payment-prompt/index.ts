import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  // ตรวจสอบความปลอดภัย (CORS Preflight requests) ด้วย OPTIONS เมธอด
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // -------------------------------------------------------------
    // 1. รับข้อมูล Request Payload (รหัสแชต, ที่อยู่จัดส่ง, เบอร์โทรศัพท์)
    // -------------------------------------------------------------
    const { conversationId, shippingAddress, phoneNumber } = await req.json();

    if (!conversationId || !shippingAddress) {
      return new Response(JSON.stringify({ error: "Missing conversationId or shippingAddress" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    // โหลดตัวแปรสภาพแวดล้อม Supabase และสร้างบิลด้วย Service Role Key
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE);

    // -------------------------------------------------------------
    // 2. ดึงข้อมูลรายละเอียดการสนทนา (รหัสเจ้าของร้าน, LINE ID ลูกค้า, ชื่อลูกค้า, ช่องทางแชต)
    // -------------------------------------------------------------
    const { data: conv, error: convError } = await admin
      .from("conversations")
      .select("user_id, external_id, customer_name, channel")
      .eq("id", conversationId)
      .maybeSingle();

    if (convError || !conv) {
      console.error("Failed to fetch conversation:", convError);
      return new Response(JSON.stringify({ error: "Conversation not found", details: convError }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const userId = conv.user_id;
    const externalId = conv.external_id; // LINE User ID
    const customerName = conv.customer_name;
    const conversationChannel = conv.channel;

    // เตรียมตัวแปรสำหรับออกบิลยอดชำระเงิน
    let total_price = 0;
    let orderNumber = "";
    let captionText = "";


    // -------------------------------------------------------------
    // 3. แยกลอจิกการทำงาน 2 ทาง (Chat Checkout vs Voice Outbound Call)
    // -------------------------------------------------------------
    // ✅ ทางที่ 1: ตรวจเช็คว่ามีออเดอร์ค้างจากช่องแชต (CHECKOUT) ที่มีสถานะรอที่อยู่ (pending_address) หรือไม่

    const { data: pendingOrder } = await admin
      .from("orders")
      .select("*")
      .eq("user_id", userId)
      .eq("status", "pending_address")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (pendingOrder) {
      // 📌 เคส Chat (CHECKOUT): หากมีออเดอร์ที่สร้างพักไว้ ให้อัปเดตที่อยู่จัดส่งและเปลี่ยนสถานะเป็นรอจ่ายเงิน (pending_payment)
      total_price = Number(pendingOrder.amount);
      orderNumber = pendingOrder.order_number;

      const { error: updateErr } = await admin.from("orders").update({
        shipping_address: shippingAddress,
        phone_number: phoneNumber || pendingOrder.phone_number,
        status: "pending_payment"
      }).eq("id", pendingOrder.id);

      if (updateErr) throw updateErr;

    } else {
      // 📌 เคส Voice (OUTBOUND_CALL): หากไม่มีออเดอร์ค้างในแชต ให้ดึงข้อมูลสินค้าที่วิเคราะห์จากการคุยสายโทรศัพท์ล่าสุด
      const { data: latestCall, error: callError } = await admin
        .from("outbound_calls")
        .select("extracted_data")
        .eq("conversation_id", conversationId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (callError || !latestCall || !latestCall.extracted_data?.item_name) {
        console.error("No pending order and no outbound call data found.");
        return new Response(JSON.stringify({ error: "ไม่พบข้อมูลสินค้าที่รอการชำระเงิน" }), { status: 404, headers: corsHeaders });
      }

      const itemName = latestCall.extracted_data.item_name;
      const quantity = parseInt(latestCall.extracted_data.quantity, 10) || 1;

      // ค้นหาราคาสินค้าในคลังสินค้า (products) เพื่อคำนวณยอดบิลจริง
      const { data: product } = await admin.from("products").select("price").eq("user_id", userId).ilike("name", itemName).maybeSingle();
      if (!product) {
        return new Response(JSON.stringify({ error: `ไม่พบสินค้า "${itemName}" ในระบบ` }), { status: 400, headers: corsHeaders });
      }

      total_price = Number(product.price) * quantity;
      const randStr = Math.floor(10000 + Math.random() * 90000).toString();
      orderNumber = `#ORD-${randStr}`;

      // บันทึกสร้างออเดอร์ใหม่เข้าฐานข้อมูลด้วยสถานะรอชำระเงิน (pending_payment)
      const { error: insertErr } = await admin.from("orders").insert({
        user_id: userId,
        order_number: orderNumber,
        customer_name: customerName,
        product_name: itemName,
        amount: total_price,
        shipping_address: shippingAddress,
        phone_number: phoneNumber || null,
        status: "pending_payment",
        closed_by_ai: true,
        channel: conversationChannel || "line_oa",
      });

      if (insertErr) throw insertErr;
    }

    // -------------------------------------------------------------
    // 4. สรรค์สร้าง QR Code ชำระเงิน (PromptPay) และเขียนข้อความนำส่งบิล
    // -------------------------------------------------------------
    const qrUrl = `https://promptpay.io/${Deno.env.get("PROMPTPAY_NUMBER") || "0800000000"}/${total_price}.png`;
    captionText = `นี่คือ QR Code สำหรับชำระเงินยอดรวม ${total_price} บาทครับ 📱 \n\nลูกค้าสามารถ 'กดบันทึกรูปภาพนี้' แล้วนำไปเปิดสแกนผ่านแอปธนาคารใดก็ได้เพื่อชำระเงินได้เลยนะครับ \n\nเมื่อโอนเรียบร้อยแล้ว รบกวนส่งสลิปเข้ามาในแชทนี้เพื่อให้ระบบตรวจสอบและตัดสต๊อกได้เลยครับ`;

    // -------------------------------------------------------------
    // 5. ส่งข้อมูลแจ้งบิล (รูปภาพ QR และ คำอธิบายยอดเงิน) กลับไปยังแอป LINE ของลูกค้า
    // -------------------------------------------------------------
    if (conversationChannel === "line_oa" && externalId) {
      let lineAccessToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN");
      if (!lineAccessToken && userId) {
        const { data: integ } = await admin
          .from("integrations")
          .select("config")
          .eq("user_id", userId)
          .eq("provider", "line_oa")
          .maybeSingle();

        if (integ?.config) {
          lineAccessToken = (integ.config as any)?.access_token || lineAccessToken;
        }
      }

      if (lineAccessToken) {
        console.log(`Pushing PromptPay QR to LINE User ID: ${externalId}`);
        try {
          // ยิงเรียก API LINE Message Push เพื่อส่งบิลตรงเข้าแชตลูกค้า
          const lineRes = await fetch("https://api.line.me/v2/bot/message/push", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${lineAccessToken}`,
            },
            body: JSON.stringify({
              to: externalId,
              messages: [
                {
                  type: "image",
                  originalContentUrl: qrUrl,
                  previewImageUrl: qrUrl,
                },
                {
                  type: "text",
                  text: captionText,
                },
              ],
            }),
          });

          if (!lineRes.ok) {
            console.error(`LINE Push API error:`, await lineRes.text());
          }
        } catch (linePushErr) {
          console.error("Error sending LINE push message:", linePushErr);
        }
      }
    }

    // -------------------------------------------------------------
    // 6. บันทึกคำแจ้งยอดส่งบิลนี้ลงประวัติแชตในฐานข้อมูล (messages & conversations)
    // -------------------------------------------------------------
    const { error: msgInsertError } = await admin
      .from("messages")
      .insert({
        conversation_id: conversationId,
        user_id: userId,
        sender: "ai",
        content: captionText,
      });

    if (!msgInsertError) {
      await admin
        .from("conversations")
        .update({
          last_message: captionText,
          last_message_at: new Date().toISOString(),
        })
        .eq("id", conversationId);
    }
    // ส่งคืนข้อมูลการดำเนินการสร้างใบสั่งซื้อสำเร็จกลับไปยังระบบหลังบ้าน
    return new Response(JSON.stringify({ success: true, orderNumber, totalPrice: total_price }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  } catch (e: any) {
    console.error("generate-payment-prompt error:", e);
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});