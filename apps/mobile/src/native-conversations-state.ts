import {
  ApiError,
  captureAiModeSelection,
  createClient,
  isAiModeAvailable,
  type SessionTicket,
} from "@citygo/api-client";
import {
  agentKeys,
  CHAT_MAX_UTF16_UNITS,
  chatTextError,
  chatInputSchema,
  type AgentKey,
  type AiModeId,
  type ConversationSummary,
  type Dashboard,
  type Message,
} from "@citygo/contracts";

export type NativeConversationAccess = {
  token: string;
  userId: string;
  sessionTicket: SessionTicket;
};
type Conversation = NonNullable<Dashboard["thread"]>;
export type NativeConversationsState = {
  phase: "ready" | "closed";
  busy: "loading" | "creating" | "sending" | "refreshing" | "favorite" | null;
  board: Dashboard;
  conversations: ConversationSummary[];
  nextConversation: string | null;
  thread: Conversation | null;
  messages: Message[];
  nextMessage: string | null;
  mode: AiModeId;
  draft: string;
  draftError: string;
  pendingText: string;
  streamText: string;
  needsRefresh: boolean;
  error: string;
  notice: string;
};

/** Database IDs stay opaque strings, including IDs beyond Number.MAX_SAFE_INTEGER. */
export function orderedNativeMessages(older: Message[], newer: Message[]) {
  const messages = new Map<string, Message>();
  for (const message of [...older, ...newer]) messages.set(message.id, message);
  return [...messages.values()].sort((a, b) =>
    BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0,
  );
}

