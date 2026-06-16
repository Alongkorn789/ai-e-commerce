import { create } from "zustand";

export interface LogItem {
  id: string;
  timestamp: string;
  table: string;
  eventType: "INSERT" | "UPDATE" | "DELETE";
  data: any;
}

interface DatabaseMonitorState {
  activeConversation: any | null;
  conversationsList: any[];
  logs: LogItem[];
  stats: {
    total: number;
    inserts: number;
    updates: number;
    deletes: number;
  };
  isAutoSwitch: boolean;
  isListening: boolean;
  
  setActiveConversation: (conv: any) => void;
  setConversationsList: (list: any[]) => void;
  addLogAndUpdateStats: (logItem: LogItem) => void;
  clearLogs: () => void;
  setIsAutoSwitch: (val: boolean) => void;
  setIsListening: (val: boolean) => void;
}

export const useDatabaseMonitorStore = create<DatabaseMonitorState>((set) => ({
  activeConversation: null,
  conversationsList: [],
  logs: [],
  stats: {
    total: 0,
    inserts: 0,
    updates: 0,
    deletes: 0,
  },
  isAutoSwitch: true,
  isListening: true,

  setActiveConversation: (conv) => set({ activeConversation: conv }),
  
  setConversationsList: (list) => set({ conversationsList: list }),
  
  addLogAndUpdateStats: (logItem) =>
    set((state) => {
      const newLogs = [logItem, ...state.logs].slice(0, 150);
      const { eventType } = logItem;
      return {
        logs: newLogs,
        stats: {
          total: state.stats.total + 1,
          inserts: state.stats.inserts + (eventType === "INSERT" ? 1 : 0),
          updates: state.stats.updates + (eventType === "UPDATE" ? 1 : 0),
          deletes: state.stats.deletes + (eventType === "DELETE" ? 1 : 0),
        },
      };
    }),
    
  clearLogs: () =>
    set({
      logs: [],
      stats: { total: 0, inserts: 0, updates: 0, deletes: 0 },
    }),
    
  setIsAutoSwitch: (val) => set({ isAutoSwitch: val }),
  
  setIsListening: (val) => set({ isListening: val }),
}));
