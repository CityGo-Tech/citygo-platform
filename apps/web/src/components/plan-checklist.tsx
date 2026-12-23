"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  createPlanChecklistResource,
  type PlanChecklistState,
} from "@citygo/api-client";
import { createWebClient } from "./web-api-client";
import type { PlanChecklistEntry } from "@citygo/contracts";
import { Button, Field } from "@citygo/ui-web";
import styles from "./plan-checklist.module.css";
export function PlanItemChecklist({
  userId,
  itemId,
  sessionSignal,
  disabled,
  onAccessDenied,
  onSaved,
  onInteractionChange,
}: {
  userId: string;
  itemId: string;
  sessionSignal: AbortSignal;
  disabled: boolean;
  onAccessDenied: () => void;
  onSaved: () => void;
  onInteractionChange?: (active: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<{
    owner: string;
    item: string;
    signal: AbortSignal;
    state: PlanChecklistState;
  } | null>(null);
  const [editor, setEditorState] = useState<{
    id: string;
    title: string;
    details: string;
  } | null>(null);
  const [removing, setRemovingState] = useState<string | null>(null);
  const editorActive = useRef(false);
  const removalActive = useRef(false);
  const transportActive = useRef(false);
  const activity = useRef(false);
  const resource = useRef<ReturnType<
    typeof createPlanChecklistResource
  > | null>(null);
  const handlers = useRef({ onAccessDenied, onSaved, onInteractionChange });
  handlers.current = { onAccessDenied, onSaved, onInteractionChange };
  function notifyInteraction() {
    const active =
      editorActive.current || removalActive.current || transportActive.current;
    if (activity.current === active) return;
    activity.current = active;
    handlers.current.onInteractionChange?.(active);
  }
  function setEditor(value: typeof editor) {
    editorActive.current = value !== null;
    notifyInteraction();
    setEditorState(value);
  }
  function setRemoving(value: string | null) {
    removalActive.current = value !== null;
    notifyInteraction();
    setRemovingState(value);
  }
  useEffect(() => {
    // Capture this owner/item's release callback: an old cleanup may not clear
    // another session's interaction lock.
    const release = handlers.current.onInteractionChange;
    return () => {
      activity.current = false;
      release?.(false);
    };
  }, [userId, itemId, sessionSignal]);
  useEffect(() => {
    if (!open) return;
    setEditor(null);
    setRemoving(null);
    const control = new AbortController();
    const signal = AbortSignal.any([control.signal, sessionSignal]);
    const api = (request: AbortSignal) =>
      createWebClient({ signal: () => request });
    const current = createPlanChecklistResource({
      userId,
      itemId,
      sessionSignal: signal,
      client: {
        get: (request) => api(request).planChecklist(itemId),
        save: (revision, entries, request) =>
          api(request).savePlanChecklist(itemId, {
            expectedRevision: revision,
            entries,
          }),
      },
      publish: (state) => {
        transportActive.current = state.busy || state.needsRefresh;
        notifyInteraction();
        setSnapshot({
          owner: userId,
          item: itemId,
          signal: sessionSignal,
          state,
        });
      },
      onAccessDenied: () => handlers.current.onAccessDenied(),
      onSaved: () => handlers.current.onSaved(),
    });
    resource.current = current;
    void current.load();
    return () => {
      current.dispose();
      control.abort();
      if (resource.current === current) resource.current = null;
    };
  }, [userId, itemId, sessionSignal, open]);
  const current =
    snapshot?.owner === userId &&
    snapshot.item === itemId &&
    snapshot.signal === sessionSignal &&
    !sessionSignal.aborted
      ? snapshot.state
      : null;
  const entries = current?.value?.entries ?? [];
  const blocked =
    disabled ||
    !current?.value ||
    current.busy ||
    current.needsRefresh ||
    current.missing;
  const rowBlocked = blocked || editor !== null || removing !== null;
  if (sessionSignal.aborted || current?.closed) return null;
  async function save(items: PlanChecklistEntry[]) {
    if (blocked) return;
    if (await resource.current?.save(items)) {
      setEditor(null);
      setRemoving(null);
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!editor || !editor.title.trim() || blocked) return;
    const existing = entries.find((entry) => entry.id === editor.id);
    const next = { ...editor, completed: existing?.completed ?? false };
    void save(
      existing
        ? entries.map((entry) => (entry.id === editor.id ? next : entry))
        : [...entries, next],
    );
  }
  return (
    <section
      className={styles.panel + " ym-hide-content"}
      aria-label="Чек-лист шага"
    >
      <Button
        type="button"
        variant="ghost"
        aria-expanded={open}
        disabled={disabled || activity.current}
        onClick={() => {
          if (disabled || activity.current) return;
          setOpen((value) => !value);
        }}
      >
        {open ? "Скрыть чек-лист" : "Чек-лист"}
      </Button>
      {open && (
        <div className={styles.content}>
          <h3>Чек-лист</h3>
          <p className={styles.intro}>
            Разбейте шаг на небольшие действия и отмечайте готовое.
          </p>
          {current?.error && <p role="alert">{current.error}</p>}
          {current?.busy && (
            <p role="status">Сохраняем и обновляем чек-лист…</p>
          )}
          {!current?.missing &&
            (!current?.value || current?.needsRefresh || current?.error) && (
              <Button
                type="button"
                variant="secondary"
                disabled={disabled || !!current?.busy}
                onClick={() => {
                  setEditor(null);
                  setRemoving(null);
                  void resource.current?.load();
                }}
              >
                Обновить чек-лист
              </Button>
            )}
          {current?.value && (
            <>
              <p className={styles.count}>
                Готово {entries.filter((entry) => entry.completed).length} из{" "}
                {entries.length}
              </p>
              <ul className={styles.list}>
                {entries.map((entry) => (
                  <li key={entry.id} className={styles.row}>
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={entry.completed}
                        disabled={rowBlocked}
                        onChange={() =>
                          void save(
                            entries.map((value) =>
                              value.id === entry.id
                                ? { ...value, completed: !value.completed }
                                : value,
                            ),
                          )
                        }
                      />
                      <strong>{entry.title}</strong>
                    </label>
                    {entry.details && (
                      <p className={styles.details}>{entry.details}</p>
                    )}
                    <div className={styles.actions}>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={rowBlocked}
                        onClick={() => {
                          setEditor({
                            id: entry.id,
                            title: entry.title,
                            details: entry.details,
                          });
                          setRemoving(null);
                        }}
                      >
                        Изменить пункт
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={rowBlocked}
                        onClick={() => setRemoving(entry.id)}
                      >
                        Удалить пункт
                      </Button>
                    </div>
                    {removing === entry.id && (
                      <div className={styles.actions}>
                        <span>Удалить пункт?</span>
                        <Button
                          type="button"
                          disabled={blocked}
                          onClick={() =>
                            void save(
                              entries.filter((value) => value.id !== entry.id),
                            )
                          }
                        >
                          Подтвердить удаление пункта
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={!!current.busy}
                          onClick={() => setRemoving(null)}
                        >
                          Оставить пункт
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              {!entries.length && (
                <p>Пунктов пока нет. Добавьте первое действие.</p>
              )}
              {entries.length >= 20 && (
                <p>В одном шаге можно сохранить до 20 пунктов.</p>
              )}
              <p className={styles.intro}>
                Отметки сохраняются отдельно. Завершить сам шаг можно кнопкой
                «Отметить выполненным».
              </p>
            </>
          )}
          {current?.missing && editor && (
            <p>
              Черновик пункта остался в форме. Скопируйте нужное или отмените
              его перед обновлением плана.
            </p>
          )}
          {(current?.value || editor) &&
            (editor ? (
              <form className={styles.editor} onSubmit={submit}>
                <Field
                  className="ym-disable-keys ym-hide-content"
                  label="Название пункта"
                  maxLength={120}
                  required
                  value={editor.title}
                  disabled={blocked && !current?.missing}
                  readOnly={current?.missing}
                  onChange={(event) =>
                    setEditor({ ...editor, title: event.target.value })
                  }
                />
                <label>
                  Подробности пункта
                  <textarea
                    className="ym-disable-keys ym-hide-content"
                    maxLength={1000}
                    value={editor.details}
                    disabled={blocked && !current?.missing}
                    readOnly={current?.missing}
                    onChange={(event) =>
                      setEditor({ ...editor, details: event.target.value })
                    }
                  />
                </label>
                <div className={styles.actions}>
                  <Button
                    type="submit"
                    disabled={blocked || !editor.title.trim()}
                  >
                    Сохранить пункт
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={!!current?.busy}
                    onClick={() => setEditor(null)}
                  >
                    Отмена пункта
                  </Button>
                </div>
              </form>
            ) : (
              <Button
                type="button"
                variant="secondary"
                disabled={rowBlocked || entries.length >= 20}
                onClick={() => {
                  setRemoving(null);
                  setEditor({
                    id: crypto.randomUUID(),
                    title: "",
                    details: "",
                  });
                }}
              >
                Добавить пункт
              </Button>
            ))}
          {current?.missing && removing && (
            <div className={styles.actions}>
              <p>Шаг недоступен. Отмените удаление пункта и обновите план.</p>
              <Button
                type="button"
                variant="secondary"
                disabled={!!current.busy}
                onClick={() => setRemoving(null)}
              >
                Оставить пункт
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
