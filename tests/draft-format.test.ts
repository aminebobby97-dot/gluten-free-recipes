// November 30, 2026: the daily run ("gluten free strawberry shortcake with
// almond flour biscuits", job 19e7a4d6) failed with "The recipe failed 1
// check(s) after 1 repair round(s): Too small: expected string to have >=2
// characters. The repaired draft could not be read." The only string with a
// 2-character minimum in the generated recipe format is category_slug, so the
// repair's reply had an empty (or 1-character) category. The message named no
// field, the repair prompt never learned which field was wrong, and the run
// stopped although a repair round and budget were left.
//
// These tests cover: precise field-level schema errors, the safe formatting
// fixes made in code, recovery from unreadable or malformed repair replies
// within the existing round and budget limits, and that the schema itself
// was not loosened.

import { describe, expect, it, vi } from "vitest";
import { CATEGORY, automationDb, fakeImages, fakeProviders, fakeSite, goodRecipe } from "./support/automation-fixtures";
import { describeReceived, formatIssuePath, recoverDraftFormat, summarizeIssues } from "@/lib/automation/draft-format";
import { parseGeneratedRecipe } from "@/lib/automation/validate";
import { createAnthropicProviders, type ClaudeClient, type ClaudeReply } from "@/lib/automation/providers/anthropic";
import { AiCallError, generatedRecipeSchema, type GeneratedRecipe, type Issue, type RepairInput } from "@/lib/automation/types";

vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }));
const { runDailyRecipe, MAX_REPAIR_ROUNDS } = await import("@/lib/automation/pipeline");

const NOW = new Date("2026-11-30T02:00:00Z");
const CATEGORIES = [{ id: CATEGORY.id, slug: CATEGORY.slug, name: CATEGORY.name }, { id: "6d1f0c55-2f0e-4a51-8f43-5d2b8e0a9c11", slug: "desserts", name: "Desserts" }];
const ORIGINAL_ERROR = "Too small: expected string to have >=2 characters";

/** A raw reply (as the AI sends it): a recipe with some fields replaced. */
function rawReply(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...structuredClone(goodRecipe()), ...overrides };
}

function run(ai = fakeProviders(), dbOpts: Parameters<typeof automationDb>[0] = {}) {
  const { db, data } = automationDb(dbOpts);
  const result = runDailyRecipe({ db, providers: ai.providers, images: fakeImages().store, site: fakeSite().site, requestedMode: "review", trigger: "schedule", envEnabled: true, now: NOW });
  return { result, data };
}

/** A first draft with one blocking problem the repair is asked to fix (eggs not declared as an allergen). */
const firstDraft = () => goodRecipe({ allergens: ["milk"] });

describe("the Nov 30 failure: which rule failed", () => {
  it("category_slug is the only string in the recipe format with a 2-character minimum", () => {
    const parsed = generatedRecipeSchema.safeParse(rawReply({ category_slug: "" }));
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toHaveLength(1);
    expect(parsed.error?.issues[0]).toMatchObject({ path: ["category_slug"], code: "too_small", minimum: 2, message: ORIGINAL_ERROR });
  });

  it("an empty category in a reply is now reported with its field, rule and value, keeping the original message", () => {
    const { recipe, issues } = parseGeneratedRecipe(rawReply({ category_slug: "" }), CATEGORIES);
    expect(recipe).toBeNull();
    expect(issues).toEqual([
      {
        severity: "blocking",
        source: "schema",
        field: "category_slug",
        message: `Must be at least 2 characters long (spaces at the ends are not counted); got an empty string "". (${ORIGINAL_ERROR})`,
        hint: "Use exactly one of these slugs: gluten-free-baking, desserts.",
      },
    ]);
  });

  it("the schema was not loosened: a 1-character or blank category still fails", () => {
    expect(generatedRecipeSchema.safeParse(rawReply({ category_slug: "d" })).success).toBe(false);
    expect(generatedRecipeSchema.safeParse(rawReply({ category_slug: "   " })).success).toBe(false);
    expect(generatedRecipeSchema.safeParse(rawReply({ title: "ab" })).success).toBe(false);
    expect(generatedRecipeSchema.safeParse(rawReply({ image_brief: "too short" })).success).toBe(false);
    expect(generatedRecipeSchema.safeParse(rawReply()).success).toBe(true);
  });
});

