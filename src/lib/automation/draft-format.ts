// Reading an AI recipe reply: precise schema errors, and safe formatting fixes.
//
// The recipe writer and the repairer answer with JSON that should match
// generatedRecipeSchema. When a reply does not match, the pipeline needs to
// know exactly which field failed and why, both for the job log and for the
// next repair prompt. Zod's own messages ("Too small: expected string to have
// >=2 characters") name no field and no value, so describeSchemaIssues turns
// each one into "<field path>: <rule>; got <value>".
//
// recoverDraftFormat fixes only formatting problems that have one obvious,
// safe answer, before the schema check runs. It never adds, removes or changes
// an ingredient, a quantity, a time, a temperature or a cooking step:
// - a whole number written as text ("15") becomes the number 15;
// - null in an optional ingredient/step/substitution field is dropped;
// - completely blank list items (an empty tip, an all-empty FAQ, step,
//   substitution or ingredient row) are removed;
// - category_slug written as the category's name or in another case becomes
//   the listed slug; a missing or unknown one is taken from the draft the
//   repair was asked to fix, or from the keyword's own category;
// - a malformed slug is re-slugified; a missing slug, title or focus keyword
//   is taken from the draft the repair was asked to fix.
// Values are only restored from that earlier draft when the repair was not
// asked to change that field. Every check, including the AI review, runs again
// on the result, so nothing here can let an unsafe recipe through.

import type { z } from "zod";
import { isValidSlug, slugify } from "@/lib/recipes/format";
import type { CategoryOption, GeneratedRecipe, Issue, KeywordRow } from "./types";

/** ["ingredients", 3, "name"] -> "ingredients[3].name", matching the field names used by every other check. */
export function formatIssuePath(path: ReadonlyArray<PropertyKey>): string {
  let out = "";
  for (const part of path) {
    if (typeof part === "number") out += `[${part}]`;
    else out += out ? `.${String(part)}` : String(part);
  }
  return out || "recipe";
}

/** The value at a path inside an unparsed reply, or undefined. */
export function valueAt(raw: unknown, path: ReadonlyArray<PropertyKey>): unknown {
  let node: unknown = raw;
  for (const part of path) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<PropertyKey, unknown>)[part];
  }
  return node;
}

const clip = (s: string, max = 80) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A short, readable description of what the reply actually contained. */
export function describeReceived(value: unknown): string {
  if (value === undefined) return "nothing (the field is missing)";
  if (value === null) return "null";
  if (typeof value === "string") {
    if (value === "") return 'an empty string ""';
    const trimmed = value.trim();
    if (!trimmed) return `only whitespace (${plural(value.length, "character")})`;
    return `${JSON.stringify(clip(trimmed))} (${plural(trimmed.length, "character")} after trimming)`;
  }
  if (typeof value === "number" || typeof value === "boolean") return `${typeof value} ${String(value)}`;
  if (Array.isArray(value)) return `a list of ${plural(value.length, "item")}`;
  return "an object";
}

const TYPE_NAMES: Record<string, string> = {
  string: "text",
  number: "a number",
  int: "a whole number",
  boolean: "true or false",
  array: "a list",
  object: "an object",
  null: "null",
};

type ZodIssue = z.core.$ZodIssue;

/** The rule a value broke, in plain words: "must be at least 2 characters long". */
export function describeConstraint(issue: ZodIssue): string {
  switch (issue.code) {
    case "too_small": {
      const min = Number(issue.minimum);
      const strict = issue.inclusive === false;
      if (issue.origin === "string") return issue.exact ? `must be exactly ${plural(min, "character")} long` : `must be ${strict ? "more than" : "at least"} ${plural(min, "character")} long (spaces at the ends are not counted)`;
      if (issue.origin === "array" || issue.origin === "set") return `must have ${strict ? "more than" : "at least"} ${plural(min, "item")}`;
      return `must be ${strict ? "greater than" : "at least"} ${min}`;
    }
    case "too_big": {
      const max = Number(issue.maximum);
      const strict = issue.inclusive === false;
      if (issue.origin === "string") return `must be ${strict ? "fewer than" : "at most"} ${plural(max, "character")} long`;
      if (issue.origin === "array" || issue.origin === "set") return `must have ${strict ? "fewer than" : "at most"} ${plural(max, "item")}`;
      return `must be ${strict ? "less than" : "at most"} ${max}`;
    }
    case "invalid_type":
      return `must be ${TYPE_NAMES[issue.expected] ?? issue.expected}`;
    case "invalid_value":
      return `must be one of: ${issue.values.map((v) => JSON.stringify(v)).join(", ")}`;
    case "invalid_format":
      return `must be in ${issue.format} format`;
    case "unrecognized_keys":
      return `has field(s) the recipe format does not allow: ${issue.keys.join(", ")}`;
    case "not_multiple_of":
      return `must be a multiple of ${String(issue.divisor)}`;
    default:
      // custom refinements (for example the slug rule) carry their own message
      return issue.message.replace(/\.$/, "").replace(/^./, (c) => c.toLowerCase());
  }
}

