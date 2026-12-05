// Anonymous Best Coast Pairings reads. Rosters, pairings, results, factions and
// placings are public; army lists need a BCP login and are never fetched.
const apiOrigin = "https://newprod-api.bestcoastpairings.com";
const apiHeaders = { "client-id": "web-app", env: "bcp", accept: "application/json" };

export const bcpEventUrl = (eventId: string) => `https://www.bestcoastpairings.com/event/${eventId}`;

export function bcpEventIds(text: string): string[] {
  return [...text.matchAll(/bestcoastpairings\.com\/event\/([A-Za-z0-9]+)/g)].map((match) => match[1]);
}

export interface BcpEvent {
  id: string;
  name: string;
  eventDate: string;
  currentRound: number;
  ended: boolean;
  hidePlacings: boolean;
  hideLists: boolean;
  rounds: number;
  teamEvent: boolean;
  endDate: string | null;
  location: string | null;
  // Rounds BCP has opened, in play order. GW Worlds events add shadow rounds such as 4.5.
  startedRounds: number[];
  // Rounds whose round-level publish flag is still false.
  draftRounds: number[];
}

export interface BcpEntrant {
  userId: string;
  name: string;
  faction: string | null;
  placing: number | null;
  listId: string | null;
}

export interface Game {
  table: string;
  a: Side;
  b: Side | null;
  done: boolean;
  // A Championship pod (pod 1) or shadow round table at a GW Worlds event, posted for everyone.
  championship: boolean;
}

interface Side {
  userId: string;
  name: string;
  faction: string | null;
  result: "W" | "L" | "D" | null;
}

interface RawUser {
  id?: string;
  firstName?: string;
  lastName?: string;
}

interface RawPlayer {
  userId?: string;
  listId?: string | null;
  user?: RawUser;
  faction?: string | { name?: string } | null;
  placing?: number | null;
}

interface RawPairing {
  table?: string | number;
  published?: boolean;
  isDone?: boolean;
  podNum?: number | null;
  shadowRound?: boolean;
  player1?: RawPlayer | null;
  player2?: RawPlayer | null;
  player1Game?: { result?: number | null } | null;
  player2Game?: { result?: number | null } | null;
}

async function getJson<T>(fetcher: typeof fetch, path: string): Promise<T> {
  const response = await fetcher(`${apiOrigin}${path}`, { headers: apiHeaders });
  if (!response.ok) throw new Error(`BCP ${path} returned ${response.status}`);
  return response.json<T>();
}

