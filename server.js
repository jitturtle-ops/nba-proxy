// NBA Playoff Proxy Server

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
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`ESPN returned ${res.status}`);
  const data = await res.json();
  cache[key] = { time: now, data };
  return data;
}

// Parse a play description and extract stat events.
// Returns array of { player, stat, value } increments.
function parsePlay(playText, allPlayerNames) {
  if (!playText) return [];
  const events = [];
  // Find player names in the text (longest match first to avoid "Smith" matching when "Jabari Smith Jr." is meant)
  const sortedNames = [...allPlayerNames].sort((a, b) => b.length - a.length);
  function findFirstName(text) {
    for (const n of sortedNames) {
      if (text.includes(n)) return n;
    }
    return null;
  }
  const t = playText;
  // Made shot patterns
  // "X makes 27-foot three point jumper" -> 3 pts
  // "X makes 10-foot pullup jump shot" -> 2 pts
  // "X makes free throw" -> 1 pt
  // "X makes layup" / "X makes dunk" -> 2 pts
  if (/\bmakes\b/i.test(t)) {
    const scorer = findFirstName(t);
    if (scorer) {
      let pts = 2;
      if (/\bthree[\s-]point\b/i.test(t)) pts = 3;
      else if (/\bfree throw\b/i.test(t)) pts = 1;
      events.push({ player: scorer, stat: 'pts', value: pts });
      // FG made (only if not free throw)
      if (pts !== 1) {
        events.push({ player: scorer, stat: 'fgm', value: 1 });
        events.push({ player: scorer, stat: 'fga', value: 1 });
        if (pts === 3) {
          events.push({ player: scorer, stat: 'tpm', value: 1 });
          events.push({ player: scorer, stat: 'tpa', value: 1 });
        }
      } else {
        events.push({ player: scorer, stat: 'ftm', value: 1 });
        events.push({ player: scorer, stat: 'fta', value: 1 });
      }
      // Assist: "(Y assists)"
      const assistMatch = t.match(/\(([^)]+)\s+assists?\)/i);
      if (assistMatch) {
        const assister = findFirstName(assistMatch[1]);
        if (assister) events.push({ player: assister, stat: 'ast', value: 1 });
      }
    }
  } else if (/\bmisses\b/i.test(t)) {
    const shooter = findFirstName(t);
    if (shooter) {
      if (/\bfree throw\b/i.test(t)) {
        events.push({ player: shooter, stat: 'fta', value: 1 });
      } else {
        events.push({ player: shooter, stat: 'fga', value: 1 });
        if (/\bthree[\s-]point\b/i.test(t)) {
          events.push({ player: shooter, stat: 'tpa', value: 1 });
        }
      }
    }
  }
  // Rebounds: "X defensive rebound" / "X offensive rebound"
  const rebMatch = t.match(/^(.*?)\s+(offensive|defensive)\s+rebound/i);
  if (rebMatch) {
    const rebounder = findFirstName(rebMatch[1]);
    if (rebounder) {
      events.push({ player: rebounder, stat: 'reb', value: 1 });
      if (rebMatch[2].toLowerCase() === 'offensive') {
        events.push({ player: rebounder, stat: 'oreb', value: 1 });
      } else {
        events.push({ player: rebounder, stat: 'dreb', value: 1 });
      }
    }
  }
  // Steal: "X steal"
  if (/\bsteal\b/i.test(t) && !/\bsteals?\)$/i.test(t)) {
    const stealer = findFirstName(t);
    if (stealer) events.push({ player: stealer, stat: 'stl', value: 1 });
  }
  // Block: "X block"
  if (/\bblock(s|ed)?\b/i.test(t)) {
    const blocker = findFirstName(t);
    if (blocker) events.push({ player: blocker, stat: 'blk', value: 1 });
  }
  // Turnover: "X turnover" / "X bad pass"
  if (/\bturnover\b/i.test(t) || /\bbad pass\b/i.test(t) || /\blost ball\b/i.test(t)) {
    const tuPlayer = findFirstName(t);
    if (tuPlayer) events.push({ player: tuPlayer, stat: 'to', value: 1 });
  }
  // Foul
  if (/\bfoul\b/i.test(t)) {
    const fouler = findFirstName(t);
    if (fouler) events.push({ player: fouler, stat: 'pf', value: 1 });
  }
  return events;
}

