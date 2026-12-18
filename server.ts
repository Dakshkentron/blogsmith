// Local runner: bun run server.ts → http://localhost:3333 (keys saved from the page into .env).
// The same app runs on Vercel through api/index.ts.
process.chdir(import.meta.dir);
const { handle, youtube, hackerNews, wikipedia, keenable, readPages, YT_FILTERS } = await import("./app");

Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT ?? 3333), idleTimeout: 0, fetch: handle });
console.log("Blogsmith → http://localhost:" + (process.env.PORT ?? 3333));

// Smoke test of the free sources: bun run server.ts --test
if (process.argv.includes("--test")) {
  const [yt, hn, wk, kn] = await Promise.all([youtube("Model Context Protocol", YT_FILTERS.thisMonth), hackerNews("MCP", 90), wikipedia("Model Context Protocol"), keenable("Model Context Protocol", { published_after: "30d" })]);
  console.log({ youtube: yt.length, topVideo: yt[0]?.title, views: yt[0]?.viewsText, hn: hn.length, wikipedia: wk.map(w => w.title), keenable: kn.length });
  const pages = await readPages(kn.slice(0, 2).map(k => k.url));
  console.log({ pagesRead: pages.length, chars: pages.map(p => p.text.length) });
  process.exit(yt.length && hn.length && kn.length ? 0 : 1);
}