const fullName = (user?: RawUser) =>
  `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.replace(/\s+/g, " ").trim();

const factionName = (faction: RawPlayer["faction"]) =>
  (typeof faction === "string" ? faction : faction?.name) || null;

const resultCode = (value?: number | null) =>
  value === 2 ? "W" : value === 1 ? "D" : value === 0 ? "L" : null;

export async function fetchEvent(fetcher: typeof fetch, eventId: string): Promise<BcpEvent> {
  const raw = await getJson<Record<string, unknown>>(fetcher, `/v1/events/${encodeURIComponent(eventId)}`);
  return {
    id: eventId,
    name: String(raw.name ?? eventId),
    eventDate: String(raw.eventDate),
    currentRound: Number(raw.currentRound) || 0,
    ended: raw.ended === true,
    hidePlacings: raw.hidePlacings === true,
    hideLists: raw.hideLists === true,
    rounds: Number(raw.numberOfRounds) || Number(raw.currentRound) || 0,
    teamEvent: raw.teamEvent === true,
    endDate: typeof raw.eventEndDate === "string" ? raw.eventEndDate : null,
    location: [raw.locationName, raw.city].filter((part) => typeof part === "string" && part).join(", ") || null,
    startedRounds: startedRounds(raw),
    draftRounds: Object.entries((raw.rounds ?? {}) as Record<string, { pairingsPublished?: unknown }>)
      .filter(([, round]) => round.pairingsPublished === false)
      .map(([round]) => Number(round)),
  };
}

function startedRounds(raw: Record<string, unknown>): number[] {
  const phases = raw.phases as { rounds?: { round?: number; created_at?: string }[] }[] | undefined;
  const opened = (phases ?? []).flatMap((phase) => phase.rounds ?? []).filter((round) => round.created_at).map((round) => Number(round.round));
  if (opened.length) return opened.sort((a, b) => a - b);
  return Array.from({ length: Number(raw.currentRound) || 0 }, (_, index) => index + 1);
}

export const roundLabel = (round: number) => (Number.isInteger(round) ? `Round ${round}` : "Shadow round");

export async function fetchEntrants(
  fetcher: typeof fetch,
  eventId: string,
  placings = false,
): Promise<BcpEntrant[]> {
  const raw = await getJson<{ active?: RawPlayer[] }>(
    fetcher,
    `/v1/events/${encodeURIComponent(eventId)}/players?placings=${placings}`,
  );
  return (raw.active ?? [])
    .map((player) => ({
      userId: player.userId ?? player.user?.id ?? "",
      name: fullName(player.user),
      faction: factionName(player.faction),
      placing: typeof player.placing === "number" ? player.placing : null,
      listId: player.listId || null,
    }))
    .filter((entrant) => entrant.userId && entrant.name);
}

function side(player: RawPlayer | null | undefined, game: RawPairing["player1Game"], done: boolean): Side | null {
  const userId = player?.user?.id;
  const name = fullName(player?.user);
  if (!userId || !name) return null;
  return { userId, name, faction: factionName(player?.faction), result: done ? resultCode(game?.result) : null };
}

// Returns null until BCP has published every pairing in the round.
export async function fetchRound(
  fetcher: typeof fetch,
  eventId: string,
  round: number,
): Promise<Game[] | null> {
  const query = new URLSearchParams({ eventId, round: String(round), pairingType: "Pairing" });
  const raw = await getJson<{ active?: RawPairing[] }>(
    fetcher,
    `/v1/events/${encodeURIComponent(eventId)}/pairings?${query}`,
  );
  const pairings = raw.active ?? [];
  if (pairings.length === 0 || pairings.some((pairing) => pairing.published !== true)) return null;
  const games: Game[] = [];
  for (const pairing of pairings) {
    const done = pairing.isDone === true;
    const first = side(pairing.player1, pairing.player1Game, done);
    const second = side(pairing.player2, pairing.player2Game, done);
    const a = first ?? second;
    if (!a) continue;
    const championship = pairing.podNum === 1 || pairing.shadowRound === true;
    games.push({ table: String(pairing.table ?? ""), a, b: first ? second : null, done, championship });
  }
  return games.sort((left, right) => Number(left.table) - Number(right.table) || left.table.localeCompare(right.table));
}

// Needs a signed-in BCP access token; see bcp-auth.ts.
export async function fetchArmyList(fetcher: typeof fetch, token: string, listId: string): Promise<string | null> {
  const response = await fetcher(`${apiOrigin}/v1/armylists/${encodeURIComponent(listId)}`, {
    headers: { ...apiHeaders, Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`BCP list ${listId} returned ${response.status}`);
  const list = await response.json<{ armyListText?: string | null }>();
  return list.armyListText?.trim() || null;
}

// BCP's subFaction holds the mission pick, and warhammer.detachment keeps only the first
// half of an 11th edition pairing, so the list text's "X and Y (3 Detachment Points)" line wins.
export function detachmentFrom(text: string | null | undefined, fallback?: string | null): string | null {
  const line = text?.match(/^\s*(.+?)\s*\(\d+ Detachment Points?\)\s*$/im);
  return line?.[1] ?? (fallback || null);
}

export async function fetchDetachment(fetcher: typeof fetch, token: string, listId: string): Promise<string | null> {
  const response = await fetcher(`${apiOrigin}/v1/armylists/${encodeURIComponent(listId)}`, {
    headers: { ...apiHeaders, Authorization: `Bearer ${token}` },
  });
  if (!response.ok) return null;
  const list = await response.json<{ armyListText?: string | null; warhammer?: { detachment?: string } | null }>();
  return detachmentFrom(list.armyListText, list.warhammer?.detachment);
}

// A faction's W-L-D in finished games against other factions. Mirror matches always
// split one win and one loss, so they would pull every faction toward 50%; byes are skipped.
export function factionRecord(rounds: readonly Game[][], faction: string): [number, number, number] {
  const record: [number, number, number] = [0, 0, 0];
  const is = (side: Side) => side.faction?.toLowerCase() === faction.toLowerCase();
  for (const game of rounds.flat()) {
    if (!game.done || !game.b || is(game.a) === is(game.b)) continue;
    const result = (is(game.a) ? game.a : game.b).result;
    if (result) record[["W", "L", "D"].indexOf(result)]++;
  }
  return record;
}

export type Records = Map<string, [number, number, number]>;

export function recordsFrom(rounds: readonly Game[][]): Records {
  const records: Records = new Map();
  const add = (s: Side | null, fallback: Side["result"] = null) => {
    const result = s?.result ?? fallback;
    if (!s || !result) return;
    const record = records.get(s.userId) ?? [0, 0, 0];
    record[["W", "L", "D"].indexOf(result)]++;
    records.set(s.userId, record);
  };
  for (const games of rounds) {
    for (const game of games) {
      if (!game.done) continue;
      add(game.a, game.b ? null : "W");
      add(game.b);
    }
  }
  return records;
}

// Circuit seasons run July 1 through June 30, labeled by starting year: "2026-27".
// The first season starts early, at the 11th edition launch, so ATC 2026 counts.
const firstSeasonStart = "2026-06-23";

export function circuitSeason(isoDate: string): string {
  const date = new Date(isoDate);
  const day = date.toISOString().slice(0, 10);
  const earlyStart = day >= firstSeasonStart && day < "2026-07-01";
  const start = date.getUTCMonth() >= 6 || earlyStart ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

// Finishing position matters most (it is squared), and bigger and longer events pay
// more on top: a win at an 8-player 3-round RTT is 100, a win at a 175-player
// 8-round GT is about 366. Fields under 10 players get no size bonus.
export const circuitFormula = "100 × pct² × (1 + log₁₀(players ÷ 10)) × √(rounds ÷ 3)";

export function circuitPoints(placing: number, fieldSize: number, rounds: number): number {
  const pct = (fieldSize - placing + 1) / fieldSize;
  const size = 1 + Math.log10(Math.max(fieldSize, 10) / 10);
  return Math.round(1000 * pct ** 2 * size * Math.sqrt(rounds / 3)) / 10;
}

export const countedEvents = 4;

export function discordText(text: string): string {
  return text.replace(/[\\`*_~|[\]<>]/g, "\\$&");
}

