// api-client.js — calls our API with the logged-in user's Cognito token.
// Load AFTER the Cognito library and auth.js.

// Calls the API as the logged-in user. Sends to the login page if not logged in.
async function authFetch(url, options = {}) {
  const user = await getCurrentUser();
  if (!user) {
    window.location.href = 'login.html';
    throw new Error('Please log in');
  }

  const headers = Object.assign({}, options.headers, { Authorization: 'Bearer ' + user.idToken });
  if (options.body) headers['Content-Type'] = 'application/json';

  const res = await fetch(url, Object.assign({}, options, { headers }));
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (res.status === 401) {
    window.location.href = 'login.html';
    throw new Error('Please log in');
  }
  if (!res.ok) throw new Error((data && data.error) || 'Request failed (' + res.status + ')');
  return data;
}

// Shows the real username in the "Hi, ..." chip, and returns { id, username } or null.
async function loadMe() {
  const user = await getCurrentUser();
  if (!user) return null;
  const me = await authFetch('/api/me');
  const chip = document.querySelector('.user-chip span');
  const avatar = document.querySelector('.user-chip .avatar');
  if (chip) chip.textContent = 'Hi, ' + me.username;
  if (avatar) avatar.textContent = me.username.charAt(0).toUpperCase();
  return me;
}

// Make an element with an optional class and text. textContent keeps it XSS-safe.
function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}