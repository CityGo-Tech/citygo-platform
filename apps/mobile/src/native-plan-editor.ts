import {
  createSessionGuard,
  type createClient,
  type SessionTicket,
} from "@citygo/api-client";
import {
  createPersonalPlanItemSchema,
  updatePersonalPlanItemSchema,
  type CreatePersonalPlanItem,
  type PersonalPlanItem,
  type PersonalPlanStatus,
} from "@citygo/contracts";

type Api = Pick<
  ReturnType<typeof createClient>,
  "createPersonalPlanItem" | "updatePersonalPlanItem" | "removePersonalPlanItem"
>;
export type NativePlanEditorState = {
  mode: "closed" | "create" | "edit" | "remove";
  title: string;
  details: string;
  status: PersonalPlanStatus;
  busy: boolean;
  uncertain: boolean;
  needsReload: boolean;
  error: string;
};
export const emptyNativePlanEditor = (): NativePlanEditorState => ({
  mode: "closed",
  title: "",
  details: "",
  status: "pending",
  busy: false,
  uncertain: false,
  needsReload: false,
  error: "",
});
const statusOf = (value: unknown) =>
  value && typeof value === "object" && "status" in value ? value.status : null;
const sameSource = (a: PersonalPlanItem, b: PersonalPlanItem) =>
  a.source?.messageId === b.source?.messageId &&
  a.source?.threadId === b.source?.threadId &&
  a.source?.role === b.source?.role;

/** All writes are explicit. An uncertain create retains its exact operation and
 * body only for this owner's screen lifetime; it is never silently retried. */
