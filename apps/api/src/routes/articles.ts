import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";
import { publicTranslation } from "../utils/public-market";
import { getPublicArticleBySlug, getPublicArticles, getPublicContentSitemapEntries } from "@scalius/core/modules/pages";
import { sitemapQuerySchema } from "../schemas/sitemap";
import { NotFoundError } from "../utils/api-error";
import { ok } from "../utils/api-response";
import { errorResponses, jsonResponse, paginationSchema, successEnvelope } from "../schemas/responses";
import { publicArticleSchema } from "../schemas/entities";

const app = new OpenAPIHono<{ Bindings: Env }>();

const articleListQuerySchema = z.object({
  limit: z.coerce.number().min(1).max(24).default(12),
  page: z.coerce.number().min(1).default(1),
  tag: z.string().trim().min(1).max(60).optional(),
});

const listArticlesRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Articles"],
  summary: "List published articles newest first",
  operationId: "storefront.articles.list",
  when: "Use when listing the store's published blog articles, newest first.",
  request: { query: articleListQuerySchema },
  responses: {
    200: jsonResponse("Published article list with pagination", successEnvelope(
      z.object({
        articles: z.array(publicArticleSchema),
        pagination: paginationSchema,
      }),
    )),
    500: errorResponses[500],
  },
});

app.openapi(listArticlesRoute, async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  return ok(c, await getPublicArticles(db, { ...query, translation: publicTranslation(c) }));
});

// GET /articles/sitemap — article URLs for XML discovery (registered before the item routes)
const articleSitemapRoute = createRoute({
  method: "get",
  path: "/sitemap",
  operationId: "storefront.articles.sitemap",
  agent: {
    exposure: "excluded",
    limits: { request: 16_384 },
    reason: "XML discovery source of up to 5,000 article URLs for the storefront sitemap; use storefront.articles.list.",
  },
  tags: ["Articles"],
  summary: "List article URLs for the XML sitemap",
  description: "Public articles without noIndex or a sitemap exclusion, filtered before the limit, oldest first, with each one's last change and the complete count, so the sitemap index lists every 5,000-URL document.",
  request: { query: sitemapQuerySchema },
  responses: {
    200: jsonResponse("Article sitemap entries", successEnvelope(z.object({
      entries: z.array(z.object({
        slug: z.string(),
        canonicalPath: z.string().nullable(),
        updatedAt: z.string().nullable(),
        publishedAt: z.string().nullable(),
      })),
      pagination: paginationSchema,
    }))),
    400: errorResponses[400],
    500: errorResponses[500],
  },
});

app.openapi(articleSitemapRoute, async (c) => {
  const { presence: _presence, ...params } = c.req.valid("query");
  return ok(c, await getPublicContentSitemapEntries(c.get("db"), "article", params, publicTranslation(c)));
});

const getArticleRoute = createRoute({
  method: "get",
  path: "/slug/{slug}",
  tags: ["Articles"],
  summary: "Get a published article by slug",
  operationId: "storefront.articles.get_by_slug",
  when: "Use when reading one published blog article by its slug.",
  request: {
    params: z.object({
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    }),
  },
  responses: {
    200: jsonResponse("Published article detail", successEnvelope(z.object({ article: publicArticleSchema }))),
    400: errorResponses[400],
    404: errorResponses[404],
    500: errorResponses[500],
  },
});

app.openapi(getArticleRoute, async (c) => {
  const article = await getPublicArticleBySlug(
    c.get("db"),
    c.req.valid("param").slug,
    publicTranslation(c),
  );
  if (!article) throw new NotFoundError("Article not found");
  return ok(c, { article });
});

export { app as articleRoutes };