/** One screen owns one credential and one cancellable lifetime. No POST is retried. */
export function createNativeConversations(options: {
  base: string;
  access: NativeConversationAccess;
  board: Dashboard;
  fetch: typeof globalThis.fetch;
  uuid: () => string;
  publish: (state: NativeConversationsState) => void;
  onAccessDenied: () => void;
  onBalanceChanged: () => Promise<void>;
}) {
  const { access } = options;
  const lifetime = new AbortController();
  let disposed = false;
  let stream: AbortController | null = null;
  let state: NativeConversationsState = {
    phase: "ready",
    busy: null,
    board: options.board,
    conversations: [],
    nextConversation: null,
    thread: null,
    messages: [],
    nextMessage: null,
    mode: "balanced",
    draft: "",
    draftError: "",
    pendingText: "",
    streamText: "",
    needsRefresh: false,
    error: "",
    notice: "",
  };
  const active = () =>
    !disposed && !lifetime.signal.aborted && access.sessionTicket.active();
  const client = createClient(options.base, {
    native: true,
    fetch: options.fetch,
    token: () => access.token,
    signal: () => lifetime.signal,
  });
  function emit(value: Partial<NativeConversationsState>) {
    if (!active()) return;
    state = { ...state, ...value };
    options.publish(state);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    stream?.abort();
    lifetime.abort();
    access.sessionTicket.signal.removeEventListener("abort", invalidate);
    state = {
      ...state,
      phase: "closed",
      busy: null,
      conversations: [],
      thread: null,
      messages: [],
      draft: "",
      draftError: "",
      pendingText: "",
      streamText: "",
    };
  }
  function invalidate() {
    dispose();
    options.publish(state);
  }
  access.sessionTicket.signal.addEventListener("abort", invalidate, {
    once: true,
  });
  function owner(id: string) {
    access.sessionTicket.check();
    if (id === access.userId) return;
    if (active()) options.onAccessDenied();
    invalidate();
    throw new Error("Conversation owner changed");
  }
  function acceptedBoard(board: Dashboard) {
    owner(board.user.id);
    if (board.user.mustChangePassword || board.user.serviceConsentRequired) {
      if (active()) options.onAccessDenied();
      invalidate();
      throw new Error("Account action required");
    }
    return board;
  }
  function failure(cause: unknown) {
    if (!active()) return;
    if (cause instanceof ApiError && cause.status === 401) {
      options.onAccessDenied();
      invalidate();
      return;
    }
    emit({
      error:
        cause instanceof ApiError
          ? cause.message
          : "Не удалось обновить диалоги. Проверьте подключение и попробуйте снова.",
    });
  }
  function begin(busy: NonNullable<NativeConversationsState["busy"]>) {
    if (!active() || state.busy) return false;
    emit({ busy, error: "", notice: "" });
    return true;
  }
  async function refreshBoard() {
    if (!active()) return undefined;
    const board = await client.dashboard();
    if (!active()) return undefined;
    acceptedBoard(board);
    emit({ board });
    return board;
  }
  async function latestMessages(threadId: string) {
    const [detail, page] = await Promise.all([
      client.conversation(threadId),
      client.conversationMessages(threadId),
    ]);
    if (!active()) return;
    owner(detail.userId);
    owner(page.userId);
    if (state.thread?.id !== threadId) return;
    // Preserve previously loaded old pages. The server's fresh tail replaces
    // interrupted/current messages with their authoritative persisted state.
    emit({
      thread: detail.thread,
      messages: orderedNativeMessages(state.messages, page.messages),
      nextMessage: state.messages.length ? state.nextMessage : page.nextCursor,
    });
  }
  acceptedBoard(options.board);
  if (!access.sessionTicket.active()) dispose();
  return {
    snapshot: () => state,
    async load(more = false) {
      if (more && !state.nextConversation) return;
      if (!begin("loading")) return;
      const cursor = more ? state.nextConversation! : undefined;
      try {
        const [board, page] = await Promise.all([
          client.dashboard(),
          client.conversations(cursor),
        ]);
        if (!active()) return;
        acceptedBoard(board);
        owner(page.userId);
        if (cursor && page.nextCursor === cursor)
          throw new Error("Conversation cursor did not advance");
        const rows = new Map<string, ConversationSummary>();
        for (const item of [
          ...(more ? state.conversations : []),
          ...page.conversations,
        ])
          rows.set(item.id, item);
        emit({
          board,
          conversations: [...rows.values()],
          nextConversation: page.nextCursor,
        });
      } catch (cause) {
        failure(cause);
      } finally {
        emit({ busy: null });
      }
    },
    async open(threadId: string) {
      if (!begin("loading")) return;
      try {
        const [detail, page] = await Promise.all([
          client.conversation(threadId),
          client.conversationMessages(threadId),
        ]);
        if (!active()) return;
        owner(detail.userId);
        owner(page.userId);
        emit({
          thread: detail.thread,
          messages: page.messages,
          nextMessage: page.nextCursor,
          draft: "",
          draftError: "",
          streamText: "",
          pendingText: "",
          needsRefresh: false,
        });
      } catch (cause) {
        failure(cause);
      } finally {
        emit({ busy: null });
      }
    },
    async create(agent: AgentKey) {
      if (!agentKeys.includes(agent) || !begin("creating")) return;
      try {
        const created = await client.startConversation(agent);
        if (!active()) return;
        const [detail, page, list] = await Promise.all([
          client.conversation(created.id),
          client.conversationMessages(created.id),
          client.conversations(),
        ]);
        if (!active()) return;
        owner(detail.userId);
        owner(page.userId);
        owner(list.userId);
        emit({
          thread: detail.thread,
          messages: page.messages,
          nextMessage: page.nextCursor,
          conversations: list.conversations,
          nextConversation: list.nextCursor,
          draft: "",
          draftError: "",
          streamText: "",
          pendingText: "",
          needsRefresh: false,
        });
      } catch (cause) {
        failure(cause);
      } finally {
        emit({ busy: null });
      }
    },
    async older() {
      const threadId = state.thread?.id;
      const cursor = state.nextMessage;
      if (!threadId || !cursor || !begin("loading")) return;
      try {
        const page = await client.conversationMessages(threadId, cursor);
        if (!active()) return;
        owner(page.userId);
        if (page.nextCursor === cursor)
          throw new Error("History cursor did not advance");
        emit({
          messages: orderedNativeMessages(page.messages, state.messages),
          nextMessage: page.nextCursor,
        });
      } catch (cause) {
        failure(cause);
      } finally {
        emit({ busy: null });
      }
    },
    list() {
      if (!active() || state.busy) return;
      emit({
        thread: null,
        messages: [],
        nextMessage: null,
        draft: "",
        draftError: "",
        streamText: "",
        pendingText: "",
        error: "",
        notice: "",
        needsRefresh: false,
      });
    },
    draft(value: string) {
      if (state.busy) return;
      const draftError = chatTextError(value) ?? "";
      if (value.length > CHAT_MAX_UTF16_UNITS) {
        emit({ draftError });
        return;
      }
      emit({ draft: value, draftError });
    },
    mode(mode: AiModeId) {
      if (
        !state.busy &&
        isAiModeAvailable(
          state.board.aiAccess.modes,
          mode,
          state.board.provider !== "unconfigured",
        )
      )
        emit({ mode });
    },
    refreshBoard,
    async favorite(message: Message) {
      if (
        !state.messages.some((row) => row.id === message.id) ||
        !begin("favorite")
      )
        return;
      try {
        const result = await client.setMessageFavorite(
          message.id,
          !message.favorite,
        );
        if (!active()) return;
        emit({
          messages: state.messages.map((row) =>
            row.id === result.messageId
              ? { ...row, favorite: result.saved }
              : row,
          ),
        });
      } catch (cause) {
        failure(cause);
      } finally {
        emit({ busy: null });
      }
    },
    async send() {
      const current = state;
      if (
        !active() ||
        current.busy ||
        current.needsRefresh ||
        !current.thread ||
        current.thread.closed ||
        !current.draft.trim() ||
        current.draftError ||
        !current.board.aiAccess.granted ||
        !isAiModeAvailable(
          current.board.aiAccess.modes,
          current.mode,
          current.board.provider !== "unconfigured",
        )
      )
        return;
      // Validate and capture one UUID/mode/policy before yielding. The server is
      // the only authority for holds, final prices, overdraft and settlement.
      const input = chatInputSchema.parse({
        text: current.draft,
        requestId: options.uuid(),
        policyId: current.board.aiAccess.policy?.id,
        creditReservationMode: current.board.aiAccess.credit?.reservationMode,
        ...captureAiModeSelection(current.board.aiAccess.modes, current.mode),
      });
      if (!begin("sending")) return;
      const controller = new AbortController();
      stream = controller;
      let done = false;
      emit({
        draft: "",
        draftError: "",
        pendingText: input.text,
        streamText: "",
      });
      try {
        await client.stream(
          current.thread.id,
          input.text,
          input.requestId,
          (event) => {
            if (!active() || controller.signal.aborted) return;
            if (event.type === "delta")
              emit({ streamText: state.streamText + event.text });
            if (event.type === "handoff") emit({ notice: event.reason });
            if (event.type === "error") emit({ error: event.message });
            if (event.type === "done") done = true;
          },
          controller.signal,
          input.policyId,
          input.creditReservationMode,
          input.aiMode === undefined
            ? undefined
            : { aiMode: input.aiMode, aiModeCatalogId: input.aiModeCatalogId! },
        );
      } catch (cause) {
        if (controller.signal.aborted && active())
          emit({
            notice: "Ответ остановлен. Отправка повторно не выполнялась.",
          });
        else {
          failure(cause);
          // Preserve an explicitly submitted question after a transport failure.
          // It is only a draft: readback/refresh never submits it automatically.
          emit({ draft: input.text });
        }
      } finally {
        if (active()) {
          emit({ busy: "refreshing" });
          try {
            await latestMessages(current.thread.id);
            if (active()) await refreshBoard();
            if (active()) await options.onBalanceChanged();
            if (active())
              emit({
                pendingText: "",
                streamText: "",
                needsRefresh: false,
                notice: controller.signal.aborted
                  ? "Ответ остановлен."
                  : done
                    ? state.notice
                    : "Проверьте сохранённый ответ перед новой отправкой.",
              });
          } catch (cause) {
            failure(cause);
            if (active())
              emit({
                needsRefresh: true,
                notice:
                  "Не удалось проверить сохранение ответа. Обновите историю; сообщение повторно не отправлялось.",
              });
          }
        }
        if (stream === controller) stream = null;
        emit({ busy: null });
      }
    },
    stop() {
      if (state.busy === "sending") stream?.abort();
    },
    async refresh() {
      if (!begin("refreshing")) return;
      try {
        if (state.thread) await latestMessages(state.thread.id);
        if (active()) await refreshBoard();
        if (active()) await options.onBalanceChanged();
        if (active())
          emit({ pendingText: "", streamText: "", needsRefresh: false });
      } catch (cause) {
        failure(cause);
      } finally {
        emit({ busy: null });
      }
    },
    dispose,
  };
}
