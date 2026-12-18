// Blogsmith core: research a keyword and write the blog. Runs locally (server.ts) and on Vercel (api/index.ts).
// Pipeline: Planner (meaning, searches, format) → 6 scraping agents (parallel, no AI) → Writer (one AI call).
import { readFile, writeFile, mkdir, readdir, stat, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { put, list, del } from "@vercel/blob";
import { FORMATS, TONES, LENGTHS, AUDIENCES, formatById } from "./formats";

const E = process.env;
type Provider = "anthropic" | "openai" | "gemini";
const PROVIDERS: Provider[] = ["anthropic", "openai", "gemini"];
const KEYS: Record<Provider | "parallel", string | undefined> = {
  anthropic: E.ANTHROPIC_API_KEY, openai: E.OPENAI_API_KEY, gemini: E.GEMINI_API_KEY, parallel: E.PARALLEL_API_KEY,
};
const MODELS: Record<Provider, string> = {
  anthropic: E.ANTHROPIC_MODEL || "claude-sonnet-5-5", openai: E.OPENAI_MODEL || "gpt-5.5", gemini: E.GEMINI_MODEL || "gemini-2.5-pro",
};
let PROVIDER = (E.LLM_PROVIDER as Provider) || "anthropic"; // preferred; the others with keys are fallbacks
const hasLLM = () => PROVIDERS.some(p => KEYS[p]);
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);

type Source = { title: string; url: string; text: string; date?: string; kind: string; images?: string[] };
type Video = { id: string; title: string; channel: string; views: number; viewsText: string; published: string; length: string; snippet: string; url: string };
type Story = { title: string; url: string; hnUrl: string; points: number; comments: number; date: string };
type Send = (event: string, data: unknown) => void;

// ---------- data sources ----------

async function retry<T>(fn: () => Promise<Response>, parse: (r: Response) => Promise<T>, fallback: T): Promise<T> {
  for (let i = 0; i < 3; i++) {
    const r = await fn().catch(() => null);
    if (r?.status === 429) { await sleep(1500 * 2 ** i); continue; }
    if (!r?.ok) return fallback;
    return parse(r).catch(() => fallback);
  }
  return fallback;
}

const KH = { "Content-Type": "application/json", "X-Keenable-Title": "keyword-research-studio" };

function keenable(query: string, opts: { site?: string; published_after?: string } = {}): Promise<Source[]> {
  return retry(
    () => fetch("https://api.keenable.ai/v1/search/public", { method: "POST", headers: KH, body: JSON.stringify({ query, max_results: 10, snippet_max_length: 700, ...opts }) }),
    async r => ((await r.json()) as any).results?.map((x: any) => ({ title: x.title, url: x.url, text: x.snippet ?? "", date: x.published_date ?? x.date, kind: "search" })) ?? [],
    [] as Source[],
  );
}

// Full page text for the best results — this is what makes the data accurate, not snippets.
function readPages(urls: string[]): Promise<Source[]> {
  if (!urls.length) return Promise.resolve([]);
  return retry(
    () => fetch("https://api.keenable.ai/v1/fetch/public", { method: "POST", headers: KH, body: JSON.stringify({ urls: urls.slice(0, 8) }) }),
    async r => ((await r.json()) as any).results?.filter((x: any) => x.content).map((x: any) => ({ title: x.title, url: x.url, text: String(x.content).slice(0, 7000), kind: "page", images: pageImages(String(x.content)) })) ?? [],
    [] as Source[],
  );
}

// Real content images on a page (diagrams, screenshots), not logos or icons.
const pageImages = (md: string) => [...new Set([...md.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+\.(?:png|jpe?g|webp)(?:\?[^)\s]*)?)\)/gi)].map(m => m[1]))]
  .filter(u => !/logo|icon|avatar|sprite|badge|pixel|favicon|emoji|gravatar|1x1/i.test(u)).slice(0, 4);

function parallel(objective: string, queries: string[]): Promise<Source[]> {
  if (!KEYS.parallel) return Promise.resolve([]);
  return retry(
    () => fetch("https://api.parallel.ai/v1beta/search", { method: "POST", headers: { "x-api-key": KEYS.parallel!, "Content-Type": "application/json" }, body: JSON.stringify({ objective, search_queries: queries, max_results: 10, max_chars_per_result: 3000 }) }),
    async r => ((await r.json()) as any).results?.map((x: any) => ({ title: x.title, url: x.url, text: (x.excerpts ?? []).join(" "), date: x.publish_date, kind: "parallel" })) ?? [],
    [] as Source[],
  );
}