describe("field-level schema errors", () => {
  it("formats paths like the other checks do", () => {
    expect(formatIssuePath(["ingredients", 3, "name"])).toBe("ingredients[3].name");
    expect(formatIssuePath(["faq", 0])).toBe("faq[0]");
    expect(formatIssuePath([])).toBe("recipe");
  });

  it("names nested empty and undersized strings exactly", () => {
    const ingredients = [...goodRecipe().ingredients];
    ingredients[3] = { amount: "1/2", unit: "tsp", name: "" };
    const { issues } = parseGeneratedRecipe(rawReply({ ingredients, title: "ab", image_alt: "  short " }));
    const byField = Object.fromEntries(issues.map((i) => [i.field, i.message]));
    expect(byField["ingredients[3].name"]).toBe('Must be at least 1 character long (spaces at the ends are not counted); got an empty string "". (Ingredient name is required)');
    expect(byField.title).toBe('Must be at least 3 characters long (spaces at the ends are not counted); got "ab" (2 characters after trimming). (Too small: expected string to have >=3 characters)');
    expect(byField.image_alt).toMatch(/^Must be at least 10 characters long .*got "short" \(5 characters after trimming\)/);
  });

  it("names missing fields, wrong types and values outside a list", () => {
    const raw = rawReply({ prep_time: "about 15", allergens: ["milk", "gluten"] });
    delete raw.image_brief;
    const byField = Object.fromEntries(parseGeneratedRecipe(raw).issues.map((i) => [i.field, i.message]));
    expect(byField.image_brief).toMatch(/^Must be text; got nothing \(the field is missing\)/);
    expect(byField.prep_time).toMatch(/^Must be a number; got "about 15"/);
    expect(byField["allergens[1]"]).toMatch(/^Must be one of: "milk", .*; got "gluten"/);
  });

  it("describes what a reply contained", () => {
    expect(describeReceived(undefined)).toBe("nothing (the field is missing)");
    expect(describeReceived("   ")).toBe("only whitespace (3 characters)");
    expect(describeReceived("x".repeat(200))).toMatch(/\.\.\." \(200 characters after trimming\)$/);
    expect(describeReceived([1, 2])).toBe("a list of 2 items");
  });

  it("puts the field in front of each message in error summaries", () => {
    const issues: Issue[] = [
      { severity: "blocking", source: "schema", field: "category_slug", message: "Must be at least 2 characters long." },
      { severity: "blocking", source: "seo", field: "seo_title", message: "Too long." },
    ];
    expect(summarizeIssues(issues)).toBe("category_slug: Must be at least 2 characters long. seo_title: Too long.");
    expect(summarizeIssues([...issues, ...issues, ...issues], 2)).toMatch(/\(and 4 more\)$/);
    // A message that already starts with its field is not prefixed twice.
    expect(summarizeIssues([{ severity: "blocking", source: "dietary", field: "ingredients[8]", message: 'ingredients[8] mentions "bacon".' }])).toBe('ingredients[8] mentions "bacon".');
  });
});

describe("safe formatting fixes made in code", () => {
  const previous = goodRecipe();

  it("changes nothing in a well-formed reply", () => {
    const raw = rawReply();
    expect(recoverDraftFormat(raw, { categories: CATEGORIES, previous })).toEqual({ draft: raw, fixes: [] });
  });

  it("keeps the category of the draft being repaired when the repair left it empty (the Nov 30 case)", () => {
    for (const bad of ["", " ", "d", undefined, null, "no-such-category"]) {
      const { draft, fixes } = recoverDraftFormat(rawReply({ category_slug: bad }), { categories: CATEGORIES, previous, targetFields: ["allergens"] });
      expect((draft as GeneratedRecipe).category_slug).toBe("gluten-free-baking");
      expect(fixes).toEqual([expect.objectContaining({ field: "category_slug", to: '"gluten-free-baking"' })]);
    }
  });

  it("never restores the category when the repair was asked to change it", () => {
    const { draft, fixes } = recoverDraftFormat(rawReply({ category_slug: "" }), { categories: CATEGORIES, previous, targetFields: ["category_slug"] });
    expect((draft as GeneratedRecipe).category_slug).toBe("");
    expect(fixes).toEqual([]);
  });

  it("maps a category written as its name to the listed slug, and falls back to the keyword's category", () => {
    expect((recoverDraftFormat(rawReply({ category_slug: "Desserts" }), { categories: CATEGORIES }).draft as GeneratedRecipe).category_slug).toBe("desserts");
    expect((recoverDraftFormat(rawReply({ category_slug: "Gluten-Free Baking" }), { categories: CATEGORIES }).draft as GeneratedRecipe).category_slug).toBe("gluten-free-baking");
    const fromKeyword = recoverDraftFormat(rawReply({ category_slug: "" }), { categories: CATEGORIES, keyword: { category_id: CATEGORIES[1].id } });
    expect((fromKeyword.draft as GeneratedRecipe).category_slug).toBe("desserts");
  });

  it("leaves an empty category alone when nothing tells it which one is right", () => {
    const { draft, fixes } = recoverDraftFormat(rawReply({ category_slug: "" }), { categories: CATEGORIES });
    expect(fixes).toEqual([]);
    expect(parseGeneratedRecipe(draft, CATEGORIES).issues.map((i) => i.field)).toEqual(["category_slug"]);
  });

  it("removes only completely blank list items and never touches ingredients, amounts or steps that have content", () => {
    const raw = rawReply({
      tips: ["", ...goodRecipe().tips, "   "],
      faq: [...goodRecipe().faq, { question: "", answer: " " }],
      ingredients: [...goodRecipe().ingredients, { group: "", amount: "", unit: "", name: "", note: "", metric: "" }],
      instructions: [{ group: "", text: "" }, ...goodRecipe().instructions],
    });
    const { draft, fixes } = recoverDraftFormat(raw, { categories: CATEGORIES });
    const out = draft as GeneratedRecipe;
    expect(out.tips).toEqual(goodRecipe().tips);
    expect(out.faq).toEqual(goodRecipe().faq);
    expect(out.ingredients).toEqual(goodRecipe().ingredients);
    expect(out.instructions).toEqual(goodRecipe().instructions);
    expect(fixes.map((f) => f.field)).toEqual(["tips[0]", "tips[2]", "faq[4]", "instructions[0]", "ingredients[8]"]);
    expect(parseGeneratedRecipe(draft).recipe).not.toBeNull();
  });

  it("keeps a partly filled ingredient so the schema names the missing part instead of guessing it", () => {
    const ingredients = [...goodRecipe().ingredients, { amount: "2", unit: "tbsp", name: "" }];
    const { draft, fixes } = recoverDraftFormat(rawReply({ ingredients }), { categories: CATEGORIES, previous });
    expect(fixes).toEqual([]);
    expect(parseGeneratedRecipe(draft).issues).toEqual([expect.objectContaining({ field: "ingredients[8].name" })]);
  });

  it("fixes whole numbers written as text and nulls in optional fields, but not free text", () => {
    const ingredients = goodRecipe().ingredients.map((i, n) => (n === 0 ? { ...i, unit: null, note: null, amount: "2" } : i));
    const { draft, fixes } = recoverDraftFormat(rawReply({ prep_time: "15", cook_time: "about 20", ingredients }), { categories: CATEGORIES });
    const out = draft as Record<string, unknown>;
    expect(out.prep_time).toBe(15);
    expect(out.cook_time).toBe("about 20");
    expect((out.ingredients as Array<Record<string, unknown>>)[0]).toEqual({ amount: "2", name: "gluten-free all-purpose flour blend" });
    expect(fixes.map((f) => f.field)).toEqual(["prep_time", "ingredients[0].unit", "ingredients[0].note"]);
  });

  it("re-slugifies a malformed slug and restores a blank slug, title or focus keyword from the draft being repaired", () => {
    expect((recoverDraftFormat(rawReply({ slug: "Gluten Free Blueberry Muffins!" }), { categories: CATEGORIES }).draft as GeneratedRecipe).slug).toBe("gluten-free-blueberry-muffins");
    const { draft } = recoverDraftFormat(rawReply({ slug: "", title: " ", focus_keyword: "" }), { categories: CATEGORIES, previous, targetFields: ["allergens"] });
    expect(draft).toMatchObject({ slug: previous.slug, title: previous.title, focus_keyword: previous.focus_keyword });
    // Not when the repair was asked to change that field.
    expect(recoverDraftFormat(rawReply({ title: "" }), { categories: CATEGORIES, previous, targetFields: ["title"] }).draft).toMatchObject({ title: "" });
  });

  it("passes a reply that is not a JSON object through unchanged, so the schema check reports it", () => {
    expect(recoverDraftFormat("not json", { categories: CATEGORIES })).toEqual({ draft: "not json", fixes: [] });
    expect(parseGeneratedRecipe(null).issues).toEqual([expect.objectContaining({ field: "recipe", message: expect.stringMatching(/^Must be an object; got null/) })]);
  });
});

describe("pipeline: the Nov 30 failure now recovers", () => {
  it("fixes an empty category in the repair's reply in code, re-runs every check and saves the recipe", async () => {
    const ai = fakeProviders({ drafts: [firstDraft(), rawReply({ category_slug: "" })] });
    const { result, data } = run(ai);
    expect(await result).toMatchObject({ status: "succeeded", mode: "review", published: false });
    expect([ai.writer.calls(), ai.repairer.calls()]).toEqual([1, 1]);
    // The repaired recipe was reviewed again by the independent reviewer before the photo.
    expect(ai.reviewer.calls()).toBe(1);
    expect(data.recipes[0]).toMatchObject({ status: "in_review", category_id: CATEGORY.id });
    expect(data.publishing_job_events).toContainEqual(expect.objectContaining({ step: "generate_recipe", message: expect.stringContaining("Corrected 1 minor problem(s) in code") }));
    const repairAttempt = data.generation_attempts.find((a) => a.kind === "repair");
    expect(repairAttempt?.issues).toContainEqual(expect.objectContaining({ severity: "warning", source: "schema", field: "category_slug", message: expect.stringContaining("Fixed automatically") }));
  });

  it("sends the same draft back with the exact field errors when a repair reply cannot be read, then saves the next good reply", async () => {
    const ingredients = [...goodRecipe().ingredients];
    ingredients[3] = { amount: "1/2", unit: "tsp", name: "" };
    const ai = fakeProviders({ drafts: [firstDraft(), rawReply({ ingredients }), goodRecipe()] });
    const { result, data } = run(ai);
    expect(await result).toMatchObject({ status: "succeeded" });
    expect(ai.repairer.calls()).toBe(MAX_REPAIR_ROUNDS);

    const second = ai.repairer.inputs[1] as RepairInput;
    // The readable first draft is repaired again, not the broken reply.
    expect(second.draft).toEqual(ai.repairer.inputs[0] && (ai.repairer.inputs[0] as RepairInput).draft);
    expect(second.draft.allergens).toEqual(["milk"]);
    // Still asked to fix the original problem, and told exactly what was wrong with the reply.
    expect(second.issues.map((i) => i.field)).toEqual(["allergens", "ingredients[3].name"]);
    expect(second.issues[1].message).toBe('Your last reply could not be used. Must be at least 1 character long (spaces at the ends are not counted); got an empty string "". (Ingredient name is required)');
    expect(data.publishing_job_events).toContainEqual(expect.objectContaining({ message: expect.stringMatching(/^The reply from repair round 1 could not be read: ingredients\[3\]\.name: Must be at least 1 character/) }));
    expect(data.publishing_job_events).toContainEqual(expect.objectContaining({ message: expect.stringContaining("Repair round 2 of 2: the last repair reply could not be read") }));
  });

  it("recovers from a malformed repair reply (not JSON, cut off) within the round limit and counts its cost", async () => {
    const ai = fakeProviders({ drafts: [firstDraft(), goodRecipe()] });
    const real = ai.providers.repairer;
    let calls = 0;
    ai.providers.repairer = {
      estimateUsd: real.estimateUsd,
      run: async (input: RepairInput) => {
        calls++;
        if (calls === 1) throw new AiCallError("The reply was not valid JSON.", 0.04, "anthropic", "claude-opus-5-5");
        return real.run(input);
      },
    };
    const { result, data } = run(ai);
    expect(await result).toMatchObject({ status: "succeeded" });
    expect(calls).toBe(2);
    expect(data.generation_attempts.filter((a) => a.kind === "repair").map((a) => [a.status, a.cost_usd])).toEqual([
      ["error", 0.04],
      ["succeeded", 0.2],
    ]);
  });

  it("stops after two unreadable repair replies with the field in the error, and saves nothing", async () => {
    const ingredients = [...goodRecipe().ingredients];
    ingredients[3] = { amount: "1/2", unit: "tsp", name: "" };
    const ai = fakeProviders({ drafts: [firstDraft(), rawReply({ ingredients })] });
    const { result, data } = run(ai);
    const out = await result;
    expect(out.status).toBe("failed");
    expect(out.status === "failed" && out.error).toMatch(/^The recipe failed 1 check\(s\) after 2 repair round\(s\): ingredients\[3\]\.name: Must be at least 1 character long/);
    expect(out.status === "failed" && out.error).toMatch(/No repair rounds left \(limit 2\)\.$/);
    expect(ai.repairer.calls()).toBe(2);
    expect(data.recipes).toHaveLength(0);
  });

  it("does not repair an unreadable reply again when the daily budget cannot cover it and the photo", async () => {
    const ai = fakeProviders({ drafts: [firstDraft(), rawReply({ image_brief: "" })] });
    const { result } = run(ai, { spent: 2.1 });
    const out = await result;
    expect(out.status === "failed" && out.error).toMatch(/image_brief: Must be at least 20 characters.*Another repair round was not tried.*daily budget/);
    expect(ai.repairer.calls()).toBe(1);
  });

  it("still blocks a repair reply with a real problem: code fixes never let pork or alcohol through", async () => {
    const pork = rawReply({ category_slug: "", ingredients: [...goodRecipe().ingredients, { amount: "4", unit: "slices", name: "bacon" }] });
    const ai = fakeProviders({ drafts: [firstDraft(), pork, pork] });
    const { result, data } = run(ai);
    const out = await result;
    expect(out.status).toBe("failed");
    expect(out.status === "failed" && out.error).toMatch(/ingredients\[8\] mentions "bacon".*pork/);
    expect(data.recipes).toHaveLength(0);
  });

  it("names the field when the writer's draft cannot be read and there is nothing to repair", async () => {
    const ai = fakeProviders({ drafts: [rawReply({ category_slug: "" })] });
    const { result } = run(ai);
    const out = await result;
    expect(out.status === "failed" && out.error).toBe(
      `The recipe failed 1 check(s) after 1 repair round(s): category_slug: Must be at least 2 characters long (spaces at the ends are not counted); got an empty string "". (${ORIGINAL_ERROR}) The AI reply could not be read, and there is no earlier readable draft to repair.`,
    );
    expect([ai.writer.calls(), ai.repairer.calls()]).toEqual([2, 0]);
  });

  it("uses the keyword's own category when the writer leaves it empty", async () => {
    const keywords = [{ id: "kw-1", keyword: "gluten free blueberry muffins", status: "new", category_id: CATEGORY.id, search_volume: null, keyword_difficulty: null }];
    const ai = fakeProviders({ drafts: [rawReply({ category_slug: "" })] });
    const { result, data } = run(ai, { keywords });
    expect(await result).toMatchObject({ status: "succeeded" });
    expect(data.recipes[0]).toMatchObject({ category_id: CATEGORY.id });
  });
});

describe("the repair prompt gets precise field-level errors", () => {
  function fakeClient() {
    const requests: Array<{ messages: Array<{ content: Array<{ text: string }> }> }> = [];
    const reply: ClaudeReply = {
      model: "claude-opus-5-5",
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(goodRecipe()) }],
      usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
    const client: ClaudeClient = {
      beta: { messages: { stream: (params) => (requests.push(params as never), { finalMessage: async () => reply }) } },
    };
    return { client, requests };
  }

  it("lists each issue with its field path, rule, value and suggested fix, and pins the category", async () => {
    const { client, requests } = fakeClient();
    const { repairer } = createAnthropicProviders({ client });
    const schemaIssue = parseGeneratedRecipe(rawReply({ category_slug: "" }), CATEGORIES).issues[0];
    await repairer.run({
      keyword: { id: "kw-1", keyword: "gluten free strawberry shortcake with almond flour biscuits", category_id: null, search_volume: null, keyword_difficulty: null },
      categories: CATEGORIES,
      existingTitles: [],
      draft: goodRecipe({ category_slug: "desserts" }),
      issues: [{ severity: "blocking", source: "allergens", field: "allergens", message: "Eggs are used but not declared." }, { ...schemaIssue, message: `Your last reply could not be used. ${schemaIssue.message}` }],
    });
    const prompt = requests[0].messages[0].content[0].text;
    expect(prompt).toContain("- [blocking] allergens: Eggs are used but not declared.");
    expect(prompt).toContain(
      `- [blocking] category_slug: Your last reply could not be used. Must be at least 2 characters long (spaces at the ends are not counted); got an empty string "". (${ORIGINAL_ERROR}) Suggested fix: Use exactly one of these slugs: gluten-free-baking, desserts.`,
    );
    expect(prompt).toContain('Keep "category_slug" exactly "desserts"');
    expect(prompt).toContain("Never leave a text field, ingredient name, step, tip, FAQ or substitution empty.");
  });
});
