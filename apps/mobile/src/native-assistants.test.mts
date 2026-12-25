import assert from "node:assert/strict";
import test from "node:test";
import { agentKeys } from "@citygo/contracts";
import { assistantTitle, conversationTitle } from "./native-assistants.js";

test("general conversations stay distinct from pinned assistants, regardless of the last speaker", () => {
  for (const agentKey of agentKeys) {
    const general = { agentKey, assistantKey: null };
    const pinned = { agentKey, assistantKey: agentKey };
    assert.equal(conversationTitle(general), "Общий диалог");
    assert.equal(conversationTitle(pinned), assistantTitle(agentKey));
    assert.notEqual(conversationTitle(general), conversationTitle(pinned));
    assert.equal(
      conversationTitle({ ...general, assistantKey: undefined }),
      "Общий диалог",
    );
  }
});

test("personal conversation names keep priority for both general and pinned chats", () => {
  for (const assistantKey of [null, ...agentKeys]) {
    assert.equal(
      conversationTitle({ assistantKey, customTitle: "Мой переезд" }),
      "Мой переезд",
    );
  }
});