// YouTube's own search page: real view counts and upload ages, no API key.
const YT_FILTERS = { relevance: "", thisWeek: "EgIIAw%253D%253D", thisMonth: "EgIIBA%253D%253D", topThisYear: "CAMSAggF" };
async function youtube(query: string, sp: string): Promise<Video[]> {
  const html = await retry(() => fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}${sp ? `&sp=${sp}` : ""}`, { headers: { "User-Agent": UA, "Accept-Language": "en-US" } }), r => r.text(), "");
  const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
  if (!m) return [];
  const out: Video[] = [];
  const walk = (o: any): void => {
    if (!o || typeof o !== "object") return;
    if (o.videoRenderer?.videoId) {
      const v = o.videoRenderer;
      const viewsText = v.viewCountText?.simpleText ?? v.viewCountText?.runs?.map((x: any) => x.text).join("") ?? "";
      out.push({
        id: v.videoId, title: v.title?.runs?.[0]?.text ?? "", channel: v.ownerText?.runs?.[0]?.text ?? "",
        views: Number(viewsText.replace(/\D/g, "")) || 0, viewsText, published: v.publishedTimeText?.simpleText ?? "",
        length: v.lengthText?.simpleText ?? "", url: `https://www.youtube.com/watch?v=${v.videoId}`,
        snippet: v.detailedMetadataSnippets?.[0]?.snippetText?.runs?.map((x: any) => x.text).join("") ?? "",
      });
      return;
    }
    for (const k in o) walk(o[k]);
  };
  try { walk(JSON.parse(m[1])); } catch {}
  return out;
}

// Hacker News: real points and comment counts.
async function hackerNews(query: string, days: number): Promise<Story[]> {
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const u = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=30&numericFilters=${encodeURIComponent(`created_at_i>${since}`)}`;
  const j: any = await retry(() => fetch(u), r => r.json(), { hits: [] });
  return (j.hits ?? []).map((h: any) => ({
    title: h.title, url: h.url ?? `https://news.ycombinator.com/item?id=${h.objectID}`, hnUrl: `https://news.ycombinator.com/item?id=${h.objectID}`,
    points: h.points ?? 0, comments: h.num_comments ?? 0, date: (h.created_at ?? "").slice(0, 10),
  }));
}

// Wikipedia: the article's full intro + history text.
async function wikipedia(title: string): Promise<Source[]> {
  const s: any = await retry(() => fetch(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(title)}&format=json&srlimit=2`), r => r.json(), {});
  const pages = s.query?.search ?? [];
  return Promise.all(pages.map(async (p: any) => {
    const e: any = await retry(() => fetch(`https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&titles=${encodeURIComponent(p.title)}&format=json`), r => r.json(), {});
    const text = String((Object.values(e.query?.pages ?? {})[0] as any)?.extract ?? "").slice(0, 9000);
    return { title: `Wikipedia: ${p.title}`, url: `https://en.wikipedia.org/wiki/${encodeURIComponent(p.title.replace(/ /g, "_"))}`, text, kind: "wikipedia" };
  }));
}

const dedupe = <T extends { url: string }>(xs: T[]) => { const s = new Set<string>(); return xs.filter(x => x.url && !s.has(x.url) && s.add(x.url)); };

// ---------- LLM: Anthropic, OpenAI or Gemini ----------