export function createNativePlanEditor(options: {
  userId: string;
  sessionTicket: SessionTicket;
  api: (signal: AbortSignal) => Api;
  uuid: () => string;
  canMutate: () => boolean;
  refresh: () => Promise<boolean>;
  publish: (value: NativePlanEditorState) => void;
  onAccessDenied: () => void;
}) {
  let state = emptyNativePlanEditor();
  let item: PersonalPlanItem | null = null;
  let frozen: Readonly<CreatePersonalPlanItem> | null = null;
  let locked = false;
  let disposed = false;
  const lifetime = createSessionGuard();
  const alive = () => !disposed && options.sessionTicket.active();
  function publish(patch: Partial<NativePlanEditorState>) {
    if (!alive()) return;
    state = { ...state, ...patch };
    options.publish({ ...state });
  }
  function dispose() {
    disposed = true;
    lifetime.reset();
    locked = false;
    frozen = null;
    item = null;
    options.sessionTicket.signal.removeEventListener("abort", aborted);
  }
  function aborted() {
    dispose();
    state = emptyNativePlanEditor();
    options.publish({ ...state });
  }
  if (!options.sessionTicket.signal.aborted)
    options.sessionTicket.signal.addEventListener("abort", aborted, {
      once: true,
    });
  function active(ticket: SessionTicket) {
    return alive() && ticket.active();
  }
  function check(ticket: SessionTicket) {
    ticket.check();
    options.sessionTicket.check();
    if (disposed) throw new Error("Plan editor closed");
  }
  function deny() {
    publish(emptyNativePlanEditor());
    dispose();
    options.onAccessDenied();
  }
  function owner(receipt: { userId: string }) {
    if (receipt.userId === options.userId) return true;
    deny();
    return false;
  }
  async function operation(
    task: (api: Api, ticket: SessionTicket) => Promise<void>,
    failed: (error: unknown) => void,
  ) {
    if (!alive() || locked) return;
    locked = true;
    const ticket = lifetime.capture();
    publish({ busy: true, error: "" });
    try {
      await task(options.api(ticket.signal), ticket);
    } catch (error) {
      if (active(ticket)) {
        if ([401, 403].includes(Number(statusOf(error)))) deny();
        else failed(error);
      }
    } finally {
      if (active(ticket)) {
        locked = false;
        publish({ busy: false });
      }
    }
  }
  async function saved(ticket: SessionTicket) {
    frozen = null;
    item = null;
    publish({ ...emptyNativePlanEditor(), busy: true });
    const fresh = await options.refresh();
    check(ticket);
    if (!fresh)
      publish({
        needsReload: true,
        error: "Шаг сохранён. Обновите план, чтобы увидеть актуальные данные.",
      });
  }
  function editable() {
    return alive() && !locked && !state.needsReload && options.canMutate();
  }
  return {
    snapshot: () => ({ ...state }),
    dispose,
    startCreate() {
      if (!editable()) return;
      item = null;
      publish({
        ...emptyNativePlanEditor(),
        mode: "create",
        ...(frozen
          ? {
              title: frozen.title,
              details: frozen.details,
              uncertain: true,
              error:
                "Результат сохранения не подтверждён. Повторите это же сохранение.",
            }
          : {}),
      });
    },
    startItem(value: PersonalPlanItem, mode: "edit" | "remove") {
      if (!editable() || frozen) return;
      item = { ...value, source: value.source ? { ...value.source } : null };
      publish({
        ...emptyNativePlanEditor(),
        mode,
        title: item.title,
        details: item.details,
        status: item.status,
      });
    },
    change(
      patch: Partial<
        Pick<NativePlanEditorState, "title" | "details" | "status">
      >,
    ) {
      if (
        !alive() ||
        locked ||
        frozen ||
        state.needsReload ||
        !["create", "edit"].includes(state.mode)
      )
        return;
      publish({ ...patch, error: "" });
    },
    cancel() {
      if (!alive()) return;
      const unsettled = locked && !frozen;
      lifetime.reset();
      locked = false;
      item = null;
      publish({
        ...emptyNativePlanEditor(),
        uncertain: !!frozen,
        needsReload: state.needsReload || unsettled,
      });
    },
    async refresh() {
      if (!alive() || locked) return;
      await operation(
        async (_api, ticket) => {
          const fresh = await options.refresh();
          check(ticket);
          item = null;
          publish({
            ...emptyNativePlanEditor(),
            busy: true,
            uncertain: !!frozen,
            needsReload: !fresh,
            error: fresh ? "" : "Не удалось обновить план. Попробуйте ещё раз.",
          });
        },
        () =>
          publish({
            needsReload: true,
            error: "Не удалось обновить план. Попробуйте ещё раз.",
          }),
      );
    },
    async save() {
      if (!editable() || !["create", "edit"].includes(state.mode)) return;
      if (state.mode === "create") {
        if (!frozen) {
          const parsed = createPersonalPlanItemSchema.safeParse({
            operationId: options.uuid(),
            sourceMessageId: null,
            title: state.title,
            details: state.details,
          });
          if (!parsed.success) {
            publish({
              error:
                "Укажите название до 120 символов и описание до 4000 символов.",
            });
            return;
          }
          frozen = Object.freeze(parsed.data);
        }
        const body = frozen;
        let acknowledged = false;
        await operation(
          async (api, ticket) => {
            const receipt = await api.createPersonalPlanItem(body);
            check(ticket);
            if (!owner(receipt)) return;
            if (receipt.item.source !== null)
              throw new Error("Manual plan source changed");
            acknowledged = true;
            await saved(ticket);
          },
          (error) => {
            if (acknowledged) {
              publish({
                needsReload: true,
                error: "Шаг сохранён. Обновите план.",
              });
              return;
            }
            const status = Number(statusOf(error));
            const rejected = [400, 404, 409, 413, 422, 429].includes(status);
            if (rejected) frozen = null;
            publish({
              uncertain: !rejected,
              error: rejected
                ? "Не удалось добавить шаг. Проверьте данные или обновите план."
                : "Не удалось подтвердить сохранение. Повторите это же сохранение: дубликат не будет создан.",
            });
          },
        );
        return;
      }
      const current = item;
      if (!current) return;
      const parsed = updatePersonalPlanItemSchema.safeParse({
        expectedRevision: current.revision,
        title: state.title,
        details: state.details,
        status: state.status,
      });
      if (!parsed.success) {
        publish({
          error:
            "Укажите название до 120 символов и описание до 4000 символов.",
        });
        return;
      }
      const body = parsed.data;
      await operation(
        async (api, ticket) => {
          const receipt = await api.updatePersonalPlanItem(current.id, body);
          check(ticket);
          if (!owner(receipt)) return;
          if (
            receipt.item.id !== current.id ||
            receipt.item.revision !== current.revision + 1 ||
            !sameSource(receipt.item, current) ||
            receipt.item.title !== body.title ||
            receipt.item.details !== body.details ||
            receipt.item.status !== body.status
          )
            throw new Error("Plan update receipt changed");
          await saved(ticket);
        },
        () =>
          publish({
            needsReload: true,
            error:
              "Шаг мог измениться. Обновите план и откройте его актуальную версию.",
          }),
      );
    },
    async remove() {
      if (!editable() || frozen || state.mode !== "remove" || !item) return;
      const current = item;
      await operation(
        async (api, ticket) => {
          const receipt = await api.removePersonalPlanItem(
            current.id,
            current.revision,
          );
          check(ticket);
          if (!owner(receipt)) return;
          if (receipt.itemId !== current.id || receipt.removed !== true)
            throw new Error("Plan removal receipt changed");
          await saved(ticket);
        },
        () =>
          publish({
            needsReload: true,
            error:
              "Не удалось подтвердить удаление. Обновите план перед следующим действием.",
          }),
      );
    },
  };
}
