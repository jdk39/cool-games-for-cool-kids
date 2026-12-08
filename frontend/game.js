// game.js — one game's details and its reviews (game.html?id=<IGDB id>).
// Everything from the server is put on the page with textContent (via el()), never innerHTML.

const gameId = Number(new URLSearchParams(window.location.search).get('id'));
const statusEl = document.getElementById('review-status');
const form = document.getElementById('review-form');
const deleteBtn = document.getElementById('delete-review');
let me = null;

function stars(rating) {
  return '★'.repeat(rating) + '☆'.repeat(5 - rating);
}

function formatDate(value) {
  const date = new Date(value);
  return isNaN(date) ? '' : date.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
}

async function loadGame() {
  const res = await fetch('/api/games/' + gameId);
  const game = await res.json();
  if (!res.ok) throw new Error(game.error || 'Could not load this game.');

  document.title = game.name + ' - Cool Games for Cool Kids';
  document.getElementById('game-name').textContent = game.name;
  document.getElementById('game-details').textContent = [
    game.year,
    game.rating ? game.rating + '/100 on IGDB' : null,
    (game.genres || []).join(', '),
    (game.platforms || []).slice(0, 4).join(', '),
  ]
    .filter(Boolean)
    .join(' · ');
  document.getElementById('game-summary').textContent = game.summary || '';

  const cover = document.getElementById('game-cover');
  if (game.coverUrl && game.coverUrl.startsWith('https://images.igdb.com/')) {
    cover.src = game.coverUrl;
    cover.alt = game.name + ' cover';
    cover.hidden = false;
  }
}

async function loadReviews() {
  const res = await fetch('/api/games/' + gameId + '/reviews');
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not load reviews.');

  document.getElementById('review-average').textContent = data.count
    ? data.average + ' out of 5 from ' + data.count + (data.count === 1 ? ' review' : ' reviews')
    : 'No reviews yet. Be the first!';

  const list = document.getElementById('review-list');
  list.replaceChildren(
    ...data.reviews.map((r) => {
      const li = el('li', 'review panel');
      const head = el('div', 'review-head');
      head.append(el('span', 'review-user', r.username), el('span', 'review-stars', stars(r.rating)));
      head.append(el('span', 'muted', formatDate(r.updatedAt)));
      li.append(head);
      if (r.body) li.append(el('p', 'review-body', r.body));
      return li;
    })
  );

  // Fill the form with my own review, if I wrote one.
  const mine = me && data.reviews.find((r) => r.userId === me.id);
  document.getElementById('review-form-title').textContent = mine ? 'Edit your review' : 'Write a review';
  deleteBtn.hidden = !mine;
  if (mine) {
    form.querySelector('input[name="rating"][value="' + mine.rating + '"]').checked = true;
    document.getElementById('review-body').value = mine.body;
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const checked = form.querySelector('input[name="rating"]:checked');
  if (!checked) {
    statusEl.textContent = 'Pick a rating from 1 to 5.';
    return;
  }
  try {
    await authFetch('/api/games/' + gameId + '/reviews', {
      method: 'PUT',
      body: JSON.stringify({ rating: Number(checked.value), body: document.getElementById('review-body').value }),
    });
    statusEl.textContent = 'Review saved.';
    await loadReviews();
  } catch (err) {
    statusEl.textContent = err.message;
  }
});

deleteBtn.addEventListener('click', async () => {
  if (!confirm('Delete your review?')) return;
  try {
    await authFetch('/api/games/' + gameId + '/reviews', { method: 'DELETE' });
    form.reset();
    statusEl.textContent = 'Review deleted.';
    await loadReviews();
  } catch (err) {
    statusEl.textContent = err.message;
  }
});

async function start() {
  if (!Number.isInteger(gameId) || gameId <= 0) {
    document.getElementById('game-name').textContent = 'Game not found';
    return;
  }
  try {
    me = await loadMe(); // null when not logged in
  } catch {
    me = null;
  }
  form.hidden = !me;
  document.getElementById('login-prompt').hidden = Boolean(me);

  try {
    await Promise.all([loadGame(), loadReviews()]);
  } catch (err) {
    statusEl.textContent = err.message;
  }
}
start();