/**
 * Turns schema errors into blocking issues that name the exact field, the rule
 * and what the reply contained, keeping Zod's own message for reference:
 * `category_slug` -> "must be at least 2 characters long ...; got an empty string "". (Too small: ...)".
 */
export function describeSchemaIssues(error: { issues: ZodIssue[] }, raw: unknown, categories: CategoryOption[] = []): Issue[] {
  return error.issues.map((issue) => {
    const field = formatIssuePath(issue.path);
    const constraint = describeConstraint(issue);
    const got = issue.code === "unrecognized_keys" ? "" : `; got ${describeReceived(valueAt(raw, issue.path))}`;
    const zodNote = issue.code === "custom" ? "" : ` (${issue.message})`;
    const out: Issue = { severity: "blocking", source: "schema", field, message: `${capitalize(constraint)}${got}.${zodNote}` };
    if (field === "category_slug" && categories.length > 0) out.hint = `Use exactly one of these slugs: ${categories.map((c) => c.slug).join(", ")}.`;
    return out;
  });
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "field: message" for each issue, for error messages and logs that would otherwise lose the field. */
export function summarizeIssues(issues: Issue[], limit = 5): string {
  // Some checks already start their message with the field ("ingredients[8] mentions ..."); those are not prefixed twice.
  const shown = issues.slice(0, limit).map((i) => (i.field && !i.message.startsWith(i.field) ? `${i.field}: ${i.message}` : i.message));
  const more = issues.length > limit ? ` (and ${issues.length - limit} more)` : "";
  return `${shown.join(" ")}${more}`;
}

// --- Safe formatting fixes --------------------------------------------------------

export interface FormatFix {
  field: string;
  from: string;
  to: string;
  reason: string;
}

export interface DraftRecoveryContext {
  categories: CategoryOption[];
  keyword?: Pick<KeywordRow, "category_id"> | null;
  /** The readable draft a repair was asked to fix. Only its unchanged identity fields can fill a blank. */
  previous?: GeneratedRecipe | null;
  /** Fields the repair was asked to change (issue fields); those are never restored from `previous`. */
  targetFields?: string[];
}

const INTEGER_FIELDS = ["prep_time", "cook_time", "servings"] as const;
/** Top-level text fields that identify the recipe and can be restored unchanged from the draft being repaired. */
const RESTORABLE_FIELDS = ["title", "focus_keyword"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const isBlank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
const show = (v: unknown) => (v === undefined ? "(missing)" : JSON.stringify(typeof v === "string" ? clip(v, 60) : v));
const rootField = (field: string) => field.split(/[.[]/)[0];

/**
 * Fixes safe formatting problems in a raw reply before it is parsed. Returns
 * the (copied) reply and a record of each fix. A reply that is not a JSON
 * object is returned as it is, so the schema check reports it.
 */
export function recoverDraftFormat(raw: unknown, ctx: DraftRecoveryContext): { draft: unknown; fixes: FormatFix[] } {
  if (!isPlainObject(raw)) return { draft: raw, fixes: [] };
  const draft = structuredClone(raw);
  const fixes: FormatFix[] = [];
  const fix = (field: string, from: unknown, to: unknown, reason: string) => fixes.push({ field, from: show(from), to: to === undefined ? "(removed)" : show(to), reason });
  const targeted = new Set((ctx.targetFields ?? []).map(rootField));
  const previous = ctx.previous ?? null;

  // Whole numbers written as text.
  for (const key of INTEGER_FIELDS) {
    const v = draft[key];
    if (typeof v === "string" && /^\s*\d{1,4}\s*$/.test(v)) {
      draft[key] = Number(v.trim());
      fix(key, v, draft[key], "A whole number was written as text.");
    }
  }

  // Optional sub-fields sent as null instead of being left out.
  const dropNulls = (list: string, keys: string[], emptyString: string[] = []) => {
    const items = draft[list];
    if (!Array.isArray(items)) return;
    items.forEach((item, i) => {
      if (!isPlainObject(item)) return;
      for (const k of keys) {
        if (item[k] === null) {
          delete item[k];
          fix(`${list}[${i}].${k}`, null, undefined, "An empty optional value was sent as null.");
        }
      }
      for (const k of emptyString) {
        if (item[k] === null) {
          item[k] = "";
          fix(`${list}[${i}].${k}`, null, "", "An empty optional value was sent as null.");
        }
      }
    });
  };
  dropNulls("ingredients", ["group", "unit", "note", "metric"], ["amount"]);
  dropNulls("instructions", ["group"]);
  dropNulls("substitutions", ["note"]);

  // Completely blank list items carry no content: remove them. A partly
  // filled item is left as it is, so the schema check names what is missing.
  const dropBlankItems = (list: string, blank: (item: unknown) => boolean) => {
    const items = draft[list];
    if (!Array.isArray(items)) return;
    const kept: unknown[] = [];
    items.forEach((item, i) => {
      if (blank(item)) fix(`${list}[${i}]`, item, undefined, "A completely empty item was removed.");
      else kept.push(item);
    });
    draft[list] = kept;
  };
  const allBlank = (keys: string[]) => (item: unknown) => item === null || (isPlainObject(item) && keys.every((k) => isBlank(item[k])));
  dropBlankItems("tips", (t) => isBlank(t));
  dropBlankItems("faq", allBlank(["question", "answer"]));
  dropBlankItems("substitutions", allBlank(["original", "substitute", "note"]));
  dropBlankItems("instructions", allBlank(["group", "text"]));
  dropBlankItems("ingredients", allBlank(["group", "amount", "unit", "name", "note", "metric"]));

  // Category: must be one of the listed slugs.
  const known = new Map(ctx.categories.map((c) => [c.slug, c]));
  const category = draft.category_slug;
  const trimmed = typeof category === "string" ? category.trim() : "";
  if (!known.has(trimmed)) {
    const byName = trimmed
      ? ctx.categories.find((c) => c.slug === trimmed.toLowerCase() || c.slug === slugify(trimmed) || c.name.toLowerCase() === trimmed.toLowerCase() || slugify(c.name) === slugify(trimmed))
      : undefined;
    const fromPrevious = previous && !targeted.has("category_slug") && known.has(previous.category_slug) ? previous.category_slug : null;
    const fromKeyword = ctx.keyword?.category_id ? ctx.categories.find((c) => c.id === ctx.keyword?.category_id)?.slug ?? null : null;
    if (byName) {
      draft.category_slug = byName.slug;
      fix("category_slug", category, byName.slug, "The category was written as its name or in another form; the listed slug was used.");
    } else if (fromPrevious) {
      draft.category_slug = fromPrevious;
      fix("category_slug", category, fromPrevious, "The repair left the category empty or unknown; the category of the draft it was asked to fix was kept.");
    } else if (fromKeyword) {
      draft.category_slug = fromKeyword;
      fix("category_slug", category, fromKeyword, "The category was empty or unknown; the keyword's own category was used.");
    }
  }

  // Identity fields the repair left blank: keep the draft's unchanged value.
  if (previous) {
    for (const key of RESTORABLE_FIELDS) {
      if (isBlank(draft[key]) && !targeted.has(key) && previous[key]) {
        fix(key, draft[key], previous[key], "The repair left this field empty; the unchanged value from the draft it was asked to fix was kept.");
        draft[key] = previous[key];
      }
    }
  }

  // Slug: a URL form of the title.
  const slug = draft.slug;
  if (typeof slug === "string" && slug.trim() && !isValidSlug(slug.trim())) {
    const fixed = slugify(slug);
    if (isValidSlug(fixed)) {
      draft.slug = fixed;
      fix("slug", slug, fixed, "The slug was not in URL format.");
    }
  } else if (isBlank(slug)) {
    const restored = previous && !targeted.has("slug") ? previous.slug : null;
    const derived = typeof draft.title === "string" ? slugify(draft.title) : "";
    const value = restored ?? (isValidSlug(derived) ? derived : null);
    if (value) {
      draft.slug = value;
      fix("slug", slug, value, restored ? "The repair left the slug empty; the slug of the draft it was asked to fix was kept." : "The slug was empty; it was made from the title.");
    }
  }

  return { draft, fixes };
}
