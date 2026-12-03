import { useEffect, useRef, useState } from "react";
import {
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as SecureStore from "expo-secure-store";
import { fetch as expoFetch } from "expo/fetch";
import { useFonts } from "expo-font";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import {
  createClient,
  createSessionGuard,
  createSessionLogout,
  createSessionStorage,
  type SessionTicket,
} from "@citygo/api-client";
import {
  changePasswordSchema,
  loginSchema,
  type Dashboard,
} from "@citygo/contracts";
import { tokens } from "@citygo/design-tokens";
import { Button, Card, Field } from "@citygo/ui-native";
import { MobileEmailRegistration } from "./src/email-registration";
import { MobilePasswordRecovery } from "./src/password-recovery";
import { MobilePersonalPlan, type MobilePlanAccess } from "./src/personal-plan";
import { MobileWalletProfile } from "./src/wallet-profile";
import { clearDeletedAccountWallet } from "./src/wallet-profile-state";
import { MobileNativeConversations } from "./src/native-conversations";
import { MobileServiceConsents } from "./src/service-consents";
import {
  changeServiceConsent,
  createServiceConsentForm,
  serviceConsentChoice,
  type ServiceConsentForm,
} from "./src/service-consent-state";
import { nativeRuntimeConfig } from "./src/native-config";
import citygoIcon from "../web/src/app/icon.png";
import manropeFont from "../web/src/app/fonts/Manrope.ttf";

const routing = nativeRuntimeConfig(
  process.env.EXPO_PUBLIC_API_URL,
  process.env.EXPO_PUBLIC_WEB_URL,
  __DEV__,
);
const tokenStore = createSessionStorage({
  get: () => SecureStore.getItemAsync("citygo.session"),
  set: (token) => SecureStore.setItemAsync("citygo.session", token),
  remove: () => SecureStore.deleteItemAsync("citygo.session"),
});
type Page =
  "home" | "plan" | "conversations" | "assistants" | "wallet" | "delete";

export default function App() {
  const [fontsLoaded] = useFonts({ Manrope: manropeFont });
  const [lifetime] = useState(createSessionGuard);
  const [logoutAttempt] = useState(() => createSessionLogout(tokenStore));
  const token = useRef<string | null>(null);
  const [authEpoch, setAuthEpoch] = useState(0);
  const [board, setBoard] = useState<Dashboard | null>(null);
  const [access, setAccess] = useState<MobilePlanAccess | null>(null);
  const [page, setPage] = useState<Page>("home");
  const [mode, setMode] = useState<"login" | "register" | "recover">("login");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  const refreshSequence = useRef(0);
  const [storageBlocked, setStorageBlocked] = useState(false);
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [passwordChange, setPasswordChange] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [deletionPassword, setDeletionPassword] = useState("");
  const deletionOrigin = useRef<"home" | "wallet">("home");
  const pendingDeletion = useRef<{ userId: string; reference: string } | null>(
    null,
  );
  const [consentForm, setConsentForm] = useState<ServiceConsentForm | null>(
    null,
  );
  const [consentRetry, setConsentRetry] = useState(0);
  const [consentError, setConsentError] = useState("");
  const authTicket = useRef(lifetime.capture());
  if (!authTicket.current.active()) authTicket.current = lifetime.capture();
  const renderedAuthTicket = authTicket.current;

  function resetView() {
    lifetime.reset();
    authTicket.current = lifetime.capture();
    setAuthEpoch((v) => v + 1);
    setBoard(null);
    setAccess(null);
    setPage("home");
    setEmail("");
    setDeletionPassword("");
    setPassword("");
    setCurrentPassword("");
    setNewPassword("");
    setPasswordChange(false);
    setMode("login");
    setConsentForm(null);
    setError("");
    setNotice("");
    setConnectionFailed(false);
  }
  function client(ticket: SessionTicket, credential = token.current) {
    return createClient(routing.api, {
      native: true,
      fetch: expoFetch,
      token: () => credential,
      signal: () => ticket.signal,
      onUnauthorized: () => {
        if (credential && ticket.active() && token.current === credential)
          void endSession(false);
      },
    });
  }
  async function refresh(
    ticket = lifetime.capture(),
    credential = token.current,
  ) {
    if (!credential) throw new Error("Войдите в аккаунт CityGo.");
    ticket.check();
    const sequence = ++refreshSequence.current;
    const next = await client(ticket, credential).dashboard();
    ticket.check();
    if (sequence !== refreshSequence.current) return;
    if (lifetime.ownerChanged(next.user.id)) {
      await endSession(false);
      throw new Error("Сессия изменилась. Войдите снова.");
    }
    setBoard(next);
    setAccess((current) =>
      current?.token === credential && current.userId === next.user.id
        ? current
        : { token: credential, userId: next.user.id, sessionTicket: ticket },
    );
    setConnectionFailed(false);
  }
  async function endSession(revoke: boolean) {
    const oldToken = token.current;
    token.current = null;
    resetView();
    setReady(true);
    setStorageBlocked(true);
    const ticket = lifetime.capture();
    try {
      const result = await logoutAttempt.run(
        revoke && oldToken
          ? async () => {
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), 10000);
              try {
                await createClient(routing.api, {
                  native: true,
                  fetch: expoFetch,
                  token: () => oldToken,
                  signal: () => controller.signal,
                }).logout();
              } finally {
                clearTimeout(timer);
              }
            }
          : undefined,
      );
      ticket.check();
      if (pendingDeletion.current) {
        const { userId, reference } = pendingDeletion.current;
        await clearDeletedAccountWallet(userId, SecureStore.deleteItemAsync);
        ticket.check();
        pendingDeletion.current = null;
        setStorageBlocked(false);
        setNotice(
          `Аккаунт удалён. Номер обращения: ${reference}. По вопросу оплаченного остатка напишите на citygo.rf@gmail.com и укажите этот номер.`,
        );
        return;
      }
      setStorageBlocked(false);
      setNotice(
        revoke
          ? result.serverRevoked
            ? "Вы вышли из аккаунта."
            : "Вы вышли на этом устройстве. Сервер недоступен."
          : "Войдите в аккаунт снова.",
      );
    } catch {
      if (ticket.active())
        setError("Не удалось очистить сохранённый вход. Повторите очистку.");
    }
  }
  async function run(task: (ticket: SessionTicket) => Promise<void>) {
    if (operation.current || storageBlocked) return;
    operation.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const ticket = lifetime.capture();
    try {
      await task(ticket);
    } catch (failure) {
      if (ticket.active())
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось выполнить действие. Проверьте соединение.",
        );
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }
  async function installSession(credential: string, ticket: SessionTicket) {
    ticket.check();
    await tokenStore.save(credential, ticket);
    ticket.check();
    token.current = credential;
    await refresh(ticket, credential);
    ticket.check();
    setPassword("");
    setMode("login");
    setReady(true);
  }
  useEffect(() => {
    const ticket = lifetime.capture();
    void (async () => {
      try {
        let saved: string | null;
        try {
          saved = await tokenStore.load(ticket);
        } catch (failure) {
          if (ticket.active()) setStorageBlocked(true);
          throw failure;
        }
        ticket.check();
        token.current = saved;
        if (saved) await refresh(ticket, saved);
      } catch {
        if (ticket.active()) {
          setConnectionFailed(Boolean(token.current));
          setError(
            "Не удалось восстановить вход. Проверьте интернет и повторите.",
          );
        }
      } finally {
        if (ticket.active()) setReady(true);
      }
    })();
    return () => lifetime.reset();
    // This subscription belongs only to the mounted application lifetime.
  }, [lifetime]);

  const consentContext = board?.user.serviceConsentRequired
    ? board.user.id
    : null;
  useEffect(() => {
    setConsentForm(null);
    setConsentError("");
    if (!consentContext || !access || access.sessionTicket.signal.aborted)
      return;
    let mounted = true;
    const ticket = access.sessionTicket;
    void client(ticket, access.token)
      .accountConsents()
      .then(({ policy }) => {
        if (mounted && ticket.active())
          setConsentForm(
            createServiceConsentForm(policy, {
              context: consentContext,
              signal: ticket.signal,
            }),
          );
      })
      .catch(() => {
        if (mounted && ticket.active())
          setConsentError("Не удалось загрузить условия.");
      });
    return () => {
      mounted = false;
    };
    // The request is guarded by the access ticket, never another user's token.
  }, [consentContext, access, consentRetry]);

  function signIn() {
    const input = loginSchema.safeParse({ email, password });
    if (!input.success) {
      setError("Введите логин или почту и пароль.");
      return;
    }
    void run(async (ticket) => {
      try {
        await tokenStore.clear(ticket);
      } catch {
        if (ticket.active()) setStorageBlocked(true);
        throw new Error("Не удалось очистить прежний вход. Повторите очистку.");
      }
      const result = await client(ticket, null).auth(
        "login",
        input.data.email,
        input.data.password,
      );
      ticket.check();
      if (!result.token) throw new Error("Сервер не подтвердил вход.");
      await installSession(result.token, ticket);
    });
  }
  function changePassword() {
    const input = changePasswordSchema.safeParse({
      currentPassword,
      password: newPassword,
    });
    if (!input.success || !board) {
      setError("Введите текущий и новый пароль от 6 до 128 символов.");
      return;
    }
    const owner = board.user.id;
    void run(async (ticket) => {
      const result = await client(ticket).changePassword(
        input.data.currentPassword,
        input.data.password,
      );
      ticket.check();
      if (!result.token || result.user.id !== owner) {
        await endSession(false);
        return;
      }
      await tokenStore.save(result.token, ticket);
      ticket.check();
      token.current = result.token;
      setAccess(null);
      setPage("home");
      lifetime.reset(owner);
      authTicket.current = lifetime.capture();
      setAuthEpoch((v) => v + 1);
      await refresh(authTicket.current, result.token);
      setPasswordChange(false);
      setCurrentPassword("");
      setNewPassword("");
      setNotice("Пароль изменён.");
    });
  }
  function beginDeletion() {
    if (operation.current) return;
    setDeletionPassword("");
    setError("");
    setNotice("");
    deletionOrigin.current = page === "wallet" ? "wallet" : "home";
    setPage("delete");
  }
  function cancelDeletion() {
    if (operation.current) return;
    setDeletionPassword("");
    setError("");
    setPage(deletionOrigin.current);
  }
  function confirmDeletion() {
    if (!board || !access || !deletionPassword || page !== "delete") return;
    const owner = board.user.id;
    const input = { password: deletionPassword, confirm: true as const };
    setDeletionPassword("");
    void run(async (ticket) => {
      const { reference } = await client(ticket, access.token).deleteAccount(
        input,
      );
      ticket.check();
      pendingDeletion.current = { userId: owner, reference };
      await endSession(false);
    });
  }
  const mayDelete = board && (!board.user.role || board.user.role === "user");
  const mustChangePassword = Boolean(board?.user.mustChangePassword);
  const blocked = busy || storageBlocked;
  const font = fontsLoaded ? styles.font : undefined;
  const money = board?.aiAccess.credit
    ? (board.aiAccess.credit.availableMicros / 1_000_000).toLocaleString(
        "ru-RU",
        { minimumFractionDigits: 2, maximumFractionDigits: 2 },
      )
    : "—";
  function leaveAuthentication(next: "login" | "register" | "recover") {
    if (blocked) return;
    token.current = null;
    resetView();
    setMode(next);
    setReady(true);
    // A cancelled confirmation may already be writing SecureStore. Queue the
    // deletion after that write so Back cannot resurrect a saved credential.
    setStorageBlocked(true);
    const ticket = lifetime.capture();
    void tokenStore
      .clear()
      .then(() => {
        if (ticket.active()) setStorageBlocked(false);
      })
      .catch(() => {
        if (ticket.active())
          setError("Не удалось очистить прежний вход. Повторите очистку.");
      });
  }
  const authScreen =
    !board && ready && !storageBlocked && !connectionFailed ? (
      mode === "register" ? (
        <MobileEmailRegistration
          key={`register:${authEpoch}`}
          base={routing.api}
          sessionSignal={renderedAuthTicket.signal}
          disabled={blocked}
          onBack={() => leaveAuthentication("login")}
          onRegistered={async (credential) => {
            const ticket = renderedAuthTicket;
            ticket.check();
            if (storageBlocked)
              throw new Error("Сначала очистите прежний вход.");
            try {
              await tokenStore.clear(ticket);
            } catch {
              if (ticket.active()) setStorageBlocked(true);
              throw new Error("Не удалось сохранить вход.");
            }
            await installSession(credential, ticket);
          }}
        />
      ) : mode === "recover" ? (
        <MobilePasswordRecovery
          key={`recover:${authEpoch}`}
          base={routing.api}
          sessionSignal={renderedAuthTicket.signal}
          disabled={blocked}
          onBack={() => leaveAuthentication("login")}
          onRecovered={async () => {
            const ticket = renderedAuthTicket;
            ticket.check();
            await tokenStore.clear(ticket);
            ticket.check();
            token.current = null;
            leaveAuthentication("login");
            setNotice("Пароль изменён. Войдите с новым паролем.");
          }}
        />
      ) : null
    ) : null;
  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.screen}>
        <StatusBar barStyle="dark-content" />
        <KeyboardAvoidingView
          style={styles.screen}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <View style={styles.header}>
            <View style={styles.brand}>
              <Image
                source={citygoIcon}
                style={styles.icon}
                accessibilityIgnoresInvertColors
              />
              <Text style={[styles.logo, font]}>ситиго</Text>
            </View>
            {board &&
              !mustChangePassword &&
              !board.user.serviceConsentRequired && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Баланс CityGo ${money} рублей. Пополнить`}
                  style={styles.balanceButton}
                  onPress={() => setPage("wallet")}
                >
                  <Text style={[styles.balance, font]}>{money} ₽</Text>
                </Pressable>
              )}
          </View>
          {authScreen ? (
            authScreen
          ) : (
            <ScrollView
              contentContainerStyle={styles.content}
              keyboardShouldPersistTaps="handled"
            >
              {!!error && (
                <Text accessibilityRole="alert" style={styles.error}>
                  {error}
                </Text>
              )}
              {!!notice && (
                <Text
                  selectable
                  accessibilityLiveRegion="polite"
                  style={styles.copy}
                >
                  {notice}
                </Text>
              )}
              {!ready ? (
                <Text>Загрузка CityGo…</Text>
              ) : storageBlocked ? (
                <Card>
                  <Text style={styles.title}>Нужно очистить прежний вход</Text>
                  <Button
                    title="Повторить очистку"
                    onPress={() => void endSession(false)}
                  />
                </Card>
              ) : connectionFailed && !board ? (
                <Card>
                  <Text style={styles.title}>Нет связи с CityGo</Text>
                  <Button
                    title="Повторить подключение"
                    disabled={busy}
                    onPress={() => void run((ticket) => refresh(ticket))}
                  />
                  <Button
                    title="Выйти на этом устройстве"
                    onPress={() => void endSession(true)}
                  />
                </Card>
              ) : !board ? (
                <Card>
                  <Text style={[styles.title, font]}>С возвращением</Text>
                  <Text style={styles.copy}>Войдите в свой аккаунт CityGo</Text>
                  <Field
                    label="Логин или электронная почта"
                    value={email}
                    onChangeText={setEmail}
                    autoCapitalize="none"
                    autoComplete="username"
                    maxLength={254}
                    editable={!blocked}
                  />
                  <Field
                    label="Пароль"
                    value={password}
                    onChangeText={setPassword}
                    secureTextEntry
                    autoComplete="current-password"
                    maxLength={128}
                    editable={!blocked}
                  />
                  <Button
                    title={busy ? "Входим…" : "Войти"}
                    disabled={blocked}
                    onPress={signIn}
                  />
                  <TextButton
                    title="Не помню пароль"
                    disabled={blocked}
                    onPress={() => leaveAuthentication("recover")}
                  />
                  <TextButton
                    title="Создать аккаунт"
                    disabled={blocked}
                    onPress={() => leaveAuthentication("register")}
                  />
                </Card>
              ) : mustChangePassword || passwordChange ? (
                <Card>
                  <Text style={[styles.title, font]}>Изменить пароль</Text>
                  {mustChangePassword && (
                    <Text>Перед продолжением замените временный пароль.</Text>
                  )}
                  <Field
                    label="Текущий пароль"
                    value={currentPassword}
                    onChangeText={setCurrentPassword}
                    secureTextEntry
                    autoComplete="current-password"
                    maxLength={128}
                    editable={!blocked}
                  />
                  <Field
                    label="Новый пароль"
                    value={newPassword}
                    onChangeText={setNewPassword}
                    secureTextEntry
                    autoComplete="new-password"
                    maxLength={128}
                    editable={!blocked}
                  />
                  <Button
                    title="Сохранить пароль"
                    onPress={changePassword}
                    disabled={blocked}
                  />
                  {!mustChangePassword && (
                    <TextButton
                      title="Отмена"
                      disabled={blocked}
                      onPress={() => {
                        setPasswordChange(false);
                        setCurrentPassword("");
                        setNewPassword("");
                      }}
                    />
                  )}
                </Card>
              ) : board.user.serviceConsentRequired ? (
                <Card>
                  <Text style={[styles.title, font]}>Перед продолжением</Text>
                  <Text>
                    Примите актуальные условия обработки данных. Рекламная
                    рассылка необязательна.
                  </Text>
                  {consentForm ? (
                    <MobileServiceConsents
                      form={consentForm}
                      disabled={blocked}
                      onChange={(purpose, granted) =>
                        setConsentForm((current) =>
                          current
                            ? changeServiceConsent(current, purpose, granted)
                            : null,
                        )
                      }
                    />
                  ) : (
                    <Text>{consentError || "Загружаем условия…"}</Text>
                  )}
                  {!!consentError && (
                    <TextButton
                      title="Повторить загрузку"
                      onPress={() => setConsentRetry((v) => v + 1)}
                    />
                  )}
                  <Button
                    title="Принять и продолжить"
                    disabled={blocked || !consentForm?.personalData}
                    onPress={() =>
                      void run(async (ticket) => {
                        const choice = serviceConsentChoice(consentForm, {
                          context: board.user.id,
                          signal: ticket.signal,
                        });
                        if (!choice) return;
                        await client(ticket).setAccountConsents(choice);
                        ticket.check();
                        await refresh(ticket);
                      })
                    }
                  />
                </Card>
              ) : (
                <>
                  <View style={styles.hero}>
                    <Text style={[styles.kicker, font]}>ВАШ НОВЫЙ ГОРОД</Text>
                    <Text style={[styles.heroTitle, font]}>
                      Переезд начинается{"\n"}с понятного шага
                    </Text>
                    <Text style={[styles.copy, font]}>
                      Планируйте, сохраняйте важное и общайтесь с помощниками.
                    </Text>
                  </View>
                  <Card>
                    <Text style={[styles.kicker, font]}>БАЛАНС CITYGO</Text>
                    <Text style={[styles.amount, font]}>{money} ₽</Text>
                    <Text style={styles.copy}>Для общения с помощниками</Text>
                    <Button
                      title="Пополнить баланс"
                      onPress={() => setPage("wallet")}
                    />
                  </Card>
                  <Card>
                    <Text style={[styles.title, font]}>Мой план</Text>
                    <Text style={styles.copy}>
                      Ваши сохранённые шаги и прогресс переезда.
                    </Text>
                    <Button
                      title="Открыть мой план"
                      onPress={() => setPage("plan")}
                    />
                  </Card>
                  <Card>
                    <Text style={[styles.title, font]}>Помощники рядом</Text>
                    <Text style={styles.copy}>
                      Обсудите переезд, жильё, работу и жизнь в новом городе.
                    </Text>
                    <Button
                      title="Выбрать помощника"
                      onPress={() => setPage("assistants")}
                    />
                  </Card>
                  <Card>
                    <Text style={[styles.title, font]}>Мой аккаунт</Text>
                    <Text selectable style={styles.copy}>
                      {board.user.email || board.user.username}
                    </Text>
                    <TextButton
                      title="Телефон, подарок и история баланса"
                      onPress={() => setPage("wallet")}
                    />
                    <TextButton
                      title="Изменить пароль"
                      onPress={() => setPasswordChange(true)}
                    />
                    <TextButton
                      title="Обновить данные"
                      disabled={busy}
                      onPress={() => void run((ticket) => refresh(ticket))}
                    />
                  </Card>
                </>
              )}
              {mayDelete && (
                <TextButton
                  title="Удалить аккаунт"
                  disabled={blocked}
                  onPress={beginDeletion}
                />
              )}
              {board && (
                <TextButton
                  title="Выйти из аккаунта"
                  onPress={() => void endSession(true)}
                />
              )}
            </ScrollView>
          )}
          {mayDelete && access && page === "delete" && (
            <Modal
              visible
              animationType="slide"
              onRequestClose={cancelDeletion}
            >
              <SafeAreaView style={styles.screen}>
                <ScrollView
                  contentContainerStyle={styles.content}
                  keyboardShouldPersistTaps="handled"
                >
                  <Card>
                    <Text
                      accessibilityRole="header"
                      style={[styles.title, font]}
                    >
                      Удаление аккаунта
                    </Text>
                    <Text selectable style={styles.copy}>
                      {board.user.email || board.user.username}
                    </Text>
                    <Text style={styles.copy}>
                      Вы потеряете доступ к диалогам и плану на всех
                      устройствах. Восстановить аккаунт после удаления нельзя.
                      Если у вас остался оплаченный баланс, сохраните номер
                      обращения после удаления для связи с поддержкой.
                    </Text>
                    <Field
                      label="Текущий пароль"
                      value={deletionPassword}
                      onChangeText={setDeletionPassword}
                      secureTextEntry
                      autoComplete="current-password"
                      maxLength={128}
                      editable={!blocked}
                    />
                    {!!error && (
                      <Text accessibilityRole="alert" style={styles.error}>
                        {error}
                      </Text>
                    )}
                    <Button
                      title={busy ? "Удаляем…" : "Удалить аккаунт навсегда"}
                      disabled={blocked || !deletionPassword}
                      onPress={confirmDeletion}
                    />
                    <TextButton
                      title="Отмена"
                      disabled={blocked}
                      onPress={cancelDeletion}
                    />
                  </Card>
                </ScrollView>
              </SafeAreaView>
            </Modal>
          )}
          {board &&
            !mustChangePassword &&
            !passwordChange &&
            !board.user.serviceConsentRequired && (
              <View style={styles.tabs}>
                {(
                  [
                    ["plan", "Мой план"],
                    ["conversations", "Диалоги"],
                    ["assistants", "Помощники"],
                    ["wallet", "Профиль"],
                  ] as const
                ).map(([destination, label]) => (
                  <Pressable
                    key={label}
                    accessibilityRole="button"
                    style={styles.tab}
                    onPress={() => setPage(destination)}
                  >
                    <Text style={[styles.tabLabel, font]}>{label}</Text>
                  </Pressable>
                ))}
              </View>
            )}
          {board &&
            access &&
            access.sessionTicket.active() &&
            !mustChangePassword &&
            !board.user.serviceConsentRequired && (
              <>
                {page === "wallet" && (
                  <MobileWalletProfile
                    key={`wallet:${authEpoch}`}
                    base={routing.api}
                    access={access}
                    credit={board.aiAccess.credit}
                    onDeleteAccount={mayDelete ? beginDeletion : undefined}
                    onBalanceChanged={() =>
                      refresh(access.sessionTicket, access.token)
                    }
                    onClose={() => setPage("home")}
                    onAccessDenied={() => void endSession(false)}
                  />
                )}
                {(page === "conversations" || page === "assistants") && (
                  <MobileNativeConversations
                    key={`${page}:${authEpoch}`}
                    base={routing.api}
                    access={access}
                    board={board}
                    initialView={
                      page === "assistants" ? "assistants" : "conversations"
                    }
                    onBalanceChanged={() =>
                      refresh(access.sessionTicket, access.token)
                    }
                    onClose={() => setPage("home")}
                    onAccessDenied={() => void endSession(false)}
                  />
                )}
                {page === "plan" && (
                  <MobilePersonalPlan
                    key={`plan:${authEpoch}`}
                    base={routing.api}
                    access={access}
                    xp={board.xp}
                    onClose={() => setPage("home")}
                    onAccessDenied={() => void endSession(false)}
                  />
                )}
              </>
            )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
function TextButton({
  title,
  onPress,
  disabled = false,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      accessibilityState={{ disabled }}
      onPress={onPress}
      style={styles.textButton}
    >
      <Text style={[styles.link, disabled && { opacity: 0.5 }]}>{title}</Text>
    </Pressable>
  );
}
const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: tokens.color.background },
  font: { fontFamily: "Manrope" },
  header: {
    minHeight: 72,
    paddingHorizontal: 18,
    paddingVertical: 12,
    backgroundColor: "#fff",
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 12,
  },
  brand: { flexDirection: "row", alignItems: "center", gap: 8 },
  icon: { width: 42, height: 42, resizeMode: "contain" },
  logo: { fontSize: 28, color: "#1a1d30", fontWeight: "800" },
  balanceButton: {
    borderWidth: 1,
    borderColor: tokens.color.border,
    padding: 10,
    borderRadius: 16,
  },
  balance: { fontWeight: "700", color: tokens.color.foreground },
  content: { padding: 16, paddingBottom: 28, gap: 18 },
  title: { fontSize: 23, fontWeight: "700", color: tokens.color.foreground },
  copy: { fontSize: 16, lineHeight: 25, color: tokens.color.foreground },
  hero: { paddingVertical: 12, gap: 14 },
  heroTitle: {
    fontSize: 30,
    lineHeight: 38,
    fontWeight: "800",
    color: tokens.color.foreground,
  },
  kicker: {
    color: tokens.color.primaryStrong,
    fontWeight: "700",
    fontSize: 12,
    letterSpacing: 0.6,
  },
  amount: { fontSize: 32, color: tokens.color.foreground, fontWeight: "800" },
  error: { color: tokens.color.danger, fontSize: 15, lineHeight: 23 },
  link: { color: tokens.color.primaryStrong, fontWeight: "600", fontSize: 15 },
  textButton: { paddingVertical: 12 },
  tabs: {
    flexDirection: "row",
    backgroundColor: "#fff",
    borderTopWidth: 1,
    borderColor: tokens.color.border,
    padding: 6,
    gap: 4,
  },
  tab: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 54,
    borderRadius: 14,
    backgroundColor: "#f3f5ff",
  },
  tabLabel: { fontSize: 11, color: tokens.color.foreground, fontWeight: "600" },
});
