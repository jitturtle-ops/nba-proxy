// NBA Playoff Proxy Server with bracket + standings + IP rate limiting

const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);

// =================== IP RATE LIMITER ===================
const ipBuckets = {};
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_REQUESTS = 60;
const BLOCK_DURATION_MS = 60_000;

function rateLimit(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  const now = Date.now();
  let bucket = ipBuckets[ip];
  if (!bucket) { bucket = { count: 0, windowStart: now, blockedUntil: 0 }; ipBuckets[ip] = bucket; }
  if (bucket.blockedUntil > now) return res.status(429).json({ error: 'rate limited' });
  if (now - bucket.windowStart > RATE_WINDOW_MS) { bucket.count = 0; bucket.windowStart = now; }
  bucket.count++;
  if (bucket.count > RATE_MAX_REQUESTS) {
    bucket.blockedUntil = now + BLOCK_DURATION_MS;
    return res.status(429).json({ error: 'rate limited' });
  }
  next();
}

setInterval(() => {
  const now = Date.now();
  for (const ip of Object.keys(ipBuckets)) {
    const b = ipBuckets[ip];
    if (now - b.windowStart > RATE_WINDOW_MS * 6 && b.blockedUntil < now) delete ipBuckets[ip];
  }
}, 60_000);

app.get('/', (req, res) => res.json({ status: 'ok', message: 'NBA proxy running' }));
app.use(rateLimit);

const cache = {};
const CACHE_TTL = 8000;
const STANDINGS_TTL = 5 * 60 * 1000; // 5 min for standings
const BRACKET_TTL = 60 * 1000;        // 1 min for bracket

async function fetchWithCache(key, url, ttl) {
  const now = Date.now();
  const t = ttl || CACHE_TTL;
  if (cache[key] && now - cache[key].time < t) return cache[key].data;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`ESPN returned ${res.status}`);
  const data = await res.json();
  cache[key] = { time: now, data };
  return data;
}

function findFirstName(text, sortedNames) {
  for (const n of sortedNames) if (text.includes(n)) return n;
  return null;
}

function parsePlay(playText, sortedNames) {
  if (!playText) return [];
  const events = [];
  const t = playText;
  if (/\bmakes\b/i.test(t)) {
    const scorer = findFirstName(t, sortedNames);
    if (scorer) {
      let pts = 2;
      if (/\bthree[\s-]point\b/i.test(t)) pts = 3;
      else if (/\bfree throw\b/i.test(t)) pts = 1;
      events.push({ player: scorer, stat: 'pts', value: pts });
      if (pts !== 1) {
        events.push({ player: scorer, stat: 'fgm', value: 1 });
        events.push({ player: scorer, stat: 'fga', value: 1 });
        if (pts === 3) { events.push({ player: scorer, stat: 'tpm', value: 1 }); events.push({ player: scorer, stat: 'tpa', value: 1 }); }
      } else { events.push({ player: scorer, stat: 'ftm', value: 1 }); events.push({ player: scorer, stat: 'fta', value: 1 }); }
      const am = t.match(/\(([^)]+)\s+assists?\)/i);
      if (am) { const a = findFirstName(am[1], sortedNames); if (a) events.push({ player: a, stat: 'ast', value: 1 }); }
    }
  } else if (/\bmisses\b/i.test(t)) {
    const shooter = findFirstName(t, sortedNames);
    if (shooter) {
      if (/\bfree throw\b/i.test(t)) events.push({ player: shooter, stat: 'fta', value: 1 });
      else { events.push({ player: shooter, stat: 'fga', value: 1 });
        if (/\bthree[\s-]point\b/i.test(t)) events.push({ player: shooter, stat: 'tpa', value: 1 });
      }
    }
  }
  const rebMatch = t.match(/^(.*?)\s+(offensive|defensive)\s+rebound/i);
  if (rebMatch) {
    const rb = findFirstName(rebMatch[1], sortedNames);
    if (rb) { events.push({ player: rb, stat: 'reb', value: 1 });
      events.push({ player: rb, stat: rebMatch[2].toLowerCase() === 'offensive' ? 'oreb' : 'dreb', value: 1 });
    }
  }
  if (/\bsteal\b/i.test(t) && !/\bsteals?\)$/i.test(t)) { const s = findFirstName(t, sortedNames); if (s) events.push({ player: s, stat: 'stl', value: 1 }); }
  if (/\bblock(s|ed)?\b/i.test(t)) { const b = findFirstName(t, sortedNames); if (b) events.push({ player: b, stat: 'blk', value: 1 }); }
  if (/\bturnover\b/i.test(t) || /\bbad pass\b/i.test(t) || /\blost ball\b/i.test(t)) { const tu = findFirstName(t, sortedNames); if (tu) events.push({ player: tu, stat: 'to', value: 1 }); }
  if (/\bfoul\b/i.test(t)) { const f = findFirstName(t, sortedNames); if (f) events.push({ player: f, stat: 'pf', value: 1 }); }
  return events;
}

