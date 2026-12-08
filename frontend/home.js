// home.js — fills the home page with real games from our API (game data from IGDB).
// Everything from the API goes on the page with textContent, never innerHTML.
(function () {
  function make(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
  }

  // A cover image, or a plain box when the game has no cover.
  function cover(game, className) {
    if (game.coverUrl && game.coverUrl.startsWith('https://images.igdb.com/')) {
      const img = make('img', className);
      img.src = game.coverUrl;
      img.alt = game.name + ' cover';
      img.loading = 'lazy';
      return img;
    }
    return make('div', className + ' no-cover');
  }

  // Each card is a link to the game's page with its reviews.
  function link(game, className) {
    const a = make('a', className);
    a.href = 'game.html?id=' + encodeURIComponent(game.id);
    return a;
  }

  function details(game) {
    return [game.year, (game.genres || [])[0]].filter(Boolean).join(' · ');
  }

  function gameCard(game) {
    const card = link(game, 'game-card');
    const info = make('div', 'game-info');
    info.append(make('span', 'game-title', game.name), make('span', 'game-genre', details(game)));
    card.append(cover(game, 'game-thumb'), info);
    return card;
  }

  function releaseCard(game) {
    const card = link(game, 'release-card');
    const text = make('div');
    text.append(make('div', 'game-title', game.name), make('div', 'game-genre', details(game)));
    card.append(cover(game, 'release-thumb'), text);
    return card;
  }

  async function fetchGames(params) {
    const res = await fetch('/api/games/search?' + new URLSearchParams(params));
    if (!res.ok) throw new Error('Request failed (' + res.status + ')');
    const data = await res.json();
    return data.games || [];
  }

  async function fill(containerId, params, count, makeCard) {
    const box = document.getElementById(containerId);
    if (!box) return;
    try {
      const games = (await fetchGames(params)).slice(0, count);
      if (!games.length) {
        box.replaceChildren(make('p', 'home-message', 'No games to show yet.'));
        return;
      }
      box.replaceChildren(...games.map(makeCard));
    } catch (err) {
      box.replaceChildren(make('p', 'home-message', 'Could not load games right now.'));
    }
  }

  // popular=1: only games many people have rated. released=1: no future games.
  fill('top-rated', { sort: 'rating', popular: '1' }, 4, gameCard);
  fill('new-releases', { sort: 'newest', released: '1' }, 3, releaseCard);
})();