// Real token counts as the provider reports them (thinking included in output).
// ponytail: one counter for the app; two runs at once would mix their totals.
let usage = { in: 0, out: 0, calls: 0 };
async function callProvider(p: Provider, prompt: string, maxTokens: number): Promise<string> {
  const key = KEYS[p]!, model = MODELS[p];
  const req: Record<Provider, () => Promise<Response>> = {
    anthropic: () => fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
    }),
    openai: () => fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, max_completion_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
    }),
    gemini: () => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST", headers: { "x-goog-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: maxTokens } }),
    }),
  };
  for (let i = 0; i < 3; i++) {
    const r = await req[p]();
    if (r.status === 429 || r.status >= 500) { await sleep(3000 * 2 ** i); continue; }
    if (!r.ok) throw new Error(`${p} ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const j: any = await r.json();
    const u = j.usage ?? {}, g = j.usageMetadata ?? {};
    usage.calls++;
    usage.in += u.input_tokens ?? u.prompt_tokens ?? g.promptTokenCount ?? 0;
    usage.out += u.output_tokens ?? u.completion_tokens ?? (g.candidatesTokenCount ?? 0) + (g.thoughtsTokenCount ?? 0);
    if (p === "anthropic") return j.content.map((c: any) => c.text ?? "").join("");
    if (p === "openai") return j.choices[0].message.content ?? "";
    return (j.candidates?.[0]?.content?.parts ?? []).map((x: any) => x.text ?? "").join("");
  }
  throw new Error(`${p} is overloaded`);
}

// Preferred provider first; if it fails, the next one with a key takes over.
async function llm(prompt: string, maxTokens = 4000): Promise<string> {
  const order = [PROVIDER, ...PROVIDERS.filter(p => p !== PROVIDER)].filter(p => KEYS[p]);
  let last: unknown;
  for (const p of order) {
    try { return await callProvider(p, prompt, maxTokens); } catch (e) { last = e; console.error(String(e)); }
  }
  throw last ?? new Error("No AI key set");
}
const json = (s: string) => JSON.parse(s.match(/\{[\s\S]*\}/)![0]);

// House style, distilled from Clay, Botdog, Asana, HubSpot, IBM and Coursera posts the user picked as references.
const STYLE = `ALWAYS:
- YAML frontmatter between --- lines: title (≤60 chars, keyword near the front, written for this format, not a template), description (≤155 chars), keyword, format, date.
- H1 = the title. Then go straight into the opening the format calls for. No throat-clearing.
- Add a short "**Key takeaways**" blockquote (3–5 bullets) near the top ONLY if the format is long and skimmable; skip it for stories, opinion and news pieces.
- Real named companies, products, people, dates and numbers from the research, each linked to its source.

FORMATTING (it must read cleanly as a web page and as a PDF):
- NEVER draw ASCII diagrams, arrows (→ ▼ └──) or anything in code blocks. Show a flow or process as a numbered list with a bold step name and one or two sentences each, or as a table.
- Tables only to compare 3+ things on 2+ attributes; at most 4 columns; cells of a few words, never paragraphs.
- Every H2 opens with 1–2 plain sentences before any list or table. Lists have 3–7 items. No nested lists deeper than one level.
- Bold only key terms, at most once per paragraph.

ORIGINALITY:
- Write everything in your own words. Never copy more than 8 consecutive words from any source; quote a person only inside quotation marks with a link.
- Combine and compare what several sources say; don't follow any single article's structure or examples.

VOICE (sound like a person, not an AI):
- Write to "you". Use "we" sparingly when giving an opinion. Use contractions (it's, you'll, don't).
- Short paragraphs: 1–3 sentences. Mix short punchy sentences with longer ones.
- Be specific: names, dates, numbers, examples. Replace every generic claim with a concrete one or cut it.
- Have a point of view: say what matters, what's overhyped, what most articles get wrong.
- Plain words. Explain jargon the first time.
- NEVER use: "in today's fast-paced/digital world", "landscape", "delve", "dive into", "unlock", "unleash", "harness", "game-changer", "revolutionize", "seamless", "robust", "leverage" (as a verb), "it's important to note", "in conclusion", "navigate the complexities", "ever-evolving", "a testament to", "plays a crucial role", "not just X but Y" patterns, rhetorical "But here's the thing", or em-dash-heavy sentences. No emoji.
- Don't start sections with a question you then answer; don't end sections with a summary line.
- Link sources inline as [descriptive text](url), never bare URLs or "[source]".`;

const RULES = `Rules: use ONLY the sources given. Cite every fact inline as [title](url). Never invent numbers, names or dates — if the sources don't show it, say "not found in sources". Prefer the newest information and give exact dates. Markdown only, no preamble.`;
const pack = (xs: Source[], cap = 60000) => {
  let out = "", i = 0;
  for (const x of xs) { const b = `\n[${++i}] ${x.title} | ${x.url}${x.date ? ` | ${x.date}` : ""}\n${x.text}\n`; if (out.length + b.length > cap) break; out += b; }
  return out || "(no sources found)";
};

// ---------- pipeline ----------

type Plan = { format?: string; audience?: string; angle?: string; meaning: string; aliases: string[]; searchName: string; news: string[]; deep: string[]; community: string[]; history: string[]; youtube: string[] };

async function plan(k: string, autoFormat: boolean): Promise<Plan> {
  const hits = await keenable(k);
  const p = json(await llm(`Today is ${today()}. A user wants complete research on the keyword "${k}".
From these search results, work out what it most likely means (e.g. "MCP" in tech = Model Context Protocol), then plan searches.
${pack(hits, 8000)}
Return JSON only:
{"meaning":"one sentence: what ${k} is","searchName":"the most precise phrase to search for it","aliases":["other names/acronym expansions"],
"youtube":["3 YouTube search queries"],"news":["6 queries to find the newest launches, announcements, funding, releases, regulation, big changes"],
"deep":["5 queries: how it works, key players/companies/products, adoption numbers, market, criticism/risks"],
"community":["4 queries for what developers/practitioners argue about and ask"],"history":["4 queries about its origin, who created/coined it, timeline, milestones"]${autoFormat ? `,
"format":"the id of the blog format that best fits what people searching this keyword want (from the list below)","audience":"who is most likely searching this","angle":"one sentence: the specific, non-generic angle that would make this post better than what ranks"}
Formats (id: when it fits):
${FORMATS.map(f => `${f.id}: ${f.when}`).join("\n")}` : "}"}`, 2000));
  return p;
}

type Agent = { id: string; name: string; run: (send: (msg: string) => void) => Promise<{ md: string; sources: Source[]; data?: unknown }> };

function agents(k: string, p: Plan): Agent[] {
  const name = p.searchName || k;
  const ctx = `Keyword: "${k}" — ${p.meaning}. Today is ${today()}.`;
  return [
    {
      id: "youtube", name: "YouTube",
      async run(log) {
        const qs = [name, ...p.youtube].slice(0, 4);
        const lists = await Promise.all([
          ...qs.map(q => youtube(q, YT_FILTERS.relevance)),
          youtube(name, YT_FILTERS.thisWeek), youtube(name, YT_FILTERS.thisMonth), youtube(name, YT_FILTERS.topThisYear),
        ]);
        const week = dedupe(lists[qs.length]), month = dedupe(lists[qs.length + 1]);
        const all = dedupe(lists.flat()).sort((a, b) => b.views - a.views);
        log(`${all.length} videos · ${week.length} this week · ${month.length} this month`);
        const fresh = dedupe([...week, ...month]).sort((a, b) => b.views - a.views).slice(0, 15);
        const sources: Source[] = all.slice(0, 40).map(v => ({ title: v.title, url: v.url, kind: "youtube", text: `Channel: ${v.channel} · ${v.viewsText} · uploaded ${v.published} · ${v.length}. ${v.snippet}` }));
        const md = ""; // ponytail: raw findings only; the writer reads them directly
        return { md, sources, data: { top: all.slice(0, 25), fresh, counts: { week: week.length, month: month.length, total: all.length } } };
      },
    },
    {
      id: "news", name: "News & trending",
      async run(log) {
        const res = await Promise.all([
          ...p.news.map(q => keenable(q, { published_after: "30d" })),
          keenable(name, { published_after: "7d" }), keenable(`${name} announcement`, { published_after: "14d" }),
          keenable(`${name} launch`, { published_after: "90d" }),
        ]);
        const hits = dedupe(res.flat());
        log(`${hits.length} recent articles · reading the top ones`);
        const pages = await readPages(hits.slice(0, 8).map(h => h.url));
        log(`read ${pages.length} full articles`);
        const md = ""; // ponytail: raw findings only; the writer reads them directly
        return { md, sources: dedupe([...pages, ...hits]) };
      },
    },
    {
      id: "deep", name: "Deep research",
      async run(log) {
        const [par, ...res] = await Promise.all([
          parallel(`Complete, current, factual understanding of ${name}: how it works, players, adoption, numbers, risks`, p.deep),
          ...p.deep.map(q => keenable(q)),
        ]);
        const hits = dedupe([...par, ...res.flat()]);
        log(`${hits.length} sources${par.length ? ` (${par.length} from Parallel)` : ""} · reading the best`);
        const pages = await readPages(hits.filter(h => h.kind !== "parallel").slice(0, 7).map(h => h.url));
        log(`read ${pages.length} full pages`);
        const md = ""; // ponytail: raw findings only; the writer reads them directly
        return { md, sources: dedupe([...pages, ...hits]) };
      },
    },
    {
      id: "community", name: "Community",
      async run(log) {
        const [hn, ...res] = await Promise.all([
          Promise.all([name, ...p.aliases.slice(0, 2)].map(q => hackerNews(q, 120))).then(x => dedupe(x.flat()).sort((a, b) => b.points - a.points)),
          keenable(name, { site: "reddit.com" }), keenable(`${name} problems`, { site: "reddit.com" }),
          keenable(name, { site: "dev.to" }), keenable(name, { site: "news.ycombinator.com" }),
          ...p.community.map(q => keenable(q)),
        ]);
        const hits = dedupe(res.flat());
        log(`${hn.length} Hacker News stories · ${hits.length} forum threads`);
        const hnSrc: Source[] = hn.slice(0, 25).map(s => ({ title: s.title, url: s.hnUrl, date: s.date, kind: "hn", text: `${s.points} points, ${s.comments} comments. Link: ${s.url}` }));
        const md = ""; // ponytail: raw findings only; the writer reads them directly
        return { md, sources: [...hnSrc, ...hits], data: { hn: hn.slice(0, 20) } };
      },
    },
    {
      id: "serp", name: "Top-ranking articles",
      async run(log) {
        const res = await Promise.all([keenable(name), keenable(`what is ${name}`), keenable(`${name} guide`)]);
        const hits = dedupe(res.flat()).filter(h => !/youtube\.com|reddit\.com|wikipedia\.org/.test(h.url));
        log(`${hits.length} ranking pages · reading the top 8`);
        const pages = await readPages(hits.slice(0, 8).map(h => h.url));
        log(`read ${pages.length} competitor articles`);
        const md = ""; // ponytail: raw findings only; the writer reads them directly
        return { md, sources: dedupe([...pages, ...hits]) };
      },
    },
    {
      id: "history", name: "History & origin",
      async run(log) {
        const [wiki, par, ...res] = await Promise.all([
          wikipedia(name), parallel(`Origin and full history of ${name}: who created or coined it, when, milestones by date`, p.history),
          ...p.history.map(q => keenable(q)),
        ]);
        const hits = dedupe([...par, ...res.flat()]);
        log(`${wiki.length} Wikipedia articles · ${hits.length} sources · reading the best`);
        const pages = await readPages(hits.filter(h => h.kind !== "parallel").slice(0, 6).map(h => h.url));
        const md = ""; // ponytail: raw findings only; the writer reads them directly
        return { md, sources: dedupe([...wiki, ...pages, ...hits]) };
      },
    },
  ];
}

const digest = (xs: Source[]) => xs.slice(0, 30).map(x =>
  `- **[${x.title || x.url}](${x.url})**${x.date ? ` · ${String(x.date).slice(0, 10)}` : ""}\n  ${x.text.replace(/\s+/g, " ").slice(0, 240)}…`).join("\n") || "Nothing found.";

// ---------- storage: Vercel Blob when hosted, ~/keyword-research locally ----------

export const HOSTED = !!E.BLOB_READ_WRITE_TOKEN;
const ROOT = `${E.HOME}/keyword-research`;
const blobOf = async (path: string) => (await list({ prefix: `runs/${path}`, limit: 5 })).blobs.find(b => b.pathname === `runs/${path}`);
// Supabase (table blogsmith_files, see supabase/migrations) when SUPABASE_URL + SUPABASE_SECRET_KEY are set; else Blob / disk.
const SB = E.SUPABASE_URL && E.SUPABASE_SECRET_KEY ? `${E.SUPABASE_URL.replace(/\/$/, "")}/rest/v1/blogsmith_files` : "";
const sb = async (q: string, init: RequestInit = {}) => {
  const r = await fetch(SB + q, { ...init, headers: { apikey: E.SUPABASE_SECRET_KEY!, Authorization: `Bearer ${E.SUPABASE_SECRET_KEY}`, "Content-Type": "application/json", ...init.headers } });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r;
};
const sbRow = async (path: string, cols: string) => ((await (await sb(`?select=${cols}&path=eq.${encodeURIComponent(path)}`)).json()) as any[])[0];
const dbStore = {
  get: async (path: string): Promise<string | null> => (await sbRow(path, "body"))?.body ?? null,
  put: async (path: string, text: string) => { await sb("?on_conflict=path", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ path, body: text, updated_at: new Date().toISOString() }) }); },
  age: async (path: string): Promise<number | null> => { const r = await sbRow(path, "updated_at"); return r ? Date.now() - new Date(r.updated_at).getTime() : null; },
  del: async (id: string) => { await sb(`?path=like.${encodeURIComponent(id)}%2F*`, { method: "DELETE" }); },
  ids: async (): Promise<string[]> => ((await (await sb("?select=path&path=like.*%2Frun.json")).json()) as any[]).map(r => r.path.split("/")[0]),
};
const store = SB ? dbStore : {
  async get(path: string): Promise<string | null> {
    if (!HOSTED) return readFile(join(ROOT, path), "utf8").catch(() => null);
    const b = await blobOf(path);
    if (!b) return null;
    const r = await fetch(`${b.url}?v=${new Date(b.uploadedAt).getTime()}`, { cache: "no-store" }); // bust the CDN after overwrites
    return r.ok ? r.text() : null;
  },
  async put(path: string, text: string) {
    if (!HOSTED) { await mkdir(dirname(join(ROOT, path)), { recursive: true }); return writeFile(join(ROOT, path), text); }
    await put(`runs/${path}`, text, { access: "public", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60,
      contentType: path.endsWith(".json") ? "application/json" : "text/markdown" });
  },
  async age(path: string): Promise<number | null> {
    if (!HOSTED) return stat(join(ROOT, path)).then(s => Date.now() - s.mtimeMs, () => null);
    const b = await blobOf(path);
    return b ? Date.now() - new Date(b.uploadedAt).getTime() : null;
  },
  async del(id: string) {
    if (!HOSTED) return rm(join(ROOT, id), { recursive: true, force: true });
    const r = await list({ prefix: `runs/${id}/`, limit: 1000 });
    if (r.blobs.length) await del(r.blobs.map(b => b.url));
  },
  async ids(): Promise<string[]> {
    if (!HOSTED) return readdir(ROOT).catch(() => []);
    const out: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await list({ prefix: "runs/", limit: 1000, cursor });
      for (const b of r.blobs) if (b.pathname.endsWith("/run.json")) out.push(b.pathname.split("/")[1]);
      cursor = r.hasMore ? r.cursor : undefined;
    } while (cursor);
    return out;
  },
};

