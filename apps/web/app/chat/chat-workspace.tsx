"use client";

import {
  Download,
  GitBranch,
  MessageSquarePlus,
  RefreshCw,
  Send,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { chatRequest, requestErrorText } from "../../src/chat/client";
import type { ProviderId } from "@founderos/providers";
import type { ChatProviderOption } from "../../src/chat/provider-options";
import {
  groupConversations,
  isTerminal,
  sessionForecastText,
  titleFromMessage,
  type ChatApproval,
  type ChatBranch,
  type ChatConversation,
  type ChatMessage,
  type ChatRun,
  type SessionForecast,
} from "../../src/chat/view";
import { Markdown } from "../markdown";
import { useReady } from "../use-ready";
import {
  ContextPicker,
  noContextChoice,
  parseChoice,
  useContextChoice,
  type ContextChoice,
} from "./context-picker";
import { HistoryPicker, SentHistory } from "./history-picker";
import { RunBlock } from "./run-block";

/** The server lists at most this many conversations. */
const LISTED = 100;

type Route = { conversationId: string | null; branchId: string | null };

type Loadable<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "error"; message: string; notFound: boolean };

type ConversationDetail = {
  conversation: ChatConversation;
  branches: ChatBranch[];
};

type BranchView = {
  branch: ChatBranch;
  messages: ChatMessage[];
  runs: ChatRun[];
  pendingApprovals: ChatApproval[];
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function routeUrl(route: Route, project: string) {
  const scope = `?project=${project}`;
  if (!route.conversationId) return `/chat${scope}`;
  const path = `/chat/${route.conversationId}${scope}`;
  return route.branchId ? `${path}&branch=${route.branchId}` : path;
}

function readLocation(): Route {
  const match = /^\/chat\/([^/]+)\/?$/.exec(window.location.pathname);
  const conversationId = match && uuid.test(match[1]!) ? match[1]! : null;
  const branch = new URLSearchParams(window.location.search).get("branch");
  return {
    conversationId,
    branchId: conversationId && branch && uuid.test(branch) ? branch : null,
  };
}

function draftKey(route: Route, project: string) {
  return `founderos.chat.draft.${project}.${route.conversationId ?? "new"}.${route.branchId ?? "main"}`;
}

/** The context choice is stored beside the draft it was made for. */
const choiceKey = (draft: string) => `${draft}.context`;

function clearDraft(draft: string) {
  window.sessionStorage.removeItem(draft);
  window.sessionStorage.removeItem(choiceKey(draft));
}

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function failureText(result: { status: number; code: string }) {
  return requestErrorText(result);
}

export function ChatWorkspace({
  project,
  providers,
  initialConversationId,
  initialBranchId,
}: {
  /** The shown project's ID. */
  project: string;
  providers: ChatProviderOption[];
  initialConversationId: string | null;
  initialBranchId: string | null;
}) {
  const ready = useReady();
  const [route, setRoute] = useState<Route>({
    conversationId: initialConversationId,
    branchId: initialConversationId ? initialBranchId : null,
  });
  const [conversations, setConversations] = useState<
    Loadable<ChatConversation[]>
  >({ status: "loading" });
  const [detail, setDetail] = useState<Loadable<ConversationDetail>>({
    status: "idle",
  });
  const [view, setView] = useState<Loadable<BranchView>>({ status: "idle" });
  /** Asks for web research with the next message only. */
  const [research, setResearch] = useState(false);
  const [providerId, setProviderId] = useState(
    () => providers.find((provider) => provider.selectable)?.providerId ?? "",
  );
  const [draft, setDraft] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [chosen, setChosen] = useState<ContextChoice>(noContextChoice);
  const [confirming, setConfirming] = useState(false);
  /** The stored choice could not be read, so nothing is chosen. */
  const [choiceLost, setChoiceLost] = useState(false);
  const [contextToggles, setContextToggles] = useState(0);
  const [refusals, setRefusals] = useState(0);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [branching, setBranching] = useState(false);
  const [branchError, setBranchError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  /** The title being edited, for the conversation it belongs to. */
  const [renaming, setRenaming] = useState<{
    /** Which opening of the field this is; an answer of another is dropped. */
    token: number;
    conversationId: string;
    text: string;
    saving: boolean;
    error: string;
  } | null>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  /** The token of the open field, or null when it is closed. */
  const openRename = useRef<number | null>(null);
  const renameTokens = useRef(0);
  const refocusRename = useRef(false);
  useEffect(() => {
    openRename.current = null;
    refocusRename.current = false;
    setRenaming(null);
  }, [route.conversationId]);
  useEffect(() => {
    if (renaming || !refocusRename.current) return;
    refocusRename.current = false;
    renameButton.current?.focus();
  }, [renaming]);
  const composer = useRef<HTMLTextAreaElement>(null);
  const viewRequest = useRef(0);
  const transcript = useRef<HTMLDivElement>(null);
  /** Whether the page is scrolled to the end, so new output stays in view. */
  const pinned = useRef(true);

  useEffect(() => {
    const onScroll = () => {
      const below =
        document.documentElement.scrollHeight -
        window.innerHeight -
        window.scrollY;
      pinned.current = below < 120;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    const node = transcript.current;
    // Streaming text, tools and approvals grow the transcript: follow them while pinned.
    const observer = new ResizeObserver(() => {
      if (pinned.current)
        window.scrollTo({ top: document.documentElement.scrollHeight });
    });
    if (node) observer.observe(node);
    return () => {
      window.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, []);
  const detailRequest = useRef(0);

  const announce = useCallback((text: string) => {
    // Clearing first makes a repeated message announce again.
    setAnnouncement("");
    requestAnimationFrame(() => setAnnouncement(text));
  }, []);

  const navigate = useCallback(
    (next: Route, replace = false) => {
      const url = routeUrl(next, project);
      if (replace) window.history.replaceState(null, "", url);
      else window.history.pushState(null, "", url);
      setRoute(next);
    },
    [project],
  );

  useEffect(() => {
    const onPop = () => setRoute(readLocation());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const loadConversations = useCallback(async () => {
    setConversations((current) =>
      current.status === "ready" ? current : { status: "loading" },
    );
    const result = await chatRequest<{ conversations: ChatConversation[] }>(
      "GET",
      "/api/conversations",
    );
    setConversations(
      result.ok
        ? { status: "ready", data: result.data.conversations }
        : { status: "error", message: failureText(result), notFound: false },
    );
  }, []);

  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  const loadDetail = useCallback(async (conversationId: string) => {
    const request = ++detailRequest.current;
    const result = await chatRequest<ConversationDetail>(
      "GET",
      `/api/conversations/${conversationId}`,
    );
    if (request !== detailRequest.current) return;
    setDetail(
      result.ok
        ? { status: "ready", data: result.data }
        : {
            status: "error",
            message:
              result.status === 404
                ? "This conversation does not exist."
                : failureText(result),
            notFound: result.status === 404,
          },
    );
  }, []);

  useEffect(() => {
    if (!route.conversationId) {
      detailRequest.current += 1;
      setDetail({ status: "idle" });
      return;
    }
    setDetail({ status: "loading" });
    void loadDetail(route.conversationId);
  }, [route.conversationId, loadDetail]);

  const branches = detail.status === "ready" ? detail.data.branches : null;
  const rootBranch = branches?.find(
    (branch) => branch.parentMessageId === null,
  );
  const branchId = route.branchId ?? rootBranch?.id ?? null;
  const unknownBranch =
    branches !== null &&
    route.branchId !== null &&
    !branches.some((branch) => branch.id === route.branchId);

  const loadView = useCallback(async (id: string, quiet = false) => {
    const request = ++viewRequest.current;
    if (!quiet) setView({ status: "loading" });
    const result = await chatRequest<BranchView>("GET", `/api/branches/${id}`);
    if (request !== viewRequest.current) return;
    setView(
      result.ok
        ? { status: "ready", data: result.data }
        : {
            status: "error",
            message:
              result.status === 404
                ? "This branch does not exist."
                : failureText(result),
            notFound: result.status === 404,
          },
    );
  }, []);

  useEffect(() => {
    if (!branchId || unknownBranch) {
      viewRequest.current += 1;
      setView({ status: "idle" });
      return;
    }
    void loadView(branchId);
  }, [branchId, unknownBranch, loadView]);

  // Drafts survive navigation within the session.
  const currentDraftKey = draftKey(route, project);
  useEffect(() => {
    setHistory([]);
    setDraft(window.sessionStorage.getItem(currentDraftKey) ?? "");
    const stored = window.sessionStorage.getItem(choiceKey(currentDraftKey));
    const choice = stored === null ? noContextChoice : parseChoice(stored);
    setChosen(choice ?? noContextChoice);
    setChoiceLost(choice === null);
  }, [currentDraftKey]);

  function changeChoice(update: (choice: ContextChoice) => ContextChoice) {
    const next = update(chosen);
    setChosen(next);
    setChoiceLost(false);
    window.sessionStorage.setItem(
      choiceKey(currentDraftKey),
      JSON.stringify(next),
    );
  }

  function changeDraft(value: string) {
    setDraft(value);
    if (value) window.sessionStorage.setItem(currentDraftKey, value);
    else window.sessionStorage.removeItem(currentDraftKey);
  }

  const data = view.status === "ready" ? view.data : null;
  const context = useContextChoice({
    projectId: project,
    draft: currentDraftKey,
    choice: chosen,
    refresh: `${refusals}.${contextToggles}.${data?.messages.length ?? 0}`,
  });
  const asksResearch = research && context.settings?.research === true;
  const runsByMessage = useMemo(
    () =>
      new Map(
        (data?.runs ?? [])
          .filter((run) => run.assistantMessageId !== null)
          .map((run) => [run.assistantMessageId!, run]),
      ),
    [data],
  );
  const runsByUserMessage = new Map(
    (data?.runs ?? []).map((run) => [run.userMessageId, run]),
  );
  const activeRun = data?.runs.find((run) => !isTerminal(run.state)) ?? null;
  const lastRun =
    data?.messages
      .map((message) => runsByMessage.get(message.id))
      .filter((run): run is ChatRun => run !== undefined)
      .at(-1) ?? null;
  // What a queued live run waits for can change while this tab is open.
  const waitingLive =
    activeRun?.state === "queued" && activeRun.providerId !== "fixture";
  useEffect(() => {
    if (!waitingLive || !branchId) return;
    const timer = setInterval(() => void loadView(branchId, true), 3_000);
    return () => clearInterval(timer);
  }, [waitingLive, branchId, loadView]);
  const provider = providers.find((option) => option.providerId === providerId);
  const providerNames = useMemo(
    () =>
      new Map(
        providers.map((option) => [option.providerId, option.displayName]),
      ),
    [providers],
  );
  const nameOf = (id: string) => providerNames.get(id as ProviderId) ?? id;

  // Continue with the provider the branch last used, when it can still be selected.
  const lastRunId = lastRun?.id;
  const lastRunProvider = lastRun?.providerId;
  useEffect(() => {
    if (!lastRunId) return;
    const option = providers.find(
      (candidate) => candidate.providerId === lastRunProvider,
    );
    if (option?.selectable) setProviderId(option.providerId);
  }, [lastRunId, lastRunProvider, providers]);

  const onRunEnded = useCallback(() => {
    if (branchId) void loadView(branchId, true);
    void loadConversations();
  }, [branchId, loadView, loadConversations]);

  async function branchFrom(messageId: string) {
    if (!route.conversationId) return;
    setBranching(true);
    setBranchError("");
    const result = await chatRequest<{ branch: ChatBranch }>(
      "POST",
      "/api/branches",
      { parentMessageId: messageId },
    );
    setBranching(false);
    if (!result.ok) {
      setBranchError(
        result.code === "parent_not_final"
          ? "You can branch only from a reply that has finished."
          : failureText(result),
      );
      return;
    }
    const conversationId = route.conversationId;
    navigate({ conversationId, branchId: result.data.branch.id });
    void loadDetail(conversationId);
    announce("Branch created. Your next message continues from that reply.");
    composer.current?.focus();
  }

  const noProvider = !provider?.selectable;
  const canSend =
    !sending &&
    !noProvider &&
    !activeRun &&
    // An open conversation has its branch only once it has loaded.
    (!route.conversationId || branchId !== null) &&
    draft.trim().length > 0;

  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (!canSend || !provider) return;
    const content = draft;
    // The owner may open another conversation before the answer arrives.
    const stillHere = () =>
      draftKey(readLocation(), project) === currentDraftKey;
    // The owner may have written the next message in the same place.
    const unchanged = () =>
      window.sessionStorage.getItem(currentDraftKey) === content;
    const fail = (text: string, here = stillHere(), kept = unchanged()) =>
      setSendError(
        here
          ? text
          : `Your message in another conversation was not sent${kept ? " and is kept there" : ", and its text was replaced"}. ${text}`,
      );
    setSending(true);
    setSendError("");
    pinned.current = true;
    setConfirming(true);
    const choice = await context.confirm(stillHere);
    const stop = () => {
      setConfirming(false);
      setSending(false);
    };
    if (!choice) {
      stop();
      fail(
        "The context settings changed, so nothing was sent. Check the context, then send again.",
      );
      return;
    }
    let target = route;
    let targetBranch = branchId;
    if (!target.conversationId) {
      const created = await chatRequest<{
        conversation: ChatConversation;
        branch: ChatBranch;
      }>("POST", "/api/conversations", { title: titleFromMessage(content) });
      if (!created.ok) {
        stop();
        fail(failureText(created));
        return;
      }
      target = { conversationId: created.data.conversation.id, branchId: null };
      targetBranch = created.data.branch.id;
    }
    if (!targetBranch) {
      stop();
      fail("This conversation has no branch to continue.");
      return;
    }
    // Until here the choice is this message's; from here a change is the next one's.
    setConfirming(false);
    const started = await chatRequest<{ runId: string }>(
      "POST",
      `/api/branches/${targetBranch}/turns`,
      {
        content,
        providerId: provider.providerId,
        ...(history.length > 0 ? { historyMessageIds: history } : {}),
        ...(asksResearch ? { research: true } : {}),
        context: {
          add: choice.add,
          leaveOut: choice.leaveOut,
          ...(choice.onlyChosen ? {} : { automatic: true }),
        },
      },
    );
    setSending(false);
    if (started.ok) setResearch(false);
    const moved = target.conversationId !== route.conversationId;
    const same = unchanged();
    const here = stillHere() && (same || !moved);
    /** Takes the message out of its draft, and what was added only for it. */
    const release = () => {
      if (same) return clearDraft(currentDraftKey);
      const stored = window.sessionStorage.getItem(choiceKey(currentDraftKey));
      const kept = stored === null ? null : parseChoice(stored);
      if (!kept) return;
      const next = {
        ...kept,
        add: kept.add.filter((id) => !choice.add.includes(id)),
      };
      window.sessionStorage.setItem(
        choiceKey(currentDraftKey),
        JSON.stringify(next),
      );
      if (stillHere()) setChosen(next);
    };
    if (!started.ok) {
      fail(
        started.code === "provider_unavailable"
          ? (started.message ?? "This provider cannot be used now.")
          : failureText(started),
        here,
        same || moved,
      );
      setRefusals((count) => count + 1);
      if (moved) {
        // The conversation exists now: keep the unsent message and its
        // context choice as its draft. A choice changed while sending is this
        // message's only if its text is still there.
        const moving = draftKey(target, project);
        const latest = window.sessionStorage.getItem(
          choiceKey(currentDraftKey),
        );
        window.sessionStorage.setItem(moving, content);
        window.sessionStorage.setItem(
          choiceKey(moving),
          (same && latest) || JSON.stringify(chosen),
        );
        release();
        if (here) navigate(target);
        void loadConversations();
      }
      return;
    }
    release();
    announce("Message sent.");
    void loadConversations();
    if (!here) {
      if (stillHere())
        setSendError(
          "Your earlier message was sent. It is in the conversation list.",
        );
      return;
    }
    setHistory([]);
    if (same) {
      setDraft("");
      setChosen(noContextChoice);
      setChoiceLost(false);
    }
    if (moved) navigate(target);
    else void loadView(targetBranch, true);
  }

  function startRename(conversationId: string, text: string) {
    const token = ++renameTokens.current;
    openRename.current = token;
    setRenaming({ token, conversationId, text, saving: false, error: "" });
  }

  function closeRename() {
    openRename.current = null;
    refocusRename.current = true;
    setRenaming(null);
  }

  async function saveRename(
    token: number,
    conversationId: string,
    text: string,
  ) {
    setRenaming({ token, conversationId, text, saving: true, error: "" });
    const result = await chatRequest<{ conversation: ChatConversation }>(
      "PUT",
      `/api/conversations/${conversationId}`,
      { title: text },
    );
    // Only the field that sent the save may change: after Cancel or a switch it stays closed.
    const current = openRename.current === token;
    if (!result.ok) {
      if (!current) return;
      setRenaming({
        token,
        conversationId,
        text,
        saving: false,
        error:
          result.code === "invalid_input"
            ? "The name was not saved: use 1 to 200 characters."
            : `The name was not saved. ${failureText(result)}`,
      });
      return;
    }
    const saved = result.data.conversation;
    setDetail((current) =>
      current.status === "ready" && current.data.conversation.id === saved.id
        ? {
            status: "ready",
            data: { ...current.data, conversation: saved },
          }
        : current,
    );
    setConversations((current) =>
      current.status === "ready"
        ? {
            status: "ready",
            data: current.data.map((item) =>
              item.id === saved.id ? saved : item,
            ),
          }
        : current,
    );
    if (!current) return;
    closeRename();
    announce("Conversation renamed.");
  }

  function open(next: Route) {
    pinned.current = true;
    setSendError("");
    setBranchError("");
    navigate(next);
  }

  function onComposerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      void send();
    }
  }

  const transition =
    provider && lastRun && lastRun.providerId !== provider.providerId
      ? `Switching from ${nameOf(lastRun.providerId)} to ${provider.displayName} starts a new ${provider.displayName} session. Native sessions are not shared between providers, and earlier messages are sent only if you select them.`
      : null;

  // The server forecasts whether the next turn keeps the provider session.
  // The answer is shown only for the selection it was asked for.
  const forecastProvider = provider?.selectable ? provider.providerId : null;
  const addedIds = context.choice.add.join(",");
  const leftOutIds = context.choice.leaveOut.join(",");
  const forecastKey =
    branchId && lastRun && !activeRun && forecastProvider && !transition
      ? [
          branchId,
          forecastProvider,
          lastRun.id,
          lastRun.state,
          addedIds,
          leftOutIds,
        ].join("|")
      : null;
  const [forecast, setForecast] = useState<{
    key: string;
    session: SessionForecast;
  } | null>(null);
  const contextSettings = context.settings;
  useEffect(() => {
    if (!forecastKey || !branchId || !forecastProvider) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ providerId: forecastProvider });
    for (const id of addedIds.split(",").filter(Boolean))
      query.append("add", id);
    for (const id of leftOutIds.split(",").filter(Boolean))
      query.append("leaveOut", id);
    void chatRequest<{ session: SessionForecast }>(
      "GET",
      `/api/branches/${branchId}/turns?${query.toString()}`,
      undefined,
      controller.signal,
    )
      .then((result) =>
        result.ok ? { key: forecastKey, session: result.data.session } : null,
      )
      .catch(() => null)
      .then((next) => {
        // A failed forecast shows nothing, not an earlier answer for the same
        // selection, and never holds up sending.
        if (!controller.signal.aborted) setForecast(next);
      });
    return () => controller.abort();
  }, [
    forecastKey,
    branchId,
    forecastProvider,
    addedIds,
    leftOutIds,
    contextSettings,
  ]);
  const sessionNotice =
    provider && forecastKey && forecast?.key === forecastKey
      ? sessionForecastText(forecast.session, provider.displayName)
      : null;

  const groups =
    conversations.status === "ready"
      ? groupConversations(conversations.data, new Date())
      : [];
  const title =
    detail.status === "ready" ? detail.data.conversation.title : null;
  const fallbackTitle = !route.conversationId
    ? "New conversation"
    : detail.status === "error" && detail.notFound
      ? "Conversation not found"
      : "Conversation";

  return (
    <div className="chat-layout">
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
      <nav className="chat-list" aria-label="Conversations">
        <button
          type="button"
          className="secondary-button chat-new"
          disabled={!ready}
          onClick={() => {
            open({ conversationId: null, branchId: null });
            composer.current?.focus();
          }}
        >
          <MessageSquarePlus size={16} aria-hidden="true" />
          New conversation
        </button>
        {conversations.status === "loading" && (
          <p className="chat-list-note" role="status">
            Loading conversations…
          </p>
        )}
        {conversations.status === "error" && (
          <div className="chat-list-note" role="alert">
            <p>{conversations.message}</p>
            <button
              type="button"
              className="link-button"
              onClick={() => void loadConversations()}
            >
              Retry
            </button>
          </div>
        )}
        {conversations.status === "ready" && groups.length === 0 && (
          <p className="chat-list-note">No conversations yet.</p>
        )}
        {groups.map((group) => (
          <div className="chat-group" key={group.label}>
            <h2 className="chat-group-label">{group.label}</h2>
            <ul role="list">
              {group.items.map((conversation) => (
                <li key={conversation.id}>
                  <a
                    href={routeUrl(
                      { conversationId: conversation.id, branchId: null },
                      project,
                    )}
                    aria-current={
                      conversation.id === route.conversationId
                        ? "page"
                        : undefined
                    }
                    onClick={(event) => {
                      if (
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.button !== 0
                      )
                        return;
                      event.preventDefault();
                      open({
                        conversationId: conversation.id,
                        branchId: null,
                      });
                    }}
                  >
                    <span className="chat-title">{conversation.title}</span>
                    <time dateTime={conversation.updatedAt}>
                      {dateFormat.format(new Date(conversation.updatedAt))}
                    </time>
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
        {conversations.status === "ready" &&
          conversations.data.length >= LISTED && (
            <p className="chat-list-note">
              Only the {LISTED} most recent conversations are listed. Older ones
              that have a run can be opened from{" "}
              <a className="provider-link" href={`/runs?project=${project}`}>
                Runs
              </a>
              .
            </p>
          )}
      </nav>

      <section className="chat-pane" aria-labelledby="chat-title">
        <header className="chat-header">
          <div>
            <h1 id="chat-title">{title ?? fallbackTitle}</h1>
            {renaming && renaming.conversationId === route.conversationId ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!renaming.saving)
                    void saveRename(
                      renaming.token,
                      renaming.conversationId,
                      renaming.text,
                    );
                }}
              >
                <label>
                  Name{" "}
                  <input
                    value={renaming.text}
                    size={32}
                    maxLength={200}
                    required
                    autoFocus
                    onChange={(event) =>
                      setRenaming({ ...renaming, text: event.target.value })
                    }
                    onKeyDown={(event) => {
                      if (event.key !== "Escape") return;
                      event.preventDefault();
                      closeRename();
                    }}
                  />
                </label>{" "}
                <button
                  type="submit"
                  className="secondary-button"
                  disabled={renaming.saving}
                >
                  Save
                </button>{" "}
                <button
                  type="button"
                  className="link-button"
                  onClick={closeRename}
                >
                  Cancel
                </button>
                {renaming.error && (
                  <p className="form-message" role="alert">
                    {renaming.error}
                  </p>
                )}
              </form>
            ) : (
              title !== null &&
              detail.status === "ready" && (
                <button
                  type="button"
                  className="link-button"
                  ref={renameButton}
                  onClick={() =>
                    startRename(detail.data.conversation.id, title)
                  }
                >
                  Rename
                </button>
              )
            )}
          </div>
          {branches && branches.length > 1 && branchId && (
            <label className="branch-select">
              <GitBranch size={15} aria-hidden="true" />
              <span className="visually-hidden">Branch</span>
              <select
                value={branchId}
                onChange={(event) =>
                  open({
                    conversationId: route.conversationId,
                    branchId:
                      event.target.value === rootBranch?.id
                        ? null
                        : event.target.value,
                  })
                }
              >
                {branches.map((branch, index) => (
                  <option key={branch.id} value={branch.id}>
                    {branch.parentMessageId === null
                      ? "Main thread"
                      : `Branch ${index} · ${dateFormat.format(new Date(branch.createdAt))}`}
                  </option>
                ))}
              </select>
            </label>
          )}
          {detail.status === "ready" && (
            <details className="chat-export">
              <summary>Export</summary>
              <p>
                A JSON file with every branch of this conversation: its messages
                in order and, for each reply, the state, provider, model,
                billing mode, times and recorded context. A reply that had not
                ended is listed without its text. The app leaves out provider
                session IDs, sign-in data and known local folders. The text is
                not searched for secrets and can hold anything, so read the file
                before sharing it. A file over 2 MiB is cut and says what is
                missing.
              </p>
              <a
                className="secondary-button"
                href={`/api/history/conversations/${detail.data.conversation.id}/export?project=${project}`}
                download
              >
                <Download size={15} aria-hidden="true" /> Export JSON
              </a>
            </details>
          )}
        </header>

        <div
          className="chat-transcript"
          aria-label="Transcript"
          role="log"
          ref={transcript}
        >
          {!route.conversationId && (
            <div className="chat-empty">
              <h2>Start a conversation</h2>
              <p>
                Your message goes to the provider you choose below. Replies
                stream here, and the run keeps going if you refresh or leave the
                page.
              </p>
            </div>
          )}
          {(detail.status === "loading" ||
            (detail.status === "ready" && view.status === "loading")) && (
            <p className="chat-empty" role="status">
              Loading conversation…
            </p>
          )}
          {detail.status === "error" && (
            <div className="chat-empty" role="alert">
              <p>{detail.message}</p>
              {detail.notFound ? (
                <a
                  className="provider-link"
                  href={routeUrl(
                    { conversationId: null, branchId: null },
                    project,
                  )}
                >
                  Start a new conversation
                </a>
              ) : (
                <button
                  type="button"
                  className="link-button"
                  onClick={() =>
                    route.conversationId &&
                    void loadDetail(route.conversationId)
                  }
                >
                  Retry
                </button>
              )}
            </div>
          )}
          {unknownBranch && (
            <div className="chat-empty" role="alert">
              <p>This branch is not part of the conversation.</p>
              <a
                className="provider-link"
                href={routeUrl(
                  { conversationId: route.conversationId, branchId: null },
                  project,
                )}
              >
                Open the main thread
              </a>
            </div>
          )}
          {view.status === "error" && (
            <div className="chat-empty" role="alert">
              <p>{view.message}</p>
              <button
                type="button"
                className="link-button"
                onClick={() => branchId && void loadView(branchId)}
              >
                <RefreshCw size={14} aria-hidden="true" /> Retry
              </button>
            </div>
          )}
          {data && data.messages.length === 0 && (
            <div className="chat-empty">
              <p>No messages yet. Send the first one below.</p>
            </div>
          )}
          {data && (
            <ol className="message-list" role="list">
              {(() => {
                let previousProvider: string | null = null;
                return data.messages.map((message) => {
                  const run = runsByMessage.get(message.id);
                  const items = [];
                  const changed =
                    run &&
                    previousProvider !== null &&
                    run.providerId !== previousProvider;
                  // The first message of a conversation has nothing to carry.
                  const fresh = run?.session === "new" && message.position > 2;
                  if (changed || fresh) {
                    items.push(
                      <li className="chat-divider" key={`switch-${message.id}`}>
                        {changed
                          ? `Provider changed from ${nameOf(previousProvider!)} to ${nameOf(run.providerId)}. `
                          : ""}
                        {fresh
                          ? "A new native session started. It received only the earlier messages listed with your message."
                          : ""}
                      </li>,
                    );
                  }
                  if (run) previousProvider = run.providerId;
                  items.push(
                    <li key={message.id}>
                      {message.role === "assistant" && run ? (
                        <RunBlock
                          run={run}
                          message={message}
                          providerName={nameOf(run.providerId)}
                          onEnded={onRunEnded}
                          onBranch={(id) => void branchFrom(id)}
                          branching={branching}
                          announce={announce}
                          projectId={project}
                        />
                      ) : (
                        <article
                          className="chat-message"
                          data-role={message.role}
                          aria-labelledby={`message-${message.id}-label`}
                        >
                          <header className="message-meta">
                            <span
                              className="message-author"
                              id={`message-${message.id}-label`}
                            >
                              {message.role === "user"
                                ? "You"
                                : message.role === "assistant"
                                  ? "Assistant"
                                  : "System"}
                            </span>
                            <time dateTime={message.createdAt}>
                              {dateFormat.format(new Date(message.createdAt))}
                            </time>
                          </header>
                          {message.role === "assistant" ? (
                            <Markdown text={message.content} />
                          ) : (
                            <div className="message-text">
                              {message.content}
                            </div>
                          )}
                          {runsByUserMessage.has(message.id) && (
                            <SentHistory
                              run={runsByUserMessage.get(message.id)!}
                              messages={data.messages}
                              position={message.position}
                            />
                          )}
                        </article>
                      )}
                      {message.status === "completed" && (
                        <a
                          className="provider-link message-link"
                          href={`/memory?project=${project}&message=${message.id}`}
                          aria-label={`Propose as knowledge: ${message.role === "user" ? "your message" : "reply"} ${message.position}`}
                        >
                          Propose as knowledge
                        </a>
                      )}
                    </li>,
                  );
                  if (message.id === data.branch.parentMessageId) {
                    items.push(
                      <li className="chat-divider" key={`fork-${message.id}`}>
                        This branch starts here. Messages above are shared with
                        the thread it came from. A branch starts its own native
                        session without them unless you select them.
                      </li>,
                    );
                  }
                  return items;
                });
              })()}
            </ol>
          )}
          {branchError && (
            <p className="form-message" role="alert">
              {branchError}
            </p>
          )}
        </div>

        <form className="chat-composer" onSubmit={(event) => void send(event)}>
          <ContextPicker
            settings={context.settings}
            error={context.error}
            choice={context.choice}
            automatic
            locked={confirming}
            onChange={changeChoice}
            onToggle={() => setContextToggles((count) => count + 1)}
          />
          {choiceLost && (
            <p className="form-message" role="alert">
              Your choice of context for this message could not be read and was
              reset. Check the context before you send.
            </p>
          )}
          {context.note && (
            <p className="form-message" role="alert">
              {context.note}
            </p>
          )}
          {data && (
            <HistoryPicker
              messages={data.messages}
              selected={history}
              onChange={setHistory}
            />
          )}
          <label className="visually-hidden" htmlFor="chat-message">
            Message
          </label>
          <textarea
            id="chat-message"
            ref={composer}
            rows={3}
            value={draft}
            disabled={!ready}
            placeholder="What should we investigate today?"
            aria-describedby="composer-help"
            onChange={(event) => changeDraft(event.target.value)}
            onKeyDown={onComposerKey}
          />
          <div className="composer-row">
            <label className="provider-select">
              <span>Provider</span>
              <select
                value={providerId}
                disabled={!ready}
                aria-describedby={provider ? "provider-note" : undefined}
                onChange={(event) => setProviderId(event.target.value)}
              >
                {!providers.some((option) => option.selectable) && (
                  <option value="">No provider available</option>
                )}
                {providers.map((option) => (
                  <option
                    key={option.providerId}
                    value={option.providerId}
                    disabled={!option.selectable}
                  >
                    {option.displayName} · {option.status}
                  </option>
                ))}
              </select>
            </label>
            <span className="composer-model">Model: provider default</span>
            {context.settings?.research && (
              <label>
                <input
                  type="checkbox"
                  checked={research}
                  disabled={!ready || sending}
                  onChange={(event) => setResearch(event.target.checked)}
                />{" "}
                Research on the web
              </label>
            )}
            <button
              type="submit"
              className="primary-button"
              disabled={!canSend}
            >
              <Send size={15} aria-hidden="true" />
              {sending ? "Sending…" : "Send"}
            </button>
          </div>
          {provider && (
            <p className="provider-note" id="provider-note">
              <span className="status-badge">{provider.status}</span>{" "}
              {provider.detail}
              {provider.billingMode ? ` Billing: ${provider.billingMode}.` : ""}
            </p>
          )}
          {provider?.selectable && provider.usageUrl && (
            <p className="provider-note">
              <strong>Using ChatGPT plan</strong> ·{" "}
              <a className="provider-link" href={provider.usageUrl}>
                Manage usage
              </a>
            </p>
          )}
          <div className="composer-notes" id="composer-help">
            {activeRun ? (
              <p>
                Wait for the current reply to finish, or stop it, before sending
                another message.
              </p>
            ) : noProvider ? (
              <p>
                No provider can be used for chat now.{" "}
                <a className="provider-link" href="/settings#providers">
                  See provider settings
                </a>
                .
              </p>
            ) : (
              <p>Enter sends. Shift+Enter adds a new line.</p>
            )}
            {asksResearch && (
              <p>
                Research can take up to 30 minutes and goes on when you close
                this page. Its questions go to an outside search service, so do
                not write secrets in the message.
              </p>
            )}
            {transition && <p className="composer-transition">{transition}</p>}
            {sessionNotice && (
              <p className="composer-transition">{sessionNotice}</p>
            )}
          </div>
          <details className="provider-detail" id="provider-detail">
            <summary>Provider status</summary>
            <ul role="list">
              {providers.map((option) => (
                <li key={option.providerId}>
                  <strong>{option.displayName}</strong>{" "}
                  <span className="status-badge">{option.status}</span>
                  <p>{option.detail}</p>
                  <p>
                    Health: {option.health}
                    {option.billingMode
                      ? ` · Billing: ${option.billingMode}`
                      : ""}
                  </p>
                  <p>
                    {option.capabilities
                      .map(
                        (capability) =>
                          `${capability.name}: ${capability.status}`,
                      )
                      .join(" · ")}
                  </p>
                </li>
              ))}
            </ul>
          </details>
          <p className="form-message" role="status">
            {sendError}
          </p>
        </form>
      </section>
    </div>
  );
}
