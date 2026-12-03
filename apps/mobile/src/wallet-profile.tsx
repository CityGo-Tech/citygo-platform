import { useEffect, useRef, useState } from "react";
import {
  AppState,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import * as SecureStore from "expo-secure-store";
import { randomUUID } from "expo-crypto";
import { fetch as expoFetch } from "expo/fetch";
import {
  formatMoneyMicros,
  formatSignedMoneyMicros,
  type Dashboard,
} from "@citygo/contracts";
import { tokens } from "@citygo/design-tokens";
import { Card, Field } from "@citygo/ui-native";
import {
  createMobileWalletProfile,
  emptyMobileWalletState,
  walletAttemptKey,
  walletCheckoutUrl,
  walletPhoneClock,
  type MobileWalletAccess,
} from "./wallet-profile-state";

export type { MobileWalletAccess } from "./wallet-profile-state";

function Action({
  title,
  onPress,
  disabled,
  secondary = false,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  secondary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.action,
        secondary && styles.secondary,
        disabled && styles.disabled,
      ]}
    >
      <Text style={[styles.actionText, secondary && styles.secondaryText]}>
        {title}
      </Text>
    </Pressable>
  );
}
const dateLabel = (value: string) =>
  new Date(value).toLocaleDateString("ru-RU");
const historyLabels = {
  gift: "Подарок",
  topup: "Пополнение",
  spend: "Ответ помощника",
  refund: "Возврат",
};
const refundLabels = {
  reserved: "Готовится",
  unknown: "Проверяется",
  pending: "В обработке",
  succeeded: "Выполнен",
  canceled: "Отменён",
  review_required: "Проверяется",
};