export function chunkMessage(header: string, lines: readonly string[]): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (current.length && `${header}\n\n${[...current, line].join("\n")}`.length > 2_000) {
      chunks.push(`${header}\n\n${current.join("\n")}`);
      current = [];
    }
    current.push(line);
  }
  if (current.length) chunks.push(`${header}\n\n${current.join("\n")}`);
  return chunks;
}

// Splits a list at blank lines into code blocks that each fit one Discord message.
export function listSections(text: string, limit = 2_000): string[] {
  const max = limit - 8;
  const pieces = text
    .replace(/```/g, "ʼʼʼ")
    .split(/\n\s*\n/)
    .flatMap((section) => (section.length <= max ? [section] : section.split("\n")))
    .flatMap((piece) => piece.match(new RegExp(`[^]{1,${max}}`, "g")) ?? []);
  const blocks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    const next = current ? `${current}\n\n${piece}` : piece;
    if (next.length > max && current) {
      blocks.push(current);
      current = piece;
    } else {
      current = next;
    }
  }
  if (current) blocks.push(current);
  return blocks.map((block) => `\`\`\`\n${block}\n\`\`\``);
}

// SCD members' tables first, then every Championship table, which posts whether or not
// a member is in it.
function featuredLines(games: readonly Game[], members: ReadonlySet<string>, line: (game: Game) => string): string[] {
  const ours = games.filter((game) => !game.championship && (members.has(game.a.userId) || (game.b && members.has(game.b.userId))));
  const championship = games.filter((game) => game.championship);
  return [
    ...ours.map(line),
    ...(championship.length ? [...(ours.length ? [""] : []), "__Championship__", ...championship.map(line)] : []),
  ];
}

