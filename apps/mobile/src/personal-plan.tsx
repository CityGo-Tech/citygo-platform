import { useEffect, useRef, useState } from "react";
import {
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { fetch as expoFetch } from "expo/fetch";
import { useFonts } from "expo-font";
import { randomUUID } from "expo-crypto";
import {
  createClient,
  type PersonalPlanState,
  type SessionTicket,
} from "@citygo/api-client";
import { Field } from "@citygo/ui-native";
import { tokens } from "@citygo/design-tokens";
import { createMobilePersonalPlan } from "./personal-plan-client";
import {
  createNativePlanEditor,
  emptyNativePlanEditor,
  type NativePlanEditorState,
} from "./native-plan-editor";
import citygoLogo from "../../web/public/figma/citygo-original-logo.png";
import manropeFont from "../../web/src/app/fonts/Manrope.ttf";

export type MobilePlanAccess = {
  userId: string;
  token: string;
  sessionTicket: SessionTicket;
};

/** The private plan has its own lifetime; it never submits an AI message. */
export function MobilePersonalPlan({
  base,
  access,
  xp,
  onClose,
  onAccessDenied,
}: {
  base: string;
  access: MobilePlanAccess;
  xp: number;
  onClose: () => void;
  onAccessDenied: () => void;
}) {
  const [fontsLoaded] = useFonts({
    Manrope: manropeFont,
  });
  const [snapshot, setSnapshot] = useState<{
    access: MobilePlanAccess;
    state: PersonalPlanState;
  } | null>(null);
  const [editorSnapshot, setEditorSnapshot] = useState<{
    access: MobilePlanAccess;
    state: NativePlanEditorState;
  } | null>(null);
  const editor = useRef<ReturnType<typeof createNativePlanEditor> | null>(null);
  const resource = useRef<ReturnType<typeof createMobilePersonalPlan> | null>(
    null,
  );
  const denied = useRef(onAccessDenied);
  denied.current = onAccessDenied;
  useEffect(() => {
    let draft: ReturnType<typeof createNativePlanEditor> | null = null;
    const current = createMobilePersonalPlan({
      base,
      ...access,
      fetch: expoFetch,
      publish: (state) => setSnapshot({ access, state }),
      onAccessDenied: () => {
        draft?.dispose();
        denied.current();
      },
    });
    draft = createNativePlanEditor({
      userId: access.userId,
      sessionTicket: access.sessionTicket,
      api: (signal) =>
        createClient(base, {
          native: true,
          fetch: expoFetch,
          token: () => access.token,
          signal: () => signal,
        }),
      uuid: randomUUID,
      canMutate: () => {
        const state = current.snapshot();
        return (
          state.phase === "ready" && !state.mutating && !state.needsRefresh
        );
      },
      refresh: async () => {
        await current.load();
        const state = current.snapshot();
        return state.phase === "ready" && !state.needsRefresh;
      },
      publish: (state) => setEditorSnapshot({ access, state }),
      onAccessDenied: () => {
        current.dispose();
        denied.current();
      },
    });
    editor.current = draft;
    resource.current = current;
    void current.load();
    return () => {
      draft.dispose();
      current.dispose();
      if (editor.current === draft) editor.current = null;
      if (resource.current === current) resource.current = null;
    };
  }, [base, access]);

  const current =
    access.sessionTicket.active() && snapshot?.access === access
      ? snapshot.state
      : null;
  const actions = current ? resource.current : null;
  const editing =
    access.sessionTicket.active() && editorSnapshot?.access === access
      ? editorSnapshot.state
      : emptyNativePlanEditor();
  const editorActions = current ? editor.current : null;
  const summary = current?.summary;
  const resourceBusy =
    !current || current.phase === "loading" || current.mutating;
  const busy = resourceBusy || editing.busy;
  const blocked =
    busy ||
    current?.needsRefresh ||
    editing.uncertain ||
    editing.needsReload ||
    !actions;
  function close() {
    editor.current?.dispose();
    resource.current?.dispose();
    editor.current = null;
    resource.current = null;
    onClose();
  }
  function editorBlocksResource() {
    const state = editor.current?.snapshot();
    return !!(state?.busy || state?.uncertain || state?.needsReload);
  }
  const font = fontsLoaded ? styles.font : undefined;
  const copy = [styles.copy, font];
  const filters = [
    ["all", "Все", summary?.total],
    ["pending", "В работе", summary?.pending],
    ["completed", "Выполнено", summary?.completed],
  ] as const;
  const progress = summary?.total
    ? Math.round((summary.completed / summary.total) * 100)
    : 0;

  return (
    <Modal animationType="slide" onRequestClose={close} visible>
      <SafeAreaView style={styles.screen}>
        <View style={styles.header}>
          <View accessible accessibilityLabel="Ситиго" style={styles.brand}>
            <View style={styles.brandSymbol}>
              <Image
                accessible={false}
                source={citygoLogo}
                style={styles.symbolImage}
              />
            </View>
            <View style={styles.brandWord}>
              <Image
                accessible={false}
                source={citygoLogo}
                style={styles.wordImage}
              />
            </View>
          </View>
          <Text style={[styles.xp, font]}>{xp} XP</Text>
        </View>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          <PlanButton title="Назад" onPress={close} secondary />
          <Text style={[styles.meta, font]}>CITYGO · ВАШ ПЕРЕЕЗД</Text>
          <Text accessibilityRole="header" style={[styles.title, font]}>
            Ваш переезд — понятными шагами
          </Text>
          <Text style={[styles.subtitle, font]}>
            Мой план: сохранённые шаги и ваш прогресс.
          </Text>
          {current?.phase !== "closed" && (
            <>
              <PlanButton
                title={
                  editing.uncertain
                    ? "Продолжить сохранение шага"
                    : "Добавить шаг"
                }
                disabled={
                  resourceBusy ||
                  editing.busy ||
                  editing.needsReload ||
                  current?.needsRefresh ||
                  !editorActions
                }
                onPress={() => editorActions?.startCreate()}
              />
              {editing.mode !== "closed" && (
                <View style={styles.card}>
                  <Text
                    accessibilityRole="header"
                    style={[styles.cardTitle, font]}
                  >
                    {editing.mode === "create"
                      ? "Новый шаг"
                      : editing.mode === "remove"
                        ? "Удалить шаг?"
                        : "Изменить шаг"}
                  </Text>
                  {editing.mode === "remove" ? (
                    <Text style={copy}>{editing.title}</Text>
                  ) : (
                    <>
                      <Field
                        label="Название шага"
                        value={editing.title}
                        maxLength={120}
                        editable={
                          !editing.busy &&
                          !editing.uncertain &&
                          !editing.needsReload
                        }
                        onChangeText={(title) =>
                          editorActions?.change({ title })
                        }
                      />
                      <Field
                        label="Описание шага"
                        value={editing.details}
                        maxLength={4000}
                        multiline
                        numberOfLines={5}
                        style={styles.detailsInput}
                        editable={
                          !editing.busy &&
                          !editing.uncertain &&
                          !editing.needsReload
                        }
                        onChangeText={(details) =>
                          editorActions?.change({ details })
                        }
                      />
                      {editing.mode === "edit" && (
                        <View
                          accessibilityRole="radiogroup"
                          accessibilityLabel="Статус шага"
                          style={styles.filters}
                        >
                          {(
                            [
                              ["pending", "В работе"],
                              ["completed", "Выполнено"],
                            ] as const
                          ).map(([status, label]) => (
                            <Pressable
                              key={status}
                              accessibilityRole="radio"
                              accessibilityState={{
                                checked: editing.status === status,
                                disabled: editing.busy || editing.needsReload,
                              }}
                              disabled={editing.busy || editing.needsReload}
                              onPress={() => editorActions?.change({ status })}
                              style={[
                                styles.filter,
                                editing.status === status && styles.selected,
                              ]}
                            >
                              <Text style={copy}>{label}</Text>
                            </Pressable>
                          ))}
                        </View>
                      )}
                    </>
                  )}
                  {!!editing.error && (
                    <Text
                      accessibilityRole="alert"
                      style={[copy, styles.error]}
                    >
                      {editing.error}
                    </Text>
                  )}
                  <PlanButton
                    title={
                      editing.busy
                        ? "Сохраняем…"
                        : editing.mode === "remove"
                          ? "Удалить шаг"
                          : editing.uncertain
                            ? "Повторить это сохранение"
                            : "Сохранить шаг"
                    }
                    disabled={
                      editing.busy || editing.needsReload || resourceBusy
                    }
                    onPress={() =>
                      void (editing.mode === "remove"
                        ? editorActions?.remove()
                        : editorActions?.save())
                    }
                  />
                  <PlanButton
                    title="Отмена"
                    onPress={() => editorActions?.cancel()}
                    secondary
                  />
                </View>
              )}
              {editing.mode === "closed" && !!editing.error && (
                <Text accessibilityRole="alert" style={[copy, styles.error]}>
                  {editing.error}
                </Text>
              )}
              {summary && (
                <View style={styles.card}>
                  <Text style={[styles.meta, font]}>МОЙ ПЛАН</Text>
                  <Text
                    accessibilityLiveRegion="polite"
                    style={[styles.cardTitle, font]}
                  >
                    Выполнено {summary.completed} из {summary.total}
                  </Text>
                  <View
                    accessible
                    accessibilityRole="progressbar"
                    accessibilityLabel="Прогресс моего плана"
                    accessibilityValue={{ min: 0, max: 100, now: progress }}
                    style={styles.track}
                  >
                    <View style={[styles.fill, { width: `${progress}%` }]} />
                  </View>
                </View>
              )}
              <View
                accessibilityRole="radiogroup"
                accessibilityLabel="Статус шагов плана"
                style={styles.filters}
              >
                {filters.map(([value, label, count]) => (
                  <Pressable
                    key={value}
                    accessibilityRole="radio"
                    accessibilityLabel={`${label}: ${count ?? "загрузка"}`}
                    accessibilityState={{
                      checked: (current?.filter ?? "all") === value,
                      disabled: !actions || current?.mutating || editing.busy,
                    }}
                    disabled={!actions || current?.mutating || editing.busy}
                    onPress={() => {
                      if (!editor.current?.snapshot().busy)
                        void actions?.select(value);
                    }}
                    style={[
                      styles.filter,
                      (current?.filter ?? "all") === value && styles.selected,
                    ]}
                  >
                    <Text style={[copy, styles.filterLabel]}>{label}</Text>
                    <Text style={[copy, styles.count]}>{count ?? "—"}</Text>
                  </Pressable>
                ))}
              </View>
              {!!current?.error && (
                <Text accessibilityRole="alert" style={[copy, styles.error]}>
                  {current.error}
                </Text>
              )}
              <PlanButton
                title="Обновить план"
                disabled={busy}
                onPress={() => {
                  if (editorActions) void editorActions.refresh();
                  else void actions?.load();
                }}
                secondary
              />
              {busy && (
                <Text accessibilityLiveRegion="polite" style={copy}>
                  {current?.mutating || editing.busy
                    ? "Сохраняем шаг…"
                    : "Загружаем план…"}
                </Text>
              )}
              {!busy && !current?.error && !current?.items.length && (
                <View style={styles.card}>
                  <Text style={[styles.cardTitle, font]}>
                    {summary?.total === 0
                      ? "Начнём с того, что важно вам"
                      : current?.filter === "completed"
                        ? "Выполненных шагов пока нет"
                        : "Нет шагов в работе"}
                  </Text>
                  <Text style={copy}>
                    {summary?.total === 0
                      ? "Добавьте свой первый шаг. Здесь можно изменять план и отмечать выполненное."
                      : current?.filter === "completed"
                        ? "Отметьте готовый шаг — он появится здесь."
                        : "Вы завершили все сохранённые шаги."}
                  </Text>
                </View>
              )}
              {current?.items.map((item) => (
                <View key={item.id} style={styles.card}>
                  <Text style={[styles.meta, font]}>
                    {item.status === "completed" ? "ВЫПОЛНЕНО" : "В РАБОТЕ"}
                  </Text>
                  <Text style={[styles.cardTitle, font]}>{item.title}</Text>
                  {!!item.details && (
                    <Text selectable style={copy}>
                      {item.details}
                    </Text>
                  )}
                  <PlanButton
                    title={
                      item.status === "completed"
                        ? "Вернуть в работу"
                        : "Отметить выполненным"
                    }
                    disabled={blocked}
                    onPress={() => {
                      if (editorBlocksResource()) return;
                      void actions?.update(item, {
                        expectedRevision: item.revision,
                        title: item.title,
                        details: item.details,
                        status:
                          item.status === "completed" ? "pending" : "completed",
                      });
                    }}
                    secondary={item.status === "completed"}
                  />
                  <PlanButton
                    title="Изменить шаг"
                    disabled={blocked}
                    onPress={() => editorActions?.startItem(item, "edit")}
                    secondary
                  />
                  <PlanButton
                    title="Удалить шаг"
                    disabled={blocked}
                    onPress={() => editorActions?.startItem(item, "remove")}
                    secondary
                  />
                </View>
              ))}
              {!!current?.nextBefore && (
                <PlanButton
                  title="Показать ещё шаги"
                  disabled={blocked}
                  onPress={() => void actions?.loadMore()}
                  secondary
                />
              )}
              <PlanButton title="Продолжить разговор" onPress={close} />
            </>
          )}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

function PlanButton({
  title,
  onPress,
  disabled = false,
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
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.button,
        secondary && styles.secondary,
        disabled && styles.disabled,
      ]}
    >
      <Text style={[styles.buttonLabel, secondary && styles.secondaryLabel]}>
        {title}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: tokens.color.background },
  font: { fontFamily: "Manrope" },
  content: { padding: 16, gap: 16, paddingBottom: 32 },
  header: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    minHeight: 72,
    backgroundColor: tokens.color.surface,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  brand: {
    width: 192,
    height: 40,
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
  },
  brandSymbol: { width: 52, height: 36.63, overflow: "hidden" },
  brandWord: { width: 128.65, height: 40, overflow: "hidden" },
  symbolImage: {
    position: "absolute",
    width: "210.38%",
    height: "298.66%",
    left: "-55.35%",
    top: "-79.02%",
  },
  wordImage: {
    position: "absolute",
    width: "281.09%",
    height: "904.05%",
    left: "-90.44%",
    top: "-574.7%",
  },
  xp: {
    color: tokens.color.foreground,
    padding: 14,
    borderWidth: 1,
    borderColor: tokens.color.border,
    borderRadius: tokens.radius.control,
  },
  meta: { color: tokens.color.primaryStrong, fontSize: 11, fontWeight: "700" },
  title: { color: tokens.color.foreground, fontSize: 28, fontWeight: "700" },
  subtitle: { color: tokens.color.muted, fontSize: 14, lineHeight: 21 },
  copy: { color: tokens.color.muted, fontSize: 16, lineHeight: 24 },
  card: {
    backgroundColor: tokens.color.surface,
    borderColor: tokens.color.border,
    borderWidth: 1,
    borderRadius: tokens.radius.card,
    padding: 24,
    gap: 8,
  },
  cardTitle: {
    color: tokens.color.foreground,
    fontSize: 20,
    fontWeight: "700",
  },
  track: {
    height: 8,
    borderRadius: 999,
    backgroundColor: tokens.color.progressTrack,
    overflow: "hidden",
    marginTop: 8,
  },
  fill: { height: "100%", backgroundColor: tokens.color.primaryStrong },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  filter: {
    flexGrow: 1,
    minHeight: 48,
    padding: 12,
    borderWidth: 1,
    borderColor: tokens.color.border,
    borderRadius: tokens.radius.control,
    backgroundColor: tokens.color.surface,
    alignItems: "center",
  },
  selected: {
    backgroundColor: tokens.color.primarySoft,
    borderColor: tokens.color.primaryStrong,
  },
  filterLabel: { color: tokens.color.foreground, fontSize: 14 },
  count: { color: tokens.color.primaryStrong, fontSize: 13 },
  button: {
    minHeight: 48,
    borderRadius: tokens.radius.control,
    backgroundColor: tokens.color.primaryStrong,
    borderWidth: 1,
    borderColor: tokens.color.primaryStrong,
    padding: 14,
    justifyContent: "center",
    alignItems: "center",
  },
  buttonLabel: {
    color: tokens.color.onAction,
    fontSize: 14,
    fontWeight: "700",
    textAlign: "center",
  },
  secondary: {
    backgroundColor: tokens.color.surface,
    borderColor: tokens.color.border,
  },
  secondaryLabel: { color: tokens.color.foreground },
  disabled: { opacity: 0.5 },
  error: { color: tokens.color.danger },
  detailsInput: { minHeight: 120, textAlignVertical: "top" },
});
