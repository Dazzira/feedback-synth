type FeedbackRow = {
	source: string;
	message: string;
	created_at: string;
};

function pageHTML() {
	return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Feedback Synth</title>
  <style>
    body { font-family: ui-sans-serif, system-ui; max-width: 900px; margin: 40px auto; padding: 0 16px; }
    h1 { margin-bottom: 4px; }
    .muted { color:#666; margin-top: 0; }
    .card { border: 1px solid #e6e6e6; border-radius: 12px; padding: 14px; margin: 12px 0; }
    input, textarea { width: 100%; padding: 10px; border: 1px solid #ddd; border-radius: 10px; }
    textarea { min-height: 110px; }
    .row { display:flex; gap: 10px; flex-wrap: wrap; }
    button { padding: 10px 14px; border-radius: 10px; border: 1px solid #ddd; background: white; cursor: pointer; }
    button:hover { opacity: .9; }
    pre { white-space: pre-wrap; background:#f6f6f6; padding: 12px; border-radius: 10px; overflow:auto; }
    small { color:#777; }
  </style>
</head>
<body>
  <h1>Feedback Synth</h1>
  <p class="muted">Mock feedback → stored in D1 → analysed with Workers AI.</p>

  <div class="card">
    <h3 style="margin-top:0">Add feedback</h3>
    <div class="row">
      <input id="source" placeholder="Source (e.g., Support, GitHub, Discord)" />
    </div>
    <div style="height:8px"></div>
    <textarea id="message" placeholder="Paste feedback here..."></textarea>
    <div style="height:10px"></div>
    <div class="row">
      <button onclick="addFeedback()">Save feedback</button>
      <button onclick="seed()">Seed sample data</button>
      <button onclick="refresh()">Refresh list</button>
    </div>
  </div>

  <div class="card">
    <h3 style="margin-top:0">Stored feedback</h3>
    <small>Most recent first (max 50)</small>
    <pre id="list">Loading…</pre>
  </div>

  <div class="card">
    <h3 style="margin-top:0">AI analysis</h3>
    <div class="row">
      <button onclick="analyze()">Analyze themes + sentiment</button>
    </div>
    <pre id="analysis">Click “Analyze themes + sentiment”.</pre>
  </div>

<script>
async function refresh() {
  const res = await fetch('/api/feedback');
  const data = await res.json();
  const items = data.items || [];
  document.getElementById('list').textContent =
    items.length ? items.map(x => \`[\${x.source}] \${x.message}\`).join('\\n\\n') : '(no feedback yet)';
}

async function addFeedback() {
  const source = document.getElementById('source').value || 'Unknown';
  const message = document.getElementById('message').value || '';
  if (!message.trim()) return alert('Paste some feedback first.');
  await fetch('/api/feedback', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ source, message })
  });
  document.getElementById('message').value = '';
  await refresh();
}

async function seed() {
  await fetch('/api/seed', { method: 'POST' });
  await refresh();
}

async function analyze() {
  document.getElementById('analysis').textContent = 'Analyzing…';
  const res = await fetch('/api/analyze', { method: 'POST' });
  const data = await res.json();
  document.getElementById('analysis').textContent = data.summary || JSON.stringify(data, null, 2);
}

refresh();
</script>
</body>
</html>`;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		// Home UI
		if (url.pathname === "/") {
			return new Response(pageHTML(), {
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});
		}

		// GET: list feedback
		if (url.pathname === "/api/feedback" && request.method === "GET") {
			const { results } = await env.feedback_db
				.prepare("SELECT source, message, created_at FROM feedback ORDER BY id DESC LIMIT 50")
				.all<FeedbackRow>();

			return Response.json({ items: results ?? [] });
		}

		// POST: insert feedback
		if (url.pathname === "/api/feedback" && request.method === "POST") {
			const body = (await request.json()) as { source?: string; message?: string };
			const source = (body.source ?? "Unknown").slice(0, 60);
			const message = (body.message ?? "").slice(0, 2000);

			if (!message.trim()) return new Response("message required", { status: 400 });

			await env.feedback_db
				.prepare("INSERT INTO feedback (source, message, created_at) VALUES (?, ?, ?)")
				.bind(source, message, new Date().toISOString())
				.run();

			return Response.json({ ok: true });
		}

		// POST: seed sample data
		if (url.pathname === "/api/seed" && request.method === "POST") {
			const samples: Array<[string, string]> = [
				["Support Ticket", "Rate limiting triggers too aggressively during peak hours. We need clearer guidance and better defaults."],
				["GitHub Issue", "Docs example for Workers + D1 felt easy to start, but bindings placement wasn’t obvious. I lost time hunting for it."],
				["Discord", "Dashboard feels powerful but I couldn’t tell which settings are safe to ignore for a prototype."],
				["Email", "We want a single place to see recurring complaints across channels, not scattered threads."],
			];

			const stmt = env.feedback_db.prepare(
				"INSERT INTO feedback (source, message, created_at) VALUES (?, ?, ?)"
			);

			for (const [source, message] of samples) {
				await stmt.bind(source, message, new Date().toISOString()).run();
			}

			return Response.json({ ok: true, seeded: samples.length });
		}

		// POST: AI analysis
		if (url.pathname === "/api/analyze" && request.method === "POST") {
			const { results } = await env.feedback_db
				.prepare("SELECT source, message FROM feedback ORDER BY id DESC LIMIT 50")
				.all<{ source: string; message: string }>();

			const text = (results ?? []).map(r => `- (${r.source}) ${r.message}`).join("\n");

			const prompt = `
You are helping a Product Manager identify patterns in customer feedback.
Return:
1) Top themes (3–5)
2) Overall sentiment (Positive/Neutral/Negative) with 1-line why
3) Urgency (Low/Medium/High) with 1-line why
4) 3 concrete product actions (next steps)

Feedback:
${text}
`.trim();

			// Workers AI binding is "AI" in wrangler.jsonc
			const ai = await env.AI.run("@cf/meta/llama-3-8b-instruct", {
				messages: [{ role: "user", content: prompt }],
			});

			const summary =
				(ai as any)?.response ??
				(ai as any)?.result ??
				JSON.stringify(ai, null, 2);

			return Response.json({ summary });
		}

		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
