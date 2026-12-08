// social.js — friends, chat (DMs and group chats), and game reviews.
//
// Rules this file enforces on the server (the browser can't skip them):
//   - Who you are comes ONLY from your verified Cognito login token, never from the request body.
//   - You can only start a DM with a friend, and only send DMs while you are still friends.
//   - Group chats can only be made with your friends, and only members can read or send messages.
//   - Every SQL query uses ? placeholders (stops SQL injection).
//   - Every input is checked for type and length before it is used.
//
// Used from server.js:  require('./social')(app, pool, verifier);
// "verifier" is the same Cognito token checker server.js already uses for /api/lists.

const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const MAX_MESSAGE = 1000;
const MAX_REVIEW = 1000;
const MAX_GROUP_NAME = 50;
const MAX_GROUP_FRIENDS = 9; // you + up to 9 friends

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Turns errors into clean JSON responses. Unexpected errors never leak details.
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((err) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });

// A positive whole number, or null.
function toId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 2147483647 ? n : null;
}

// Trimmed text between min and max characters, or null.
function cleanText(value, min, max) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s.length >= min && s.length <= max ? s : null;
}

function isDuplicate(err) {
  return err && err.code === 'ER_DUP_ENTRY';
}

// Make a safe username from the Cognito profile (letters, numbers, underscores).
function baseUsername(claims) {
  let name = String(claims.username || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 20);
  if (name.length < 3) name = String(claims.email || '').split('@')[0].replace(/[^A-Za-z0-9_]/g, '').slice(0, 20);
  if (name.length < 3) name = 'player';
  return name;
}