// Build a live box score by walking plays up to currentPlayIdx
function buildLiveBoxScore(fullGame, currentPlayIdx) {
  // Initialize player stats from the team rosters in the full box score
  const liveTeams = fullGame.boxscore.teams.map(team => {
    return {
      abbr: team.abbr,
      name: team.name,
      color: team.color,
      players: team.players.map(p => ({
        name: p.name,
        jersey: p.jersey,
        position: p.position,
        starter: p.starter,
        didNotPlay: p.didNotPlay,
        // Live counters (start from 0)
        pts: 0,
        fgm: 0, fga: 0,
        tpm: 0, tpa: 0,
        ftm: 0, fta: 0,
        reb: 0, oreb: 0, dreb: 0,
        ast: 0, stl: 0, blk: 0, to: 0, pf: 0,
        plusMinus: 0,
        // Minutes is hard to compute from plays alone — leave blank/dash
        min: '-'
      }))
    };
  });
  // Build a name index for fast lookup
  const playerLookup = {};
  const allNames = [];
  for (const team of liveTeams) {
    for (const p of team.players) {
      if (p.name) {
        playerLookup[p.name] = p;
        allNames.push(p.name);
      }
    }
  }
  // Walk plays
  const plays = fullGame.plays.slice(0, currentPlayIdx);
  for (const play of plays) {
    const events = parsePlay(play.text || '', allNames);
    for (const ev of events) {
      const p = playerLookup[ev.player];
      if (p && p[ev.stat] !== undefined) {
        p[ev.stat] += ev.value;
      }
    }
  }
  // Format FG/3PT/FT as "made-attempted" strings to match how the UI renders
  for (const team of liveTeams) {
    for (const p of team.players) {
      p.fg = p.fga > 0 ? `${p.fgm}-${p.fga}` : '0-0';
      p.threePt = p.tpa > 0 ? `${p.tpm}-${p.tpa}` : '0-0';
      p.ft = p.fta > 0 ? `${p.ftm}-${p.fta}` : '0-0';
      // Hide DNPs that have no activity — but keep all rostered players
    }
  }
  return { teams: liveTeams };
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
            min: s[0], pts: s[1], fg: s[2], threePt: s[3], ft: s[4],
            reb: s[5], ast: s[6], to: s[7], stl: s[8], blk: s[9],
            oreb: s[10], dreb: s[11], pf: s[12], plusMinus: s[13]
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
    // Live box score from plays (works for in-progress games via real ESPN feeds too)
    const isFinal = data.header?.competitions?.[0]?.status?.type?.state === 'post';
    const boxscore = isFinal ? game.boxscore : buildLiveBoxScore(game, game.plays.length);
    res.json({
      gameInfo: {
        status: data.header?.competitions?.[0]?.status?.type?.shortDetail,
        state: data.header?.competitions?.[0]?.status?.type?.state
      },
      plays: game.plays,
      boxscore,
      teamStats: game.teamStats
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =========================== SIMULATION ===========================
const sims = {};

app.get('/sim/start/:id', async (req, res) => {
  try {
    const speed = parseFloat(req.query.speed) || 60;
    const fullGame = await getFullGame(req.params.id);
    sims[req.params.id] = { startedAt: Date.now(), speed, fullGame };
    res.json({
      ok: true, gameId: req.params.id, teams: fullGame.teams,
      totalPlays: fullGame.plays.length, speed,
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
  return { visible, status, isPost, last, playIdx };
}

app.get('/sim/games', (req, res) => {
  const games = Object.entries(sims).map(([id, sim]) => {
    const s = simState(sim);
    return {
      id, status: s.status, state: s.isPost ? "post" : "in",
      home: {
        abbr: sim.fullGame.teams.home.abbr, name: sim.fullGame.teams.home.name,
        color: sim.fullGame.teams.home.color,
        score: s.last ? String(s.last.scoreHome || 0) : "0"
      },
      away: {
        abbr: sim.fullGame.teams.away.abbr, name: sim.fullGame.teams.away.name,
        color: sim.fullGame.teams.away.color,
        score: s.last ? String(s.last.scoreAway || 0) : "0"
      }
    };
  });
  res.json({ games });
});

app.get('/sim/game/:id', (req, res) => {
  const sim = sims[req.params.id];
  if (!sim) return res.status(404).json({ error: "no sim running for that id" });
  const s = simState(sim);
  // Live computed box score up to current play
  const liveBox = buildLiveBoxScore(sim.fullGame, s.playIdx);
  res.json({
    gameInfo: { status: s.status, state: s.isPost ? "post" : "in" },
    plays: s.visible,
    boxscore: liveBox,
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
