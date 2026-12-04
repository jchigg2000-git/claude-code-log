import { fetchSpend } from "../api.ts";
import { loadConfig } from "../config.ts";
import { el, clear, errorBox, statStrip } from "../dom.ts";
import { barList, compact, money } from "../charts.ts";
import type { RenderCtx } from "../mount.ts";
import { repoHash } from "../routes.ts";
import type { SpendLane, SpendResult, SpendTier } from "../types.ts";

const LANE_LABEL: Record<SpendLane, string> = {
  main: "Main thread",
  subagent: "Subagents",
  workflow: "Workflow agents",
  nested: "Other nested",
};

const TIER_LABEL: Record<SpendTier, string> = {
  fable: "Fable",
  opus: "Opus",
  "opus-legacy": "Opus (pre-4.5)",
  sonnet: "Sonnet",
  haiku: "Haiku",
  other: "Unpriced",
};

const WINDOWS: [number, string][] = [
  [7, "7 days"],
  [30, "30 days"],
  [90, "90 days"],
  [0, "All time"],
];

/** The window last picked; kept across refreshes and navigations. */
let lastDays = 30;

const pct = (part: number, whole: number): string => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%");

function section(title: string, lede: string, body: HTMLElement): HTMLElement {
  return el("section", { class: "vz-section" }, el("h2", {}, title), el("p", { class: "vz-lede" }, lede), body);
}

/** "opus 92% · sonnet 8%" — the model mix a row actually ran on. */
function tierMix(byTier: Partial<Record<SpendTier, number>>, total: number): string {
  return Object.entries(byTier)
    .filter(([, v]) => (v ?? 0) > 0)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .map(([t, v]) => `${TIER_LABEL[t as SpendTier]} ${pct(v ?? 0, total)}`)
    .join(" · ");
}

function tierTable(d: SpendResult): HTMLElement {
  const lanes = d.lanes.map((l) => l.lane);
  const head = el("tr", {}, el("th", {}, "Model"), ...lanes.map((l) => el("th", {}, LANE_LABEL[l])), el("th", {}, "Total"));
  const body = d.tiers.map((t) =>
    el(
      "tr",
      {},
      el("th", { scope: "row" }, TIER_LABEL[t.tier]),
      ...lanes.map((l) => el("td", {}, t.byLane[l] > 0 ? money(t.byLane[l]) : "—")),
      el("td", { class: "sp-total" }, `${money(t.cost)} · ${pct(t.cost, d.totals.cost)}`),
    ),
  );
  return el("div", { class: "sp-table-wrap" }, el("table", { class: "sp-table" }, el("thead", {}, head), el("tbody", {}, ...body)));
}

/** Stacked daily columns, one segment per lane. Most recent 90 days at most. */
function dayStrip(d: SpendResult): HTMLElement {
  const days = d.byDay.slice(-90);
  const totals = days.map((x) => x.byLane.main + x.byLane.subagent + x.byLane.workflow + x.byLane.nested);
  const max = Math.max(1, ...totals);
  const strip = el("div", { class: "sp-days", role: "img", "aria-label": "Estimated spend per day, split by lane" });
  days.forEach((day, i) => {
    const col = el("div", { class: "sp-day", title: `${day.date}: ${money(totals[i])}` });
    for (const lane of ["nested", "workflow", "subagent", "main"] as SpendLane[]) {
      const v = day.byLane[lane];
      if (v > 0) col.append(el("div", { class: `sp-seg lane-${lane}`, style: `height:${((v / max) * 100).toFixed(2)}%` }));
    }
    strip.append(col);
  });
  const legend = el("div", { class: "vz-legend" });
  for (const l of d.lanes) {
    legend.append(el("span", { class: "vz-legend-item" }, el("span", { class: `vz-legend-dot lane-${l.lane}` }), LANE_LABEL[l.lane]));
  }
  const range = days.length ? el("p", { class: "sp-range" }, `${days[0].date} → ${days[days.length - 1].date}`) : el("span", {});
  return el("div", {}, strip, range, legend);
}

function windowChips(onPick: (days: number) => void): HTMLElement {
  const chips = el("div", { class: "wm-chips" });
  for (const [days, label] of WINDOWS) {
    chips.append(
      el("button", { class: `wm-chip${days === lastDays ? " active" : ""}`, "data-days": days, onclick: () => onPick(days) }, label),
    );
  }
  return chips;
}

