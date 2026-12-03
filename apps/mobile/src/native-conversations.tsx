import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { fetch as expoFetch } from "expo/fetch";
import { randomUUID } from "expo-crypto";
import { isAiModeAvailable, type AiModeConsentView } from "@citygo/api-client";
import {
  CHAT_CHARACTER_LIMIT_LABEL,
  chatCharacterCount,
  formatSignedMoneyMicros,
  type AiModeId,
  type Dashboard,
} from "@citygo/contracts";
import { Button, Field } from "@citygo/ui-native";
import { tokens } from "@citygo/design-tokens";
import { MobileAiModeSelector } from "./ai-mode-selector";
import { MobileAiModeConsentModal } from "./ai-mode-consent-modal";
import { createMobileAiModeConsent } from "./ai-mode-consent";
import { MobileMessageSources } from "./message-sources";
import { messageInterruptionLabel } from "./chat-readiness";
import { assistantAssets, conversationAsset } from "./assistant-assets";
import {
  assistants,
  assistantTitle,
  conversationTitle,
} from "./native-assistants";
import {
  createNativeConversations,
  type NativeConversationAccess,
  type NativeConversationsState,
} from "./native-conversations-state";

export function MobileNativeConversations({
  base,
  access,
  board,
  initialView,
  onClose,
  onAccessDenied,
  onBalanceChanged,
}: {
  base: string;
  access: NativeConversationAccess;
  board: Dashboard;
  initialView: "assistants" | "conversations";
  onClose: () => void;
  onAccessDenied: () => void;
  onBalanceChanged: () => Promise<void>;
}) {
  const callbacks = useRef({ onAccessDenied, onBalanceChanged });
  callbacks.current = { onAccessDenied, onBalanceChanged };
  const [snapshot, setSnapshot] = useState<{
    access: NativeConversationAccess;
    state: NativeConversationsState;
  } | null>(null);
  const resource = useRef<ReturnType<typeof createNativeConversations> | null>(
    null,
  );
  const consent = useRef<ReturnType<typeof createMobileAiModeConsent> | null>(
    null,
  );
  const [consentView, setConsentView] = useState<AiModeConsentView>({
    phase: "closed",
  });
  const [showLegal, setShowLegal] = useState(false);
  const [catalog, setCatalog] = useState(initialView === "assistants");
  const initialBoard = useRef(board);
  initialBoard.current = board;
  useEffect(() => {
    setSnapshot(null);
    setConsentView({ phase: "closed" });
    setCatalog(initialView === "assistants");
    if (
      !access.sessionTicket.active() ||
      initialBoard.current.user.id !== access.userId
    )
      return;
    const current = createNativeConversations({
      base,
      access,
      board: initialBoard.current,
      fetch: expoFetch,
      uuid: randomUUID,
      publish: (state) => setSnapshot({ access, state }),
      onAccessDenied: () => callbacks.current.onAccessDenied(),
      onBalanceChanged: () => callbacks.current.onBalanceChanged(),
    });
    resource.current = current;
    const currentConsent = createMobileAiModeConsent({
      base,
      token: access.token,
      userId: access.userId,
      ticket: access.sessionTicket,
      fetch: expoFetch,
      refresh: () => current.refreshBoard(),
      select: (mode) => current.mode(mode),
      publish: setConsentView,
      onAccessDenied: () => callbacks.current.onAccessDenied(),
    });
    consent.current = currentConsent;
    void current.load();
    return () => {
      currentConsent.dispose();
      current.dispose();
      if (resource.current === current) resource.current = null;
      if (consent.current === currentConsent) consent.current = null;
    };
  }, [base, access, initialView]);
  const current =
    access.sessionTicket.active() && snapshot?.access === access
      ? snapshot.state
      : null;
  const busy = !current || !!current.busy || consentView.phase !== "closed";
  const actions = current ? resource.current : null;
  const close = () => {
    consent.current?.dispose();
    resource.current?.dispose();
    onClose();
  };
  const selectMode = (mode: AiModeId) => {
    if (busy || !actions || !current) return;
    const option = current.board.aiAccess.modes?.options.find(
      (item) => item.id === mode,
    );
    if (option?.available && option.consentRequired)
      void consent.current?.open(mode);
    else actions.mode(mode);
  };
  const readyConsent =
    consentView.phase === "ready" || consentView.phase === "saving"
      ? consentView
      : null;
  const available =
    current &&
    isAiModeAvailable(
      current.board.aiAccess.modes,
      current.mode,
      current.board.provider !== "unconfigured",
    );
  const navigation = current ? (
    <View style={styles.toolbar}>
      {current.thread ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() => actions?.list()}
          style={styles.textButton}
        >
          <Text style={styles.link}>
            {catalog ? "К помощникам" : "Все диалоги"}
          </Text>
        </Pressable>
      ) : (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() => setCatalog((value) => !value)}
          style={styles.textButton}
        >
          <Text style={styles.link}>
            {catalog ? "Список диалогов" : "Новый диалог"}
          </Text>
        </Pressable>
      )}
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        onPress={() =>
          void (current.thread ? actions?.refresh() : actions?.load())
        }
        style={styles.textButton}
      >
        <Text style={styles.link}>Обновить</Text>
      </Pressable>
    </View>
  ) : null;
  return (
    <Modal visible animationType="slide" onRequestClose={close}>
      <SafeAreaProvider style={styles.screen}>
        <KeyboardAvoidingView
          style={styles.screen}
          behavior={Platform.OS === "ios" ? "padding" : "height"}
        >
          <SafeAreaView style={styles.screen}>
            <View style={styles.header}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Вернуться на главную"
                onPress={close}
                style={styles.textButton}
              >
                <Text style={styles.link}>Назад</Text>
              </Pressable>
              <Text accessibilityRole="header" style={styles.title}>
                {current?.thread ? "Диалог" : catalog ? "Помощники" : "Диалоги"}
              </Text>
              {current?.board.aiAccess.credit && (
                <Text style={styles.balance}>
                  {formatSignedMoneyMicros(
                    current.board.aiAccess.credit.availableMicros,
                  )}{" "}
                  ₽
                </Text>
              )}
            </View>
            <View style={styles.main}>
              {!current ? (
                <View style={styles.content}>
                  <ActivityIndicator
                    accessibilityLabel={
                      catalog ? "Загружаем помощников" : "Загружаем диалоги"
                    }
                  />
                  <Text>
                    {catalog ? "Загружаем помощников…" : "Загружаем диалоги…"}
                  </Text>
                </View>
              ) : (
                <>
                  {!current.thread && navigation}
                  {!!current.error && (
                    <Text accessibilityRole="alert" style={styles.error}>
                      {current.error}
                    </Text>
                  )}
                  {!!current.notice && (
                    <Text
                      accessibilityLiveRegion="polite"
                      style={styles.notice}
                    >
                      {current.notice}
                    </Text>
                  )}
                  {current.thread ? (
                    <>
                      <ScrollView
                        style={styles.history}
                        contentContainerStyle={styles.messages}
                        keyboardShouldPersistTaps="handled"
                        accessibilityLabel="История диалога"
                      >
                        {navigation}
                        <View style={styles.threadHeading}>
                          <Image
                            source={conversationAsset(
                              current.thread.assistantKey,
                            )}
                            style={styles.threadPortrait}
                            resizeMode="contain"
                            accessible={false}
                          />
                          <Text
                            accessibilityRole="header"
                            style={[
                              styles.threadTitle,
                              styles.threadHeadingTitle,
                            ]}
                          >
                            {conversationTitle(current.thread)}
                          </Text>
                        </View>
                        {current.nextMessage && (
                          <Button
                            title="Загрузить предыдущие сообщения"
                            disabled={busy}
                            onPress={() => void actions?.older()}
                          />
                        )}
                        {!current.messages.length && !current.pendingText && (
                          <Text style={styles.muted}>
                            Напишите первый вопрос помощнику.
                          </Text>
                        )}
                        {current.messages.map((message) => (
                          <View
                            key={message.id}
                            style={[
                              styles.message,
                              message.role === "user"
                                ? styles.userMessage
                                : styles.assistantMessage,
                            ]}
                          >
                            <View style={styles.messageHeading}>
                              {message.role === "assistant" && (
                                <Image
                                  source={assistantAssets[message.agentKey]}
                                  style={styles.messagePortrait}
                                  resizeMode="contain"
                                  accessible={false}
                                />
                              )}
                              <Text style={[styles.meta, styles.portraitCopy]}>
                                {message.role === "user"
                                  ? "Вы"
                                  : assistantTitle(message.agentKey)}
                              </Text>
                            </View>
                            <Text selectable style={styles.copy}>
                              {message.content}
                            </Text>
                            <MobileMessageSources
                              message={message}
                              ticket={access.sessionTicket}
                              open={(url) => Linking.openURL(url)}
                              onOpenError={(error) => Alert.alert(error)}
                            />
                            {messageInterruptionLabel(message) && (
                              <Text style={styles.muted}>
                                {messageInterruptionLabel(message)}
                              </Text>
                            )}
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={
                                message.favorite
                                  ? "Убрать сообщение из избранного"
                                  : "Добавить сообщение в избранное"
                              }
                              accessibilityState={{ disabled: busy }}
                              disabled={busy}
                              onPress={() => void actions?.favorite(message)}
                              style={styles.textButton}
                            >
                              <Text style={styles.link}>
                                {message.favorite
                                  ? "★ В избранном"
                                  : "☆ В избранное"}
                              </Text>
                            </Pressable>
                          </View>
                        ))}
                        {!!current.pendingText && (
                          <View style={[styles.message, styles.userMessage]}>
                            <Text style={styles.meta}>Вы · отправлено</Text>
                            <Text selectable style={styles.copy}>
                              {current.pendingText}
                            </Text>
                          </View>
                        )}
                        {!!current.streamText && (
                          <View
                            style={[styles.message, styles.assistantMessage]}
                          >
                            <View style={styles.messageHeading}>
                              <Image
                                source={
                                  assistantAssets[
                                    current.thread.assistantKey ??
                                      current.thread.agentKey
                                  ]
                                }
                                style={styles.messagePortrait}
                                resizeMode="contain"
                                accessible={false}
                              />
                              <Text style={[styles.meta, styles.portraitCopy]}>
                                Помощник отвечает…
                              </Text>
                            </View>
                            <Text selectable style={styles.copy}>
                              {current.streamText}
                            </Text>
                          </View>
                        )}
                      </ScrollView>
                      <ScrollView
                        style={styles.composerViewport}
                        contentContainerStyle={styles.composer}
                        keyboardShouldPersistTaps="handled"
                        nestedScrollEnabled
                      >
                        {current.thread.closed ? (
                          <Text style={styles.muted}>
                            Диалог завершён. Создайте новый диалог.
                          </Text>
                        ) : (
                          <>
                            <MobileAiModeSelector
                              modes={current.board.aiAccess.modes}
                              selected={current.mode}
                              disabled={busy}
                              onSelect={selectMode}
                            />
                            <Field
                              label="Сообщение помощнику"
                              value={current.draft}
                              onChangeText={(value) => actions?.draft(value)}
                              editable={!busy}
                              multiline
                              style={styles.input}
                            />
                            {current.draftError ? (
                              <Text
                                accessibilityRole="alert"
                                style={styles.error}
                              >
                                {current.draftError}
                              </Text>
                            ) : current.draft.length >= 1000 ? (
                              <Text style={styles.muted}>
                                {chatCharacterCount(
                                  current.draft,
                                ).toLocaleString("ru-RU")}{" "}
                                / {CHAT_CHARACTER_LIMIT_LABEL} символов
                              </Text>
                            ) : null}
                            <Button
                              title={
                                current.busy === "sending"
                                  ? "Помощник отвечает…"
                                  : current.busy === "refreshing"
                                    ? "Обновляем историю…"
                                    : "Отправить"
                              }
                              disabled={
                                busy ||
                                current.needsRefresh ||
                                !current.draft.trim() ||
                                Boolean(current.draftError) ||
                                !current.board.aiAccess.granted ||
                                !available
                              }
                              onPress={() => void actions?.send()}
                            />
                            {current.busy === "sending" && (
                              <Button
                                title="Остановить ответ"
                                onPress={() => actions?.stop()}
                              />
                            )}
                            {current.needsRefresh && (
                              <Text style={styles.muted}>
                                Обновите историю перед следующим сообщением.
                              </Text>
                            )}
                            {!current.board.aiAccess.granted && (
                              <Text style={styles.muted}>
                                Сначала подтвердите необходимые условия в
                                аккаунте.
                              </Text>
                            )}
                            {!available && (
                              <Text style={styles.muted}>
                                Выберите доступный режим работы.
                              </Text>
                            )}
                          </>
                        )}
                      </ScrollView>
                    </>
                  ) : (
                    <ScrollView
                      style={styles.history}
                      contentContainerStyle={styles.content}
                      keyboardShouldPersistTaps="handled"
                    >
                      {catalog ? (
                        <>
                          <Text
                            accessibilityRole="header"
                            style={styles.threadTitle}
                          >
                            Выберите помощника
                          </Text>
                          {assistants.map((assistant) => (
                            <View style={styles.card} key={assistant.key}>
                              <View style={styles.catalogHeading}>
                                <Image
                                  source={assistantAssets[assistant.key]}
                                  style={styles.catalogPortrait}
                                  resizeMode="contain"
                                  accessible={false}
                                />
                                <View
                                  style={[
                                    styles.portraitCopy,
                                    styles.assistantDescription,
                                  ]}
                                >
                                  <Text style={styles.cardTitle}>
                                    {assistant.title}
                                  </Text>
                                  <Text style={styles.muted}>
                                    {assistant.description}
                                  </Text>
                                </View>
                              </View>
                              <Button
                                title={`Начать: ${assistant.title}`}
                                disabled={busy}
                                onPress={() =>
                                  void actions?.create(assistant.key)
                                }
                              />
                            </View>
                          ))}
                        </>
                      ) : (
                        <>
                          {!current.conversations.length && !current.busy && (
                            <Text style={styles.muted}>
                              Пока нет диалогов. Нажмите «Новый диалог», чтобы
                              выбрать помощника.
                            </Text>
                          )}
                          {current.conversations.map((thread) => (
                            <Pressable
                              key={thread.id}
                              accessibilityRole="button"
                              accessibilityLabel={`Открыть диалог: ${conversationTitle(thread)}`}
                              accessibilityState={{ disabled: busy }}
                              disabled={busy}
                              onPress={() => void actions?.open(thread.id)}
                              style={styles.card}
                            >
                              <View style={styles.catalogHeading}>
                                <Image
                                  source={conversationAsset(
                                    thread.assistantKey,
                                  )}
                                  style={styles.conversationPortrait}
                                  resizeMode="contain"
                                  accessible={false}
                                />
                                <Text
                                  style={[
                                    styles.cardTitle,
                                    styles.portraitCopy,
                                  ]}
                                >
                                  {conversationTitle(thread)}
                                </Text>
                              </View>
                              <Text numberOfLines={3} style={styles.muted}>
                                {thread.preview || "Новый диалог"}
                              </Text>
                              <Text style={styles.meta}>
                                {thread.closed
                                  ? "Завершён"
                                  : "Можно продолжить"}
                              </Text>
                            </Pressable>
                          ))}
                          {current.nextConversation && (
                            <Button
                              title="Загрузить ещё диалоги"
                              disabled={busy}
                              onPress={() => void actions?.load(true)}
                            />
                          )}
                        </>
                      )}
                      {current.busy && (
                        <ActivityIndicator
                          accessibilityLabel={
                            catalog
                              ? "Обновляем помощников"
                              : "Обновляем диалоги"
                          }
                        />
                      )}
                    </ScrollView>
                  )}
                </>
              )}
            </View>
            <MobileAiModeConsentModal
              view={consentView}
              onConfirm={(checked) => void consent.current?.confirm(checked)}
              onCancel={() => consent.current?.cancel()}
              onRetry={() => {
                if (consentView.phase !== "closed")
                  void consent.current?.open(consentView.mode);
              }}
              onLegal={() => setShowLegal(true)}
            />
            <Modal
              visible={showLegal && !!readyConsent}
              animationType="slide"
              onRequestClose={() => setShowLegal(false)}
            >
              <SafeAreaView style={styles.screen}>
                <ScrollView contentContainerStyle={styles.content}>
                  <Text accessibilityRole="header" style={styles.title}>
                    Условия обработки данных
                  </Text>
                  <Text selectable style={styles.copy}>
                    {readyConsent?.consent.policy.personalData.text}
                  </Text>
                  <Button
                    title="Назад к подтверждению"
                    onPress={() => setShowLegal(false)}
                  />
                </ScrollView>
              </SafeAreaView>
            </Modal>
          </SafeAreaView>
        </KeyboardAvoidingView>
      </SafeAreaProvider>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: tokens.color.background },
  main: { flex: 1, minHeight: 0 },
  header: {
    minHeight: 60,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    gap: 8,
    backgroundColor: tokens.color.surface,
    borderBottomWidth: 1,
    borderBottomColor: tokens.color.border,
  },
  title: { color: tokens.color.foreground, fontSize: 23, fontWeight: "700" },
  balance: {
    color: tokens.color.primaryStrong,
    fontWeight: "700",
    fontSize: 14,
  },
  toolbar: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: 16,
  },
  textButton: { minHeight: 44, justifyContent: "center", paddingVertical: 8 },
  link: { color: tokens.color.primaryStrong, fontWeight: "600" },
  history: { flex: 1, minHeight: 0, flexShrink: 1 },
  content: { padding: 16, gap: 16 },
  messages: { padding: 16, gap: 12 },
  threadTitle: {
    fontSize: 19,
    fontWeight: "700",
    color: tokens.color.foreground,
    marginHorizontal: 16,
    marginBottom: 8,
  },
  threadHeading: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    marginHorizontal: 16,
    marginBottom: 8,
  },
  threadHeadingTitle: { flex: 1, marginHorizontal: 0, marginBottom: 0 },
  catalogHeading: { flexDirection: "row", alignItems: "center", gap: 14 },
  assistantDescription: { gap: 8 },
  portraitCopy: { flex: 1, minWidth: 0 },
  catalogPortrait: { width: 96, height: 96, borderRadius: 18 },
  conversationPortrait: { width: 56, height: 56, borderRadius: 14 },
  threadPortrait: { width: 48, height: 48, borderRadius: 12 },
  messageHeading: { flexDirection: "row", alignItems: "center", gap: 8 },
  messagePortrait: { width: 32, height: 32, borderRadius: 9 },
  card: {
    backgroundColor: tokens.color.surface,
    borderRadius: 20,
    padding: 20,
    gap: 12,
    borderWidth: 1,
    borderColor: tokens.color.border,
  },
  cardTitle: {
    fontSize: 18,
    color: tokens.color.foreground,
    fontWeight: "700",
  },
  message: {
    padding: 16,
    borderRadius: 18,
    gap: 8,
    borderWidth: 1,
    borderColor: tokens.color.border,
  },
  userMessage: { backgroundColor: "#eef1ff", marginLeft: 24 },
  assistantMessage: { backgroundColor: tokens.color.surface, marginRight: 12 },
  copy: { color: tokens.color.foreground, fontSize: 16, lineHeight: 24 },
  meta: { color: tokens.color.muted, fontSize: 12 },
  muted: { color: tokens.color.muted, lineHeight: 21 },
  // Keep a scrollable part of the history even with a tall IME, larger text,
  // or an expanded mode picker. Composer controls remain reachable by scrolling.
  composerViewport: {
    maxHeight: "75%",
    minHeight: 0,
    flexGrow: 0,
    flexShrink: 1,
  },
  composer: {
    padding: 12,
    gap: 8,
    backgroundColor: tokens.color.surface,
    borderTopWidth: 1,
    borderTopColor: tokens.color.border,
  },
  input: { maxHeight: 120, minHeight: 48, textAlignVertical: "top" },
  error: { color: tokens.color.danger, marginHorizontal: 16, marginBottom: 8 },
  notice: { color: tokens.color.muted, marginHorizontal: 16, marginBottom: 8 },
});