function primaryPlayerFor(playText, sortedNames) {
  if (!playText) return null;
  return findFirstName(playText, sortedNames);
}

function buildLiveBoxScore(fullGame, currentPlayIdx) {
  const liveTeams = fullGame.boxscore.teams.map(team => ({
    abbr: team.abbr, name: team.name, color: team.color,
    players: team.players.map(p => ({
      name: p.name, jersey: p.jersey, position: p.position,
      starter: p.starter, didNotPlay: p.didNotPlay,
      pts: 0, fgm: 0, fga: 0, tpm: 0, tpa: 0, ftm: 0, fta: 0,
      reb: 0, oreb: 0, dreb: 0, ast: 0, stl: 0, blk: 0, to: 0, pf: 0,
      plusMinus: 0, min: '-'
    }))
  }));
  const lookup = {}, names = [];
  for (const t of liveTeams) for (const p of t.players) if (p.name) { lookup[p.name] = p; names.push(p.name); }
  const sortedNames = [...names].sort((a, b) => b.length - a.length);
  for (const play of fullGame.plays.slice(0, currentPlayIdx)) {
    for (const ev of parsePlay(play.text || '', sortedNames)) {
      const p = lookup[ev.player];
      if (p && p[ev.stat] !== undefined) p[ev.stat] += ev.value;
    }
  }
  for (const t of liveTeams) for (const p of t.players) {
    p.fg = p.fga > 0 ? `${p.fgm}-${p.fga}` : '0-0';
    p.threePt = p.tpa > 0 ? `${p.tpm}-${p.tpa}` : '0-0';
    p.ft = p.fta > 0 ? `${p.ftm}-${p.fta}` : '0-0';
  }
  return { teams: liveTeams };
}

async function getFullGame(eventId) {
  const data = await fetchWithCache(
    `game-${eventId}`,
    `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${eventId}`
  );
  const boxscore = { teams: [] };
  const allNames = [];
  if (data.boxscore?.players) {
    for (const teamData of data.boxscore.players) {
      const players = [];
      const stats = teamData.statistics?.[0];
      if (stats?.athletes) {
        for (const athlete of stats.athletes) {
          const s = athlete.stats || [];
          const player = {
            name: athlete.athlete?.displayName, jersey: athlete.athlete?.jersey,
            position: athlete.athlete?.position?.abbreviation,
            starter: athlete.starter, didNotPlay: athlete.didNotPlay,
            min: s[0], pts: s[1], fg: s[2], threePt: s[3], ft: s[4],
            reb: s[5], ast: s[6], to: s[7], stl: s[8], blk: s[9],
            oreb: s[10], dreb: s[11], pf: s[12], plusMinus: s[13]
          };
          players.push(player);
          if (player.name) allNames.push(player.name);
        }
      }
      boxscore.teams.push({
        abbr: teamData.team.abbreviation, name: teamData.team.displayName,
        color: teamData.team.color, players
      });
    }
  }
  const sortedNames = [...allNames].sort((a, b) => b.length - a.length);
  const nameMeta = {};
  for (const team of boxscore.teams) for (const p of team.players) if (p.name) {
    nameMeta[p.name] = { jersey: p.jersey, teamAbbr: team.abbr, teamColor: team.color };
  }
  const plays = (data.plays || []).map(p => {
    const text = p.text || '';
    const player = primaryPlayerFor(text, sortedNames);
    const meta = player ? nameMeta[player] : null;
    return {
      id: p.id, text, period: p.period?.number, clock: p.clock?.displayValue,
      scoreHome: p.homeScore, scoreAway: p.awayScore, teamId: p.team?.id,
      playerName: player, playerJersey: meta?.jersey,
      playerTeam: meta?.teamAbbr, playerColor: meta?.teamColor
    };
  });
  const teamStats = [];
  if (data.boxscore?.teams) {
    for (const t of data.boxscore.teams) {
      const stats = {};
      for (const stat of (t.statistics || [])) stats[stat.label] = stat.displayValue;
      teamStats.push({ abbr: t.team.abbreviation, stats });
    }
  }
  const comp = data.header?.competitions?.[0];
  const home = comp?.competitors?.find(c => c.homeAway === 'home');
  const away = comp?.competitors?.find(c => c.homeAway === 'away');
  return {
    plays, boxscore, teamStats,
    teams: {
      home: { abbr: home?.team?.abbreviation, name: home?.team?.displayName, color: home?.team?.color },
      away: { abbr: away?.team?.abbreviation, name: away?.team?.displayName, color: away?.team?.color }
    }
  };
}

