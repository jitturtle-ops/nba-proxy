// NBA Playoff Proxy Server
// Hits ESPN endpoints and caches responses so Roblox can poll us instead of ESPN directly.

const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

// Simple in-memory cache
const cache = {};
const CACHE_TTL = 8000; // 8 seconds — fresh enough for basketball, easy on ESPN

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

// Health check
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'NBA proxy running' });
});

// List today's games (scoreboard)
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
        state: ev.status.type.state, // pre, in, post
        home: {
          abbr: home.team.abbreviation,
          name: home.team.displayName,
          score: home.score,
          color: home.team.color
        },
        away: {
          abbr: away.team.abbreviation,
          name: away.team.displayName,
          score: away.score,
          color: away.team.color
        }
      };
    });
    res.json({ games });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Full game data: play-by-play + box score
app.get('/game/:id', async (req, res) => {
  try {
    const data = await fetchWithCache(
      `game-${req.params.id}`,
      `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${req.params.id}`
    );

    // Extract play-by-play
    const plays = (data.plays || []).map(p => ({
      id: p.id,
      text: p.text,
      period: p.period?.number,
      clock: p.clock?.displayValue,
      scoreHome: p.homeScore,
      scoreAway: p.awayScore,
      teamId: p.team?.id
    }));

    // Extract box score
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

    // Extract team totals
    const teamStats = [];
    if (data.boxscore?.teams) {
      for (const t of data.boxscore.teams) {
        const stats = {};
        for (const stat of (t.statistics || [])) {
          stats[stat.label] = stat.displayValue;
        }
        teamStats.push({
          abbr: t.team.abbreviation,
          stats
        });
      }
    }

    res.json({
      gameInfo: {
        status: data.header?.competitions?.[0]?.status?.type?.shortDetail,
        state: data.header?.competitions?.[0]?.status?.type?.state
      },
      plays,
      boxscore,
      teamStats
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`NBA proxy running on port ${PORT}`);
});
