import type { ConversationItem, ConversationStatus, MeUser, ThreadMessage } from './types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    const err = new Error(body?.error ?? `Request failed (${res.status})`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return (await res.json()) as T;
}

export async function fetchMe(): Promise<MeUser | null> {
  const res = await fetch('/api/me');
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`GET /api/me failed (${res.status})`);
  return (await res.json()) as MeUser;
}

export async function logout(): Promise<void> {
  await requestJson<{ ok: boolean }>('/auth/logout', { method: 'POST' });
}

export async function fetchConversations(params: {
  workspace: string;
  status: 'all' | ConversationStatus;
  limit?: number;
  offset?: number;
}): Promise<{ conversations: ConversationItem[]; hasMore: boolean; nextOffset: number | null }> {
  const q = new URLSearchParams({
    workspace: params.workspace,
    status: params.status,
    limit: String(params.limit ?? 25),
    offset: String(params.offset ?? 0),
  });
  return requestJson(`/api/conversations?${q.toString()}`);
}

export async function fetchThread(
  workspace: string,
  contact: string,
): Promise<{ conversation: ConversationItem | null; messages: ThreadMessage[] }> {
  const q = new URLSearchParams({ workspace });
  return requestJson(`/api/conversations/${encodeURIComponent(contact)}/messages?${q.toString()}`);
}

export async function claimConversation(workspace: string, contact: string): Promise<{ assignee: string }> {
  const q = new URLSearchParams({ workspace });
  return requestJson(`/api/conversations/${encodeURIComponent(contact)}/claim?${q.toString()}`, {
    method: 'POST',
  });
}

export async function releaseConversation(workspace: string, contact: string): Promise<{ assignee: null }> {
  const q = new URLSearchParams({ workspace });
  return requestJson(`/api/conversations/${encodeURIComponent(contact)}/release?${q.toString()}`, {
    method: 'POST',
  });
}

export async function setConversationStatus(
  workspace: string,
  contact: string,
  status: ConversationStatus,
): Promise<{ status: ConversationStatus }> {
  const q = new URLSearchParams({ workspace });
  return requestJson(`/api/conversations/${encodeURIComponent(contact)}/status?${q.toString()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status }),
  });
}

export async function sendReply(
  workspace: string,
  contact: string,
  text: string,
  client_ref: string,
): Promise<{ client_ref: string; status: string }> {
  const q = new URLSearchParams({ workspace });
  return requestJson(`/api/conversations/${encodeURIComponent(contact)}/reply?${q.toString()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, client_ref }),
  });
}