export function pairingsMessages(
  event: Pick<BcpEvent, "id" | "name">,
  round: number,
  games: readonly Game[],
  records: Records,
  members: ReadonlySet<string>,
): string[] {
  const describe = (s: Side) => {
    const name = discordText(s.name);
    const record = records.get(s.userId)?.join("-") ?? "0-0-0";
    return `${members.has(s.userId) ? `**${name}**` : name} (${record}, ${discordText(s.faction ?? "faction unknown")})`;
  };
  const lines = featuredLines(games, members, (game) =>
    `Table ${discordText(game.table)} | ${describe(game.a)} ${game.b ? `vs ${describe(game.b)}` : "has a bye"}`);
  const header = `**${discordText(event.name)} · ${roundLabel(round)}**\nEntering records (W-L-D). [BCP pairings](<${bcpEventUrl(event.id)}?active_tab=pairings>)`;
  return chunkMessage(header, lines);
}

export interface EventMember {
  name: string;
  faction: string | null;
  detachment: string | null;
  record: string | null;
  placing: number | null;
  member: boolean;
  // Links the name to the list on Listhammer, which uses BCP's list ids; null when hidden.
  listId?: string | null;
}

const eventWins = (row: EventMember) => Number(row.record?.split("-")[0] ?? 0);

// Before round 1, alphabetical; after, by BCP placing when shown, then wins.
export function rankEventRows<T extends EventMember>(rows: readonly T[], started: boolean): T[] {
  return [...rows].sort((a, b) =>
    started
      ? (a.placing ?? Infinity) - (b.placing ?? Infinity) || eventWins(b) - eventWins(a) || a.name.localeCompare(b.name)
      : a.name.localeCompare(b.name),
  );
}

// Without a faction: SCD members registered (before round 1) or their records and
// placings (after). With a faction: every entrant playing it, members in bold.
export function eventStatusMessage(
  event: Pick<BcpEvent, "id" | "name" | "eventDate" | "currentRound" | "rounds" | "ended">,
  fieldSize: number,
  rows: readonly EventMember[],
  faction?: { name: string; total: number; page: number; pages: number; offset: number; record: [number, number, number] },
): string {
  const link = `[BCP](<${bcpEventUrl(event.id)}>)`;
  const started = event.currentRound >= 1 || event.ended;
  // A faction list repeats the faction on every row, so it shows just the detachment.
  const army = (row: EventMember) =>
    discordText(
      faction && row.detachment
        ? row.detachment
        : row.detachment ? `${row.faction ?? "faction unknown"} (${row.detachment})` : row.faction ?? "faction unknown",
    );
  const name = (row: EventMember) => {
    const text = row.listId ? `[${discordText(row.name)}](<https://listhammer.info/list/${row.listId}>)` : discordText(row.name);
    return row.member && (started || faction) ? `**${text}**` : text;
  };
  const stage = !started
    ? `starts <t:${Math.floor(Date.parse(event.eventDate) / 1000)}:F>`
    : event.ended ? "Final" : `Round ${event.currentRound} of ${event.rounds}`;
  const size = faction
    ? `${faction.total} ${discordText(faction.name)} player${faction.total === 1 ? "" : "s"} of ${fieldSize}`
    : `${fieldSize} ${started ? "players" : "registered"}`;
  const header = `**${discordText(event.name)}** · ${stage} · ${size} · ${link}`;
  if (rows.length === 0) {
    if (faction) return `${header}\nNobody is playing ${discordText(faction.name)}.`;
    return `${header}\n${started ? "No claimed SCD members are playing." : "No claimed SCD members registered yet."}`;
  }
  const sorted = rankEventRows(rows, started);
  // Faction lists are paged, so they're numbered to keep each player's rank across pages.
  const bullet = (index: number) => (faction ? `${faction.offset + index + 1}.` : "-");
  const lines = sorted.map((row, index) => {
    if (!started) return `${bullet(index)} ${name(row)} · ${army(row)}`;
    const place = row.placing ? ` · ${row.placing}/${fieldSize}` : "";
    return `${bullet(index)} ${name(row)} · ${row.record ?? "0-0-0"} · ${army(row)}${place}`;
  });
  const more = faction && faction.pages > 1 ? ` Page ${faction.page + 1} of ${faction.pages}.` : "";
  const [w, l, d] = faction?.record ?? [0, 0, 0];
  const winRate = w + l + d
    ? `\n${discordText(faction!.name)} overall: ${w}-${l}-${d}, **${((100 * (w + d / 2)) / (w + l + d)).toFixed(1)}%** win rate (mirror matches excluded).`
    : "";
  const note = !started
    ? faction ? `Registered, alphabetical; SCD members in bold.${more}` : "SCD members:"
    : `Records are W-L-D from finished games${sorted.some((row) => row.placing) ? "" : "; BCP isn't showing placings"}.${faction ? ` SCD members in bold.${more}` : ""}`;
  return chunkMessage(`${header}${winRate}\n${note}`, lines)[0];
}