async function fetchScoreboard(dateStr) {
  const url = dateStr
    ? `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${dateStr}`
    : `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard`;
  return await fetchWithCache(dateStr ? `scoreboard-${dateStr}` : 'scoreboard', url);
}

// ==================== SEEDS / STANDINGS ====================
async function fetchSeedMap() {
  const data = await fetchWithCache(
    'standings',
    'https://site.api.espn.com/apis/v2/sports/basketball/nba/standings',
    STANDINGS_TTL
  );
  const seeds = {}; // teamId -> { seed, conf, abbr, name, record, wins, losses }
  for (const conf of data.children || []) {
    const confName = (conf.name || '').includes('Eastern') ? 'East' : 'West';
    for (const entry of conf.standings?.entries || []) {
      const teamId = String(entry.team.id);
      let seed, wins, losses;
      for (const s of entry.stats || []) {
        if (s.name === 'playoffSeed') seed = s.displayValue;
        if (s.name === 'wins') wins = s.displayValue;
        if (s.name === 'losses') losses = s.displayValue;
      }
      seeds[teamId] = {
        seed: parseInt(seed, 10) || 99,
        conf: confName,
        abbr: entry.team.abbreviation,
        name: entry.team.displayName,
        wins: wins || '?',
        losses: losses || '?',
        record: `${wins || '?'}-${losses || '?'}`
      };
    }
  }
  return seeds;
}

function normalizeGames(data, seedMap) {
  return (data.events || []).map(ev => {
    const comp = ev.competitions[0];
    const home = comp.competitors.find(c => c.homeAway === 'home');
    const away = comp.competitors.find(c => c.homeAway === 'away');
    const homeSeed = seedMap?.[String(home.team.id)]?.seed;
    const awaySeed = seedMap?.[String(away.team.id)]?.seed;
    return {
      id: ev.id, status: ev.status.type.shortDetail, state: ev.status.type.state,
      home: { abbr: home.team.abbreviation, name: home.team.displayName, score: home.score, color: home.team.color, seed: homeSeed },
      away: { abbr: away.team.abbreviation, name: away.team.displayName, score: away.score, color: away.team.color, seed: awaySeed }
    };
  });
}

