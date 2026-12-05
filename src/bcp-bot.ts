import {
  bcpEventIds,
  bcpEventUrl,
  circuitHeader,
  circuitPoints,
  circuitSeason,
  countedEvents,
  eventStatusMessage,
  factionRecord,
  rankEventRows,
  roundResultsMessages,
  fetchDetachment,
  fetchEntrants,
  fetchEvent,
  fetchRound,
  finalMessages,
  pairingsMessages,
  recordsFrom,
  type BcpEvent,
  type FactionStanding,
  type Game,
  type ResultRow,
  type Standing,
} from "./bcp";
import { bcpAccessToken } from "./bcp-auth";
import { circuitPng } from "./circuit-image";
import { postReport } from "./discord";
import type { Env } from "./events";
import { reportNonce } from "./fantasy";
import { easternTimeParts } from "./schedule";

const discordApi = "https://discord.com/api/v10";
// BCP often publishes Round 1 the night before; start polling 12 hours ahead.
const pollLeadMs = 12 * 60 * 60 * 1_000;

interface EventRow {
  bcp_id: string;
  name: string;
  starts_at: string;
  status: "upcoming" | "live" | "final";
}

export async function trackEvent(env: Env, fetcher: typeof fetch, eventId: string): Promise<BcpEvent> {
  const event = await fetchEvent(fetcher, eventId);
  await env.DB.prepare(
    `INSERT INTO bcp_events (bcp_id, name, starts_at) VALUES (?1, ?2, ?3)
     ON CONFLICT (bcp_id) DO UPDATE SET name = ?2, starts_at = ?3`,
  )
    .bind(event.id, event.name, event.eventDate)
    .run();
  await refreshRoster(env, fetcher, event.id);
  return event;
}

// Puts a BCP event on the SCD Discord calendar (with its link, so syncCalendar keeps it)
// and tracks it. Returns the Discord event id, existing or new.
export async function addToCalendar(env: Env, fetcher: typeof fetch, eventId: string): Promise<{ event: BcpEvent; discordEventId: string; existed: boolean }> {
  const event = await trackEvent(env, fetcher, eventId);
  const headers = { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" };
  const list = await fetcher(`${discordApi}/guilds/${env.SCD_GUILD_ID}/scheduled-events`, { headers });
  if (!list.ok) throw new Error(`list scheduled events failed with ${list.status}`);
  const scheduled = await list.json<{ id: string; description?: string | null; entity_metadata?: { location?: string } | null }[]>();
  const existing = scheduled.find((row) => bcpEventIds(`${row.description ?? ""} ${row.entity_metadata?.location ?? ""}`).includes(event.id));
  if (existing) return { event, discordEventId: existing.id, existed: true };
  const start = Date.parse(event.eventDate);
  if (start <= Date.now()) throw new Error("that event has already started, so Discord won't schedule it");
  // BCP often leaves the end date blank or equal to the start; assume 3 hours a round.
  const end = event.endDate && Date.parse(event.endDate) > start ? Date.parse(event.endDate) : start + (Math.max(event.rounds, 3) * 3 + 1) * 3_600_000;
  const response = await fetcher(`${discordApi}/guilds/${env.SCD_GUILD_ID}/scheduled-events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: event.name.slice(0, 100),
      privacy_level: 2,
      entity_type: 3,
      scheduled_start_time: new Date(start).toISOString(),
      scheduled_end_time: new Date(end).toISOString(),
      entity_metadata: { location: (event.location ?? "See BCP").slice(0, 100) },
      description: `${event.rounds}-round 40k event. Pairings post in <#${env.BCP_CHANNEL_ID}> as rounds publish.\n${bcpEventUrl(event.id)}`,
    }),
  });
  if (!response.ok) throw new Error(`create calendar event failed with ${response.status}: ${(await response.text()).slice(0, 150)}`);
  return { event, discordEventId: (await response.json<{ id: string }>()).id, existed: false };
}

