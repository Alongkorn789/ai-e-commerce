import { useEffect, useState, useRef } from "react";
import { useTranslation } from "react-i18next";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Bot, User, Send, Flame, Sparkles, Loader2, Trash2, Mic, MicOff } from "lucide-react";
import { toast } from "sonner";
import { useSpeechToText } from "@/hooks/use-speech-to-text";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

export default function LiveChat() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const [convs, setConvs] = useState<any[]>([]);
  const [active, setActive] = useState<any>(null);
  const [msgs, setMsgs] = useState<any[]>([]);
  const [draft, setDraft] = useState("");
  const draftRef = useRef("");

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    if (!user) return;
    supabase.from("conversations").select("*").order("last_message_at", { ascending: false }).then(({ data }) => {
      setConvs(data || []);
      setActive(data?.[0] || null);
    });
  }, [user]);

  useEffect(() => {
    if (!active) return;
    supabase.from("messages").select("*").eq("conversation_id", active.id).order("created_at", { ascending: true }).then(({ data }) => setMsgs(data || []));
    const ch = supabase.channel(`conv-${active.id}`).on("postgres_changes", { event: "INSERT", schema: "public", table: "messages", filter: `conversation_id=eq.${active.id}` }, (p) => setMsgs((m) => [...m, p.new])).subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [active]);

  const send = async (overrideText?: string) => {
    const text = (overrideText || draftRef.current).trim();
    if (!user || !active || !text) return;
    
    // Save to DB locally
    await supabase.from("messages").insert({ conversation_id: active.id, user_id: user.id, sender: "human", content: text });
    await supabase.from("conversations").update({ last_message: text, last_message_at: new Date().toISOString() }).eq("id", active.id);
    
    // Send push message to LINE if it is a LINE conversation
    if (active.channel === "line_oa" && active.external_id) {
      try {
        const { error } = await supabase.functions.invoke("send-line-push", {
          body: {
            to: active.external_id,
            message: text,
            ownerId: user.id,
          },
        });
        if (error) {
          console.error("Error invoking send-line-push:", error);
          toast.error("ส่งข้อความเข้า LINE OA ไม่สำเร็จ");
        }
      } catch (err) {
        console.error("Exception invoking send-line-push:", err);
      }
    }

    setDraft("");
  };

  const { isListening, toggleListening, isSupported } = useSpeechToText({
    onResult: (text) => {
      setDraft((prev) => prev + text);
    },
    onEnd: () => {
      if (draftRef.current.trim()) {
        send();
      }
    },
  });

  // Agent Assist states
  const [isAskAIOpen, setIsAskAIOpen] = useState(false);
  const [aiPromptInput, setAiPromptInput] = useState("");
  const [aiResponse, setAiResponse] = useState("");
  const [isAiThinking, setIsAiThinking] = useState(false);

  const handleAskAI = async () => {
    if (!active || !aiPromptInput.trim()) return;
    setIsAiThinking(true);
    setAiResponse("");
    try {
      const { data, error } = await supabase.functions.invoke("agent-assist", {
        body: {
          conversationId: active.id,
          adminPrompt: aiPromptInput.trim(),
        },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      setAiResponse(data?.reply || "ไม่สามารถหาคำตอบได้");
    } catch (e: any) {
      toast.error(e.message || "เกิดข้อผิดพลาดในการดึงข้อมูลจาก AI");
    } finally {
      setIsAiThinking(false);
    }
  };

  const handleUseAIResponse = () => {
    setDraft(aiResponse);
    setIsAskAIOpen(false);
    setAiPromptInput("");
    setAiResponse("");
  };

  const removeConv = async (id: string) => {
    if (!confirm("ลบบทสนทนานี้?")) return;
    await supabase.from("messages").delete().eq("conversation_id", id);
    await supabase.from("conversations").delete().eq("id", id);
    setConvs((cs) => cs.filter((c) => c.id !== id));
    if (active?.id === id) setActive(null);
    toast.success("ลบแล้ว");
  };

  const toggleChatStatus = async () => {
    if (!active) return;
    const newStatus = active.status === "human_takeover" ? "active" : "human_takeover";
    const { error } = await supabase
      .from("conversations")
      .update({ status: newStatus })
      .eq("id", active.id);
    if (error) {
      toast.error("ไม่สามารถเปลี่ยนสถานะได้: " + error.message);
      return;
    }
    setActive((prev: any) => ({ ...prev, status: newStatus }));
    setConvs((prevConvs) =>
      prevConvs.map((c) => (c.id === active.id ? { ...c, status: newStatus } : c))
    );
    toast.success(newStatus === "human_takeover" ? "เข้ารับช่วงต่อแชตแล้ว" : "คืนสิทธิ์ให้ AI ตอบแล้ว");
  };

  return (
    <div className="animate-fade-in">
      <div className="mb-4 flex items-center gap-3">
        <h1 className="font-display text-2xl md:text-3xl font-bold">{t("dash.livechat")}</h1>
        {active && (
          <Button size="sm" variant="ghost" className="md:hidden ml-auto" onClick={() => setActive(null)}>
            ← Back
          </Button>
        )}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-12 gap-4 h-[calc(100vh-180px)]">
        <Card className={`md:col-span-4 bg-gradient-card border-border/50 overflow-y-auto ${active ? "hidden md:block" : "block"}`}>
          {convs.map((c) => (
            <div key={c.id} className={`group relative w-full border-b border-border/40 transition hover:bg-card/50 ${active?.id === c.id ? "bg-card/70" : ""}`}>
              <button onClick={() => setActive(c)} className="w-full text-left p-4 pr-10">
                <div className="flex items-center justify-between mb-1">
                  <div className="font-semibold text-sm">{c.customer_name}</div>
                  {c.lead_tag === "hot" && <Badge variant="outline" className="border-destructive/40 text-destructive"><Flame className="h-3 w-3 mr-1" />Hot</Badge>}
                  {c.lead_tag === "warm" && <Badge variant="outline" className="border-warning/40 text-warning">Warm</Badge>}
                </div>
                <div className="text-xs text-muted-foreground truncate">{c.last_message}</div>
                <div className="text-[10px] text-muted-foreground mt-1 uppercase">{c.channel} · {c.status}</div>
              </button>
              <button
                onClick={(e) => { e.stopPropagation(); removeConv(c.id); }}
                className="absolute top-3 right-2 p-1.5 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 opacity-0 group-hover:opacity-100 transition"
                aria-label="ลบบทสนทนา"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
        </Card>

        <Card className={`md:col-span-8 bg-gradient-card border-border/50 flex flex-col h-full min-h-0 ${active ? "flex" : "hidden md:flex"}`}>
          {active ? (
            <>
              <div className="p-4 border-b border-border/40 flex items-center justify-between shrink-0">
                <div>
                  <div className="font-semibold">{active.customer_name}</div>
                  <div className="text-xs text-muted-foreground uppercase">{active.channel}</div>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" onClick={() => setIsAskAIOpen(true)}>
                    <Sparkles className="h-4 w-4 mr-2" /> Ask AI
                  </Button>
                  <Button
                    size="sm"
                    variant={active.status === "human_takeover" ? "default" : "outline"}
                    onClick={toggleChatStatus}
                    className={active.status === "human_takeover" ? "bg-emerald-600 hover:bg-emerald-700 text-white" : ""}
                  >
                    {active.status === "human_takeover" ? (
                      <>
                        <Bot className="h-4 w-4 mr-2" />
                        คืนสิทธิ์ให้ AI
                      </>
                    ) : (
                      <>
                        <User className="h-4 w-4 mr-2" />
                        Take over
                      </>
                    )}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => removeConv(active.id)} className="text-destructive hover:text-destructive hover:bg-destructive/10">
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-4 space-y-3 min-h-0">
                {msgs.map((m) => {
                  const isCustomer = m.sender === "customer";
                  const isAI = m.sender === "ai";
                  return (
                    <div key={m.id} className={`flex gap-2 ${isCustomer ? "justify-start" : "justify-end"}`}>
                      {isCustomer && <div className="h-8 w-8 rounded-full bg-muted grid place-items-center shrink-0"><User className="h-4 w-4" /></div>}
                      <div className={`max-w-[70%] px-4 py-2 rounded-2xl text-sm ${isCustomer ? "bg-muted" : isAI ? "bg-gradient-primary text-primary-foreground" : "bg-secondary text-secondary-foreground"}`}>
                        {isAI && <div className="text-[10px] opacity-80 flex items-center gap-1 mb-1"><Bot className="h-3 w-3" />AI</div>}
                        {m.content}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="p-4 border-t border-border/40 flex gap-2 shrink-0">
                {isSupported && (
                  <Button
                    onClick={toggleListening}
                    variant={isListening ? "destructive" : "outline"}
                    className={`shrink-0 ${isListening ? "animate-pulse" : ""}`}
                    title={isListening ? "กำลังฟัง..." : "เริ่มพูด"}
                  >
                    {isListening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                  </Button>
                )}
                <Input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={t("dash.typeMessage")} onKeyDown={(e) => e.key === "Enter" && send()} />
                <Button onClick={() => send()} className="bg-gradient-primary"><Send className="h-4 w-4" /></Button>
              </div>
            </>
          ) : <div className="grid place-items-center flex-1 text-muted-foreground">Select a conversation</div>}
        </Card>
      </div>

      <Dialog open={isAskAIOpen} onOpenChange={(open) => {
        setIsAskAIOpen(open);
        if (!open) {
          setAiPromptInput("");
          setAiResponse("");
        }
      }}>
        <DialogContent className="sm:max-w-[600px] bg-background border-border/50">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Sparkles className="h-5 w-5 text-indigo-500" />
              Agent Assist (ผู้ช่วย AI)
            </DialogTitle>
            <DialogDescription className="sr-only">
              เครื่องมือช่วยเหลือแอดมินในการดึงข้อมูลเชิงลึกและร่างข้อความตอบกลับ
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <label htmlFor="ai-prompt" className="text-sm font-medium text-muted-foreground">
                คำสั่งหรือคำถามสำหรับ AI (เช่น "สรุปประวัติการสั่งซื้อ" หรือ "ร่างคำตอบขอโทษลูกค้า")
              </label>
              <Textarea
                id="ai-prompt"
                placeholder="พิมพ์คำสั่งที่ต้องการให้ผู้ช่วย AI ตรวจสอบหรือร่างคำตอบ..."
                value={aiPromptInput}
                onChange={(e) => setAiPromptInput(e.target.value)}
                className="min-h-[100px] resize-none"
              />
            </div>

            {isAiThinking && (
              <div className="flex flex-col items-center justify-center py-6 gap-2 text-muted-foreground">
                <Loader2 className="h-8 w-8 animate-spin text-primary" />
                <span className="text-xs">กำลังวิเคราะห์ข้อมูลของร้านค้าและประมวลผลคำตอบ...</span>
              </div>
            )}

            {!isAiThinking && aiResponse && (
              <div className="space-y-2">
                <label className="text-sm font-medium text-muted-foreground">ผลลัพธ์จาก AI:</label>
                <div className="p-4 bg-muted/50 border border-border/50 rounded-lg text-sm max-h-[250px] overflow-y-auto whitespace-pre-wrap">
                  {aiResponse}
                </div>
              </div>
            )}
          </div>
          <DialogFooter className="flex justify-between items-center sm:justify-between gap-2">
            <Button
              variant="ghost"
              onClick={() => {
                setIsAskAIOpen(false);
                setAiPromptInput("");
                setAiResponse("");
              }}
            >
              ยกเลิก
            </Button>
            <div className="flex gap-2">
              <Button
                onClick={handleAskAI}
                disabled={isAiThinking || !aiPromptInput.trim()}
                className="bg-secondary text-secondary-foreground hover:bg-secondary/80"
              >
                ส่งคำถาม
              </Button>
              {aiResponse && !isAiThinking && (
                <Button onClick={handleUseAIResponse} className="bg-gradient-primary">
                  นำไปใช้ (Use this)
                </Button>
              )}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
