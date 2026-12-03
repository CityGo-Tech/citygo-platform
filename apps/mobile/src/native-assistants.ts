import type { AgentKey } from "@citygo/contracts";

// Public keys match the server; models, availability and billing stay in the API.
export const assistants: {
  key: AgentKey;
  title: string;
  description: string;
}[] = [
  {
    key: "support",
    title: "Координатор переезда",
    description: "Следующие шаги и вопросы о переезде.",
  },
  {
    key: "housing",
    title: "Помощник по жилью",
    description: "Районы, поиск и подготовка к просмотрам.",
  },
  {
    key: "job-search",
    title: "Помощник по работе",
    description: "Вакансии и подготовка к собеседованию.",
  },
  {
    key: "resume-builder",
    title: "Помощник по резюме",
    description: "Опыт, сильные стороны и черновик резюме.",
  },
  {
    key: "digital-mentor",
    title: "Гид по городской жизни",
    description: "Транспорт, сервисы и освоение в городе.",
  },
];

export const assistantTitle = (key: AgentKey) =>
  assistants.find((item) => item.key === key)!.title;

/** The last speaker in a general conversation is not its pinned assistant. */
export function conversationTitle(thread: {
  assistantKey?: AgentKey | null;
  customTitle?: string | null;
}) {
  return (
    thread.customTitle ??
    (thread.assistantKey ? assistantTitle(thread.assistantKey) : "Общий диалог")
  );
}
