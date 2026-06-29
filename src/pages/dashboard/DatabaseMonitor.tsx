import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Database,
  Activity,
  User,
  Trash2,
  Smartphone,
  Globe,
  ChevronDown,
  ChevronUp,
  Terminal as TerminalIcon,
  Play,
  Pause,
  AlertCircle,
  PhoneCall,
} from "lucide-react";
import { toast } from "sonner";
import { useDatabaseMonitorStore, LogItem } from "@/store/databaseMonitorStore";

export default function DatabaseMonitor() {
  const { user } = useAuth();
  
  // Zustand Store hooks
  const {
    activeConversation,
    conversationsList,
    logs,
    stats,
    isAutoSwitch,
    isListening,
    setActiveConversation,
    setConversationsList,
    addLogAndUpdateStats,
    clearLogs,
    setIsAutoSwitch,
    setIsListening,
  } = useDatabaseMonitorStore();

  // Expanded log ID (keeps local, since collapsing/expanding is UI-specific and transient)
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null);

  // Initialize: Load conversations list and set default focus if not set
  useEffect(() => {
    if (!user) return;
    
    // Fetch conversations list
    supabase
      .from("conversations")
      .select("*")
      .order("last_message_at", { ascending: false })
      .then(({ data }) => {
        const list = data || [];
        setConversationsList(list);
        
        // Default active to the latest active conversation if none is focused
        const currentStore = useDatabaseMonitorStore.getState();
        if (!currentStore.activeConversation && list.length > 0) {
          setActiveConversation(list[0]);
        }
      });
  }, [user, setActiveConversation, setConversationsList]);

  // Real-time Database subscription
  useEffect(() => {
    if (!user) return;

    const handlePayload = async (payload: any) => {
      // Fetch current configuration directly from store to avoid stale closures
      const currentStore = useDatabaseMonitorStore.getState();
      if (!currentStore.isListening) return;

      const { table, eventType, new: newData, old: oldData } = payload;
      const activeConv = currentStore.activeConversation;
      
      const isCustomerRelated = ["conversations", "messages", "orders", "outbound_calls"].includes(table);
      let targetConvId: string | null = null;
      let eventTimestamp: string | null = null;

      // Determine Target Conversation ID and Timestamp for the incoming change
      if (isCustomerRelated) {
        if (table === "conversations") {
          const row = eventType === "DELETE" ? oldData : newData;
          targetConvId = row.id;
          eventTimestamp = row.last_message_at || row.created_at;
        } else if (table === "messages") {
          const row = eventType === "DELETE" ? oldData : newData;
          targetConvId = row.conversation_id;
          eventTimestamp = row.created_at;
        } else if (table === "outbound_calls") {
          const row = eventType === "DELETE" ? oldData : newData;
          targetConvId = row.conversation_id;
          eventTimestamp = row.created_at;
        } else if (table === "orders") {
          const row = eventType === "DELETE" ? oldData : newData;
          eventTimestamp = row.created_at;
          const customerName = row.customer_name;

          if (customerName) {
            // Find matched conversation by customer name to get conversation id
            const { data: matchedConv } = await supabase
              .from("conversations")
              .select("id")
              .ilike("customer_name", customerName)
              .maybeSingle();
            if (matchedConv) {
              targetConvId = matchedConv.id;
            }
          }
        }
      }

      // Check Auto-Switch Logic
      let finalActiveConv = activeConv;
      if (isCustomerRelated && targetConvId && eventTimestamp && currentStore.isAutoSwitch) {
        const currentActiveTime = activeConv ? (activeConv.last_message_at || activeConv.created_at) : null;
        const isNewer = !currentActiveTime || new Date(eventTimestamp) > new Date(currentActiveTime);
        const isDifferent = !activeConv || activeConv.id !== targetConvId;

        if (isDifferent && isNewer) {
          // Switch active customer
          const { data: updatedConv } = await supabase
            .from("conversations")
            .select("*")
            .eq("id", targetConvId)
            .maybeSingle();

          if (updatedConv) {
            finalActiveConv = updatedConv;
            currentStore.setActiveConversation(updatedConv);
            
            // Add new conversation to the options list if not already present
            const currentList = currentStore.conversationsList;
            if (currentList.some((c) => c.id === updatedConv.id)) {
              currentStore.setConversationsList(currentList.map((c) => (c.id === updatedConv.id ? updatedConv : c)));
            } else {
              currentStore.setConversationsList([updatedConv, ...currentList]);
            }

            toast.info(`Auto-switched database focus to customer: ${updatedConv.customer_name}`);
          }
        }
      }

      // Filter and log rules
      let shouldLog = false;
      if (!isCustomerRelated) {
        shouldLog = true;
      } else if (finalActiveConv) {
        if (table === "conversations" && targetConvId === finalActiveConv.id) {
          shouldLog = true;
        } else if (table === "messages" && targetConvId === finalActiveConv.id) {
          shouldLog = true;
        } else if (table === "outbound_calls" && targetConvId === finalActiveConv.id) {
          shouldLog = true;
        } else if (table === "orders") {
          const eventCustomerName = eventType === "DELETE" ? oldData.customer_name : newData.customer_name;
          if (eventCustomerName && eventCustomerName.toLowerCase() === finalActiveConv.customer_name?.toLowerCase()) {
            shouldLog = true;
          }
        }
      }

      // Update conversations list state globally if conversations table changed
      if (table === "conversations") {
        const currentList = currentStore.conversationsList;
        if (eventType === "INSERT") {
          if (!currentList.some((c) => c.id === newData.id)) {
            currentStore.setConversationsList([newData, ...currentList]);
          }
        } else if (eventType === "UPDATE") {
          currentStore.setConversationsList(currentList.map((c) => (c.id === newData.id ? newData : c)));
          if (finalActiveConv && finalActiveConv.id === newData.id) {
            currentStore.setActiveConversation(newData);
          }
        } else if (eventType === "DELETE") {
          currentStore.setConversationsList(currentList.filter((c) => c.id !== oldData.id));
          if (finalActiveConv && finalActiveConv.id === oldData.id) {
            currentStore.setActiveConversation(null);
          }
        }
      }

      // Append Log
      if (shouldLog) {
        const logItem: LogItem = {
          id: `${table}-${eventType}-${Date.now()}-${Math.random()}`,
          timestamp: new Date().toISOString(),
          table,
          eventType,
          data: eventType === "DELETE" ? oldData : newData,
        };

        currentStore.addLogAndUpdateStats(logItem);
      }
    };

    // Subscriptions setup with unique channels to avoid overlap
    const channel = supabase.channel(`db-monitor-${user.id}-${Date.now()}`);

    const tables = [
      "conversations",
      "messages",
      "integrations",
      "products",
      "orders",
      "training_documents",
      "profiles",
      "bot_features",
      "notifications",
      "outbound_calls",
    ];

    tables.forEach((t) => {
      channel.on("postgres_changes", { event: "*", schema: "public", table: t }, handlePayload);
    });

    channel.subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [user]);

  // Handlers
  const handleSelectCustomer = (id: string) => {
    const matched = conversationsList.find((c) => c.id === id);
    if (matched) {
      setActiveConversation(matched);
      toast.success(`Focused database monitor on ${matched.customer_name}`);
    }
  };

  const getEventBadge = (type: "INSERT" | "UPDATE" | "DELETE") => {
    switch (type) {
      case "INSERT":
        return <Badge className="bg-emerald-950/60 border border-emerald-800 text-emerald-400 font-mono">INSERT</Badge>;
      case "UPDATE":
        return <Badge className="bg-amber-950/60 border border-amber-800 text-amber-400 font-mono">UPDATE</Badge>;
      case "DELETE":
        return <Badge className="bg-rose-950/60 border border-rose-800 text-rose-400 font-mono">DELETE</Badge>;
    }
  };

  const getTableIcon = (table: string) => {
    switch (table) {
      case "messages":
      case "conversations":
        return <User className="h-3.5 w-3.5 text-blue-400" />;
      case "products":
      case "orders":
        return <Database className="h-3.5 w-3.5 text-indigo-400" />;
      case "outbound_calls":
        return <PhoneCall className="h-3.5 w-3.5 text-green-400" />;
      default:
        return <Activity className="h-3.5 w-3.5 text-purple-400" />;
    }
  };

  const formatLogSummary = (log: LogItem): React.ReactNode => {
    const d = log.data;
    if (!d) return "(Empty Payload)";

    switch (log.table) {
      case "messages": {
        const formatSender = (sender: string) => {
          switch (sender) {
            case "customer":
              return "👤 ลูกค้า";
            case "ai":
              return "🤖 บอท";
            case "human":
              return "👨🏻‍💻 แอดมิน";
            default:
              return sender;
          }
        };
        return (
          <span>
            {formatSender(d.sender)}: "{d.content}"
          </span>
        );
      }
      case "conversations":
        return `ลูกค้า: ${d.customer_name} | ล่าสุด: "${d.last_message?.slice(0, 40)}" | ช่องทาง: ${d.channel || "-"}`;
      case "outbound_calls":
        return `📞 โทรออก (Voice AI): สถานะ ${d.status} | สรุป: ${d.summary ? d.summary.slice(0, 50) + "..." : "กำลังดำเนินการ..."}`;
      case "orders":
        return `ออเดอร์: ${d.product_name} | ราคา: ฿${d.amount} | สถานะ: ${d.status || "รอดำเนินการ"}`;
      case "products":
        return `สินค้า: ${d.name} | ราคา: ฿${d.price} | สต็อกคงเหลือ: ${d.stock}`;
      case "training_documents":
        return `คู่มือร้าน: "${d.title}" | ประเภท: ${d.doc_type}`;
      case "notifications":
        return `แจ้งเตือน: "${d.content || d.title || "ใหม่"}"`;
      case "bot_features":
        return `สิทธิ์ฟีเจอร์: ${d.feature_key} = ${d.enabled ? "เปิด" : "ปิด"}`;
      case "profiles":
        return `โปรไฟล์ร้านค้า: ${d.company_name} | บอท: ${d.bot_enabled ? "เปิด" : "ปิด"}`;
      case "integrations":
        return `การเชื่อมต่อ LINE OA: ${d.status ? "สำเร็จ" : "ปิดใช้งาน"}`;
      default:
        return JSON.stringify(d).slice(0, 80);
    }
  };

  return (
    <div className="animate-fade-in space-y-6">
      {/* Page Header */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl md:text-3xl font-bold flex items-center gap-3">
            <Database className="h-8 w-8 text-primary shadow-glow animate-pulse" />
            Real-time Database Monitor
          </h1>
          <p className="text-muted-foreground text-sm mt-1">
            ดักฟังการเปลี่ยนแปลงของฐานข้อมูล (Supabase Webhook Replication) และวิเคราะห์เหตุการณ์แบบสด ๆ
          </p>
        </div>

        {/* Action Controls */}
        <div className="flex items-center gap-3 self-start md:self-auto">
          <Button
            variant={isListening ? "default" : "secondary"}
            className={isListening ? "bg-emerald-600 hover:bg-emerald-700 text-white" : ""}
            onClick={() => {
              setIsListening(!isListening);
              toast.info(isListening ? "Paused database listener" : "Resumed database listener");
            }}
          >
            {isListening ? (
              <>
                <Play className="h-4 w-4 mr-2 fill-current" /> Listening
              </>
            ) : (
              <>
                <Pause className="h-4 w-4 mr-2" /> Paused
              </>
            )}
          </Button>

          <Button variant="outline" onClick={clearLogs} className="border-border/50 hover:bg-destructive/10 hover:text-destructive">
            <Trash2 className="h-4 w-4 mr-2" /> Clear screen
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Panel: Focused Customer Metadata */}
        <div className="lg:col-span-4 space-y-6">
          <Card className="bg-gradient-card border-border/50 shadow-glow">
            <CardHeader className="pb-4">
              <CardTitle className="text-lg flex items-center gap-2">
                <User className="h-5 w-5 text-primary" />
                Focused Customer Context
              </CardTitle>
              <CardDescription>
                แสดงสรุปความเคลื่อนไหวของข้อมูลผู้ใช้ที่ระบบกำลังจับตามอง
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Customer Selector */}
              <div className="space-y-2">
                <label className="text-xs font-semibold text-muted-foreground">สลับกล้องดักฟังไปที่ลูกค้า:</label>
                <Select
                  value={activeConversation?.id || ""}
                  onValueChange={handleSelectCustomer}
                >
                  <SelectTrigger className="w-full bg-background border-border/50">
                    <SelectValue placeholder="เลือกแชตดักฟัง..." />
                  </SelectTrigger>
                  <SelectContent>
                    {Array.from(new Map(conversationsList.map((c) => [c.id, c])).values()).map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.customer_name} ({c.channel === "line_oa" ? "LINE" : "Web"})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Focus Info Card */}
              {activeConversation ? (
                <div className="p-4 bg-muted/30 border border-border/40 rounded-xl space-y-3 relative overflow-hidden">
                  <div className="flex justify-between items-start">
                    <div>
                      <h3 className="font-bold text-base text-foreground">{activeConversation.customer_name}</h3>
                      <div className="flex items-center gap-2 mt-1">
                        {activeConversation.channel === "line_oa" ? (
                          <Badge variant="secondary" className="flex items-center gap-1 text-[10px] bg-emerald-950/40 text-emerald-400 border-emerald-800">
                            <Smartphone className="h-3 w-3" /> LINE OA
                          </Badge>
                        ) : (
                          <Badge variant="secondary" className="flex items-center gap-1 text-[10px] bg-blue-950/40 text-blue-400 border-blue-800">
                            <Globe className="h-3 w-3" /> Web Widget
                          </Badge>
                        )}
                        <Badge className={`text-[10px] uppercase font-mono ${activeConversation.status === "human_takeover" ? "bg-amber-950 text-amber-400 border border-amber-800" : "bg-emerald-950 text-emerald-400 border border-emerald-800"}`}>
                          {activeConversation.status || "active"}
                        </Badge>
                      </div>
                    </div>
                  </div>

                  <div className="border-t border-border/40 pt-3 space-y-2 text-xs">
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Conversation ID:</span>
                      <span className="font-mono text-foreground/80 truncate max-w-[150px]">{activeConversation.id}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">ข้อความล่าสุด:</span>
                      <span className="text-foreground/80 font-medium truncate max-w-[170px]">{activeConversation.last_message || "-"}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">อัปเดตเมื่อ:</span>
                      <span className="text-foreground/80">{activeConversation.last_message_at ? new Date(activeConversation.last_message_at).toLocaleTimeString() : "-"}</span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="text-center py-6 text-muted-foreground text-sm flex flex-col items-center gap-2">
                  <AlertCircle className="h-8 w-8 text-amber-500" />
                  ไม่มีลูกค้าที่โฟกัสในขณะนี้
                </div>
              )}

              {/* Auto Switch Control */}
              <div className="flex items-center justify-between pt-2 border-t border-border/30">
                <div className="space-y-0.5">
                  <label className="text-sm font-semibold text-foreground">Auto-Switch Focus</label>
                  <p className="text-xs text-muted-foreground">
                    สลับกล้องอัตโนมัติเมื่อลูกค้าคนอื่นมีความเคลื่อนไหวที่ใหม่กว่า
                  </p>
                </div>
                <Switch
                  checked={isAutoSwitch}
                  onCheckedChange={(val) => {
                    setIsAutoSwitch(val);
                    toast.success(val ? "Enabled auto-switching focus" : "Disabled auto-switching focus");
                  }}
                />
              </div>
            </CardContent>
          </Card>

          {/* Statistics Card */}
          <Card className="bg-gradient-card border-border/50">
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Activity className="h-4.5 w-4.5 text-primary" />
                Live Stats (Session)
              </CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-2 gap-3 font-mono text-xs">
              <div className="p-3 bg-muted/20 border border-border/30 rounded-lg">
                <div className="text-muted-foreground mb-1">TOTAL EVENTS</div>
                <div className="text-lg font-bold text-foreground">{stats.total}</div>
              </div>
              <div className="p-3 bg-emerald-950/20 border border-emerald-900/30 rounded-lg">
                <div className="text-emerald-400/70 mb-1">INSERTS</div>
                <div className="text-lg font-bold text-emerald-400">{stats.inserts}</div>
              </div>
              <div className="p-3 bg-amber-950/20 border border-amber-900/30 rounded-lg">
                <div className="text-amber-400/70 mb-1">UPDATES</div>
                <div className="text-lg font-bold text-amber-400">{stats.updates}</div>
              </div>
              <div className="p-3 bg-rose-950/20 border border-rose-900/30 rounded-lg">
                <div className="text-rose-400/70 mb-1">DELETES</div>
                <div className="text-lg font-bold text-rose-400">{stats.deletes}</div>
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Right Panel: Live Log Screen Terminal */}
        <div className="lg:col-span-8">
          <Card className="bg-black/95 text-slate-100 border-zinc-800 shadow-2xl font-mono overflow-hidden flex flex-col h-[650px] rounded-2xl">
            {/* Terminal Header */}
            <div className="bg-zinc-900 border-b border-zinc-800 px-4 py-3 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2">
                <span className="w-3 h-3 rounded-full bg-rose-500 inline-block"></span>
                <span className="w-3 h-3 rounded-full bg-amber-500 inline-block"></span>
                <span className="w-3 h-3 rounded-full bg-emerald-500 inline-block"></span>
                <span className="text-zinc-400 text-xs ml-2 flex items-center gap-1.5 font-sans">
                  <TerminalIcon className="h-3.5 w-3.5" />
                  supabase_live_stream.log
                </span>
              </div>

              <div className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full inline-block animate-ping ${isListening ? "bg-emerald-400" : "bg-zinc-600"}`}></span>
                <span className="text-zinc-500 text-[10px] font-sans">
                  {isListening ? "STREAMING" : "PAUSED"}
                </span>
              </div>
            </div>

            {/* Terminal Console Logs */}
            <div className="flex-1 overflow-y-auto p-4 space-y-2.5 min-h-0 text-[13px] leading-relaxed scrollbar-thin scrollbar-thumb-zinc-800">
              {logs.length === 0 ? (
                <div className="flex flex-col items-center justify-center h-full text-zinc-500 gap-2 font-sans py-12">
                  <TerminalIcon className="h-12 w-12 text-zinc-700 animate-pulse" />
                  <span>Waiting for mutations in database...</span>
                  <span className="text-xs text-zinc-600">แก้ไขข้อมูลลูกค้า แอดมิน แชต สินค้า หรือคู่มือ เพื่อดูเหตุการณ์ที่นี่</span>
                </div>
              ) : (
                logs.map((log) => {
                  const isExpanded = expandedLogId === log.id;
                  return (
                    <div
                      key={log.id}
                      className="border-b border-zinc-900/60 pb-2.5 transition hover:bg-zinc-900/40 rounded px-2"
                    >
                      <div className="flex items-start md:items-center justify-between gap-2 cursor-pointer flex-wrap" onClick={() => setExpandedLogId(isExpanded ? null : log.id)}>
                        <div className="flex items-center gap-2.5 flex-wrap">
                          <span className="text-zinc-500">[{new Date(log.timestamp).toLocaleTimeString()}]</span>
                          <span className="flex items-center gap-1 bg-zinc-800/80 px-2 py-0.5 rounded text-xs border border-zinc-700 text-zinc-300">
                            {getTableIcon(log.table)}
                            {log.table}
                          </span>
                          {getEventBadge(log.eventType)}
                          <div className="text-zinc-300 flex-1 min-w-[280px]">
                            {formatLogSummary(log)}
                          </div>
                        </div>
                        <div className="text-zinc-500 hover:text-zinc-200">
                          {isExpanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                        </div>
                      </div>

                      {/* Collapsible JSON payload */}
                      {isExpanded && (
                        <div className="mt-3 p-3 bg-zinc-950 border border-zinc-800 rounded-lg text-xs overflow-x-auto text-emerald-400/90 leading-normal max-h-[300px]">
                          <pre>{JSON.stringify(log.data, null, 2)}</pre>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
