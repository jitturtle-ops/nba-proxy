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

function findFirstName(text, sortedNames) {
  for (const n of sortedNames) {
    if (text.includes(n)) return n;
  }
  return null;
}

// Parse a play description into stat events.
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
        if (pts === 3) {
          events.push({ player: scorer, stat: 'tpm', value: 1 });
          events.push({ player: scorer, stat: 'tpa', value: 1 });
        }
      } else {
        events.push({ player: scorer, stat: 'ftm', value: 1 });
        events.push({ player: scorer, stat: 'fta', value: 1 });
      }
      const assistMatch = t.match(/\(([^)]+)\s+assists?\)/i);
      if (assistMatch) {
        const assister = findFirstName(assistMatch[1], sortedNames);
        if (assister) events.push({ player: assister, stat: 'ast', value: 1 });
      }
    }
  } else if (/\bmisses\b/i.test(t)) {
    const shooter = findFirstName(t, sortedNames);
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
  const rebMatch = t.match(/^(.*?)\s+(offensive|defensive)\s+rebound/i);
  if (rebMatch) {
    const rebounder = findFirstName(rebMatch[1], sortedNames);
    if (rebounder) {
      events.push({ player: rebounder, stat: 'reb', value: 1 });
      events.push({ player: rebounder, stat: rebMatch[2].toLowerCase() === 'offensive' ? 'oreb' : 'dreb', value: 1 });
    }
  }
  if (/\bsteal\b/i.test(t) && !/\bsteals?\)$/i.test(t)) {
    const stealer = findFirstName(t, sortedNames);
    if (stealer) events.push({ player: stealer, stat: 'stl', value: 1 });
  }
  if (/\bblock(s|ed)?\b/i.test(t)) {
    const blocker = findFirstName(t, sortedNames);
    if (blocker) events.push({ player: blocker, stat: 'blk', value: 1 });
  }
  if (/\bturnover\b/i.test(t) || /\bbad pass\b/i.test(t) || /\blost ball\b/i.test(t)) {
    const tuPlayer = findFirstName(t, sortedNames);
    if (tuPlayer) events.push({ player: tuPlayer, stat: 'to', value: 1 });
  }
  if (/\bfoul\b/i.test(t)) {
    const fouler = findFirstName(t, sortedNames);
    if (fouler) events.push({ player: fouler, stat: 'pf', value: 1 });
  }
  return events;
}

// Pick the "primary" player for a play (the actor — scorer, shooter, rebounder, etc.)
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
  const sortedNames = [...allNames].sort((a, b) => b.length - a.length);
  const plays = fullGame.plays.slice(0, currentPlayIdx);
  for (const play of plays) {
    const events = parsePlay(play.text || '', sortedNames);
    for (const ev of events) {
      const p = playerLookup[ev.player];
      if (p && p[ev.stat] !== undefined) {
        p[ev.stat] += ev.value;
      }
    }
  }
  for (const team of liveTeams) {
    for (const p of team.players) {
      p.fg = p.fga > 0 ? `${p.fgm}-${p.fga}` : '0-0';
      p.threePt = p.tpa > 0 ? `${p.tpm}-${p.tpa}` : '0-0';
      p.ft = p.fta > 0 ? `${p.ftm}-${p.fta}` : '0-0';
    }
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
            name: athlete.athlete?.displayName,
            jersey: athlete.athlete?.jersey,
            position: athlete.athlete?.position?.abbreviation,
            starter: athlete.starter,
            didNotPlay: athlete.didNotPlay,
            min: s[0], pts: s[1], fg: s[2], threePt: s[3], ft: s[4],
            reb: s[5], ast: s[6], to: s[7], stl: s[8], blk: s[9],
            oreb: s[10], dreb: s[11], pf: s[12], plusMinus: s[13]
          };
          players.push(player);
          if (player.name) allNames.push(player.name);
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
  // Sort names long-to-short for matching
  const sortedNames = [...allNames].sort((a, b) => b.length - a.length);
  // Build a map from name -> { jersey, teamAbbr, color } so we can attach a key to each play
  const nameMeta = {};
  for (const team of boxscore.teams) {
    for (const p of team.players) {
      if (p.name) {
        nameMeta[p.name] = {
          jersey: p.jersey,
          teamAbbr: team.abbr,
          teamColor: team.color
        };
      }
    }
  }
  const plays = (data.plays || []).map(p => {
    const text = p.text || '';
    const player = primaryPlayerFor(text, sortedNames);
    const meta = player ? nameMeta[player] : null;
    return {
      id: p.id,
      text,
      period: p.period?.number,
      clock: p.clock?.displayValue,
      scoreHome: p.homeScore,
      scoreAway: p.awayScore,
      teamId: p.team?.id,
      // Player attribution
      playerName: player,
      playerJersey: meta?.jersey,
      playerTeam: meta?.teamAbbr,
      playerColor: meta?.teamColor
    };
  });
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