app.get('/games', async (req, res) => {
  try {
    const [scoreboard, seeds] = await Promise.all([fetchScoreboard(), fetchSeedMap().catch(() => null)]);
    res.json({ games: normalizeGames(scoreboard, seeds) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/games/date/:date', async (req, res) => {
  if (!/^\d{8}$/.test(req.params.date)) return res.status(400).json({ error: 'date must be YYYYMMDD' });
  try {
    const [scoreboard, seeds] = await Promise.all([fetchScoreboard(req.params.date), fetchSeedMap().catch(() => null)]);
    res.json({ games: normalizeGames(scoreboard, seeds) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/standings', async (req, res) => {
  try { res.json({ seeds: await fetchSeedMap() }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ==================== BRACKET ====================
// Build bracket from playoff scoreboards over the last N days.
// Round names come from event notes ("East 1st Round - Game 3", "Conference Finals", etc.).
// Series score comes from header.competitions[0].series.
async function fetchPlayoffEvents() {
  // ESPN's seasontype=3 scoreboard only returns games for a single day. To build
  // the full bracket we walk the past 30 days through the next 7. Each date's
  // scoreboard is cached for BRACKET_TTL so repeat calls are basically free.
  const today = new Date();
  const dates = [];
  for (let d = -30; d <= 7; d++) {
    const target = new Date(today.getTime() + d * 86400 * 1000);
    const y = target.getUTCFullYear();
    const m = String(target.getUTCMonth() + 1).padStart(2, '0');
    const day = String(target.getUTCDate()).padStart(2, '0');
    dates.push(`${y}${m}${day}`);
  }
  const allEvents = [];
  for (let i = 0; i < dates.length; i += 5) {
    const batch = dates.slice(i, i + 5);
    const results = await Promise.allSettled(batch.map(dateStr =>
      fetchWithCache(
        `playoff-sb-${dateStr}`,
        `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${dateStr}&seasontype=3`,
        BRACKET_TTL
      )
    ));
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value && r.value.events) {
        allEvents.push(...r.value.events);
      }
    }
  }
  return allEvents;
}

function normalizeRoundLabel(headline) {
  // "East 1st Round - Game 3" -> "1st Round"
  // "East Conference Finals - Game 1" -> "Conf Finals"
  // "NBA Finals - Game 2" -> "Finals"
  if (!headline) return 'Playoffs';
  const h = headline.toLowerCase();
  if (h.includes('finals') && !h.includes('conference') && !h.includes('conf')) return 'Finals';
  if (h.includes('conference final') || h.includes('conf final')) return 'Conf Finals';
  if (h.includes('semifinal') || h.includes('2nd round')) return '2nd Round';
  if (h.includes('1st round') || h.includes('first round')) return '1st Round';
  return 'Playoffs';
}

function inferConference(headline) {
  if (!headline) return null;
  const h = headline.toLowerCase();
  if (h.includes('east')) return 'East';
  if (h.includes('west')) return 'West';
  if (h.includes('finals') && !h.includes('conf')) return 'Finals';
  return null;
}

app.get('/bracket', async (req, res) => {
  try {
    const [events, seedMap] = await Promise.all([fetchPlayoffEvents(), fetchSeedMap()]);
    // Group events by series (unique pair of teamIds, regardless of order)
    const seriesByKey = {};
    for (const ev of events) {
      const comp = ev.competitions?.[0];
      if (!comp) continue;
      const c1 = comp.competitors[0];
      const c2 = comp.competitors[1];
      const id1 = String(c1.team.id);
      const id2 = String(c2.team.id);
      const key = [id1, id2].sort().join('-');
      const note = (comp.notes && comp.notes[0]) || {};
      const round = normalizeRoundLabel(note.headline || '');
      const conf = inferConference(note.headline || '');

      // Find playoff series block
      let seriesScore = null;
      if (comp.series) {
        for (const s of comp.series) {
          if (s.type === 'playoff') {
            seriesScore = {
              summary: s.summary,
              competitors: s.competitors?.map(sc => ({ id: String(sc.id), wins: sc.wins }))
            };
            break;
          }
        }
      }

      if (!seriesByKey[key]) {
        const t1 = seedMap[id1] || {};
        const t2 = seedMap[id2] || {};
        seriesByKey[key] = {
          key, round, conf,
          headline: note.headline,
          team1: { id: id1, abbr: t1.abbr || c1.team.abbreviation, name: t1.name || c1.team.displayName, seed: t1.seed, color: c1.team.color },
          team2: { id: id2, abbr: t2.abbr || c2.team.abbreviation, name: t2.name || c2.team.displayName, seed: t2.seed, color: c2.team.color },
          wins1: 0, wins2: 0,
          summary: null,
          gameIds: []
        };
      }
      const sObj = seriesByKey[key];
      sObj.gameIds.push(ev.id);
      // Update with most recent series score
      if (seriesScore && seriesScore.competitors) {
        const w1 = seriesScore.competitors.find(c => c.id === id1);
        const w2 = seriesScore.competitors.find(c => c.id === id2);
        if (w1 && typeof w1.wins === 'number') sObj.wins1 = Math.max(sObj.wins1, w1.wins);
        if (w2 && typeof w2.wins === 'number') sObj.wins2 = Math.max(sObj.wins2, w2.wins);
        sObj.summary = seriesScore.summary || sObj.summary;
      }
    }

    // Organize by round + conference
    const ROUND_ORDER = ['1st Round', '2nd Round', 'Conf Finals', 'Finals'];
    const bracket = { rounds: [] };
    for (const round of ROUND_ORDER) {
      const east = [], west = [], finals = [];
      for (const s of Object.values(seriesByKey)) {
        if (s.round !== round) continue;
        if (s.conf === 'East') east.push(s);
        else if (s.conf === 'West') west.push(s);
        else finals.push(s);
      }
      // Sort by best-seed lower = first
      const seedSort = (a, b) => Math.min(a.team1.seed || 99, a.team2.seed || 99) - Math.min(b.team1.seed || 99, b.team2.seed || 99);
      east.sort(seedSort); west.sort(seedSort); finals.sort(seedSort);
      bracket.rounds.push({ name: round, east, west, finals });
    }

    res.json(bracket);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/game/:id', async (req, res) => {
  try {
    const data = await fetchWithCache(
      `game-${req.params.id}`,
      `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${req.params.id}`
    );
    const game = await getFullGame(req.params.id);
    const isFinal = data.header?.competitions?.[0]?.status?.type?.state === 'post';
    const boxscore = isFinal ? game.boxscore : buildLiveBoxScore(game, game.plays.length);
    res.json({
      gameInfo: {
        status: data.header?.competitions?.[0]?.status?.type?.shortDetail,
        state: data.header?.competitions?.[0]?.status?.type?.state
      },
      plays: game.plays, boxscore, teamStats: game.teamStats
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

const sims = {};
app.get('/sim/start/:id', async (req, res) => {
  try {
    const speed = parseFloat(req.query.speed) || 60;
    const fullGame = await getFullGame(req.params.id);
    sims[req.params.id] = { startedAt: Date.now(), speed, fullGame };
    res.json({ ok: true, gameId: req.params.id, totalPlays: fullGame.plays.length, speed });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

function simState(sim) {
  const elapsed = (Date.now() - sim.startedAt) / 1000;
  const gameSeconds = elapsed * sim.speed;
  const plays = sim.fullGame.plays;
  const progress = Math.min(gameSeconds / (48 * 60), 1);
  const playIdx = Math.floor(plays.length * progress);
  const visible = plays.slice(0, playIdx);
  const last = visible[visible.length - 1];
  const isPost = progress >= 1;
  const status = isPost ? "Final" : (last ? `Q${last.period || 1}  ${last.clock || ""}` : "Pregame");
  return { visible, status, isPost, last, playIdx };
}

app.get('/sim/games', (req, res) => {
  const games = Object.entries(sims).map(([id, sim]) => {
    const s = simState(sim);
    return {
      id, status: s.status, state: s.isPost ? "post" : "in",
      home: { abbr: sim.fullGame.teams.home.abbr, name: sim.fullGame.teams.home.name,
        color: sim.fullGame.teams.home.color, score: s.last ? String(s.last.scoreHome || 0) : "0" },
      away: { abbr: sim.fullGame.teams.away.abbr, name: sim.fullGame.teams.away.name,
        color: sim.fullGame.teams.away.color, score: s.last ? String(s.last.scoreAway || 0) : "0" }
    };
  });
  res.json({ games });
});
app.get('/sim/game/:id', (req, res) => {
  const sim = sims[req.params.id];
  if (!sim) return res.status(404).json({ error: "no sim running" });
  const s = simState(sim);
  res.json({
    gameInfo: { status: s.status, state: s.isPost ? "post" : "in" },
    plays: s.visible, boxscore: buildLiveBoxScore(sim.fullGame, s.playIdx),
    teamStats: sim.fullGame.teamStats
  });
});
app.get('/sim/reset/:id', (req, res) => {
  if (sims[req.params.id]) { sims[req.params.id].startedAt = Date.now(); res.json({ ok: true }); }
  else res.status(404).json({ error: "no such sim" });
});
app.get('/sim/stop/:id', (req, res) => { delete sims[req.params.id]; res.json({ ok: true }); });

app.listen(PORT, () => console.log(`NBA proxy on port ${PORT}`));
