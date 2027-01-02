import { describe, it, expect, vi } from "vitest";
import { app } from "../app.js";

describe("a request body that is not what it should be", () => {
    it.each([
        ["POST", "/api/chat", "{not json", /JSON object/],
        ["POST", "/api/chat", "null", /JSON object/],
        ["POST", "/api/chat", '["prompt"]', /JSON object/],
        ["POST", "/api/chat", '{"prompt": 5}', /"prompt" must be a string/],
        ["POST", "/api/chat", '{"prompt": "hi", "workingDir": {}}', /"workingDir" must be a string/],
        ["POST", "/api/chat", '{"prompt": "hi", "maxSubTasks": "many"}', /"maxSubTasks" must be a number/],
        ["POST", "/api/chat", "{}", /prompt is required/],
        ["POST", "/api/plugins/install", "", /JSON object/],
        ["POST", "/api/plugins/install", '{"source": ["x"]}', /"source" must be a string/],
        ["PUT", "/api/models/default", "nope", /JSON object/],
        ["PUT", "/api/models/default", '{"id": {"a": 1}}', /"id" must be a string/],
    ])("%s %s %s → 400", async (method, path, body, message) => {
        const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const res = await app.request(path, { method, headers: { "content-type": "application/json" }, body });
        expect(log.mock.calls.join()).not.toContain("unhandled error");
        log.mockRestore();
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toMatch(message);
    });
});
