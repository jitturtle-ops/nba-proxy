// NBA Playoff Proxy Server
// Hits ESPN endpoints and caches responses so Roblox can poll us instead of ESPN directly.
 
const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;
 
const cache = {};
const CACHE_TTL = 8000;
 
async function fetchWithCache(key, url) {
  const now = Date.now();
  if (cache[key] && now - cache[key].time < CACHE_TTL) {
    return cache[key].data;
  }
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' }
  });
  if (!res.ok) throw new Error(`ESPN returned ${res.status}`);
  const data = await res.json();
  cache[key] = { time: now, data };
  return data;
}
 
async function getFullGame(eventId) {
  const data = await fetchWithCache(
    `game-${eventId}`,
    `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${eventId}`
  );
  const plays = (data.plays || []).map(p => ({
    id: p.id,
    text: p.text,
    period: p.period?.number,
    clock: p.clock?.displayValue,
    scoreHome: p.homeScore,
    scoreAway: p.awayScore,
    teamId: p.team?.id
  }));
  const boxscore = { teams: [] };
  if (data.boxscore?.players) {
    for (const teamData of data.boxscore.players) {
      const players = [];
      const stats = teamData.statistics?.[0];
      if (stats?.athletes) {
        for (const athlete of stats.athletes) {
          const s = athlete.stats || [];
          players.push({
            name: athlete.athlete?.displayName,
            jersey: athlete.athlete?.jersey,
            position: athlete.athlete?.position?.abbreviation,
            starter: athlete.starter,
            didNotPlay: athlete.didNotPlay,
            min: s[0], fg: s[1], threePt: s[2], ft: s[3],
            oreb: s[4], dreb: s[5], reb: s[6], ast: s[7],
            stl: s[8], blk: s[9], to: s[10], pf: s[11],
            plusMinus: s[12], pts: s[13]
          });
        }
      }
      boxscore.teams.push({
        abbr: teamData.team.abbreviation,
        name: teamData.team.displayName,
        color: teamData.team.color,
        players
      });
    }
  }
  const teamStats = [];
  if (data.boxscore?.teams) {
    for (const t of data.boxscore.teams) {
      const stats = {};
      for (const stat of (t.statistics || [])) {
        stats[stat.label] = stat.displayValue;
      }
      teamStats.push({ abbr: t.team.abbreviation, stats });
    }
  }
  const comp = data.header?.competitions?.[0];
  const home = comp?.competitors?.find(c => c.homeAway === 'home');
  const away = comp?.competitors?.find(c => c.homeAway === 'away');
  return {
    plays,
    boxscore,
    teamStats,
    teams: {
      home: { abbr: home?.team?.abbreviation, name: home?.team?.displayName, color: home?.team?.color },
      away: { abbr: away?.team?.abbreviation, name: away?.team?.displayName, color: away?.team?.color }
    }
  };
}
 
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'NBA proxy running' });
});
 
app.get('/games', async (req, res) => {
  try {
    const data = await fetchWithCache(
      'scoreboard',
      'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard'
    );
    const games = (data.events || []).map(ev => {
      const comp = ev.competitions[0];
      const home = comp.competitors.find(c => c.homeAway === 'home');
      const away = comp.competitors.find(c => c.homeAway === 'away');
      return {
        id: ev.id,
        status: ev.status.type.shortDetail,
        state: ev.status.type.state,
        home: { abbr: home.team.abbreviation, name: home.team.displayName, score: home.score, color: home.team.color },
        away: { abbr: away.team.abbreviation, name: away.team.displayName, score: away.score, color: away.team.color }
      };
    });
    res.json({ games });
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
    res.json({
      gameInfo: {
        status: data.header?.competitions?.[0]?.status?.type?.shortDetail,
        state: data.header?.competitions?.[0]?.status?.type?.state
      },
      plays: game.plays,
      boxscore: game.boxscore,
      teamStats: game.teamStats
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
 
// =====================================================================
// SIMULATION MODE — replays a finished game as if it were live.
// Drip-feeds plays based on elapsed time × speed multiplier.
// =====================================================================
const sims = {}; // gameId -> { startedAt, speed, fullGame }
 
app.get('/sim/start/:id', async (req, res) => {
  try {
    const speed = parseFloat(req.query.speed) || 60;
    const fullGame = await getFullGame(req.params.id);
    sims[req.params.id] = { startedAt: Date.now(), speed, fullGame };
    res.json({
      ok: true,
      gameId: req.params.id,
      teams: fullGame.teams,
      totalPlays: fullGame.plays.length,
      speed,
      message: `Sim started. Speed ${speed}x. Total plays: ${fullGame.plays.length}`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
 
function simState(sim) {
  const elapsed = (Date.now() - sim.startedAt) / 1000;
  const gameSeconds = elapsed * sim.speed;
  const plays = sim.fullGame.plays;
  const gameDuration = 48 * 60;
  const progress = Math.min(gameSeconds / gameDuration, 1);
  const playIdx = Math.floor(plays.length * progress);
  const visible = plays.slice(0, playIdx);
  const last = visible[visible.length - 1];
  const isPost = progress >= 1;
  const status = isPost
    ? "Final"
    : (last ? `Q${last.period || 1}  ${last.clock || ""}` : "Pregame");
  return { visible, status, isPost, last };
}
 
app.get('/sim/games', (req, res) => {
  const games = Object.entries(sims).map(([id, sim]) => {
    const s = simState(sim);
    return {
      id,
      status: s.status,
      state: s.isPost ? "post" : "in",
      home: {
        abbr: sim.fullGame.teams.home.abbr,
        name: sim.fullGame.teams.home.name,
        color: sim.fullGame.teams.home.color,
        score: s.last ? String(s.last.scoreHome || 0) : "0"
      },
      away: {
        abbr: sim.fullGame.teams.away.abbr,
        name: sim.fullGame.teams.away.name,
        color: sim.fullGame.teams.away.color,
        score: s.last ? String(s.last.scoreAway || 0) : "0"
      }
    };
  });
  res.json({ games });
});
 
app.get('/sim/game/:id', (req, res) => {
  const sim = sims[req.params.id];
  if (!sim) return res.status(404).json({ error: "no sim running for that id, hit /sim/start/:id first" });
  const s = simState(sim);
  res.json({
    gameInfo: { status: s.status, state: s.isPost ? "post" : "in" },
    plays: s.visible,
    boxscore: sim.fullGame.boxscore,
    teamStats: sim.fullGame.teamStats
  });
});
 
app.get('/sim/reset/:id', (req, res) => {
  if (sims[req.params.id]) {
    sims[req.params.id].startedAt = Date.now();
    res.json({ ok: true });
  } else {
    res.status(404).json({ error: "no such sim" });
  }
});
 
app.get('/sim/stop/:id', (req, res) => {
  delete sims[req.params.id];
  res.json({ ok: true });
});
 
app.listen(PORT, () => {
  console.log(`NBA proxy running on port ${PORT}`);
});