async function refreshRoster(env: Env, fetcher: typeof fetch, eventId: string): Promise<void> {
  const entrants = await fetchEntrants(fetcher, eventId);
  const insert = env.DB.prepare("INSERT OR IGNORE INTO bcp_roster (event_id, bcp_user_id, name, list_id) VALUES (?, ?, ?, ?)");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM bcp_roster WHERE event_id = ?").bind(eventId),
    ...entrants.map((entrant) => insert.bind(eventId, entrant.userId, entrant.name, entrant.listId)),
  ]);
}

// Tracks every SCD calendar event whose description or location links a BCP event.
export async function syncCalendar(env: Env, fetcher: typeof fetch): Promise<void> {
  const response = await fetcher(`${discordApi}/guilds/${env.SCD_GUILD_ID}/scheduled-events`, {
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
  });
  if (!response.ok) throw new Error(`list scheduled events failed with ${response.status}`);
  const scheduled = await response.json<{ description?: string | null; entity_metadata?: { location?: string } | null }[]>();
  const ids = new Set(
    scheduled.flatMap((event) => bcpEventIds(`${event.description ?? ""} ${event.entity_metadata?.location ?? ""}`)),
  );
  const { results: open } = await env.DB.prepare("SELECT bcp_id FROM bcp_events WHERE status != 'final'").all<{ bcp_id: string }>();
  for (const { bcp_id } of open) ids.add(bcp_id);
  for (const id of ids) {
    try {
      await trackEvent(env, fetcher, id);
    } catch (error) {
      console.error(JSON.stringify({ bcpEvent: id, action: "sync", error: String(error) }));
    }
  }
}

async function claimPost(env: Env, key: string): Promise<boolean> {
  const result = await env.DB.prepare("INSERT INTO bcp_posts (post_key, posted_at) VALUES (?, ?) ON CONFLICT DO NOTHING")
    .bind(key, new Date().toISOString())
    .run();
  return result.meta.changes === 1;
}

// Events tracked long after they ended still record circuit points, but stay quiet.
const announceWindowMs = 14 * 24 * 60 * 60 * 1_000;

type Post = string | { content: string; png: Uint8Array; filename: string };

