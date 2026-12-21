import { Hono } from "hono";
import { trackView } from "../db";
import { rateLimit } from "../middleware/rateLimit";

const analytics = new Hono();

analytics.post(
  "/track",
  rateLimit(60_000, 30),
  async (c) => {
    if (c.req.header("DNT") === "1" || c.req.header("Sec-GPC") === "1") {
      return c.body(null, 204);
    }
    let body: { consent?: boolean } | null;
    try {
      body = await c.req.json();
    } catch {
      return c.body(null, 204);
    }
    if (body?.consent === true) trackView();

    return c.body(null, 204);
  },
);

export { analytics };
