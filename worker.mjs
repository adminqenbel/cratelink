import handler from "./.open-next/worker.js";

const worker = {
  fetch: handler.fetch,
  async scheduled(_event, env, context) {
    if (!env.CRON_SECRET) throw new Error("Cleanup secret is missing.");
    const request = new Request(new URL("/api/cron/cleanup", env.SITE_URL), {
      headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
    });
    const result = await handler.fetch(request, env, context);
    await result.body?.cancel();
    if (!result.ok) throw new Error(`Cleanup returned HTTP ${result.status}.`);
  },
};

export default worker;
