import { useEffect, useMemo, useRef, useState } from "react";
import {
  BackHandler,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
} from "react-native";
import { fetch as expoFetch } from "expo/fetch";
import { createClient } from "@citygo/api-client";
import { Button, Card, Field } from "@citygo/ui-native";
import { tokens } from "@citygo/design-tokens";
import { MobileServiceConsents } from "./service-consents";
import {
  changeServiceConsent,
  createServiceConsentForm,
  currentServiceConsentForm,
  serviceConsentChoice,
  type ServiceConsentForm,
} from "./service-consent-state";
import {
  createEmailRegistrationFlow,
  emailRegistrationClock,
  initialEmailRegistrationView,
} from "./email-registration-state";

export function MobileEmailRegistration({
  base,
  sessionSignal,
  disabled = false,
  onBack,
  onRegistered,
}: {
  base: string;
  sessionSignal: AbortSignal;
  disabled?: boolean;
  onBack: () => void;
  onRegistered: (token: string) => Promise<void>;
}) {
  const [view, setView] = useState(initialEmailRegistrationView);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [now, setNow] = useState(Date.now);
  const [form, setForm] = useState<ServiceConsentForm | null>(null);
  const flow = useRef<ReturnType<typeof createEmailRegistrationFlow> | null>(
    null,
  );
  const registered = useRef(onRegistered);
  const consentScope = useMemo(
    () => ({ context: "native-email-register", signal: sessionSignal }),
    [sessionSignal],
  );
  useEffect(() => {
    registered.current = onRegistered;
  }, [onRegistered]);
  useEffect(() => {
    setEmail("");
    setPassword("");
    setCode("");
    setForm(null);
    setView(initialEmailRegistrationView());
    if (disabled) return;
    const current = createEmailRegistrationFlow({
      signal: sessionSignal,
      api: (signal) =>
        createClient(base, {
          native: true,
          fetch: expoFetch,
          signal: () => signal,
        }),
      onChange: setView,
      // The parent additionally guards its asynchronous SecureStore/session work.
      onRegistered: (token) => registered.current(token),
    });
    flow.current = current;
    setView(current.snapshot());
    void current.load();
    const clearFields = () => {
      setEmail("");
      setPassword("");
      setCode("");
      setForm(null);
    };
    sessionSignal.addEventListener("abort", clearFields, { once: true });
    return () => {
      sessionSignal.removeEventListener("abort", clearFields);
      current.dispose();
      if (flow.current === current) flow.current = null;
    };
  }, [base, sessionSignal, disabled]);
  useEffect(() => {
    setForm(
      view.stage === "form" && view.policy
        ? createServiceConsentForm(view.policy, consentScope)
        : null,
    );
  }, [view.policy, view.stage, consentScope]);
  useEffect(() => {
    if (!view.challenge) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [view.challenge]);
  const clock = view.challenge
    ? emailRegistrationClock(view.challenge, now)
    : null;
  useEffect(() => {
    if (clock?.expired) flow.current?.expire();
  }, [clock?.expired]);
  function back() {
    flow.current?.dispose();
    flow.current = null;
    setEmail("");
    setPassword("");
    setCode("");
    setForm(null);
    onBack();
  }
  useEffect(() => {
    const subscription = BackHandler.addEventListener(
      "hardwareBackPress",
      () => {
        back();
        return true;
      },
    );
    return () => subscription.remove();
  });
  const currentForm =
    form?.policy === view.policy
      ? currentServiceConsentForm(form, consentScope)
      : null;
  const choice = serviceConsentChoice(currentForm, consentScope);
  const busy = disabled || view.busy || sessionSignal.aborted;
  function submit() {
    if (busy) return;
    if (view.stage === "code") {
      const input = code;
      setCode("");
      void flow.current?.confirm(input);
    } else {
      const input = { email, password, consents: choice };
      setPassword("");
      void flow.current?.begin(input);
    }
  }
  function restart() {
    setEmail("");
    setPassword("");
    setCode("");
    setForm(null);
    flow.current?.restart();
  }
  return (
    <KeyboardAvoidingView
      style={styles.page}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
      >
        <Card>
          <Text accessibilityRole="header" style={styles.title}>
            {view.stage === "code"
              ? "Подтвердите почту"
              : view.stage === "complete"
                ? "Почта подтверждена"
                : "Создать аккаунт"}
          </Text>
          {!!view.error && (
            <Text accessibilityRole="alert" style={styles.error}>
              {view.error}
            </Text>
          )}
          {!!view.notice && (
            <Text accessibilityLiveRegion="polite" style={styles.body}>
              {view.notice}
            </Text>
          )}
          {view.stage === "loading" && (
            <Text style={styles.muted}>Подождите…</Text>
          )}
          {view.stage === "form" && (
            <>
              <Field
                label="Email"
                value={email}
                onChangeText={setEmail}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="email"
                keyboardType="email-address"
                maxLength={254}
                editable={!busy}
              />
              <Field
                label="Пароль"
                value={password}
                onChangeText={setPassword}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="new-password"
                textContentType="newPassword"
                maxLength={128}
                editable={!busy}
              />
              <Text style={styles.muted}>От 6 до 128 символов.</Text>
              {currentForm && (
                <MobileServiceConsents
                  form={currentForm}
                  disabled={busy}
                  onChange={(purpose, granted) =>
                    setForm((current) =>
                      current?.policy === view.policy && !sessionSignal.aborted
                        ? changeServiceConsent(current, purpose, granted)
                        : null,
                    )
                  }
                />
              )}
              <Button
                title={view.busy ? "Подождите…" : "Получить код"}
                disabled={busy || !choice || !email || !password}
                onPress={submit}
              />
            </>
          )}
          {view.stage === "code" && (
            <>
              <Field
                label="Код из письма"
                value={code}
                onChangeText={(value) =>
                  setCode(value.replace(/[^0-9]/g, "").slice(0, 6))
                }
                keyboardType="number-pad"
                autoComplete="one-time-code"
                textContentType="oneTimeCode"
                maxLength={6}
                editable={!busy}
              />
              <Button
                title={view.busy ? "Подождите…" : "Подтвердить почту"}
                disabled={busy || code.length !== 6 || !!clock?.expired}
                onPress={submit}
              />
              <Button
                title={
                  clock?.resendSeconds
                    ? `Отправить снова через ${clock.resendSeconds} с`
                    : "Отправить код повторно"
                }
                disabled={busy || !!clock?.expired || !!clock?.resendSeconds}
                onPress={() => {
                  setCode("");
                  void flow.current?.resend();
                }}
              />
              <Pressable
                accessibilityRole="button"
                onPress={restart}
                style={styles.linkButton}
              >
                <Text style={styles.link}>Указать другую почту</Text>
              </Pressable>
            </>
          )}
          {view.stage === "unavailable" && (
            <Button
              title="Повторить проверку"
              disabled={busy}
              onPress={() => void flow.current?.load()}
            />
          )}
          <Pressable
            accessibilityRole="button"
            onPress={back}
            style={styles.linkButton}
          >
            <Text style={styles.link}>Назад ко входу</Text>
          </Pressable>
        </Card>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: tokens.color.background },
  content: { flexGrow: 1, padding: tokens.space.md, justifyContent: "center" },
  title: { color: tokens.color.foreground, fontSize: 28, fontWeight: "700" },
  body: { color: tokens.color.foreground, fontSize: 14, lineHeight: 21 },
  muted: { color: tokens.color.muted, fontSize: 14, lineHeight: 21 },
  error: { color: tokens.color.danger, fontSize: 14, lineHeight: 21 },
  linkButton: {
    paddingVertical: tokens.space.sm,
    minHeight: 44,
    justifyContent: "center",
  },
  link: { color: tokens.color.primaryStrong, textAlign: "center" },
});
