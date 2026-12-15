import { expect, test } from "bun:test";
import { askFrame, ASK_TIMEOUT_SECS, questionsOf, withAnswers } from "./claudeask";

const input = {
  questions: [
    { question: "Which color?", header: "Color", options: [{ label: "Red", description: "warm" }, { label: "Blue" }], multiSelect: false },
    { question: "Why?", header: "", options: [] },
    "junk",
  ],
};

test("questions become ask_user frames one at a time", () => {
  const qs = questionsOf(input);
  expect(qs.length).toBe(2);
  expect(askFrame("tu1", qs[0]!, 0)).toEqual({ request_id: "tu1#0", question: "Color: Which color?", choices: ["Red", "Blue"], timeout_secs: ASK_TIMEOUT_SECS });
  expect(askFrame("tu1", qs[1]!, 1)).toEqual({ request_id: "tu1#1", question: "Why?", timeout_secs: ASK_TIMEOUT_SECS });
});

test("answers keyed by question text, free text allowed", () => {
  expect(withAnswers(input, ["Green, actually"]).answers).toEqual({ "Which color?": "Green, actually", "Why?": "" });
  expect(withAnswers(input, ["Red", "because"]).questions).toBe(input.questions);
});