export function MobileWalletProfile({
  base,
  access,
  credit,
  onBalanceChanged,
  onClose,
  onAccessDenied,
  onDeleteAccount,
}: {
  base: string;
  access: MobileWalletAccess;
  credit: Dashboard["aiAccess"]["credit"];
  onBalanceChanged: () => Promise<void>;
  onClose: () => void;
  onAccessDenied: () => void;
  onDeleteAccount?: () => void;
}) {
  const resource = useRef<ReturnType<typeof createMobileWalletProfile> | null>(
    null,
  );
  const callbacks = useRef({ onBalanceChanged, onAccessDenied });
  callbacks.current = { onBalanceChanged, onAccessDenied };
  const [state, setState] = useState(emptyMobileWalletState);
  const [amount, setAmount] = useState("100"),
    [email, setEmail] = useState("");
  const [phone, setPhone] = useState(""),
    [code, setCode] = useState("");
  const [now, setNow] = useState(Date.now);
  const [returned, setReturned] = useState(false);
  useEffect(() => {
    setState(emptyMobileWalletState());
    setPhone("");
    setCode("");
    setEmail("");
    setReturned(false);
    const key = walletAttemptKey(access.userId);
    const current = createMobileWalletProfile({
      base,
      access,
      fetch: expoFetch,
      requestId: randomUUID,
      store: {
        load: () => SecureStore.getItemAsync(key),
        save: (value) => SecureStore.setItemAsync(key, value),
        clear: () => SecureStore.deleteItemAsync(key),
      },
      // Only the validated server-owned hosted payment URL may leave this screen.
      openCheckout: (url) => Linking.openURL(url),
      onBalanceChanged: () => callbacks.current.onBalanceChanged(),
      onAccessDenied: () => callbacks.current.onAccessDenied(),
      publish: setState,
    });
    resource.current = current;
    void current.load();
    const clearInput = () => {
      setPhone("");
      setCode("");
      setEmail("");
    };
    access.sessionTicket.signal.addEventListener("abort", clearInput);
    return () => {
      access.sessionTicket.signal.removeEventListener("abort", clearInput);
      current.dispose();
      if (resource.current === current) resource.current = null;
    };
  }, [base, access.token, access.userId, access.sessionTicket.signal]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    let last = AppState.currentState;
    const listener = AppState.addEventListener("change", (next) => {
      if (next === "active" && last !== "active") setReturned(true);
      last = next;
    });
    return () => {
      clearInterval(timer);
      listener.remove();
    };
  }, []);
  function close() {
    resource.current?.dispose();
    setPhone("");
    setCode("");
    setEmail("");
    onClose();
  }
  const busy = state.busy || state.closed;
  const clock = walletPhoneClock(state.phoneChallenge, now);
  const retrySeconds = Math.max(
    0,
    Math.ceil((state.phoneRetryAt - now) / 1000),
  );
  const policy = state.phonePolicy;
  const giftGranted =
    !!state.giftReceipt ||
    policy?.giftStatus === "granted" ||
    !!credit?.bonusGranted;
  const phoneBound = policy?.giftStatus === "phone_bound";
  const eligible =
    policy?.phoneVerification === "required" &&
    policy.giftStatus === "eligible";
  const paymentStatus = state.order
    ? state.order.credited
      ? "Баланс пополнен."
      : {
          creating: "Платёж создаётся.",
          pending: "Ожидаем оплату.",
          succeeded: "Оплата подтверждена. Проверяем начисление.",
          canceled: "Платёж отменён.",
          review_required: "Платёж проверяется. Не оплачивайте повторно.",
        }[state.order.status]
    : "Статус предыдущей попытки пока не подтверждён. Не оплачивайте повторно.";
  return (
    <Modal visible animationType="slide" onRequestClose={close}>
      <SafeAreaView style={styles.screen}>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.heading}>
            <Text accessibilityRole="header" style={styles.title}>
              Баланс и профиль
            </Text>
            <Action title="Назад" onPress={close} secondary />
          </View>
          {!!state.error && (
            <Text accessibilityRole="alert" style={styles.error}>
              {state.error}
            </Text>
          )}
          {!!state.notice && (
            <Text accessibilityLiveRegion="polite" style={styles.copy}>
              {state.notice}
            </Text>
          )}
          {state.closed ? (
            <Text style={styles.copy}>Сессия завершилась. Войдите снова.</Text>
          ) : (
            <>
              <Card>
                <Text style={styles.label}>БАЛАНС CITYGO</Text>
                <Text style={styles.balance}>
                  {credit
                    ? `${formatSignedMoneyMicros(credit.availableMicros)} ₽`
                    : "—"}
                </Text>
                {(credit?.outstandingDebtMicros ?? 0) > 0 && (
                  <Text style={styles.copy}>
                    Погасите задолженность пополнением.
                  </Text>
                )}
                {!!credit?.pending?.length && (
                  <Text style={styles.copy}>
                    Последняя операция ещё обрабатывается.
                  </Text>
                )}
                <Action
                  title="Обновить баланс"
                  disabled={busy}
                  secondary
                  onPress={() => void resource.current?.refresh()}
                />
              </Card>
              <Card>
                <Text accessibilityRole="header" style={styles.cardTitle}>
                  Пополнить баланс
                </Text>
                {state.attempt ? (
                  <>
                    <Text style={styles.copy}>
                      Сумма:{" "}
                      {formatMoneyMicros(state.attempt.amountKopeks * 10_000)} ₽
                    </Text>
                    <Text style={styles.copy}>{paymentStatus}</Text>
                    {returned && !state.order?.credited && (
                      <Text style={styles.copy}>
                        Вернулись после оплаты? Проверьте её статус.
                      </Text>
                    )}
                    {!!state.order && !!walletCheckoutUrl(state.order) && (
                      <Action
                        title="Продолжить оплату"
                        disabled={busy}
                        onPress={() => void resource.current?.openPayment()}
                      />
                    )}
                    {state.canResumeCreation && (
                      <>
                        {state.resumeNeedsEmail && (
                          <Field
                            label="Та же почта для чека"
                            value={email}
                            onChangeText={setEmail}
                            keyboardType="email-address"
                            autoCapitalize="none"
                            autoComplete="email"
                            maxLength={254}
                            editable={!busy}
                          />
                        )}
                        <Action
                          title="Продолжить создание"
                          disabled={
                            busy ||
                            !state.paymentsAvailable ||
                            (state.resumeNeedsEmail && !email.trim())
                          }
                          onPress={() =>
                            void resource.current?.resumePayment(email)
                          }
                        />
                      </>
                    )}
                    <Action
                      title="Проверить оплату"
                      disabled={busy}
                      secondary
                      onPress={() => {
                        setReturned(false);
                        void resource.current?.checkPayment();
                      }}
                    />
                    {(state.order?.credited ||
                      state.order?.status === "canceled") && (
                      <Action
                        title="Новое пополнение"
                        disabled={busy}
                        onPress={() => void resource.current?.newPayment()}
                      />
                    )}
                  </>
                ) : (
                  <>
                    <Field
                      label="Сумма, ₽"
                      value={amount}
                      onChangeText={setAmount}
                      keyboardType="decimal-pad"
                      maxLength={8}
                      editable={!busy && state.paymentReady}
                    />
                    <Field
                      label="Электронная почта для чека"
                      value={email}
                      onChangeText={setEmail}
                      keyboardType="email-address"
                      autoCapitalize="none"
                      autoComplete="email"
                      maxLength={254}
                      editable={!busy && state.paymentReady}
                    />
                    <Action
                      title={busy ? "Подождите…" : "Перейти к оплате"}
                      disabled={
                        busy || !state.paymentReady || !state.paymentsAvailable
                      }
                      onPress={() => {
                        setReturned(false);
                        void resource.current?.createPayment(amount, email);
                      }}
                    />
                    {state.paymentReady && !state.paymentsAvailable && (
                      <Text style={styles.copy}>
                        Пополнение пока недоступно.
                      </Text>
                    )}
                    <Text style={styles.muted}>
                      Чек об оплате придёт на указанную почту.
                    </Text>
                  </>
                )}
                {!state.paymentReady && !busy && (
                  <Action
                    title="Загрузить кабинет ещё раз"
                    secondary
                    onPress={() => void resource.current?.load()}
                  />
                )}
              </Card>
              <Card>
                <Text accessibilityRole="header" style={styles.cardTitle}>
                  Телефон и подарок 500 ₽
                </Text>
                {giftGranted ? (
                  <Text style={styles.copy}>Подарок уже на балансе.</Text>
                ) : phoneBound ? (
                  <Text style={styles.copy}>
                    Телефон подтверждён. Повторный подарок недоступен.
                  </Text>
                ) : policy?.giftStatus === "email_required" ? (
                  <Text style={styles.copy}>
                    Подтвердите электронную почту, чтобы получить подарок.
                  </Text>
                ) : eligible ? (
                  state.phoneChallenge ? (
                    <>
                      <Text style={styles.copy}>
                        {clock.expired
                          ? "Код истёк. Получите новый код."
                          : "Введите код из SMS."}
                      </Text>
                      {!clock.expired && (
                        <>
                          <Field
                            label="Код из SMS"
                            value={code}
                            onChangeText={setCode}
                            keyboardType="number-pad"
                            textContentType="oneTimeCode"
                            autoComplete="sms-otp"
                            maxLength={6}
                            editable={!busy}
                          />
                          <Action
                            title="Подтвердить телефон"
                            disabled={busy || !/^[0-9]{6}$/.test(code)}
                            onPress={() => {
                              const current = code;
                              setCode("");
                              void resource.current?.confirmPhone(current);
                            }}
                          />
                          <Action
                            title={
                              clock.resendSeconds
                                ? `Новый код через ${clock.resendSeconds} с`
                                : "Получить новый код"
                            }
                            disabled={busy || clock.resendSeconds > 0}
                            secondary
                            onPress={() => {
                              setCode("");
                              void resource.current?.resendPhone();
                            }}
                          />
                        </>
                      )}
                      <Action
                        title={
                          clock.expired ? "Начать заново" : "Изменить номер"
                        }
                        disabled={busy}
                        secondary
                        onPress={() => {
                          setPhone("");
                          setCode("");
                          resource.current?.changePhone();
                        }}
                      />
                    </>
                  ) : (
                    <>
                      <Text style={styles.copy}>
                        Подтвердите свой номер и получите подарок для общения с
                        помощниками.
                      </Text>
                      <Field
                        label="Мобильный телефон"
                        value={phone}
                        onChangeText={setPhone}
                        keyboardType="phone-pad"
                        autoComplete="tel"
                        textContentType="telephoneNumber"
                        maxLength={32}
                        editable={!busy}
                      />
                      <Action
                        title={
                          retrySeconds
                            ? `Повторить через ${retrySeconds} с`
                            : "Получить код по SMS"
                        }
                        disabled={busy || retrySeconds > 0 || !phone.trim()}
                        onPress={() => void resource.current?.startPhone(phone)}
                      />
                    </>
                  )
                ) : (
                  <Text style={styles.copy}>
                    {policy
                      ? "Подтверждение телефона пока недоступно."
                      : "Загружаем статус телефона…"}
                  </Text>
                )}
                <Action
                  title="Обновить статус"
                  disabled={busy}
                  secondary
                  onPress={() => void resource.current?.refresh()}
                />
              </Card>
              <Card>
                <Text accessibilityRole="header" style={styles.cardTitle}>
                  История баланса
                </Text>
                {state.history.map((entry) => (
                  <View key={entry.id} style={styles.historyRow}>
                    <View style={styles.flex}>
                      <Text style={styles.copy}>
                        {historyLabels[entry.kind]}
                      </Text>
                      <Text style={styles.muted}>
                        {dateLabel(entry.createdAt)}
                      </Text>
                    </View>
                    <Text style={styles.copy}>
                      {entry.direction === "credit" ? "+" : "−"}
                      {formatMoneyMicros(entry.amountMicros)} ₽
                    </Text>
                  </View>
                ))}
                {state.historyLoaded && !state.history.length && (
                  <Text style={styles.copy}>Операций пока нет.</Text>
                )}
                <Action
                  title={
                    state.historyLoaded
                      ? "Обновить историю"
                      : "Показать историю"
                  }
                  disabled={busy}
                  secondary
                  onPress={() => void resource.current?.loadHistory()}
                />
                {!!state.nextHistoryCursor && (
                  <Action
                    title="Показать ещё"
                    disabled={busy}
                    secondary
                    onPress={() => void resource.current?.loadHistory(true)}
                  />
                )}
              </Card>
              <Card>
                <Text accessibilityRole="header" style={styles.cardTitle}>
                  Чеки и возвраты
                </Text>
                {state.receipts.map((receipt) => (
                  <View key={receipt.id} style={styles.historyRow}>
                    <Text style={[styles.copy, styles.flex]}>
                      Чек · {dateLabel(receipt.createdAt)}
                    </Text>
                    <Text style={styles.copy}>
                      {receipt.reviewReason ||
                      receipt.correctionStatus === "required"
                        ? "Проверяется"
                        : receipt.activeReceiptUrl
                          ? "Доступен"
                          : "Готовится"}
                    </Text>
                  </View>
                ))}
                {state.refunds.map((refund) => (
                  <View key={refund.id} style={styles.historyRow}>
                    <Text style={[styles.copy, styles.flex]}>
                      Возврат {formatMoneyMicros(refund.amountKopeks * 10_000)}{" "}
                      ₽
                    </Text>
                    <Text style={styles.copy}>
                      {refundLabels[refund.status]}
                    </Text>
                  </View>
                ))}
                {state.documentsLoaded &&
                  !state.receipts.length &&
                  !state.refunds.length && (
                    <Text style={styles.copy}>
                      Документов и возвратов пока нет.
                    </Text>
                  )}
                <Action
                  title={state.documentsLoaded ? "Обновить" : "Показать"}
                  disabled={busy}
                  secondary
                  onPress={() => void resource.current?.loadDocuments()}
                />
              </Card>
              {onDeleteAccount && (
                <Action
                  title="Удалить аккаунт"
                  disabled={busy}
                  secondary
                  onPress={() => {
                    resource.current?.dispose();
                    onDeleteAccount();
                  }}
                />
              )}
            </>
          )}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: tokens.color.background },
  content: { padding: 16, gap: 16, paddingBottom: 32 },
  heading: { gap: 12 },
  title: { fontSize: 28, fontWeight: "700", color: tokens.color.foreground },
  cardTitle: {
    fontSize: 21,
    fontWeight: "700",
    color: tokens.color.foreground,
  },
  balance: { fontSize: 32, fontWeight: "700", color: tokens.color.foreground },
  label: { fontSize: 12, fontWeight: "700", color: tokens.color.primaryStrong },
  copy: { fontSize: 16, lineHeight: 24, color: tokens.color.foreground },
  muted: { fontSize: 13, lineHeight: 19, color: tokens.color.muted },
  error: { color: "#B42318", fontSize: 15, lineHeight: 22 },
  action: {
    minHeight: 48,
    borderRadius: tokens.radius.control,
    paddingHorizontal: 16,
    paddingVertical: 12,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: tokens.color.primaryStrong,
  },
  actionText: {
    color: "#FFFFFF",
    fontSize: 16,
    fontWeight: "700",
    textAlign: "center",
  },
  secondary: {
    backgroundColor: tokens.color.surface,
    borderWidth: 1,
    borderColor: tokens.color.border,
  },
  secondaryText: { color: tokens.color.primaryStrong },
  disabled: { opacity: 0.5 },
  historyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 8,
  },
  flex: { flex: 1 },
});
