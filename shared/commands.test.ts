import { expect, test } from "bun:test";
import { channelCommand, webCommand } from "./commands";

test("channel commands: what ZeroClaw's channel runtime handles itself", () => {
  const wa = "whatsapp.default";
  for (const t of ["/clear", " /CLEAR ", "/new", "/new@rocky", "/stop", "/thinking high", "/model", "/models anthropic.default", "/config"])
    expect(channelCommand(wa, t)).toBe(true);
  for (const t of ["/clear everything", "/goal start x", "/help", "hi /clear", "//clear", "clear"]) expect(channelCommand(wa, t)).toBe(false);
});

test("model switch commands only on channels that support them", () => {
  expect(channelCommand("email.default", "/model x")).toBe(false);
  expect(channelCommand("email.default", "/clear")).toBe(true);
});

test("web commands: bare /new and /clear open a new conversation", () => {
  expect(webCommand("/clear")).toBe("new");
  expect(webCommand(" /New ")).toBe("new");
  expect(webCommand("/clear this")).toBeNull();
  expect(webCommand("/stop")).toBeNull();
  expect(webCommand("hello")).toBeNull();
});