// Provider/model choice (not keys) persists in storage so every server instance agrees.
let settingsAt = 0;
async function loadSettings() {
  if (Date.now() - settingsAt < 20_000) return;
  settingsAt = Date.now();
  const s = JSON.parse((await store.get("settings.json")) ?? "{}");
  if (PROVIDERS.includes(s.provider)) PROVIDER = s.provider;
  for (const p of PROVIDERS) if (s.models?.[p]) MODELS[p] = s.models[p];
  for (const [k, v] of Object.entries(s.keys ?? {})) if (v) (KEYS as any)[k] = v; // hosted: keys saved from the UI (Supabase only)
}

// ---------- login ----------

const ADMIN_EMAIL = (E.ADMIN_EMAIL ?? "").trim().toLowerCase(), ADMIN_PASSWORD = E.ADMIN_PASSWORD ?? "", SECRET = E.AUTH_SECRET ?? "";
const AUTH_ON = !!(ADMIN_EMAIL && ADMIN_PASSWORD && SECRET);
const enc = new TextEncoder();
async function sign(s: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Buffer.from(await crypto.subtle.sign("HMAC", key, enc.encode(s))).toString("base64url");
}
const WEEK = 7 * 86400;
async function signedIn(req: Request) {
  const c = (req.headers.get("cookie") ?? "").match(/(?:^|;\s*)bs_session=([^;]+)/)?.[1];
  const [exp, sig] = (c ?? "").split(".");
  return !!exp && Number(exp) > Date.now() / 1000 && sig === (await sign(`session:${exp}`));
}
const loginPage = (error = "") => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · Blogsmith</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 Inter,system-ui,sans-serif;background:linear-gradient(135deg,#eef2ff,#faf5ff);color:#0f172a}
form{width:min(380px,92vw);background:#fff;border-radius:18px;padding:34px;box-shadow:0 20px 60px #6366f126}
.b{display:flex;align-items:center;gap:10px;font-weight:700;font-size:20px;margin-bottom:4px}.m{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;color:#fff;background:linear-gradient(135deg,#6366f1,#a855f7)}
p{color:#64748b;margin:0 0 22px}label{font-size:13px;font-weight:600;display:block;margin:14px 0 6px}
input{width:100%;height:44px;padding:0 12px;border:1px solid #e2e8f0;border-radius:10px;font:inherit}input:focus{outline:none;border-color:#6366f1;box-shadow:0 0 0 3px #eef2ff}
button{width:100%;height:44px;margin-top:22px;border:0;border-radius:10px;color:#fff;font:600 15px Inter,system-ui;cursor:pointer;background:linear-gradient(135deg,#6366f1,#a855f7)}
.e{color:#dc2626;font-size:13.5px;margin-top:12px}</style></head><body>
<form method="post" action="/login"><div class="b"><span class="m">✎</span>Blogsmith</div><p>Research the keyword. Write the blog that ranks.</p>
<label for="e">Email</label><input id="e" name="email" type="email" autocomplete="username" required autofocus>
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
<button>Sign in</button>${error ? `<div class="e">${error}</div>` : ""}</form></body></html>`, { status: error ? 401 : 200, headers: { "Content-Type": "text/html; charset=utf-8" } });

async function auth(req: Request, url: URL): Promise<Response | null> {
  if (!AUTH_ON) return E.VERCEL ? new Response("Login is not configured.", { status: 503 }) : null; // hosted fails closed
  if (url.pathname === "/login" && req.method === "POST") {
    const f = await req.formData();
    const ok = String(f.get("email") ?? "").trim().toLowerCase() === ADMIN_EMAIL
      && (await sign(`pw:${f.get("password") ?? ""}`)) === (await sign(`pw:${ADMIN_PASSWORD}`)); // equal-length compare of digests
    if (!ok) { await sleep(800); return loginPage("Wrong email or password."); }
    const exp = Math.floor(Date.now() / 1000) + WEEK;
    return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie":
      `bs_session=${exp}.${await sign(`session:${exp}`)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${WEEK}${url.protocol === "https:" ? "; Secure" : ""}` } });
  }
  if (url.pathname === "/logout") return new Response(null, { status: 303, headers: { Location: "/login", "Set-Cookie": "bs_session=; Path=/; HttpOnly; Max-Age=0" } });
  if (await signedIn(req)) return url.pathname === "/login" ? Response.redirect(new URL("/", url), 303) : null;
  if (url.pathname === "/login") return loginPage();
  return req.headers.get("accept")?.includes("text/html") ? Response.redirect(new URL("/login", url), 303) : new Response("Sign in first", { status: 401 });
}

// ---------- pipeline run ----------

export type Opts = { format: string; tone: string; length: string; audience: string };
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "run";
const runId = (k: string, o: Opts) => `${slug(k)}-${today()}-${[o.format, o.tone, o.length, o.audience].map(x => x.slice(0, 4)).join("-")}`;

async function research(k: string, o: Opts, emit: Send) {
  const t0 = Date.now(); usage = { in: 0, out: 0, calls: 0 };
  const events: [string, unknown][] = []; // recorded so a saved run can be reopened in the UI
  const send: Send = (e, d) => { events.push([e, d]); emit(e, d); };
  send("stage", { id: "plan", state: "running" });
  const p = await plan(k, o.format === "auto");
  const fmt = formatById(o.format) ?? formatById(p.format ?? "") ?? FORMATS[0];
  const audience = o.audience !== "auto" ? AUDIENCES[o.audience] : p.audience || AUDIENCES.auto;
  const len = LENGTHS[o.length] ?? LENGTHS.standard;
  send("plan", { ...p, formatName: fmt.name });
  send("stage", { id: "plan", state: "done", note: `${fmt.name} · ${p.meaning}` });

  const results = await Promise.all(agents(k, p).map(async a => {
    send("stage", { id: a.id, state: "running" });
    try {
      const r = await a.run(msg => send("stage", { id: a.id, state: "running", note: msg }));
      send("section", { id: a.id, name: a.name, md: r.md || digest(r.sources), data: r.data, sources: r.sources.map(s => ({ title: s.title, url: s.url, kind: s.kind })) });
      send("stage", { id: a.id, state: "done", note: `${r.sources.length} sources` });
      return { ...a, ...r };
    } catch (e: any) {
      send("stage", { id: a.id, state: "failed", note: e.message });
      return { ...a, md: `(${a.name} failed: ${e.message})`, sources: [] as Source[] };
    }
  }));
  // The writer reads the raw research itself. ~80k chars ≈ 20k input tokens.
  const CAP: Record<string, number> = { serp: 22000, deep: 22000, news: 12000, history: 10000, community: 10000, youtube: 4000 };
  const reports = results.map(r => `## ${r.name}\n${pack(r.sources, CAP[r.id] ?? 15000)}`).join("\n\n");

  send("stage", { id: "editor", state: "running" });
  const vids = ((results.find(r => r.id === "youtube")?.data as any)?.top ?? []) as Video[];
  const images = [
    ...results.flatMap(r => r.sources.flatMap(s => (s.images ?? []).map(img => `- ${img} | from [${s.title}](${s.url})`))).slice(0, 25),
    ...vids.slice(0, 8).map(v => `- VIDEO https://i.ytimg.com/vi/${v.id}/hqdefault.jpg | [${v.title}](${v.url}) · ${v.channel} · ${v.viewsText}`),
  ].join("\n");
  send("stage", { id: "editor", state: "done", note: `${images.split("\n").filter(Boolean).length} images` });

  send("stage", { id: "writer", state: "running", note: fmt.name });
  const draft = await llm(`Today is ${today()}. You are an experienced human writer and practitioner in this field, writing for a respected publication. Write a blog post on "${k}" (${p.meaning}).

FORMAT: ${fmt.name}
${fmt.shape}
Follow this format's shape; it decides the structure, not a generic template. Don't force sections the format doesn't need.

READER: ${audience}. TONE: ${TONES[o.tone] ?? TONES.auto}. LENGTH: ${len.words} words.
${p.angle ? `ANGLE: ${p.angle}\n` : ""}
The reader must come away actually understanding the topic and able to act on it. Teach with specifics (how it really works, real tools and companies, numbers, steps), never generic filler.
Before you finish, check your own draft: every number, date and name must appear in the research below; cut anything that doesn't.
Use ONLY facts from the research below. Beat the ranking articles: answer what they answer, fill their gaps, be more current and concrete.

IMAGES: place 3–6 images from the list below where they explain something (diagrams/screenshots first). Format each as
![short descriptive alt](image-url)
*Source: [page or channel](link)*
Recommend 1–3 YouTube videos only where they fit the format, as clickable thumbnails: [![video title](thumbnail-url)](video-url) plus one line on why to watch. Never invent image URLs.
${images || "(no images found: skip images)"}

${STYLE}

# Research (raw)
${reports}`, len.tokens);
  send("stage", { id: "writer", state: "done" });

  const blog = draft.replace(/^```(?:markdown)?\s*|\s*```\s*$/g, "").trim();
  send("blog", { md: blog, changes: "" });
  send("stage", { id: "check", state: "done", note: "sources and style rules applied while writing" });

  const id = runId(k, o);
  send("done", { dir: HOSTED ? id : `${ROOT}/${id}`, seconds: Math.round((Date.now() - t0) / 1000), tokens: { ...usage, model: `${PROVIDER} · ${MODELS[PROVIDER]}` } });
  await Promise.all([
    store.put(`${id}/research.md`, `# ${k}: research (${today()})\n\n${p.meaning}\n\n${reports}`),
    store.put(`${id}/blog.md`, blog),
    store.put(`${id}/meta.json`, JSON.stringify({ keyword: k, date: today(), meaning: p.meaning, format: fmt.name })),
  ]);
  await store.put(`${id}/run.json`, JSON.stringify({ keyword: k, date: today(), meaning: p.meaning, opts: o, events }));
}

// ---------- HTTP ----------

const SSE = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" };
const goodId = (id: string) => /^[a-z0-9-]+$/.test(id);
let page: string | undefined;

export async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const gate = await auth(req, url);
  if (gate) return gate;
  await loadSettings();

  if (url.pathname === "/config") {
    if (req.method === "POST") {
      const b: any = await req.json();
      const saved = JSON.parse((await store.get("settings.json")) ?? "{}").keys ?? {};
      for (const k of [...PROVIDERS, "parallel"] as const) if (b.keys?.[k]) KEYS[k] = saved[k] = String(b.keys[k]).replace(/\s/g, "");
      // ponytail: keys persist only in Supabase (private); the Blob store is public, so without Supabase they last until the instance restarts.
      for (const p of PROVIDERS) if (b.models?.[p]) MODELS[p] = String(b.models[p]).replace(/\s/g, "");
      if (PROVIDERS.includes(b.provider)) PROVIDER = b.provider;
      await store.put("settings.json", JSON.stringify({ provider: PROVIDER, models: MODELS, ...(SB ? { keys: saved } : {}) }));
      if (!HOSTED) await writeFile(join(process.cwd(), ".env"), [ // local only: keys live in this app's .env
        `LLM_PROVIDER=${PROVIDER}`,
        ...PROVIDERS.map(p => `${p.toUpperCase()}_API_KEY=${KEYS[p] ?? ""}\n${p.toUpperCase()}_MODEL=${MODELS[p]}`),
        `PARALLEL_API_KEY=${KEYS.parallel ?? ""}`, "",
      ].join("\n"));
    }
    return Response.json({ provider: PROVIDER, models: MODELS, hosted: HOSTED, auth: AUTH_ON,
      keys: Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, !!v])),
      formats: FORMATS.map(f => ({ id: f.id, name: f.name })) });
  }
  if (url.pathname === "/models") { // every model the provider lists for the saved key, live
    const p = url.searchParams.get("provider") as Provider, k = KEYS[p];
    if (!PROVIDERS.includes(p) || !k) return Response.json([]);
    const r = await fetch(
      p === "anthropic" ? "https://api.anthropic.com/v1/models?limit=1000"
      : p === "openai" ? "https://api.openai.com/v1/models"
      : `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${k}`,
      { headers: p === "anthropic" ? { "x-api-key": k, "anthropic-version": "2023-06-01" } : p === "openai" ? { Authorization: `Bearer ${k}` } : {} },
    ).catch(() => null);
    const j: any = r?.ok ? await r.json() : {};
    const ids = p === "gemini"
      ? (j.models ?? []).filter((m: any) => m.supportedGenerationMethods?.includes("generateContent")).map((m: any) => m.name.replace(/^models\//, ""))
      : (j.data ?? []).map((m: any) => m.id);
    return Response.json([...new Set<string>(ids)].sort().reverse());
  }
  if (url.pathname === "/history") {
    const runs = (await Promise.all((await store.ids()).map(async id => {
      const m = (await store.get(`${id}/meta.json`)) ?? (await store.get(`${id}/run.json`));
      if (!m) return null;
      const r = JSON.parse(m);
      return { id, keyword: r.keyword, date: r.date, meaning: r.meaning, format: r.format };
    }))).filter(Boolean).sort((a: any, b: any) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    return Response.json(runs);
  }
  if (url.pathname === "/run" && req.method === "DELETE") { // deletes the run's blog, research, events and cache
    const id = url.searchParams.get("id") ?? "";
    if (!goodId(id)) return new Response("bad id", { status: 400 });
    await store.del(id);
    return new Response("ok");
  }
  if (url.pathname === "/blog" && req.method === "POST") { // save edits from the full-page editor
    const id = url.searchParams.get("id") ?? "";
    if (!goodId(id)) return new Response("bad id", { status: 400 });
    const raw = await store.get(`${id}/run.json`);
    if (!raw) return new Response("not found", { status: 404 });
    const md = (await req.text()).slice(0, 500_000), run = JSON.parse(raw);
    for (const ev of run.events) if (ev[0] === "blog") ev[1].md = md; // reopening shows the edited version
    await Promise.all([store.put(`${id}/blog.md`, md), store.put(`${id}/run.json`, JSON.stringify(run))]);
    return new Response("ok");
  }
  if (url.pathname === "/run") {
    const id = url.searchParams.get("id") ?? "";
    if (!goodId(id)) return new Response("bad id", { status: 400 });
    const raw = await store.get(`${id}/run.json`);
    return raw ? new Response(raw, { headers: { "Content-Type": "application/json" } }) : new Response("not found", { status: 404 });
  }
  if (url.pathname === "/research") {
    if (!hasLLM()) return new Response("Add an AI key first", { status: 400 });
    const k = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
    if (!k) return new Response("q required", { status: 400 });
    const q = (n: string, ok: object) => { const v = url.searchParams.get(n) ?? "auto"; return v in ok ? v : "auto"; };
    const o: Opts = { format: formatById(url.searchParams.get("format") ?? "") ? url.searchParams.get("format")! : "auto",
      tone: q("tone", TONES), length: (url.searchParams.get("length") ?? "standard") in LENGTHS ? url.searchParams.get("length")! : "standard", audience: q("audience", AUDIENCES) };
    // Same keyword and options in the last hour: replay the saved run instead of spending AI quota again.
    const id = runId(k, o), age = await store.age(`${id}/run.json`);
    if (url.searchParams.get("fresh") !== "1" && age !== null && age < 3600_000) {
      const { events } = JSON.parse((await store.get(`${id}/run.json`))!);
      const body = events.map(([e, d]: [string, unknown]) => `event: ${e}\ndata: ${JSON.stringify(e === "done" ? { ...(d as object), cached: true } : d)}\n\n`).join("");
      return new Response(body, { headers: SSE });
    }
    let stopped = false; // set when the page closes the stream (Stop button / tab closed)
    const stream = new ReadableStream<Uint8Array>({
      cancel() { stopped = true; },
      async start(c) {
        // ponytail: stops at the next progress event; a model call already in flight finishes first
        const send: Send = (event, data) => { if (stopped) throw new Error("stopped"); try { c.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); } catch {} };
        await research(k, o, send).catch(e => { try { send("fail", e.message); } catch {} });
        try { c.close(); } catch {}
      },
    });
    return new Response(stream, { headers: SSE });
  }
  page ??= await readFile(join(process.cwd(), "index.html"), "utf8");
  return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

export { youtube, hackerNews, wikipedia, keenable, readPages, YT_FILTERS };
