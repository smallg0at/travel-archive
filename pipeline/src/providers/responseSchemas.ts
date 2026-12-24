import { Type } from "@google/genai";

/**
 * The per-call response shapes, in the Gemini schema vocabulary.
 *
 * They used to live privately in `gemini.ts`. The OpenAI-compatible provider
 * needs the exact same shapes when a preset opts into its third JSON mode
 * (`json_schema`), and a second hand-written copy would drift from what Gemini
 * enforces. Gemini consumes these as-is; `toOpenAiJsonSchema` below translates
 * them into the standard JSON Schema OpenAI-compatible endpoints expect:
 * lowercase types, `["string","null"]` for Gemini's `nullable`, and
 * `additionalProperties: false` on every object so OpenAI's strict mode accepts
 * it.
 */

export const TRANSLATE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: { key: { type: Type.STRING }, text: { type: Type.STRING } },
        required: ["key", "text"],
      },
    },
  },
  required: ["items"],
};

export const CAPTION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    content_type: { type: Type.STRING, enum: ["scene", "document", "food", "landscape", "screenshot", "other"] },
    caption: { type: Type.STRING, description: "One plain sentence describing the photo." },
    tags: { type: Type.ARRAY, items: { type: Type.STRING }, description: "3-6 short lowercase tags." },
    extracted_text: {
      type: Type.STRING,
      nullable: true,
      description: "Full transcribed text if this is a sign, plaque, menu, or other document. Null otherwise.",
    },
    notable: {
      type: Type.BOOLEAN,
      description:
        "True if this photo deserves its own entry rather than being folded into the day's summary — a document, or a genuinely distinctive shot. False for routine/near-duplicate snapshots.",
    },
  },
  required: ["content_type", "caption", "tags", "extracted_text", "notable"],
};

/** The batched-caption reply: one caption object per image, in order. */
export const CAPTION_BATCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    results: {
      type: Type.ARRAY,
      description: "One caption object per image, in the same order as the images.",
      items: CAPTION_SCHEMA,
    },
  },
  required: ["results"],
};

export const DAY_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    summary: {
      type: Type.STRING,
      description: "2-4 sentence diary-style prose summary of the whole day. No headings, no bullet points.",
    },
    segments: {
      type: Type.ARRAY,
      description: "One entry per stop given, in the same order, reusing the same ids.",
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          title: {
            type: Type.STRING,
            description:
              "The venue or place, 1-4 words. For a transit stop, say how it moved: 'Train to the next city'.",
          },
          summary: {
            type: Type.STRING,
            nullable: true,
            description: "1-3 sentences on this stop. Null for a transit stop that needs no comment.",
          },
          highlights: {
            type: Type.ARRAY,
            description:
              "The things worth stopping on here, best first: 1 full + up to 2 half + up to 30 normal. Empty for a transit stop.",
            items: {
              type: Type.OBJECT,
              properties: {
                size: {
                  type: Type.STRING,
                  enum: ["full", "half", "normal"],
                  description:
                    "How much room it deserves here. 'full' spans the width — at most one per stop, and only for the thing that defines it. 'half' for a second-order highlight. 'normal' otherwise.",
                },
                title: { type: Type.STRING, description: "What it is — a work, a building, a dish." },
                description: {
                  type: Type.STRING,
                  nullable: true,
                  description:
                    "1-2 sentences. Where a placard or menu was photographed, use what it says rather than repeating the caption.",
                },
                photo_ids: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: "The thing itself: 1-3 photos of it.",
                },
                document_translation: {
                  type: Type.STRING,
                  nullable: true,
                  description:
                    "What the bound placards say, rendered in English. Null if they are already English or there are none.",
                },
                document_photo_ids: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description:
                    "Photos that only describe it — its placard, its menu, its sign. Folded into the highlight, never shown separately.",
                },
              },
              required: ["size", "title", "description", "photo_ids", "document_photo_ids", "document_translation"],
            },
          },
        },
        required: ["id", "title", "summary", "highlights"],
      },
    },
  },
  required: ["summary", "segments"],
};

/** The cardless day-summary fallback: prose and stop headings only. */
export const DAY_PLAIN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    summary: {
      type: Type.STRING,
      description: "2-4 sentence diary-style prose summary of the whole day. No headings, no bullet points.",
    },
    segments: {
      type: Type.ARRAY,
      description: "One entry per stop given, in the same order, reusing the same ids.",
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          title: {
            type: Type.STRING,
            description:
              "The venue or place, 1-4 words. For a transit stop, say how it moved: 'Train to the next city'.",
          },
          summary: {
            type: Type.STRING,
            nullable: true,
            description: "1-3 sentences on this stop. Null for a transit stop that needs no comment.",
          },
        },
        required: ["id", "title", "summary"],
      },
    },
  },
  required: ["summary", "segments"],
};

export const TRIP_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    name: {
      type: Type.STRING,
      description: "A short name for the trip, 2-5 words. Use the given name verbatim if one was given.",
    },
    narrative: {
      type: Type.STRING,
      description:
        "3-6 paragraphs of diary-style prose covering the whole trip, separated by a blank line. No headings, no bullet points.",
    },
    places: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Cities or regions actually visited, in order. Exclude airports and places merely passed through.",
    },
  },
  required: ["name", "narrative", "places"],
};

export interface OpenAiResponseSchema {
  name: string;
  strict: boolean;
  schema: Record<string, unknown>;
}

const GEMINI_TYPES: Record<string, string> = {
  [Type.STRING]: "string",
  [Type.NUMBER]: "number",
  [Type.INTEGER]: "integer",
  [Type.BOOLEAN]: "boolean",
  [Type.ARRAY]: "array",
  [Type.OBJECT]: "object",
};

type SchemaNode = Record<string, unknown>;

/**
 * Gemini's schema vocabulary -> the strict JSON Schema subset OpenAI-compatible
 * endpoints take in `response_format.json_schema.schema`.
 *
 * Every object gets `additionalProperties: false`; every `nullable: true`
 * becomes a two-entry type array. All schemas in this module already list every
 * property in `required`, which strict mode also demands.
 */
export function toOpenAiJsonSchema(node: unknown): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(toOpenAiJsonSchema);
  const src = node as SchemaNode;
  const out: SchemaNode = {};
  const geminiType = typeof src.type === "string" ? src.type : undefined;
  const jsonType = geminiType ? (GEMINI_TYPES[geminiType] ?? geminiType.toLowerCase()) : undefined;
  if (jsonType) out.type = src.nullable === true ? [jsonType, "null"] : jsonType;
  if (typeof src.description === "string") out.description = src.description;
  if (Array.isArray(src.enum)) out.enum = [...src.enum];
  if (src.properties && typeof src.properties === "object") {
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(src.properties as Record<string, unknown>)) {
      properties[key] = toOpenAiJsonSchema(value);
    }
    out.properties = properties;
    out.required = Array.isArray(src.required) ? [...src.required] : Object.keys(properties);
    out.additionalProperties = false;
  }
  if (src.items !== undefined) out.items = toOpenAiJsonSchema(src.items);
  return out;
}

/** The `response_format.json_schema` object for one call. */
export function openAiResponseSchema(name: string, schema: unknown): OpenAiResponseSchema {
  return { name, strict: true, schema: toOpenAiJsonSchema(schema) as Record<string, unknown> };
}