module.exports = function registerSocialRoutes(app, pool, verifier) {
  // ---------------------------------------------------------------------------
  // Who is calling?
  // ---------------------------------------------------------------------------

  // Checks the Cognito login token ("Authorization: Bearer ...") and returns the
  // details inside it, or throws 401.
  async function tokenClaims(req) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    let payload;
    try {
      payload = await verifier.verify(token);
    } catch {
      throw new HttpError(401, 'Please log in');
    }
    return {
      sub: payload.sub,
      username: payload.preferred_username || payload['cognito:username'] || '',
      email: payload.email || '',
    };
  }

  // Checks the login token and returns this user's row in our users table,
  // creating it the first time they use the app.
  async function currentUser(req) {
    if (!pool) throw new HttpError(503, 'The database is not available');
    const claims = await tokenClaims(req);

    const [rows] = await pool.query('SELECT id, username FROM users WHERE cognito_sub = ?', [claims.sub]);
    if (rows.length) return rows[0];

    const base = baseUsername(claims);
    for (let attempt = 0; attempt < 5; attempt++) {
      // If the name is taken, add a few random digits.
      const username =
        attempt === 0 ? base : base.slice(0, 15) + '_' + String(Math.floor(1000 + Math.random() * 9000));
      try {
        const [result] = await pool.query('INSERT INTO users (cognito_sub, username) VALUES (?, ?)', [
          claims.sub,
          username,
        ]);
        return { id: result.insertId, username };
      } catch (err) {
        if (!isDuplicate(err)) throw err;
        // Maybe this same user was just created by another request.
        const [again] = await pool.query('SELECT id, username FROM users WHERE cognito_sub = ?', [claims.sub]);
        if (again.length) return again[0];
      }
    }
    throw new Error('Could not create a username');
  }

  async function areFriends(a, b) {
    const [rows] = await pool.query(
      "SELECT 1 AS ok FROM friendships WHERE status = 'accepted' AND " +
        '((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)) LIMIT 1',
      [a, b, b, a]
    );
    return rows.length > 0;
  }

  // Returns the conversation if the user is a member; otherwise 404 (we don't
  // even confirm that the conversation exists).
  async function memberConversation(conversationId, userId) {
    const [rows] = await pool.query(
      'SELECT c.id, c.is_group, c.name FROM conversations c ' +
        'JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = ? WHERE c.id = ?',
      [userId, conversationId]
    );
    if (!rows.length) throw new HttpError(404, 'Conversation not found');
    return rows[0];
  }

  app.get(
    '/api/me',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      res.json({ id: me.id, username: me.username });
    })
  );

  // ---------------------------------------------------------------------------
  // Friends
  // ---------------------------------------------------------------------------

  app.get(
    '/api/friends',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const [friends] = await pool.query(
        'SELECT u.id, u.username FROM friendships f ' +
          'JOIN users u ON u.id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END ' +
          "WHERE f.status = 'accepted' AND (f.requester_id = ? OR f.addressee_id = ?) ORDER BY u.username",
        [me.id, me.id, me.id]
      );
      const [incoming] = await pool.query(
        'SELECT u.id, u.username FROM friendships f JOIN users u ON u.id = f.requester_id ' +
          "WHERE f.addressee_id = ? AND f.status = 'pending' ORDER BY f.created_at",
        [me.id]
      );
      const [outgoing] = await pool.query(
        'SELECT u.id, u.username FROM friendships f JOIN users u ON u.id = f.addressee_id ' +
          "WHERE f.requester_id = ? AND f.status = 'pending' ORDER BY f.created_at",
        [me.id]
      );
      res.json({ friends, incoming, outgoing });
    })
  );

  // Send a friend request by username. If they already asked you, this accepts it.
  app.post(
    '/api/friends/requests',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const username = cleanText((req.body || {}).username, 3, 20);
      if (!username || !USERNAME_RE.test(username)) {
        throw new HttpError(400, 'Usernames are 3–20 letters, numbers or underscores');
      }

      const [found] = await pool.query('SELECT id, username FROM users WHERE username = ?', [username]);
      if (!found.length) throw new HttpError(404, 'No player with that username');
      const other = found[0];
      if (other.id === me.id) throw new HttpError(400, "You can't add yourself");

      const [existing] = await pool.query(
        'SELECT requester_id, status FROM friendships WHERE ' +
          '(requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)',
        [me.id, other.id, other.id, me.id]
      );
      if (existing.length) {
        const row = existing[0];
        if (row.status === 'accepted') throw new HttpError(409, 'You are already friends');
        if (row.requester_id === me.id) throw new HttpError(409, 'Friend request already sent');
        // They already sent you a request: accept it.
        await pool.query(
          "UPDATE friendships SET status = 'accepted', responded_at = CURRENT_TIMESTAMP " +
            'WHERE requester_id = ? AND addressee_id = ?',
          [other.id, me.id]
        );
        return res.json({ status: 'accepted', friend: other });
      }

      await pool.query('INSERT INTO friendships (requester_id, addressee_id) VALUES (?, ?)', [me.id, other.id]);
      res.status(201).json({ status: 'pending', friend: other });
    })
  );

  // Accept a request someone sent you.
  app.post(
    '/api/friends/requests/:userId/accept',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const otherId = toId(req.params.userId);
      if (!otherId) throw new HttpError(400, 'Invalid user id');
      const [result] = await pool.query(
        "UPDATE friendships SET status = 'accepted', responded_at = CURRENT_TIMESTAMP " +
          "WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'",
        [otherId, me.id]
      );
      if (!result.affectedRows) throw new HttpError(404, 'Friend request not found');
      res.json({ ok: true });
    })
  );

  // Decline a request, cancel your own request, or remove a friend.
  app.delete(
    '/api/friends/:userId',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const otherId = toId(req.params.userId);
      if (!otherId || otherId === me.id) throw new HttpError(400, 'Invalid user id');
      await pool.query(
        'DELETE FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)',
        [me.id, otherId, otherId, me.id]
      );
      res.json({ ok: true });
    })
  );

  // ---------------------------------------------------------------------------
  // Conversations (DMs and group chats)
  // ---------------------------------------------------------------------------

  app.get(
    '/api/conversations',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const [convos] = await pool.query(
        'SELECT c.id, c.is_group, c.name, ' +
          '(SELECT m.body FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_message, ' +
          '(SELECT MAX(m.id) FROM messages m WHERE m.conversation_id = c.id) AS last_message_id ' +
          'FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = ? ' +
          'ORDER BY last_message_id DESC, c.id DESC', // chats with no messages (NULL) go last
        [me.id]
      );
      if (!convos.length) return res.json([]);

      const ids = convos.map((c) => c.id);
      const [members] = await pool.query(
        'SELECT cm.conversation_id, u.id, u.username FROM conversation_members cm ' +
          'JOIN users u ON u.id = cm.user_id WHERE cm.conversation_id IN (' +
          ids.map(() => '?').join(', ') +
          ') ORDER BY u.username',
        ids
      );

      res.json(
        convos.map((c) => {
          const people = members
            .filter((m) => m.conversation_id === c.id)
            .map((m) => ({ id: m.id, username: m.username }));
          const others = people.filter((p) => p.id !== me.id);
          return {
            id: c.id,
            isGroup: Boolean(c.is_group),
            title: c.is_group ? c.name : others.length ? others[0].username : 'Chat',
            members: people,
            lastMessage: c.last_message || '',
            lastMessageId: c.last_message_id || 0,
          };
        })
      );
    })
  );

  // Open (or create) a DM with a friend.
  app.post(
    '/api/conversations/dm',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const friendId = toId((req.body || {}).userId);
      if (!friendId || friendId === me.id) throw new HttpError(400, 'Invalid user id');
      if (!(await areFriends(me.id, friendId))) throw new HttpError(403, 'You can only message your friends');

      // One DM per pair of people, e.g. "3:7".
      const dmKey = Math.min(me.id, friendId) + ':' + Math.max(me.id, friendId);
      const [found] = await pool.query('SELECT id FROM conversations WHERE dm_key = ?', [dmKey]);
      if (found.length) return res.json({ id: found[0].id });

      let conversationId;
      try {
        const [result] = await pool.query(
          'INSERT INTO conversations (is_group, dm_key, created_by) VALUES (FALSE, ?, ?)',
          [dmKey, me.id]
        );
        conversationId = result.insertId;
      } catch (err) {
        if (!isDuplicate(err)) throw err;
        const [again] = await pool.query('SELECT id FROM conversations WHERE dm_key = ?', [dmKey]);
        return res.json({ id: again[0].id });
      }
      await pool.query('INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?), (?, ?)', [
        conversationId,
        me.id,
        conversationId,
        friendId,
      ]);
      res.status(201).json({ id: conversationId });
    })
  );

  // Create a group chat with some of your friends.
  app.post(
    '/api/conversations/group',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const body = req.body || {};
      const name = cleanText(body.name, 1, MAX_GROUP_NAME);
      if (!name) throw new HttpError(400, 'Group name must be 1–' + MAX_GROUP_NAME + ' characters');
      if (!Array.isArray(body.memberIds)) throw new HttpError(400, 'Pick at least one friend');

      const memberIds = [...new Set(body.memberIds.map(toId))];
      if (memberIds.includes(null) || memberIds.includes(me.id)) throw new HttpError(400, 'Invalid member list');
      if (memberIds.length < 1 || memberIds.length > MAX_GROUP_FRIENDS) {
        throw new HttpError(400, 'A group needs 1–' + MAX_GROUP_FRIENDS + ' friends');
      }
      for (const id of memberIds) {
        if (!(await areFriends(me.id, id))) throw new HttpError(403, 'You can only add your friends to a group');
      }

      const [result] = await pool.query(
        'INSERT INTO conversations (is_group, name, created_by) VALUES (TRUE, ?, ?)',
        [name, me.id]
      );
      const conversationId = result.insertId;
      const everyone = [me.id, ...memberIds];
      await pool.query(
        'INSERT INTO conversation_members (conversation_id, user_id) VALUES ' + everyone.map(() => '(?, ?)').join(', '),
        everyone.flatMap((id) => [conversationId, id])
      );
      res.status(201).json({ id: conversationId });
    })
  );

  // Read messages. ?after=<message id> returns only newer ones (used for polling).
  app.get(
    '/api/conversations/:id/messages',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const conversationId = toId(req.params.id);
      if (!conversationId) throw new HttpError(400, 'Invalid conversation id');
      await memberConversation(conversationId, me.id);

      const after = toId(req.query.after);
      const select =
        'SELECT m.id, m.body, m.created_at AS createdAt, u.id AS senderId, u.username AS sender ' +
        'FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.conversation_id = ? ';
      let rows;
      if (after) {
        [rows] = await pool.query(select + 'AND m.id > ? ORDER BY m.id ASC LIMIT 100', [conversationId, after]);
      } else {
        // First load: the latest 50 messages, oldest first.
        [rows] = await pool.query(select + 'ORDER BY m.id DESC LIMIT 50', [conversationId]);
        rows.reverse();
      }
      res.json(rows);
    })
  );

  app.post(
    '/api/conversations/:id/messages',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const conversationId = toId(req.params.id);
      if (!conversationId) throw new HttpError(400, 'Invalid conversation id');
      const conversation = await memberConversation(conversationId, me.id);

      const text = cleanText((req.body || {}).body, 1, MAX_MESSAGE);
      if (!text) throw new HttpError(400, 'Messages must be 1–' + MAX_MESSAGE + ' characters');

      // DMs: still friends? (Removing a friend stops new DMs.)
      if (!conversation.is_group) {
        const [others] = await pool.query(
          'SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id <> ?',
          [conversationId, me.id]
        );
        if (!others.length || !(await areFriends(me.id, others[0].user_id))) {
          throw new HttpError(403, 'You can only message your friends');
        }
      }

      const [result] = await pool.query(
        'INSERT INTO messages (conversation_id, sender_id, body) VALUES (?, ?, ?)',
        [conversationId, me.id, text]
      );
      res.status(201).json({ id: result.insertId, body: text, senderId: me.id, sender: me.username });
    })
  );

  // ---------------------------------------------------------------------------
  // Game reviews (one review per player per game: a 1–5 rating and a comment)
  // ---------------------------------------------------------------------------

  // Anyone can read reviews, even without logging in.
  app.get(
    '/api/games/:igdbId/reviews',
    wrap(async (req, res) => {
      if (!pool) throw new HttpError(503, 'The database is not available');
      const igdbId = toId(req.params.igdbId);
      if (!igdbId) throw new HttpError(400, 'Invalid game id');

      const [[summary]] = await pool.query(
        'SELECT COUNT(*) AS count, AVG(rating) AS average FROM reviews WHERE igdb_id = ?',
        [igdbId]
      );
      const [reviews] = await pool.query(
        'SELECT r.rating, r.body, r.updated_at AS updatedAt, u.id AS userId, u.username ' +
          'FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.igdb_id = ? ORDER BY r.updated_at DESC LIMIT 100',
        [igdbId]
      );
      res.json({
        count: Number(summary.count),
        average: summary.average === null ? null : Math.round(Number(summary.average) * 10) / 10,
        reviews,
      });
    })
  );

  // Write or update your review.
  app.put(
    '/api/games/:igdbId/reviews',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const igdbId = toId(req.params.igdbId);
      if (!igdbId) throw new HttpError(400, 'Invalid game id');

      const body = req.body || {};
      const rating =
        typeof body.rating === 'number' || typeof body.rating === 'string' ? Number(body.rating) : NaN;
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new HttpError(400, 'Rating must be 1–5');
      const comment = body.body === undefined || body.body === null ? '' : cleanText(body.body, 0, MAX_REVIEW);
      if (comment === null) throw new HttpError(400, 'Reviews must be under ' + MAX_REVIEW + ' characters');

      await pool.query(
        'INSERT INTO reviews (user_id, igdb_id, rating, body) VALUES (?, ?, ?, ?) ' +
          'ON DUPLICATE KEY UPDATE rating = ?, body = ?, updated_at = CURRENT_TIMESTAMP',
        [me.id, igdbId, rating, comment, rating, comment]
      );
      res.json({ ok: true });
    })
  );

  app.delete(
    '/api/games/:igdbId/reviews',
    wrap(async (req, res) => {
      const me = await currentUser(req);
      const igdbId = toId(req.params.igdbId);
      if (!igdbId) throw new HttpError(400, 'Invalid game id');
      await pool.query('DELETE FROM reviews WHERE user_id = ? AND igdb_id = ?', [me.id, igdbId]);
      res.json({ ok: true });
    })
  );
};