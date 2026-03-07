Deno.serve({ port: 8000 }, async (req: Request): Promise<Response> => {
  const url = new URL(req.url);

  if (url.pathname === "/healthz") {
    return new Response("ok", { status: 200 });
  }

  return new Response("Email Agent is running", { status: 200 });
});