async function postImage(fetcher: typeof fetch, env: Env, nonce: string, post: Exclude<Post, string>): Promise<void> {
  const form = new FormData();
  form.set("payload_json", JSON.stringify({
    content: post.content,
    attachments: [{ id: 0, filename: post.filename }],
    allowed_mentions: { parse: [] },
    nonce,
    enforce_nonce: true,
  }));
  form.set("files[0]", new Blob([post.png], { type: "image/png" }), post.filename);
  const response = await fetcher(`${discordApi}/channels/${env.BCP_CHANNEL_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
    body: form,
  });
  if (!response.ok) throw new Error(`post circuit image failed with ${response.status}`);
}

// Posts once per key; a failed send releases the key so the next poll retries.
async function postOnce(env: Env, fetcher: typeof fetch, key: string, messages: readonly Post[]): Promise<void> {
  // An empty round is still claimed, so later polls skip refetching it.
  if (!(await claimPost(env, key)) || messages.length === 0) return;
  try {
    for (const [index, post] of messages.entries()) {
      const nonce = await reportNonce(`${key}:${index}`);
      if (typeof post === "string") await postReport(fetcher, env.DISCORD_BOT_TOKEN, env.BCP_CHANNEL_ID!, nonce, post);
      else await postImage(fetcher, env, nonce, post);
    }
  } catch (error) {
    await env.DB.prepare("DELETE FROM bcp_posts WHERE post_key = ?").bind(key).run();
    throw error;
  }
}

async function claimedIds(env: Env): Promise<Set<string>> {
  const { results } = await env.DB.prepare("SELECT bcp_user_id FROM bcp_claims").all<{ bcp_user_id: string }>();
  return new Set(results.map((row) => row.bcp_user_id));
}

async function roundsThrough(fetcher: typeof fetch, eventId: string, last: number): Promise<Game[][]> {
  const rounds = await Promise.all(Array.from({ length: last }, (_, index) => fetchRound(fetcher, eventId, index + 1)));
  return rounds.filter((games): games is Game[] => games !== null);
}

export async function circuitStandings(env: Env, season: string): Promise<Standing[]> {
  const { results } = await env.DB.prepare(
    `SELECT c.discord_user_id, c.bcp_name, r.points, r.placing, r.faction, e.name AS event,
       (SELECT count(*) FROM bcp_results x WHERE x.event_id = r.event_id) AS field
     FROM bcp_claims c
     JOIN bcp_results r ON r.bcp_user_id = c.bcp_user_id
     JOIN bcp_events e ON e.bcp_id = r.event_id
     WHERE r.season = ? ORDER BY r.points DESC`,
  )
    .bind(season)
    .all<{ discord_user_id: string; bcp_name: string; points: number; placing: number; faction: string | null; event: string; field: number }>();
  const byMember = new Map<string, Standing & { factions: Map<string, number> }>();
  for (const row of results) {
    const standing = byMember.get(row.discord_user_id) ?? {
      discordUserId: row.discord_user_id, name: row.bcp_name, points: 0, events: 0,
      // Rows arrive highest-scoring first, so the first row is the best event.
      bestEvent: row.event, bestPlacing: row.placing, bestField: row.field, faction: null, factions: new Map(),
    };
    if (standing.events < countedEvents) standing.points += row.points;
    standing.events++;
    if (row.faction) standing.factions.set(row.faction, (standing.factions.get(row.faction) ?? 0) + 1);
    byMember.set(row.discord_user_id, standing);
  }
  return [...byMember.values()]
    .map(({ factions, ...standing }) => {
      // Ties go to the faction played at the higher-scoring event, which was seen first.
      let faction: string | null = null;
      for (const [name, count] of factions) if (!faction || count > factions.get(faction)!) faction = name;
      return { ...standing, points: Math.round(standing.points * 10) / 10, faction };
    })
    .sort((left, right) => right.points - left.points || left.name.localeCompare(right.name));
}

// Codex supplements BCP lists as their own factions; the faction board counts them as Space Marines.
const spaceMarines = "Space Marines (Astartes)";
const chapters = new Set(["Black Templars", "Blood Angels", "Dark Angels", "Deathwatch", "Space Wolves"]);
const boardFaction = (faction: string) => (chapters.has(faction) ? spaceMarines : faction);

// For every faction, members ranked by their best four events with it, the same way
// as the circuit. Factions are in alphabetical order.
export async function factionStandings(env: Env, season: string): Promise<[string, FactionStanding[]][]> {
  const { results } = await env.DB.prepare(
    `SELECT c.discord_user_id, c.bcp_name, r.faction, r.points, r.placing, r.record, e.name AS event,
       (SELECT count(*) FROM bcp_results x WHERE x.event_id = r.event_id) AS field
     FROM bcp_claims c
     JOIN bcp_results r ON r.bcp_user_id = c.bcp_user_id
     JOIN bcp_events e ON e.bcp_id = r.event_id
     WHERE r.faction IS NOT NULL AND r.season = ? ORDER BY r.points DESC`,
  )
    .bind(season)
    .all<{ discord_user_id: string; bcp_name: string; faction: string; points: number; placing: number; record: string; event: string; field: number }>();
  const byFaction = new Map<string, Map<string, FactionStanding & { games: number[] }>>();
  for (const row of results) {
    const faction = boardFaction(row.faction);
    const byMember = byFaction.get(faction) ?? new Map();
    byFaction.set(faction, byMember);
    // Rows arrive highest-scoring first, so the first row is the best event.
    const standing = byMember.get(row.discord_user_id) ?? {
      name: row.bcp_name, points: 0, events: 0, record: "", games: [0, 0, 0],
      bestEvent: row.event, bestPlacing: row.placing, bestField: row.field,
    };
    if (standing.events < countedEvents) standing.points += row.points;
    standing.events++;
    row.record.split("-").forEach((count, index) => (standing.games[index] += Number(count) || 0));
    byMember.set(row.discord_user_id, standing);
  }
  return [...byFaction.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([faction, byMember]) => [
      faction,
      [...byMember.values()]
        .map(({ games, ...standing }) => ({ ...standing, points: Math.round(standing.points * 10) / 10, record: games.join("-") }))
        .sort((left, right) => right.points - left.points || left.name.localeCompare(right.name)),
    ]);
}

// Live from BCP, so it is current between cron polls.
// How many of a faction's players /bcp event shows per page; each needs a list fetch for its
// detachment, and 10 lines with list links and long detachment names stay under Discord's 2,000 characters.
const factionPageSize = 10;

export interface EventStatus {
  content: string;
  page: number;
  pages: number;
}

export async function eventStatus(env: Env, fetcher: typeof fetch, eventId: string, faction?: string, page = 0): Promise<EventStatus> {
  const event = await fetchEvent(fetcher, eventId);
  const started = event.ended || event.currentRound >= 1;
  const showPlacings = started && !event.hidePlacings;
  const [entrants, members] = await Promise.all([fetchEntrants(fetcher, eventId, showPlacings), claimedIds(env)]);
  const rounds = started ? await roundsThrough(fetcher, eventId, event.currentRound) : [];
  const records = recordsFrom(rounds);
  const wanted = faction?.toLowerCase();
  const matching = entrants.filter((entrant) => (wanted ? entrant.faction?.toLowerCase() === wanted : members.has(entrant.userId)));
  const ranked = rankEventRows(
    matching.map((entrant) => ({
      entrant,
      name: entrant.name,
      faction: entrant.faction,
      detachment: null,
      record: records.get(entrant.userId)?.join("-") ?? null,
      placing: showPlacings ? entrant.placing : null,
      member: members.has(entrant.userId),
    })),
    started,
  );
  const pages = wanted ? Math.max(1, Math.ceil(ranked.length / factionPageSize)) : 1;
  const current = Math.min(Math.max(page, 0), pages - 1);
  const offset = current * factionPageSize;
  const shown = wanted ? ranked.slice(offset, offset + factionPageSize) : ranked;
  // Detachments come from players' lists, which need the owner's BCP sign-in.
  const token = event.hideLists ? null : await bcpAccessToken(env, fetcher).catch(() => null);
  const rows = await Promise.all(
    shown.map(async ({ entrant, ...row }) => ({
      ...row,
      detachment: token && entrant.listId ? await fetchDetachment(fetcher, token, entrant.listId).catch(() => null) : null,
      listId: event.hideLists ? null : entrant.listId,
    })),
  );
  // BCP's spelling of the faction, whatever case was typed.
  const name = faction && (matching[0]?.faction ?? faction);
  const factionInfo = name ? { name, total: matching.length, page: current, pages, offset, record: factionRecord(rounds, name) } : undefined;
  return { content: eventStatusMessage(event, entrants.length, rows, factionInfo), page: current, pages };
}

async function finalize(env: Env, fetcher: typeof fetch, event: BcpEvent): Promise<void> {
  if (event.hidePlacings) return;
  const placed = (await fetchEntrants(fetcher, event.id, true)).filter((entrant) => entrant.placing !== null);
  if (placed.length === 0) return;
  const records = recordsFrom(await roundsThrough(fetcher, event.id, event.currentRound));
  const season = circuitSeason(event.eventDate);
  const rows: ResultRow[] = placed.map((entrant) => ({
    bcpUserId: entrant.userId,
    name: entrant.name,
    faction: entrant.faction,
    placing: entrant.placing!,
    record: records.get(entrant.userId)?.join("-") ?? "0-0-0",
    points: event.teamEvent ? null : circuitPoints(entrant.placing!, placed.length, event.rounds),
  }));
  const insert = env.DB.prepare(
    `INSERT OR REPLACE INTO bcp_results (event_id, bcp_user_id, name, faction, placing, record, points, season)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // Team events pair teams, not players, so they are posted but never scored.
  if (!event.teamEvent) {
    await env.DB.batch(rows.map((row) => insert.bind(event.id, row.bcpUserId, row.name, row.faction, row.placing, row.record, row.points, season)));
  }

  const members = await claimedIds(env);
  const memberRows = rows.filter((row) => members.has(row.bcpUserId));
  if (memberRows.length && Date.now() - Date.parse(event.eventDate) < announceWindowMs) {
    const standings = await circuitStandings(env, season);
    await postOnce(env, fetcher, `final:${event.id}`, [
      ...finalMessages(event, placed.length, memberRows),
      standings.length
        ? { content: circuitHeader(season), png: await circuitPng(env, season, standings), filename: `scd-circuit-${season}.png` }
        : `${circuitHeader(season)}\n\nNo claimed results yet.`,
    ]);
  }
  await env.DB.prepare("UPDATE bcp_events SET status = 'final' WHERE bcp_id = ?").bind(event.id).run();
}

async function pollEvent(env: Env, fetcher: typeof fetch, row: EventRow): Promise<void> {
  const event = await fetchEvent(fetcher, row.bcp_id);
  if (event.ended) return finalize(env, fetcher, event);
  if (event.currentRound < 1) return;
  if (row.status === "upcoming") {
    await env.DB.prepare("UPDATE bcp_events SET status = 'live' WHERE bcp_id = ?").bind(row.bcp_id).run();
  }
  // BCP opens the next round minutes after the last table reports, so the previous
  // round's results are still checked alongside the newest round.
  const recent = event.startedRounds.slice(-2);
  for (const round of recent) await pollRound(env, fetcher, event, round, round === recent.at(-1));
}

async function pollRound(env: Env, fetcher: typeof fetch, event: BcpEvent, round: number, latest: boolean): Promise<void> {
  // Big events build draft pairings table by table before publishing the round; each
  // table can read as published while the round isn't, so wait for the round flag.
  if (event.draftRounds.includes(round)) return;
  const pairingsKey = `pairings:${event.id}:${round}`;
  const resultsKey = `results:${event.id}:${round}`;
  const { results: done } = await env.DB.prepare("SELECT post_key FROM bcp_posts WHERE post_key IN (?, ?)")
    .bind(pairingsKey, resultsKey)
    .all<{ post_key: string }>();
  const posted = new Set(done.map((row) => row.post_key));
  if (posted.has(resultsKey)) return;
  const games = await fetchRound(fetcher, event.id, round);
  if (!games) return;
  // Records count Swiss and pod rounds; a shadow round is a playoff and leaves them alone.
  const earlier = await roundsThrough(fetcher, event.id, Math.ceil(round) - 1);
  const shadow = !Number.isInteger(round);
  const members = await claimedIds(env);
  if (latest && !posted.has(pairingsKey)) {
    await postOnce(env, fetcher, pairingsKey, pairingsMessages(event, round, games, recordsFrom(earlier), members));
  }
  if (games.every((game) => game.done)) {
    await postOnce(env, fetcher, resultsKey, roundResultsMessages(event, round, games, recordsFrom(shadow ? earlier : [...earlier, games]), members));
  }
}

export async function runBcp(scheduledTime: number, env: Env, fetcher: typeof fetch = fetch): Promise<void> {
  if (!env.BCP_CHANNEL_ID || !env.SCD_GUILD_ID) return;
  if (easternTimeParts(scheduledTime).minute === "30") await syncCalendar(env, fetcher);
  const { results } = await env.DB.prepare("SELECT * FROM bcp_events WHERE status != 'final' AND starts_at <= ?")
    .bind(new Date(scheduledTime + pollLeadMs).toISOString())
    .all<EventRow>();
  for (const row of results) {
    try {
      await pollEvent(env, fetcher, row);
    } catch (error) {
      console.error(JSON.stringify({ bcpEvent: row.bcp_id, action: "poll", error: String(error) }));
    }
  }
}
