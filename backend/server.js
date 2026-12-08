// CoolGames API
//   1. Searches IGDB for games (GET /api/games/search, /api/genres, /api/platforms)
//   2. Stores each user's personal lists: backlog, playing, completed, wishlist (/api/lists)
//
// Why a backend at all? IGDB does not allow calls straight from a browser, and the
// Twitch client secret must never be sent to a browser. So the browser calls us,
// and we call IGDB.

const express = require('express');
const mysql = require('mysql2/promise');
const { CognitoJwtVerifier } = require('aws-jwt-verify');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const CLIENT_ID = process.env.TWITCH_CLIENT_ID;
const CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET;

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are not set.');
  process.exit(1);
}

// Login: the browser sends the Cognito login token with every /api/lists request.
// The verifier checks the token really came from our user pool and has not expired.
const COGNITO_POOL_ID = process.env.COGNITO_POOL_ID;
const COGNITO_CLIENT_ID = process.env.COGNITO_CLIENT_ID;
if (!COGNITO_POOL_ID || !COGNITO_CLIENT_ID) {
  console.error('COGNITO_POOL_ID and COGNITO_CLIENT_ID are not set.');
  process.exit(1);
}
const verifier = CognitoJwtVerifier.create({
  userPoolId: COGNITO_POOL_ID,
  clientId: COGNITO_CLIENT_ID,
  tokenUse: 'id',
});

const LISTS = ['backlog', 'playing', 'completed', 'wishlist'];

// What the user can sort by, and the IGDB field and direction that goes with it.
const SORTS = {
  rating: { field: 'total_rating', dir: 'desc' },
  newest: { field: 'first_release_date', dir: 'desc' },
  name: { field: 'name', dir: 'asc' },
};

const PAGE_SIZE = 20;

// ---------------------------------------------------------------------------
// Small helpers that clean user input before it goes anywhere near a query
// ---------------------------------------------------------------------------

// Remove the characters that have a meaning in IGDB's query language.
function cleanText(text) {
  return String(text || '').replace(/["\\;*~]/g, ' ').trim().slice(0, 60);
}

// Only accept a positive whole number. Anything else becomes null.
function toId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 2147483647 ? n : null;
}

// Wraps an async route so a thrown error becomes a clean 500 response.
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((err) => {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });

// ---------------------------------------------------------------------------
// Talking to IGDB
// ---------------------------------------------------------------------------

// Twitch gives us a token that lasts weeks. We keep it and only ask for a new
// one when it is about to expire.
let token = null;
let tokenExpiresAt = 0;

async function getToken() {
  if (token && Date.now() < tokenExpiresAt) return token;
  const url =
    'https://id.twitch.tv/oauth2/token?client_id=' + encodeURIComponent(CLIENT_ID) +
    '&client_secret=' + encodeURIComponent(CLIENT_SECRET) +
    '&grant_type=client_credentials';
  const res = await fetch(url, { method: 'POST' });
  if (!res.ok) throw new Error('Twitch token request failed: ' + res.status);
  const data = await res.json();
  token = data.access_token;
  tokenExpiresAt = Date.now() + (data.expires_in - 60) * 1000;
  return token;
}

// IGDB allows about 4 requests per second, so we remember answers for a few
// minutes. Repeated searches then cost nothing.
const cache = new Map();

async function igdb(endpoint, query, ttlSeconds = 300) {
  const key = endpoint + '|' + query;
  const hit = cache.get(key);
  if (hit && Date.now() < hit.expires) return hit.data;

  const res = await fetch('https://api.igdb.com/v4/' + endpoint, {
    method: 'POST',
    headers: {
      'Client-ID': CLIENT_ID,
      Authorization: 'Bearer ' + (await getToken()),
      Accept: 'application/json',
    },
    body: query,
  });
  if (!res.ok) throw new Error('IGDB returned ' + res.status);
  const data = await res.json();

  if (cache.size > 500) cache.clear();
  cache.set(key, { data, expires: Date.now() + ttlSeconds * 1000 });
  return data;
}

// Turn IGDB's shape into the small shape the web page needs.
function formatGame(g) {
  return {
    id: g.id,
    name: g.name,
    coverUrl: g.cover
      ? 'https://images.igdb.com/igdb/image/upload/t_cover_big/' + g.cover.image_id + '.jpg'
      : null,
    year: g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null,
    rating: g.total_rating ? Math.round(g.total_rating) : null,
    genres: (g.genres || []).map((x) => x.name),
    platforms: (g.platforms || []).map((x) => x.name),
  };
}

// ---------------------------------------------------------------------------
// Search routes
// ---------------------------------------------------------------------------

app.get(
  '/api/games/search',
  wrap(async (req, res) => {
    const q = cleanText(req.query.q);
    const genre = toId(req.query.genre);
    const platform = toId(req.query.platform);
    const sort = SORTS[req.query.sort] ? req.query.sort : 'rating';
    const page = toId(req.query.page) || 1;

    // Build the "where" part of the IGDB query one condition at a time.
    // Everything that goes in is either a number or text we cleaned above.
    const where = ['cover != null'];
    if (q) where.push('name ~ *"' + q + '"*'); // name contains q, ignoring case
    if (genre) where.push('genres = [' + genre + ']');
    if (platform) where.push('platforms = [' + platform + ']');
    if (sort === 'rating') where.push('total_rating != null');
    if (sort === 'newest') where.push('first_release_date != null');
    if (req.query.popular === '1') where.push('total_rating_count >= 100'); // only games many people rated
    if (req.query.released === '1') where.push('first_release_date <= ' + Math.floor(Date.now() / 1000)); // already out

    const { field, dir } = SORTS[sort];
    const query =
      'fields name, cover.image_id, first_release_date, total_rating, genres.name, platforms.name;\n' +
      'where ' + where.join(' & ') + ';\n' +
      'sort ' + field + ' ' + dir + ';\n' +
      // Ask for one extra game so we know whether a next page exists.
      'limit ' + (PAGE_SIZE + 1) + ';\n' +
      'offset ' + (page - 1) * PAGE_SIZE + ';';

    const results = await igdb('games', query);
    res.json({
      page,
      hasMore: results.length > PAGE_SIZE,
      games: results.slice(0, PAGE_SIZE).map(formatGame),
    });
  })
);

// NEW (1 of 3): one game's details, for the game page (game.html?id=...).
// Must come AFTER /api/games/search so "search" is not read as a game id.
app.get(
  '/api/games/:id',
  wrap(async (req, res) => {
    const id = toId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid game id' });
    const results = await igdb(
      'games',
      'fields name, summary, cover.image_id, first_release_date, total_rating, genres.name, platforms.name;\n' +
        'where id = ' + id + ';\nlimit 1;',
      3600
    );
    if (!results.length) return res.status(404).json({ error: 'Game not found' });
    res.json({ ...formatGame(results[0]), summary: results[0].summary || '' });
  })
);

// Options for the genre and platform drop-downs. Names come from IGDB itself.
app.get(
  '/api/genres',
  wrap(async (req, res) => {
    res.json(await igdb('genres', 'fields name; sort name asc; limit 50;', 3600));
  })
);

app.get(
  '/api/platforms',
  wrap(async (req, res) => {
    // A short list of common platforms instead of every one IGDB knows.
    res.json(
      await igdb('platforms', 'fields name; where id = (6, 3, 14, 48, 167, 49, 169, 130); sort name asc; limit 20;', 3600)
    );
  })
);

// ---------------------------------------------------------------------------
// Personal lists
// ---------------------------------------------------------------------------
// A game can be in one list per user, so saving it again just moves it.

// Every query uses ? placeholders, so user input is
// never pasted into the SQL text (this is what stops SQL injection).
function mysqlStore(pool) {
  return {
    async getAll(userId) {
      const [rows] = await pool.query(
        'SELECT igdb_id, game_name, cover_url, list_name, added_at FROM user_games WHERE user_id = ? ORDER BY added_at DESC',
        [userId]
      );
      return rows.map((r) => ({
        igdbId: r.igdb_id,
        name: r.game_name,
        coverUrl: r.cover_url,
        list: r.list_name,
        addedAt: r.added_at,
      }));
    },
    async set(userId, game, list) {
      await pool.query(
        'INSERT INTO user_games (user_id, igdb_id, game_name, cover_url, list_name) VALUES (?, ?, ?, ?, ?) ' +
          'ON DUPLICATE KEY UPDATE list_name = ?',
        [userId, game.igdbId, game.name, game.coverUrl, list, list]
      );
    },
    async remove(userId, igdbId) {
      await pool.query('DELETE FROM user_games WHERE user_id = ? AND igdb_id = ?', [userId, igdbId]);
    },
  };
}

// NEW (2 of 3): the database connection gets a name ("pool") so social.js can use it too.
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  connectionLimit: 5,
});

