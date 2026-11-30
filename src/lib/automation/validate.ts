// Checks a generated recipe before anything is saved. Combines the existing
// publish-readiness rules (completeness, gluten, forbidden claims) with the
// Phase 2 checks (consistency, allergens, SEO, keyword targeting). Duplicate
// checks need the database and run in the pipeline.

import { analyzeCookwareClaims } from "@/lib/recipes/cookware";
import { analyzeDietaryRestrictions } from "@/lib/recipes/dietary";
import { repairHint, sameIngredient } from "@/lib/recipes/dietary-repair";
import { getPublishReadiness } from "@/lib/recipes/validation";
import { compareAllergens, undeclaredOptionalAllergens } from "./allergens";
import { checkConsistency } from "./consistency";
import { describeSchemaIssues } from "./draft-format";
import { keywordSimilarity } from "./keywords";
import { generatedRecipeSchema, type CategoryOption, type GeneratedRecipe, type Issue, type KeywordRow } from "./types";

export interface ParsedGeneration {
  recipe: GeneratedRecipe | null;
  issues: Issue[];
}

/**
 * Parses the writer's raw output. Schema errors block, and each one names the
 * exact field ("ingredients[3].name"), the rule it broke and what the reply
 * contained, so the job log and the repair prompt can say precisely what to fix.
 */
export function parseGeneratedRecipe(raw: unknown, categories: CategoryOption[] = []): ParsedGeneration {
  const parsed = generatedRecipeSchema.safeParse(raw);
  if (parsed.success) return { recipe: parsed.data, issues: [] };
  return { recipe: null, issues: describeSchemaIssues(parsed.error, raw, categories) };
}

export function validateGeneratedRecipe(recipe: GeneratedRecipe, keyword: KeywordRow, categories: CategoryOption[]): Issue[] {
  const issues: Issue[] = [];
  const add = (source: Issue["source"], severity: Issue["severity"], field: string, message: string) => issues.push({ source, severity, field, message });

  const category = categories.find((c) => c.slug === recipe.category_slug);
  if (!category) add("schema", "blocking", "category_slug", `Unknown category "${recipe.category_slug}".`);

  // Existing rules, with placeholders for the photo, which is made later.
  const readiness = getPublishReadiness({
    ...recipe,
    category_id: category?.id ?? null,
    featured_image: "pending",
    featured_image_alt: recipe.image_alt,
    pinterest_image: "pending",
    is_tested: false,
  });
  for (const e of readiness.errors) add("readiness", "blocking", e.field, e.message);
  for (const w of readiness.warnings) {
    if (w.field === "is_tested" || w.field === "nutrition") continue; // expected for generated recipes
    add("readiness", "warning", w.field, w.message);
  }

  // Pork-free and alcohol-free, in every field including substitutions, tips,
  // FAQ and the photo brief. Always blocking.
  for (const v of analyzeDietaryRestrictions(recipe)) {
    issues.push({ source: "dietary", severity: "blocking", field: v.field, message: v.message, hint: repairHint(v.category, v.term) });
  }

  // A claim that heat, preheating or wiping removes gluten is false. The
  // pipeline removes such claims in code first (repairGlutenRemovalClaims);
  // one it could not remove cleanly blocks, so the repair step rewrites it.
  for (const c of analyzeCookwareClaims(recipe)) add("cookware", "blocking", c.field, `${c.message} Found: "${c.phrase}"`);

  for (const c of checkConsistency(recipe)) issues.push({ source: "consistency", severity: c.severity, field: c.field, message: c.message, ...(c.hint ? { hint: c.hint } : {}) });
  for (const a of compareAllergens(recipe.allergens, recipe.ingredients)) add("allergens", a.severity, "allergens", a.message);
  const suggestions = [
    ...recipe.faq.map((f, i) => ({ field: `faq[${i}]`, text: `${f.question} ${f.answer}` })),
    ...recipe.tips.map((t, i) => ({ field: `tips[${i}]`, text: t })),
    ...recipe.substitutions.map((s, i) => ({ field: `substitutions[${i}]`, text: `${s.substitute} ${s.note ?? ""}` })),
  ];
  for (const a of undeclaredOptionalAllergens(recipe.allergens, suggestions)) add("allergens", a.severity, "allergens", a.message);

  // SEO: stricter than for hand-written recipes.
  const seoTitle = recipe.seo_title ?? recipe.title;
  if (seoTitle.length > 60) add("seo", "blocking", "seo_title", `SEO title is ${seoTitle.length} characters; the limit is 60.`);
  const seoDescription = recipe.seo_description ?? "";
  if (seoDescription.length < 120 || seoDescription.length > 160) {
    add("seo", "blocking", "seo_description", `SEO description is ${seoDescription.length} characters; it must be 120 to 160.`);
  }
  if (!recipe.focus_keyword || keywordSimilarity(recipe.focus_keyword, keyword.keyword) < 0.6) {
    add("seo", "blocking", "focus_keyword", `The focus keyword must target "${keyword.keyword}".`);
  }
  if (keywordSimilarity(recipe.title, keyword.keyword) < 0.3) {
    add("seo", "warning", "title", `The title does not clearly contain the keyword "${keyword.keyword}".`);
  }
  if (recipe.faq.length < 4 || recipe.faq.length > 8) add("seo", "blocking", "faq", `Include 4 to 8 FAQs (found ${recipe.faq.length}).`);
  if (recipe.introduction.length < 400) add("seo", "blocking", "introduction", "The introduction must be at least 400 characters.");
  if (recipe.substitutions.length === 0) add("seo", "blocking", "substitutions", "Add at least one substitution.");
  // A substitution must offer something different from the ingredient it replaces.
  recipe.substitutions.forEach((s, i) => {
    if (sameIngredient(s.original, s.substitute)) add("consistency", "blocking", `substitutions[${i}]`, `The substitution swaps "${s.original}" for itself. Offer a real alternative or remove it.`);
  });
  if (!recipe.storage_instructions.trim()) add("seo", "blocking", "storage_instructions", "Add storage instructions.");

  // Generated recipes never carry nutrition guesses.
  if (recipe.nutrition) add("readiness", "blocking", "nutrition", "Leave nutrition empty; generated estimates are not reliable.");

  return issues;
}

export function blocking(issues: Issue[]): Issue[] {
  return issues.filter((i) => i.severity === "blocking");
}
