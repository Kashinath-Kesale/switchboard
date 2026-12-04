import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  claimConversation,
  fetchConversations,
  fetchMe,
  fetchThread,
  logout,
  releaseConversation,
  sendReply,
  setConversationStatus,
} from './api';
import type { ConversationItem, ConversationStatus, MeUser, ThreadMessage, WsFrame } from './types';
import { useWorkspaceSocket } from './useWorkspaceSocket';

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function sortMessages(list: ThreadMessage[]): ThreadMessage[] {
  return [...list].sort((a, b) => {
    const dt = new Date(a.occurred_at).getTime() - new Date(b.occurred_at).getTime();
    if (dt !== 0) return dt;
    return (a.pigeon_message_id ?? a.client_ref ?? a.id).localeCompare(
      b.pigeon_message_id ?? b.client_ref ?? b.id,
    );
  });
}

function sortConversations(list: ConversationItem[]): ConversationItem[] {
  return [...list].sort(
    (a, b) => new Date(b.last_activity_at).getTime() - new Date(a.last_activity_at).getTime(),
  );
}

export function App() {
  const [user, setUser] = useState<MeUser | null | undefined>(undefined);
  const [workspace, setWorkspace] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | ConversationStatus>('all');
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loadingList, setLoadingList] = useState(false);

  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [activeConv, setActiveConv] = useState<ConversationItem | null>(null);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);

  const [draft, setDraft] = useState('');
  const pendingRef = useRef<string | null>(null);
  const [sending, setSending] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  // Initial session check
  useEffect(() => {
    fetchMe()
      .then((me) => {
        setUser(me);
        if (me && me.workspaces.length > 0) {
          setWorkspace(me.workspaces[0].id);
        }
      })
      .catch(() => setUser(null));
  }, []);

  const currentRole = useMemo(() => {
    if (!user || !workspace) return 'agent';
    return user.workspaces.find((w) => w.id === workspace)?.role ?? 'agent';
  }, [user, workspace]);

  // Load conversations when workspace or filter changes
  const loadConversations = useCallback(
    async (ws: string, filter: 'all' | ConversationStatus, offset = 0, append = false) => {
      setLoadingList(true);
      try {
        const res = await fetchConversations({ workspace: ws, status: filter, limit: 25, offset });
        setConversations((prev) => (append ? [...prev, ...res.conversations] : res.conversations));
        setHasMore(res.hasMore);
        setNextOffset(res.nextOffset);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to load conversations');
      } finally {
        setLoadingList(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!workspace) return;
    setSelectedContact(null);
    setActiveConv(null);
    setMessages([]);
    setErrorMsg(null);
    void loadConversations(workspace, statusFilter, 0, false);
  }, [workspace, statusFilter, loadConversations]);

  const loadThread = useCallback(async (ws: string, contact: string) => {
    setLoadingThread(true);
    setErrorMsg(null);
    try {
      const res = await fetchThread(ws, contact);
      setActiveConv(res.conversation);
      setMessages(sortMessages(res.messages));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load messages');
    } finally {
      setLoadingThread(false);
    }
  }, []);

  useEffect(() => {
    if (!workspace || !selectedContact) return;
    void loadThread(workspace, selectedContact);
  }, [workspace, selectedContact, loadThread]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, selectedContact]);

  // Real-time WebSocket handler
  const handleWsFrame = useCallback(
    (frame: WsFrame) => {
      if (!workspace) return;

      if (frame.type === 'message.inbound') {
        setConversations((prev) => {
          const existing = prev.find((c) => c.contact === frame.contact);
          if (existing) {
            const updated: ConversationItem = {
              ...existing,
              last_activity_at: frame.occurred_at,
              last_message_preview: frame.text,
            };
            return sortConversations(prev.map((c) => (c.contact === frame.contact ? updated : c)));
          }
          if (statusFilter === 'closed') return prev;
          const created: ConversationItem = {
            workspace,
            contact: frame.contact,
            assignee: null,
            status: 'open',
            last_activity_at: frame.occurred_at,
            last_message_preview: frame.text,
          };
          return sortConversations([created, ...prev]);
        });

        if (selectedContact === frame.contact) {
          setMessages((prev) => {
            if (prev.some((m) => m.pigeon_message_id === frame.message_id)) return prev;
            const added: ThreadMessage = {
              id: frame.message_id,
              workspace,
              contact: frame.contact,
              direction: 'inbound',
              text: frame.text,
              status: null,
              client_ref: null,
              pigeon_message_id: frame.message_id,
              occurred_at: frame.occurred_at,
            };
            return sortMessages([...prev, added]);
          });
        }
        return;
      }

      if (frame.type === 'message.status') {
        if (selectedContact === frame.contact) {
          let found = false;
          setMessages((prev) =>
            prev.map((m) => {
              if (m.client_ref === frame.client_ref) {
                found = true;
                return { ...m, status: frame.status };
              }
              return m;
            }),
          );
          if (!found) {
            void loadThread(workspace, frame.contact);
          }
        }
        return;
      }

      if (frame.type === 'conversation.assigned') {
        setConversations((prev) =>
          prev.map((c) => (c.contact === frame.contact ? { ...c, assignee: frame.assignee } : c)),
        );
        if (selectedContact === frame.contact) {
          setActiveConv((prev) => (prev ? { ...prev, assignee: frame.assignee } : prev));
        }
        return;
      }

      if (frame.type === 'conversation.status') {
        setConversations((prev) => {
          const updated = prev.map((c) =>
            c.contact === frame.contact ? { ...c, status: frame.status } : c,
          );
          if (statusFilter === 'all') return updated;
          return updated.filter((c) => c.status === statusFilter);
        });
        if (selectedContact === frame.contact) {
          setActiveConv((prev) => (prev ? { ...prev, status: frame.status } : prev));
        }
      }
    },
    [workspace, statusFilter, selectedContact, loadThread],
  );

  const socketState = useWorkspaceSocket(user ? workspace : null, handleWsFrame);

  async function handleClaim() {
    if (!workspace || !selectedContact) return;
    setActionBusy(true);
    setErrorMsg(null);
    try {
      const res = await claimConversation(workspace, selectedContact);
      setActiveConv((prev) => (prev ? { ...prev, assignee: res.assignee } : prev));
      setConversations((prev) =>
        prev.map((c) => (c.contact === selectedContact ? { ...c, assignee: res.assignee } : c)),
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Claim failed');
      await loadThread(workspace, selectedContact);
      await loadConversations(workspace, statusFilter, 0, false);
    } finally {
      setActionBusy(false);
    }
  }

  async function handleRelease() {
    if (!workspace || !selectedContact) return;
    setActionBusy(true);
    setErrorMsg(null);
    try {
      await releaseConversation(workspace, selectedContact);
      setActiveConv((prev) => (prev ? { ...prev, assignee: null } : prev));
      setConversations((prev) =>
        prev.map((c) => (c.contact === selectedContact ? { ...c, assignee: null } : c)),
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Release failed');
      await loadThread(workspace, selectedContact);
    } finally {
      setActionBusy(false);
    }
  }

  async function handleToggleStatus() {
    if (!workspace || !selectedContact || !activeConv) return;
    const next: ConversationStatus = activeConv.status === 'open' ? 'closed' : 'open';
    setActionBusy(true);
    setErrorMsg(null);
    try {
      await setConversationStatus(workspace, selectedContact, next);
      setActiveConv((prev) => (prev ? { ...prev, status: next } : prev));
      setConversations((prev) => {
        const mapped = prev.map((c) => (c.contact === selectedContact ? { ...c, status: next } : c));
        return statusFilter === 'all' ? mapped : mapped.filter((c) => c.status === statusFilter);
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Status update failed');
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSend() {
    if (!workspace || !selectedContact || sending) return;
    const text = draft.trim();
    if (!text) return;

    const clientRef = pendingRef.current ?? `ui_${crypto.randomUUID()}`;
    pendingRef.current = clientRef;
    setSending(true);
    setErrorMsg(null);

    try {
      await sendReply(workspace, selectedContact, text, clientRef);
      const nowIso = new Date().toISOString();
      setMessages((prev) => {
        if (prev.some((m) => m.client_ref === clientRef)) return prev;
        const msg: ThreadMessage = {
          id: clientRef,
          workspace,
          contact: selectedContact,
          direction: 'outbound',
          text,
          status: 'queued',
          client_ref: clientRef,
          pigeon_message_id: null,
          occurred_at: nowIso,
        };
        return sortMessages([...prev, msg]);
      });
      setConversations((prev) =>
        sortConversations(
          prev.map((c) =>
            c.contact === selectedContact
              ? { ...c, last_activity_at: nowIso, last_message_preview: text }
              : c,
          ),
        ),
      );
      setDraft('');
      pendingRef.current = null;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to send reply');
    } finally {
      setSending(false);
    }
  }

  async function handleLogout() {
    await logout().catch(() => {});
    setUser(null);
    setWorkspace(null);
  }

  if (user === undefined) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <h1>Switchboard</h1>
          <p>Checking session…</p>
        </div>
      </div>
    );
  }

  if (user === null) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <h1>Switchboard</h1>
          <p>Sign in with your support agent account to view and reply to customer conversations.</p>
          <a className="btn-primary" href="/auth/login">
            Sign in with Mock IdP
          </a>
        </div>
      </div>
    );
  }

  const canRelease =
    activeConv !== null &&
    activeConv.assignee !== null &&
    (activeConv.assignee === user.sub || currentRole === 'admin');

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand">Switchboard</span>
          <select
            aria-label="Workspace"
            className="workspace-select"
            value={workspace ?? ''}
            onChange={(e) => setWorkspace(e.target.value)}
          >
            {user.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.id} ({w.role})
              </option>
            ))}
          </select>
          <span className={`socket-pill socket-${socketState}`}>
            {socketState === 'connected'
              ? 'Live'
              : socketState === 'connecting'
                ? 'Connecting…'
                : socketState === 'reconnecting'
                  ? 'Reconnecting…'
                  : 'Offline'}
          </span>
        </div>
        <div className="topbar-right">
          <span className="user-info">
            {user.name} ({user.sub})
          </span>
          <button className="btn-secondary" type="button" onClick={handleLogout}>
            Sign out
          </button>
        </div>
      </header>

      <div className="inbox-layout">
        <aside className="sidebar">
          <div className="filter-bar">
            {(['all', 'open', 'closed'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                className={`filter-tab ${statusFilter === tab ? 'active' : ''}`}
                onClick={() => setStatusFilter(tab)}
              >
                {tab[0].toUpperCase() + tab.slice(1)}
              </button>
            ))}
          </div>

          <div className="conv-list">
            {conversations.length === 0 && !loadingList && (
              <div className="empty-state">No conversations in this view yet.</div>
            )}
            {conversations.map((conv) => {
              const isMine = conv.assignee === user.sub;
              return (
                <button
                  key={conv.contact}
                  type="button"
                  className={`conv-item ${selectedContact === conv.contact ? 'selected' : ''}`}
                  onClick={() => setSelectedContact(conv.contact)}
                >
                  <div className="conv-row">
                    <span className="conv-contact">{conv.contact}</span>
                    <span className="conv-time">{formatTime(conv.last_activity_at)}</span>
                  </div>
                  <div className="conv-preview">{conv.last_message_preview ?? 'No messages yet'}</div>
                  <div className="badge-row">
                    <span className={`badge badge-${conv.status}`}>{conv.status}</span>
                    {conv.assignee === null ? (
                      <span className="badge badge-unassigned">Unassigned</span>
                    ) : isMine ? (
                      <span className="badge badge-mine">Mine</span>
                    ) : (
                      <span className="badge badge-other">{conv.assignee}</span>
                    )}
                  </div>
                </button>
              );
            })}
            {hasMore && nextOffset !== null && workspace && (
              <div className="load-more-wrap">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={loadingList}
                  onClick={() => void loadConversations(workspace, statusFilter, nextOffset, true)}
                >
                  {loadingList ? 'Loading…' : 'Load more'}
                </button>
              </div>
            )}
          </div>
        </aside>

        <section className="thread-pane">
          {!selectedContact ? (
            <div className="empty-state">Select a conversation on the left to read and reply.</div>
          ) : (
            <>
              <div className="thread-header">
                <div className="thread-title">
                  <h2>{selectedContact}</h2>
                  {activeConv && (
                    <>
                      <span className={`badge badge-${activeConv.status}`}>{activeConv.status}</span>
                      {activeConv.assignee === null ? (
                        <span className="badge badge-unassigned">Unassigned</span>
                      ) : activeConv.assignee === user.sub ? (
                        <span className="badge badge-mine">Claimed by you</span>
                      ) : (
                        <span className="badge badge-other">Held by {activeConv.assignee}</span>
                      )}
                    </>
                  )}
                </div>
                <div className="thread-actions">
                  {(!activeConv?.assignee || activeConv.assignee !== user.sub) && (
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={actionBusy}
                      onClick={() => void handleClaim()}
                    >
                      Claim
                    </button>
                  )}
                  {canRelease && (
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={actionBusy}
                      onClick={() => void handleRelease()}
                    >
                      Release
                    </button>
                  )}
                  {activeConv && (
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={actionBusy}
                      onClick={() => void handleToggleStatus()}
                    >
                      {activeConv.status === 'open' ? 'Close' : 'Reopen'}
                    </button>
                  )}
                </div>
              </div>

              {errorMsg && (
                <div className="error-banner">
                  <span>{errorMsg}</span>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setErrorMsg(null)}
                  >
                    Dismiss
                  </button>
                </div>
              )}

              <div className="messages-scroll">
                {loadingThread && messages.length === 0 ? (
                  <div className="empty-state">Loading messages…</div>
                ) : messages.length === 0 ? (
                  <div className="empty-state">No messages in this conversation yet.</div>
                ) : (
                  messages.map((m) => (
                    <div key={m.id} className={`msg-wrap ${m.direction}`}>
                      <div className="msg-bubble">{m.text}</div>
                      <div className="msg-meta">
                        <span>{formatTime(m.occurred_at)}</span>
                        {m.direction === 'outbound' && m.status && (
                          <span className={`status-tag status-${m.status}`}>{m.status}</span>
                        )}
                      </div>
                    </div>
                  ))
                )}
                <div ref={messagesEndRef} />
              </div>

              <div className="composer">
                <textarea
                  aria-label="Reply message"
                  placeholder="Write a reply… (Enter to send, Shift+Enter for newline)"
                  value={draft}
                  onChange={(e) => {
                    pendingRef.current = null;
                    setDraft(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-primary"
                  disabled={sending || !draft.trim()}
                  onClick={() => void handleSend()}
                >
                  {sending ? 'Sending…' : 'Send'}
                </button>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
