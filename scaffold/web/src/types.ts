export interface WorkspaceMembership {
  id: string;
  role: 'admin' | 'agent' | string;
}

export interface MeUser {
  sub: string;
  name: string;
  email: string;
  workspaces: WorkspaceMembership[];
}

export type ConversationStatus = 'open' | 'closed';
export type OutboundStatus = 'queued' | 'sent' | 'delivered' | 'failed';

export interface ConversationItem {
  workspace: string;
  contact: string;
  assignee: string | null;
  status: ConversationStatus;
  last_activity_at: string;
  last_message_preview: string | null;
}

export interface ThreadMessage {
  id: string;
  workspace: string;
  contact: string;
  direction: 'inbound' | 'outbound';
  text: string;
  status: OutboundStatus | null;
  client_ref: string | null;
  pigeon_message_id: string | null;
  occurred_at: string;
}

export type WsFrame =
  | {
      seq: number;
      type: 'message.inbound';
      contact: string;
      message_id: string;
      text: string;
      occurred_at: string;
    }
  | {
      seq: number;
      type: 'message.status';
      contact: string;
      client_ref: string;
      status: OutboundStatus;
    }
  | {
      seq: number;
      type: 'conversation.assigned';
      contact: string;
      assignee: string | null;
    }
  | {
      seq: number;
      type: 'conversation.status';
      contact: string;
      status: ConversationStatus;
    };
