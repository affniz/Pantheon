import { Hono } from "hono";
import { ModelRegistry } from "@pantheon/core";

export const modelsRouter = new Hono();

/** GET /api/models — list all configured models */
modelsRouter.get("/", (c) => {
    const registry = new ModelRegistry();
    const models = registry.list();
    const defaultModel = registry.getDefault();
    return c.json({ models, defaultModel: defaultModel?.id ?? null });
});

/** PUT /api/models/default — set the default model */
modelsRouter.put("/default", async (c) => {
    const body = await c.req.json<{ id: string }>();
    const { id } = body;
    if (!id) return c.json({ error: "Model ID is required" }, 400);

    const registry = new ModelRegistry();
    if (!registry.get(id)) return c.json({ error: `Model "${id}" not found` }, 404);
    registry.setDefault(id);

    return c.json({ ok: true, defaultModel: id });
});