function render(body: HTMLElement, d: SpendResult): void {
  clear(body);
  const total = d.totals.cost;
  if (d.totals.messages === 0) {
    body.append(
      el(
        "div",
        { class: "empty" },
        `No priced assistant messages in this window across ${d.totals.files} transcript${d.totals.files === 1 ? "" : "s"}. Try a wider window, or check the log path in Settings (⚙).`,
      ),
    );
    return;
  }
  const delegated = d.lanes.filter((l) => l.lane !== "main").reduce((s, l) => s + l.cost, 0);
  const t = d.totals.tokens;
  const cacheWrites = t.cacheWrite5m + t.cacheWrite1h;

  body.append(
    statStrip([
      [money(total), "est. spend"],
      [pct(delegated, total), "outside the main thread"],
      [compact(d.totals.messages), "billed messages"],
      [compact(d.totals.files), `transcripts (${compact(d.totals.nestedFiles)} nested)`],
    ]),
  );

  body.append(
    section(
      "Where it ran",
      "Every assistant message, attributed to the transcript it was written to: the session you typed into, a subagent it dispatched, or a workflow run's agents.",
      barList(
        d.lanes.map((l) => ({
          label: LANE_LABEL[l.lane],
          value: l.cost,
          display: `${money(l.cost)} · ${pct(l.cost, total)}`,
          sub: `${compact(l.messages)} messages across ${compact(l.files)} transcript${l.files === 1 ? "" : "s"}`,
          tone: l.lane === "main" ? "accent" : l.lane === "subagent" ? "user" : "tool",
        })),
      ),
    ),
  );

  body.append(
    section(
      "What it ran on",
      "Spend by model tier and lane — whether delegated work ran on the cheaper tiers or inherited the session's model.",
      tierTable(d),
    ),
  );

  body.append(
    section(
      "Who spent it",
      "Agent types by cost, with the model mix each actually ran on. Types come from each run's own metadata file; the main thread is one row.",
      barList(
        d.agentTypes.map((a) => ({
          label: a.lane === "main" ? "Main thread" : `${a.type}${a.lane === "workflow" ? " (workflow)" : ""}`,
          value: a.cost,
          display: `${money(a.cost)} · ${pct(a.cost, total)}`,
          sub: `${compact(a.runs)} run${a.runs === 1 ? "" : "s"} · ${tierMix(a.byTier, a.cost)}`,
          tone: a.lane === "main" ? "accent" : a.lane === "subagent" ? "user" : "tool",
        })),
      ),
    ),
  );

  if (d.projects.length) {
    body.append(
      section(
        "Projects",
        "Where the spend landed, and how much of each project's spend was delegated to agents.",
        barList(
          d.projects.map((p) => ({
            label: p.name,
            value: p.cost,
            display: money(p.cost),
            sub: `${pct(p.delegated, p.cost)} delegated`,
            tone: "accent",
            href: p.repoPath ? repoHash(p.repoPath, p.name) : undefined,
          })),
        ),
      ),
    );
  }

  if (d.byDay.length) {
    body.append(section("By day", "Estimated spend per day, stacked by lane (UTC dates).", dayStrip(d)));
  }

  const notes = [
    `Estimate at list prices (${d.pricing.source} table, as of ${d.pricing.effective}), not an invoice.`,
    `Each message is counted once: ${compact(d.totals.usageLines)} usage lines (streamed blocks and resumed-session replays) collapse to ${compact(d.totals.messages)} messages by message id.`,
    `Cache reads (${compact(t.cacheRead)} tokens) and cache writes (${compact(cacheWrites)}: ${compact(t.cacheWrite5m)} at the 5-minute rate, ${compact(t.cacheWrite1h)} at the 1-hour rate of 2× input) are priced separately.`,
    "Data Viz reads main-thread transcripts only and counts each streamed line, so its totals differ from these.",
  ];
  if (d.unpricedModels.length) notes.push(`Unpriced models (tokens counted, $0): ${d.unpricedModels.join(", ")}.`);
  if (d.estimatedModels?.length) notes.push(`Estimated at the family rate (no per-model price listed): ${d.estimatedModels.join(", ")}.`);
  if (d.totals.skippedLarge) notes.push(`${d.totals.skippedLarge} transcript(s) over 1 GB were skipped.`);
  if (d.totals.excludedProjects) notes.push(`${d.totals.excludedProjects} project dir(s) excluded by CLAUDE_CODE_LOG_EXCLUDE.`);
  body.append(el("section", { class: "vz-section" }, el("h2", {}, "How this is counted"), el("ul", { class: "sp-notes" }, ...notes.map((n) => el("li", {}, n)))));
}

export async function renderSpend(host: HTMLElement, ctx: RenderCtx): Promise<void> {
  clear(host);
  host.append(
    el(
      "div",
      { class: "page-head" },
      el("h1", {}, "Fleet Spend"),
      el(
        "p",
        { class: "sub" },
        "What your work costs once every subagent and workflow transcript is counted — each message once, cache reads and writes priced separately. An estimate at list prices.",
      ),
    ),
  );
  const body = el("div", {});
  const load = async (): Promise<void> => {
    clear(body);
    body.append(el("p", { class: "loading" }, "Reading every transcript, nested ones included… a first scan of a large corpus can take a minute."));
    const days = lastDays;
    try {
      const data = await fetchSpend(loadConfig(), days);
      if (!ctx.isCurrent() || days !== lastDays) return;
      render(body, data);
    } catch (err) {
      if (!ctx.isCurrent() || days !== lastDays) return;
      clear(body);
      body.append(errorBox("Spend scan failed. ", err, "Check the log path in Settings (⚙)."));
    }
  };
  const chips = windowChips((days) => {
    lastDays = days;
    for (const b of chips.querySelectorAll<HTMLElement>("button")) b.classList.toggle("active", b.dataset.days === String(days));
    void load();
  });
  host.append(chips, body);
  await load();
}
