export async function onRequest(context) {
  const { request, env } = context;
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
  if (request.method === "OPTIONS") return new Response(null, { headers: cors });

  const url = new URL(request.url);
  const action = url.searchParams.get("action") || "posts";

  if (request.method === "GET" && action === "posts") {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/posts?select=*&order=created_at.desc`, {
      headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}` },
    });
    const data = await res.json();
    return Response.json({ posts: data }, { status: res.status, headers: cors });
  }

  if (request.method === "POST" && action === "ai") {
    const body = await request.json().catch(() => ({}));
    const prompt = String(body.prompt || "").trim();
    const gRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      }
    );
    const gData = await gRes.json();
    const reply = gData?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    return Response.json({ reply }, { headers: cors });
  }

  return Response.json({ error: "Unsupported action" }, { status: 400, headers: cors });
}