// After every table in a round reports: each member game's result, with records after the round.
export function roundResultsMessages(
  event: Pick<BcpEvent, "id" | "name">,
  round: number,
  games: readonly Game[],
  records: Records,
  members: ReadonlySet<string>,
): string[] {
  const who = (s: Side, record: boolean) => {
    const name = discordText(s.name);
    const army = discordText(s.faction ?? "faction unknown");
    const shown = members.has(s.userId) ? `**${name}**` : name;
    return record ? `${shown} (${records.get(s.userId)?.join("-") ?? "0-0-0"}, ${army})` : `${shown} (${army})`;
  };
  const lines = featuredLines(games, members, (game) => {
    if (!game.b) return `Table ${discordText(game.table)} | ${who(game.a, true)} had a bye`;
    // Member tables read from our side; Championship tables lead with the winner.
    const lead = game.championship ? game.b.result === "W" : !members.has(game.a.userId);
    const [us, them] = lead ? [game.b, game.a] : [game.a, game.b];
    const verb = us.result === "W" ? "beat" : us.result === "L" ? "lost to" : "drew with";
    return `Table ${discordText(game.table)} | ${who(us, true)} ${verb} ${who(them, game.championship || members.has(them.userId))}`;
  });
  const header = `**${discordText(event.name)} · ${roundLabel(round)} results**\nRecords after the round (W-L-D). [BCP pairings](<${bcpEventUrl(event.id)}?active_tab=pairings>)`;
  return chunkMessage(header, lines);
}

export interface ResultRow {
  bcpUserId: string;
  name: string;
  faction: string | null;
  placing: number;
  record: string;
  // Null for team events, which score no circuit points.
  points: number | null;
}

export function finalMessages(
  event: Pick<BcpEvent, "id" | "name">,
  fieldSize: number,
  rows: readonly ResultRow[],
): string[] {
  const lines = [...rows]
    .sort((left, right) => left.placing - right.placing)
    .map((row) => `${row.placing}. **${discordText(row.name)}** — ${row.record} · ${discordText(row.faction ?? "faction unknown")}${row.points === null ? "" : ` · ${row.points} circuit pts`}`);
  const header = `**${discordText(event.name)} · Final results**\nSCD members · ${fieldSize} players · [BCP placings](<${bcpEventUrl(event.id)}?active_tab=placings>)`;
  return chunkMessage(header, lines);
}

export interface Standing {
  discordUserId: string;
  name: string;
  points: number;
  events: number;
  // The event that scored the most points, not the lowest place number.
  bestEvent: string;
  bestPlacing: number;
  bestField: number;
  faction: string | null;
}

// One member's season with a single faction, for the faction leaderboard.
export interface FactionStanding {
  name: string;
  points: number;
  events: number;
  record: string;
  bestEvent: string;
  bestPlacing: number;
  bestField: number;
}

export const circuitHeader = (season: string) =>
  `**SCD Circuit ${season}**\nBest ${countedEvents} events count, team events excluded. Points = \`${circuitFormula}\`, where pct = (players you finished ahead of + 1) ÷ players.`;