const store = mysqlStore(pool);

// Checks the login token and puts the user's id on the request as req.userId.
// A missing or bad token gets a 401, so nobody can see or change another user's lists.
// Any route that needs a logged-in user can use this (for example: app.get('/api/x', requireUser, ...)).
async function requireUser(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    const payload = await verifier.verify(token);
    req.userId = payload.sub; // Cognito's permanent id for this user
    next();
  } catch (err) {
    res.status(401).json({ error: 'Please log in' });
  }
}

app.get(
  '/api/lists',
  requireUser,
  wrap(async (req, res) => {
    res.json(await store.getAll(req.userId));
  })
);

app.put(
  '/api/lists/:igdbId',
  requireUser,
  wrap(async (req, res) => {
    const igdbId = toId(req.params.igdbId);
    const { list, name, coverUrl } = req.body || {};
    const cleanName = String(name || '').trim().slice(0, 255);

    if (!igdbId || !LISTS.includes(list) || !cleanName) {
      return res.status(400).json({ error: 'Need a game id, a name, and one of: ' + LISTS.join(', ') });
    }
    // Only accept cover links that point at IGDB's image server.
    const cleanCover =
      typeof coverUrl === 'string' && coverUrl.startsWith('https://images.igdb.com/')
        ? coverUrl.slice(0, 500)
        : null;

    await store.set(req.userId, { igdbId, name: cleanName, coverUrl: cleanCover }, list);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/lists/:igdbId',
  requireUser,
  wrap(async (req, res) => {
    const igdbId = toId(req.params.igdbId);
    if (!igdbId) return res.status(400).json({ error: 'Invalid game id' });
    await store.remove(req.userId, igdbId);
    res.json({ ok: true });
  })
);

// NEW (3 of 3): friends, chat and reviews (see social.js). Uses the same login check as lists.
require('./social')(app, pool, verifier);

app.listen(PORT, () => {
  console.log('CoolGames API on port ' + PORT);
});
